import { mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  DAWConnectorConfigSchema,
  MixBusStateSchema,
  TimelineClipSchema,
  TimelineProjectSchema,
  TimelineTrackSchema,
  deepClone,
  generateId,
  type DAWConnectorConfig,
  type DAWExportFormat,
  type DAWSyncCommand,
  type TimelineProject,
  type TrackKind,
} from '@seedance/core';
import { assertSafeOutboundUrl } from '../providers/http-utils.js';
import { parseWav, type WavMetadata } from '../utils/wav.js';
import { DAWExporter, type DAWExportOutput } from './daw-exporter.js';
import { OscUdpTransport, type OscArg, type OscPacket } from './osc.js';

export type DAWToolSyncAction =
  | DAWSyncCommand['action']
  | 'play'
  | 'stop'
  | 'pause'
  | 'seek'
  | 'push_stems';

export interface UnifiedDAWSyncInput {
  connectorId: string;
  action: DAWToolSyncAction;
  transportCmd?: 'play' | 'stop' | 'pause' | 'seek';
  timeSec?: number;
  bpm?: number;
  trackIndex?: number;
  param?: 'volume' | 'pan' | 'mute' | 'solo';
  value?: number | boolean;
  exportFormat?: DAWExportFormat;
  mixdownPath?: string;
  timeline?: TimelineProject;
}

export interface DAWSyncExecutionResult {
  connectorId: string;
  ok: boolean;
  details: Record<string, unknown>;
}

export interface DAWConnectorStatus {
  id: string;
  name: string;
  dawPreset: DAWConnectorConfig['dawPreset'];
  transport: DAWConnectorConfig['transport'];
  enabled: boolean;
  connected: boolean;
  host?: string;
  sendPort?: number;
  listenPort?: number;
  bridgeUrl?: string;
  watchFolderPath?: string;
}

export interface ImportMixdownOptions {
  assetId?: string;
  filename?: string;
  label?: string;
  activateMasterMix?: boolean;
}

export interface ImportMixdownResult {
  timeline: TimelineProject;
  assetId: string;
  trackId: string;
  clipId: string;
  wavMetadata: WavMetadata;
  masterMixActive: boolean;
}

export type DAWBridgeErrorCode =
  | 'DAW_BRIDGE_TIMEOUT'
  | 'DAW_BRIDGE_UNREACHABLE'
  | 'DAW_BRIDGE_HTTP_ERROR';

export class DAWBridgeError extends Error {
  public readonly code: DAWBridgeErrorCode;
  public readonly httpStatus?: number;
  public readonly url?: string;

  constructor(
    code: DAWBridgeErrorCode,
    message: string,
    options?: { httpStatus?: number; url?: string; cause?: unknown }
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'DAWBridgeError';
    this.code = code;
    this.httpStatus = options?.httpStatus;
    this.url = options?.url;
  }
}

export interface DAWConnectorRegistryOptions {
  fetchImpl?: typeof fetch;
  dawExporter?: DAWExporter;
  defaultBpm?: number;
  bridgeTimeoutMs?: number;
}

const STEM_KINDS = new Set<TrackKind>(['dialogue', 'sfx', 'ambience', 'music']);

function resolveOscAddressTemplate(template: string, trackIndex0: number): string {
  return template
    .replace(/\{track\}/g, String(trackIndex0 + 1))
    .replace(/\{track0\}/g, String(trackIndex0));
}

function buildOscTransportPacket(
  config: DAWConnectorConfig,
  cmd: 'play' | 'stop' | 'pause' | 'seek',
  timeSec = 0,
  bpm = 120
): { address: string; args: OscArg[] } {
  const customMap = config.oscAddressMap ?? {};
  const preset = config.dawPreset;

  if (customMap[cmd]) {
    const args: OscArg[] =
      cmd === 'seek' ? [{ type: 'f', value: timeSec }] : [{ type: 'i', value: 1 }];
    return { address: customMap[cmd]!, args };
  }

  if (preset === 'ableton') {
    switch (cmd) {
      case 'play':
        return { address: '/live/song/start_playing', args: [] };
      case 'stop':
      case 'pause':
        return { address: '/live/song/stop_playing', args: [] };
      case 'seek': {
        const beats = (Math.max(0, timeSec) * bpm) / 60;
        return { address: '/live/song/set/current_song_time', args: [{ type: 'f', value: beats }] };
      }
    }
  }

  // REAPER Default.ReaperOSC and standard fallback
  switch (cmd) {
    case 'play':
      return { address: '/play', args: [{ type: 'i', value: 1 }] };
    case 'stop':
      return { address: '/stop', args: [{ type: 'i', value: 1 }] };
    case 'pause':
      return { address: '/pause', args: [{ type: 'i', value: 1 }] };
    case 'seek':
      return { address: '/time', args: [{ type: 'f', value: Math.max(0, timeSec) }] };
  }
}

function buildOscTrackParamPacket(
  config: DAWConnectorConfig,
  trackIndex0: number,
  param: 'volume' | 'pan' | 'mute' | 'solo',
  value: number | boolean
): { address: string; args: OscArg[] } {
  const customMap = config.oscAddressMap ?? {};
  const preset = config.dawPreset;
  const safeTrack0 = Math.max(0, Math.trunc(trackIndex0));
  const track1 = safeTrack0 + 1;

  if (customMap[param]) {
    const addr = resolveOscAddressTemplate(customMap[param]!, safeTrack0);
    if (param === 'mute' || param === 'solo') {
      const boolInt = value === true || value === 1 ? 1 : 0;
      return { address: addr, args: [{ type: 'i', value: boolInt }] };
    }
    return { address: addr, args: [{ type: 'f', value: Number(value) }] };
  }

  if (preset === 'ableton') {
    switch (param) {
      case 'volume': {
        const norm = Math.max(0, Math.min(1, Number(value)));
        return {
          address: '/live/track/set/volume',
          args: [
            { type: 'i', value: safeTrack0 },
            { type: 'f', value: norm },
          ],
        };
      }
      case 'pan': {
        const pan = Math.max(-1, Math.min(1, Number(value)));
        return {
          address: '/live/track/set/panning',
          args: [
            { type: 'i', value: safeTrack0 },
            { type: 'f', value: pan },
          ],
        };
      }
      case 'mute': {
        const flag = value === true || value === 1 ? 1 : 0;
        return {
          address: '/live/track/set/mute',
          args: [
            { type: 'i', value: safeTrack0 },
            { type: 'i', value: flag },
          ],
        };
      }
      case 'solo': {
        const flag = value === true || value === 1 ? 1 : 0;
        return {
          address: '/live/track/set/solo',
          args: [
            { type: 'i', value: safeTrack0 },
            { type: 'i', value: flag },
          ],
        };
      }
    }
  }

  // REAPER Default.ReaperOSC (1-based track index, pan mapped -1..1 -> 0..1)
  switch (param) {
    case 'volume': {
      const norm = Math.max(0, Math.min(1, Number(value)));
      return {
        address: `/track/${track1}/volume`,
        args: [{ type: 'f', value: norm }],
      };
    }
    case 'pan': {
      const rawPan = Math.max(-1, Math.min(1, Number(value)));
      const normalized = (rawPan + 1) / 2;
      return {
        address: `/track/${track1}/pan`,
        args: [{ type: 'f', value: normalized }],
      };
    }
    case 'mute': {
      const flag = value === true || value === 1 ? 1 : 0;
      return {
        address: `/track/${track1}/mute`,
        args: [{ type: 'i', value: flag }],
      };
    }
    case 'solo': {
      const flag = value === true || value === 1 ? 1 : 0;
      return {
        address: `/track/${track1}/solo`,
        args: [{ type: 'i', value: flag }],
      };
    }
  }
}

/**
 * Idempotent 1-click A/B toggle between external DAW Master Mix (`master_mix` track)
 * and individual stem tracks (`dialogue`, `sfx`, `ambience`, `music`).
 *
 * Preserves each stem track's exact pre-A/B mute boolean (including tracks that were already
 * muted before enabling Master Mix) and never clobbers saved state on repeated `true` calls.
 */
export function toggleMasterMixAB(
  timeline: TimelineProject,
  enableMasterMix: boolean
): TimelineProject {
  const next = deepClone(timeline);
  const masterTrack = next.tracks.find((t) => t.kind === 'master_mix');
  if (!masterTrack) {
    throw new Error('Cannot toggle Master Mix A/B: no "master_mix" track found on timeline');
  }

  const masterClip = masterTrack.clips[0];
  const meta: Record<string, unknown> = masterClip?.metadata ? { ...masterClip.metadata } : {};
  const alreadyActive = meta.abMasterMixActive === true;

  next.mixBuses = next.mixBuses ?? [];
  let masterBus = next.mixBuses.find((b) => b.kind === 'master');
  if (!masterBus) {
    masterBus = MixBusStateSchema.parse({
      busId: 'bus_master',
      name: 'Master',
      kind: 'master',
    });
    next.mixBuses.push(masterBus);
  }

  if (enableMasterMix) {
    if (!alreadyActive) {
      const savedMutes: Record<string, boolean> = {};
      for (const track of next.tracks) {
        if (STEM_KINDS.has(track.kind)) {
          savedMutes[track.id] = track.muted;
        }
      }
      meta.abSavedStemMutes = savedMutes;
      meta.abMasterMixActive = true;
    }

    for (const track of next.tracks) {
      if (STEM_KINDS.has(track.kind)) {
        track.muted = true;
      }
    }
    masterTrack.muted = false;
    masterBus.useDawMixdown = true;
  } else {
    if (alreadyActive) {
      const saved = (meta.abSavedStemMutes ?? {}) as Record<string, boolean>;
      for (const track of next.tracks) {
        if (STEM_KINDS.has(track.kind)) {
          track.muted = Object.prototype.hasOwnProperty.call(saved, track.id)
            ? Boolean(saved[track.id])
            : false;
        }
      }
    }
    masterTrack.muted = true;
    meta.abMasterMixActive = false;
    masterBus.useDawMixdown = false;
  }

  if (masterClip?.assetId) {
    masterBus.dawMixdownAssetId = masterClip.assetId;
  }
  if (masterClip) {
    masterClip.metadata = meta;
  }
  next.revision += 1;
  return TimelineProjectSchema.parse(next);
}

/**
 * Validates a bounced DAW master mixdown WAV via `parseWav()` and attaches it to a
 * `'master_mix'` track on the timeline at `startSec: 0` with exact duration.
 */
export function importMixdownToTimeline(
  timeline: TimelineProject,
  wavBuffer: Buffer,
  options?: ImportMixdownOptions
): ImportMixdownResult {
  const parsed = parseWav(wavBuffer);
  if (!parsed.valid || !parsed.metadata) {
    throw new Error(`Invalid DAW mixdown WAV: ${parsed.error ?? 'unknown format error'}`);
  }
  const meta = parsed.metadata;
  if (meta.durationSec <= 0) {
    throw new Error('Invalid DAW mixdown WAV: duration must be > 0 seconds');
  }

  const next = deepClone(timeline);
  const assetId = options?.assetId ?? generateId('asset_mixdown');
  const clipId = generateId('clip_mixdown');
  const label = options?.label ?? options?.filename ?? 'DAW Master Mixdown';

  let masterTrack = next.tracks.find((t) => t.kind === 'master_mix');
  const existingMeta = masterTrack?.clips[0]?.metadata;
  if (!masterTrack) {
    masterTrack = TimelineTrackSchema.parse({
      id: 'trk_master_mix',
      name: 'DAW Master Mix',
      kind: 'master_mix',
      muted: true,
      solo: false,
      locked: false,
      volumeDb: 0,
      pan: 0,
      clips: [],
    });
    next.tracks.push(masterTrack);
  }

  const clip = TimelineClipSchema.parse({
    id: clipId,
    trackId: masterTrack.id,
    assetId,
    label,
    startSec: 0,
    durationSec: meta.durationSec,
    sourceInSec: 0,
    sourceOutSec: meta.durationSec,
    speed: 1.0,
    metadata: {
      ...(existingMeta ?? {}),
      sampleRate: meta.sampleRate,
      channels: meta.channels,
      bitDepth: meta.bitDepth,
      peakDb: Number.isFinite(meta.peakDb) ? meta.peakDb : -120,
      filename: options?.filename ?? 'master_mixdown.wav',
    },
  });

  masterTrack.clips = [clip];
  next.revision += 1;

  const activate = options?.activateMasterMix !== false;
  const resultTimeline = toggleMasterMixAB(TimelineProjectSchema.parse(next), activate);

  return {
    timeline: resultTimeline,
    assetId,
    trackId: masterTrack.id,
    clipId,
    wavMetadata: meta,
    masterMixActive: activate,
  };
}

export class DAWConnector {
  public readonly config: DAWConnectorConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly dawExporter: DAWExporter;
  private readonly defaultBpm: number;
  private readonly bridgeTimeoutMs: number;
  private oscTransport: OscUdpTransport | null = null;
  private connected = false;
  private readonly receivedPackets: OscPacket[] = [];

  constructor(config: DAWConnectorConfig, options?: DAWConnectorRegistryOptions) {
    this.config = DAWConnectorConfigSchema.parse(config);
    if (this.config.bridgeUrl) {
      assertSafeOutboundUrl(this.config.bridgeUrl, {
        allowHttpLocalhost: true,
        allowPrivateNetwork: true,
      });
    }
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch;
    this.dawExporter = options?.dawExporter ?? new DAWExporter();
    this.defaultBpm = options?.defaultBpm ?? 120;
    this.bridgeTimeoutMs = options?.bridgeTimeoutMs ?? 3500;
  }

  private async fetchBridge(url: string, init: RequestInit, endpointLabel: string): Promise<Response> {
    assertSafeOutboundUrl(url, {
      allowHttpLocalhost: true,
      allowPrivateNetwork: true,
    });
    try {
      const res = await this.fetchImpl(url, {
        ...init,
        redirect: 'manual',
        signal: init.signal ?? AbortSignal.timeout(this.bridgeTimeoutMs),
      });
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => undefined);
        throw new DAWBridgeError(
          'DAW_BRIDGE_HTTP_ERROR',
          `DAW Companion bridge ${endpointLabel} returned disallowed HTTP ${res.status} redirect`,
          { httpStatus: res.status, url }
        );
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        throw new DAWBridgeError(
          'DAW_BRIDGE_HTTP_ERROR',
          `DAW Companion bridge ${endpointLabel} failed with HTTP ${res.status}`,
          { httpStatus: res.status, url }
        );
      }
      return res;
    } catch (err) {
      if (err instanceof DAWBridgeError) throw err;
      const isTimeout =
        err instanceof Error &&
        (err.name === 'TimeoutError' ||
          err.name === 'AbortError' ||
          /timed?\s*out|aborted/i.test(err.message));
      if (isTimeout) {
        throw new DAWBridgeError(
          'DAW_BRIDGE_TIMEOUT',
          `DAW Companion bridge ${endpointLabel} timed out after ${this.bridgeTimeoutMs}ms (${url})`,
          { url, cause: err }
        );
      }
      const detail = err instanceof Error ? err.message : String(err);
      throw new DAWBridgeError(
        'DAW_BRIDGE_UNREACHABLE',
        `DAW Companion bridge unreachable at ${url} (${endpointLabel}): ${detail}`,
        { url, cause: err }
      );
    }
  }

  public isConnected(): boolean {
    return this.connected;
  }

  public getStatus(): DAWConnectorStatus {
    return {
      id: this.config.id,
      name: this.config.name,
      dawPreset: this.config.dawPreset,
      transport: this.config.transport,
      enabled: this.config.enabled,
      connected: this.connected,
      host: this.config.host,
      sendPort: this.config.sendPort,
      listenPort: this.config.listenPort,
      bridgeUrl: this.config.bridgeUrl,
      watchFolderPath: this.config.watchFolderPath,
    };
  }

  public getReceivedOscPackets(): OscPacket[] {
    return [...this.receivedPackets];
  }

  private getDefaultPorts(): { sendPort: number; listenPort?: number } {
    if (this.config.dawPreset === 'ableton') {
      return {
        sendPort: this.config.sendPort ?? 11000,
        listenPort: this.config.listenPort,
      };
    }
    return {
      sendPort: this.config.sendPort ?? 8000,
      listenPort: this.config.listenPort,
    };
  }

  public async connect(): Promise<Record<string, unknown>> {
    if (!this.config.enabled) {
      throw new Error(`DAW connector "${this.config.id}" is disabled`);
    }

    if (this.config.transport === 'osc') {
      const { sendPort, listenPort } = this.getDefaultPorts();
      if (!this.oscTransport) {
        this.oscTransport = new OscUdpTransport({
          host: this.config.host ?? '127.0.0.1',
          sendPort,
          listenPort,
          onPacket: (pkt) => this.receivedPackets.push(pkt),
        });
      }
      const { port } = await this.oscTransport.open();
      this.connected = true;
      return { transport: 'osc', host: this.config.host ?? '127.0.0.1', sendPort, boundPort: port };
    }

    if (this.config.transport === 'http-ws-bridge') {
      if (!this.config.bridgeUrl) {
        throw new DAWBridgeError(
          'DAW_BRIDGE_UNREACHABLE',
          `HTTP/WS bridge connector "${this.config.id}" requires bridgeUrl`
        );
      }
      const url = `${this.config.bridgeUrl.replace(/\/$/, '')}/health`;
      const res = await this.fetchBridge(url, { method: 'GET' }, '/health');
      this.connected = true;
      return { transport: 'http-ws-bridge', bridgeUrl: this.config.bridgeUrl, status: res.status };
    }

    if (this.config.transport === 'watch-folder') {
      if (!this.config.watchFolderPath) {
        throw new Error(`Watch-folder connector "${this.config.id}" requires watchFolderPath`);
      }
      await mkdir(path.join(this.config.watchFolderPath, 'out'), { recursive: true });
      await mkdir(path.join(this.config.watchFolderPath, 'in'), { recursive: true });
      this.connected = true;
      return { transport: 'watch-folder', watchFolderPath: this.config.watchFolderPath };
    }

    // webmidi-mtc is browser-driven; mark server-side descriptor ready
    this.connected = true;
    return { transport: 'webmidi-mtc', mode: 'browser-client' };
  }

  public async disconnect(): Promise<void> {
    if (this.oscTransport) {
      await this.oscTransport.close();
      this.oscTransport = null;
    }
    this.connected = false;
  }

  public async sendTransport(
    cmd: 'play' | 'stop' | 'pause' | 'seek',
    timeSec = 0,
    bpm = this.defaultBpm
  ): Promise<Record<string, unknown>> {
    if (this.config.transport === 'osc') {
      if (!this.oscTransport || !this.oscTransport.isOpen()) {
        await this.connect();
      }
      const pkt = buildOscTransportPacket(this.config, cmd, timeSec, bpm);
      const { sendPort } = this.getDefaultPorts();
      await this.oscTransport!.sendMessage(pkt.address, pkt.args, this.config.host ?? '127.0.0.1', sendPort);
      return { transport: 'osc', address: pkt.address, args: pkt.args };
    }

    if (this.config.transport === 'http-ws-bridge') {
      if (!this.config.bridgeUrl) {
        throw new DAWBridgeError(
          'DAW_BRIDGE_UNREACHABLE',
          `HTTP/WS bridge connector "${this.config.id}" requires bridgeUrl`
        );
      }
      const url = `${this.config.bridgeUrl.replace(/\/$/, '')}/transport`;
      const res = await this.fetchBridge(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cmd, timeSec, bpm }),
        },
        '/transport'
      );
      return { transport: 'http-ws-bridge', cmd, timeSec, status: res.status };
    }

    return { transport: this.config.transport, cmd, timeSec, forwarded: false };
  }

  public async sendTrackParam(
    trackIndex: number,
    param: 'volume' | 'pan' | 'mute' | 'solo',
    value: number | boolean
  ): Promise<Record<string, unknown>> {
    if (this.config.transport === 'osc') {
      if (!this.oscTransport || !this.oscTransport.isOpen()) {
        await this.connect();
      }
      const pkt = buildOscTrackParamPacket(this.config, trackIndex, param, value);
      const { sendPort } = this.getDefaultPorts();
      await this.oscTransport!.sendMessage(pkt.address, pkt.args, this.config.host ?? '127.0.0.1', sendPort);
      return { transport: 'osc', address: pkt.address, args: pkt.args };
    }

    if (this.config.transport === 'http-ws-bridge') {
      if (!this.config.bridgeUrl) {
        throw new DAWBridgeError(
          'DAW_BRIDGE_UNREACHABLE',
          `HTTP/WS bridge connector "${this.config.id}" requires bridgeUrl`
        );
      }
      const url = `${this.config.bridgeUrl.replace(/\/$/, '')}/track`;
      const res = await this.fetchBridge(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ trackIndex, param, value }),
        },
        '/track'
      );
      return { transport: 'http-ws-bridge', trackIndex, param, value, status: res.status };
    }

    return { transport: this.config.transport, trackIndex, param, value, forwarded: false };
  }

  public async pushProject(
    timeline: TimelineProject,
    format: DAWExportFormat = 'stems-zip'
  ): Promise<Record<string, unknown>> {
    const exported: DAWExportOutput = await this.dawExporter.export({ timeline, format });

    if (this.config.transport === 'watch-folder') {
      if (!this.config.watchFolderPath) {
        throw new Error(`Watch-folder connector "${this.config.id}" requires watchFolderPath`);
      }
      const outDir = path.join(this.config.watchFolderPath, 'out');
      await mkdir(outDir, { recursive: true });
      const targetPath = path.join(outDir, exported.filename);
      await writeFile(targetPath, exported.buffer);
      return {
        transport: 'watch-folder',
        format,
        writtenPath: targetPath,
        fileSizeBytes: exported.buffer.length,
      };
    }

    if (this.config.transport === 'http-ws-bridge') {
      if (!this.config.bridgeUrl) {
        throw new DAWBridgeError(
          'DAW_BRIDGE_UNREACHABLE',
          `HTTP/WS bridge connector "${this.config.id}" requires bridgeUrl`
        );
      }
      const url = `${this.config.bridgeUrl.replace(/\/$/, '')}/project`;
      const res = await this.fetchBridge(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            format,
            filename: exported.filename,
            mimeType: exported.mimeType,
            dataBase64: exported.buffer.toString('base64'),
          }),
        },
        '/project'
      );
      return {
        transport: 'http-ws-bridge',
        format,
        filename: exported.filename,
        fileSizeBytes: exported.buffer.length,
        status: res.status,
      };
    }

    return {
      transport: this.config.transport,
      format,
      filename: exported.filename,
      fileSizeBytes: exported.buffer.length,
    };
  }

  public async scanWatchFolderForLatestMixdown(): Promise<{
    filePath: string;
    filename: string;
    buffer: Buffer;
  } | null> {
    if (!this.config.watchFolderPath) return null;
    const inDir = path.join(this.config.watchFolderPath, 'in');
    let entries;
    try {
      entries = await readdir(inDir, { withFileTypes: true });
    } catch {
      return null;
    }

    let latest: { filePath: string; filename: string; mtimeMs: number } | null = null;
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.wav')) continue;
      const full = path.join(inDir, entry.name);
      const st = await stat(full);
      if (!latest || st.mtimeMs > latest.mtimeMs) {
        latest = { filePath: full, filename: entry.name, mtimeMs: st.mtimeMs };
      }
    }

    if (!latest) return null;
    const buffer = await readFile(latest.filePath);
    return { filePath: latest.filePath, filename: latest.filename, buffer };
  }
}

export class DAWConnectorRegistry {
  private readonly connectors = new Map<string, DAWConnector>();
  private readonly options: DAWConnectorRegistryOptions;

  constructor(options?: DAWConnectorRegistryOptions) {
    this.options = options ?? {};
  }

  public register(config: DAWConnectorConfig): DAWConnector {
    const connector = new DAWConnector(config, this.options);
    const existing = this.connectors.get(connector.config.id);
    if (existing) {
      void existing.disconnect().catch(() => undefined);
    }
    this.connectors.set(connector.config.id, connector);
    return connector;
  }

  public async unregister(connectorId: string): Promise<boolean> {
    const existing = this.connectors.get(connectorId);
    if (!existing) return false;
    await existing.disconnect();
    return this.connectors.delete(connectorId);
  }

  public get(connectorId: string): DAWConnector | undefined {
    return this.connectors.get(connectorId);
  }

  public list(): DAWConnectorStatus[] {
    return Array.from(this.connectors.values()).map((c) => c.getStatus());
  }

  public async disconnectAll(): Promise<void> {
    await Promise.all(Array.from(this.connectors.values()).map((c) => c.disconnect()));
  }

  /**
   * Executes both canonical `DAWSyncCommand` payloads AND `sync_daw_connector` tool shorthand actions.
   */
  public async executeSyncCommand(cmd: UnifiedDAWSyncInput): Promise<DAWSyncExecutionResult> {
    const connector = this.connectors.get(cmd.connectorId);
    if (!connector) {
      throw new Error(`DAW connector not found: ${cmd.connectorId}`);
    }

    // Track param shortcut when caller supplies trackIndex + param + value
    if (
      cmd.action === 'track_param' ||
      (cmd.trackIndex !== undefined && cmd.param !== undefined && cmd.value !== undefined)
    ) {
      if (cmd.trackIndex === undefined || !cmd.param || cmd.value === undefined) {
        throw new Error('track_param requires trackIndex, param, and value');
      }
      const details = await connector.sendTrackParam(cmd.trackIndex, cmd.param, cmd.value);
      return { connectorId: cmd.connectorId, ok: true, details };
    }

    switch (cmd.action) {
      case 'connect': {
        const details = await connector.connect();
        return { connectorId: cmd.connectorId, ok: true, details };
      }
      case 'disconnect': {
        await connector.disconnect();
        return { connectorId: cmd.connectorId, ok: true, details: { disconnected: true } };
      }
      case 'transport': {
        if (!cmd.transportCmd) {
          throw new Error('transport action requires transportCmd');
        }
        const details = await connector.sendTransport(cmd.transportCmd, cmd.timeSec, cmd.bpm);
        return { connectorId: cmd.connectorId, ok: true, details };
      }
      case 'play':
      case 'stop':
      case 'pause':
      case 'seek': {
        const details = await connector.sendTransport(cmd.action, cmd.timeSec, cmd.bpm);
        return { connectorId: cmd.connectorId, ok: true, details };
      }
      case 'push_project':
      case 'push_stems': {
        if (!cmd.timeline) {
          throw new Error(`${cmd.action} requires timeline`);
        }
        const format = cmd.exportFormat ?? 'stems-zip';
        const details = await connector.pushProject(cmd.timeline, format);
        return { connectorId: cmd.connectorId, ok: true, details };
      }
      case 'import_mixdown': {
        if (!cmd.timeline) {
          throw new Error('import_mixdown requires timeline');
        }
        let wavBuffer: Buffer;
        let filename: string;
        if (cmd.mixdownPath) {
          if (!connector.config.watchFolderPath) {
            throw new Error(
              `Connector "${connector.config.id}" has no watchFolderPath configured for mixdownPath import`
            );
          }
          if (cmd.mixdownPath.includes('\0')) {
            throw new Error('Invalid mixdownPath: NUL byte is forbidden');
          }
          const resolvedWatchRoot = path.resolve(connector.config.watchFolderPath);
          const watchRootReal = await realpath(resolvedWatchRoot);
          const candidate = path.isAbsolute(cmd.mixdownPath)
            ? path.resolve(cmd.mixdownPath)
            : path.resolve(watchRootReal, cmd.mixdownPath);
          const relLex = path.relative(watchRootReal, candidate);
          if (!relLex || relLex.startsWith('..') || path.isAbsolute(relLex)) {
            throw new Error(
              `mixdownPath "${cmd.mixdownPath}" escapes connector watchFolderPath boundary`
            );
          }
          const targetReal = await realpath(candidate);
          const relReal = path.relative(watchRootReal, targetReal);
          if (!relReal || relReal.startsWith('..') || path.isAbsolute(relReal)) {
            throw new Error(
              `mixdownPath "${cmd.mixdownPath}" resolves via symlink outside connector watchFolderPath boundary`
            );
          }
          const targetStat = await stat(targetReal);
          if (!targetStat.isFile()) {
            throw new Error('mixdownPath must point to a regular WAV file inside connector watchFolderPath');
          }
          wavBuffer = await readFile(targetReal);
          filename = path.basename(targetReal);
        } else {
          const found = await connector.scanWatchFolderForLatestMixdown();
          if (!found) {
            throw new Error('No WAV mixdown found in connector watch folder');
          }
          wavBuffer = found.buffer;
          filename = found.filename;
        }
        const imported = importMixdownToTimeline(cmd.timeline, wavBuffer, {
          filename,
          activateMasterMix: true,
        });
        return {
          connectorId: cmd.connectorId,
          ok: true,
          details: {
            assetId: imported.assetId,
            trackId: imported.trackId,
            clipId: imported.clipId,
            durationSec: imported.wavMetadata.durationSec,
            sampleRate: imported.wavMetadata.sampleRate,
            masterMixActive: imported.masterMixActive,
            timeline: imported.timeline,
          },
        };
      }
      default:
        throw new Error(`Unsupported DAW sync action: ${String(cmd.action)}`);
    }
  }
}
