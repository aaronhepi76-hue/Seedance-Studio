import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  DAWConnectorConfig,
  DAWExportFormat,
  ScreenplayProject,
  TimelineProject,
} from '@seedance/core';
import {
  studioApi,
  StudioApiError,
  type DawConnectorStatus,
  type DawExportResponse,
} from '../api/client';
import {
  ALL_BUS_IDS,
  readStoredMasterCompressor,
  resolveSyncTrackId,
  STEM_BUS_IDS,
  WebAudioMixerEngine,
  writeStoredMasterCompressor,
  type MixerBusId,
  type MixerBusState,
  type MixerClipInput,
  type MixerEngineState,
  type StemBusId,
} from '../audio/web-audio-mixer';
import { WebMidiBridge, type WebMidiBridgeState } from '../audio/webmidi-bridge';

const STEM_TRACK_DEFAULTS: Record<StemBusId, { id: string; name: string }> = {
  dialogue: { id: 'a_dx', name: 'Dialogue' },
  sfx: { id: 'a_sfx', name: 'SFX' },
  ambience: { id: 'a_ambience', name: 'Ambience' },
  music: { id: 'a_mx', name: 'Music' },
};

function formatMmSs(sec: number): string {
  const safe = Number.isFinite(sec) && sec > 0 ? Math.floor(sec) : 0;
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export interface AudioMixerViewProps {
  project: ScreenplayProject;
  onProjectMutated: () => Promise<void> | void;
  onTimelineUpdated?: (projectId: string, timeline: TimelineProject) => void;
}

export const AudioMixerView: React.FC<AudioMixerViewProps> = ({
  project,
  onProjectMutated,
  onTimelineUpdated,
}) => {
  const mixerRef = useRef<WebAudioMixerEngine | null>(null);
  if (!mixerRef.current) {
    mixerRef.current = new WebAudioMixerEngine();
  }
  const midiRef = useRef<WebMidiBridge | null>(null);
  if (!midiRef.current) {
    midiRef.current = new WebMidiBridge();
  }

  const [mixerState, setMixerState] = useState<MixerEngineState>(() =>
    mixerRef.current!.getState()
  );
  const [midiState, setMidiState] = useState<WebMidiBridgeState>(() =>
    midiRef.current!.getState()
  );
  const [connectors, setConnectors] = useState<DawConnectorStatus[]>([]);
  const [companionScripts, setCompanionScripts] = useState<{
    reaperLuaUrl: string;
    watchFolderMjsUrl: string;
    watchFolderShUrl: string;
  } | null>(null);
  const [exportsList, setExportsList] = useState<DawExportResponse[]>([]);
  const [bouncedWavUrl, setBouncedWavUrl] = useState<string | null>(null);
  const [bouncedWavBlob, setBouncedWavBlob] = useState<Blob | null>(null);
  const [bpm, setBpm] = useState(120);

  // New connector form
  const [connName, setConnName] = useState('REAPER OSC Local');
  const [connPreset, setConnPreset] = useState<DAWConnectorConfig['dawPreset']>('reaper');
  const [connTransport, setConnTransport] = useState<DAWConnectorConfig['transport']>('osc');
  const [connHost, setConnHost] = useState('127.0.0.1');
  const [connSendPort, setConnSendPort] = useState(8000);
  const [connListenPort, setConnListenPort] = useState(9000);
  const [connBridgeUrl, setConnBridgeUrl] = useState('http://127.0.0.1:47890');
  const [connWatchFolderPath, setConnWatchFolderPath] = useState('');

  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const debounceTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const isMountedRef = useRef(true);
  const activeProjectIdRef = useRef(project.id);
  const prevHydratedProjectIdRef = useRef<string | null>(null);
  const latestTimelineRef = useRef<TimelineProject | undefined>(project.timeline);
  const lastSelfTimelineRef = useRef<TimelineProject | null>(null);
  const onTimelineUpdatedRef = useRef(onTimelineUpdated);
  onTimelineUpdatedRef.current = onTimelineUpdated;

  const dirtyBusesRef = useRef<Set<MixerBusId>>(new Set());
  const pendingTrackCreationsRef = useRef<Partial<Record<string, Promise<string>>>>({});
  const bouncedWavUrlRef = useRef<string | null>(null);

  const ensureStemTrackId = async (
    projectId: string,
    busId: StemBusId,
    timelineSnapshot?: TimelineProject
  ): Promise<string> => {
    const currentTimeline =
      activeProjectIdRef.current === projectId
        ? latestTimelineRef.current ?? timelineSnapshot
        : timelineSnapshot;

    const existingTrack = currentTimeline?.tracks.find((t) => t.kind === busId);
    if (existingTrack) return existingTrack.id;

    const existingBus = currentTimeline?.mixBuses?.find((b) => b.kind === busId);
    if (existingBus) return existingBus.busId;

    const dedupeKey = `${projectId}:${busId}`;
    const inflight = pendingTrackCreationsRef.current[dedupeKey];
    if (inflight) return inflight;

    const defaults = STEM_TRACK_DEFAULTS[busId];
    const createPromise = (async () => {
      try {
        const res = await studioApi.editTimeline(projectId, {
          operation: 'add_track',
          trackId: defaults.id,
          payload: {
            id: defaults.id,
            name: defaults.name,
            kind: busId,
          },
        });
        if (
          activeProjectIdRef.current === projectId &&
          (!latestTimelineRef.current || res.timeline.revision >= latestTimelineRef.current.revision)
        ) {
          latestTimelineRef.current = res.timeline;
        }
        return res.timeline.tracks.find((t) => t.kind === busId)?.id ?? defaults.id;
      } catch (err) {
        if (
          err instanceof StudioApiError &&
          (err.code === 'DUPLICATE_TRACK_ID' ||
            err.message.includes('DUPLICATE_TRACK_ID') ||
            err.message.includes('already exists'))
        ) {
          const fresh = await studioApi.getTimeline(projectId);
          if (
            activeProjectIdRef.current === projectId &&
            (!latestTimelineRef.current ||
              fresh.timeline.revision >= latestTimelineRef.current.revision)
          ) {
            latestTimelineRef.current = fresh.timeline;
          }
          return fresh.timeline.tracks.find((t) => t.kind === busId)?.id ?? defaults.id;
        }
        throw err;
      } finally {
        delete pendingTrackCreationsRef.current[dedupeKey];
      }
    })();

    pendingTrackCreationsRef.current[dedupeKey] = createPromise;
    return createPromise;
  };

  const flushBusSnapshot = async (
    targetProjectId: string,
    busId: MixerBusId,
    busSnapshot: MixerBusState,
    timelineSnapshot?: TimelineProject
  ): Promise<void> => {
    try {
      const trackId =
        busId === 'master'
          ? resolveSyncTrackId(
              'master',
              activeProjectIdRef.current === targetProjectId
                ? latestTimelineRef.current ?? timelineSnapshot
                : timelineSnapshot
            )
          : await ensureStemTrackId(targetProjectId, busId, timelineSnapshot);

      const res = await studioApi.updateDawMix(targetProjectId, {
        trackId,
        volumeDb: busSnapshot.volumeDb,
        pan: busSnapshot.pan,
        muted: busSnapshot.muted,
        ...(busId !== 'master' ? { solo: busSnapshot.solo } : {}),
        eq: {
          lowDb: busSnapshot.eq.lowDb,
          midDb: busSnapshot.eq.midDb,
          highDb: busSnapshot.eq.highDb,
        },
      });

      if (
        activeProjectIdRef.current === targetProjectId &&
        (!latestTimelineRef.current || res.timeline.revision >= latestTimelineRef.current.revision)
      ) {
        latestTimelineRef.current = res.timeline;
        lastSelfTimelineRef.current = res.timeline;
      }
      onTimelineUpdatedRef.current?.(targetProjectId, res.timeline);
    } catch (err) {
      if (
        activeProjectIdRef.current === targetProjectId &&
        latestTimelineRef.current &&
        latestTimelineRef.current !== lastSelfTimelineRef.current
      ) {
        lastSelfTimelineRef.current = latestTimelineRef.current;
        onTimelineUpdatedRef.current?.(targetProjectId, latestTimelineRef.current);
      }
      if (isMountedRef.current && activeProjectIdRef.current === targetProjectId) {
        setError(
          err instanceof Error
            ? `Failed to sync ${busSnapshot.label} bus: ${err.message}`
            : `Failed to sync ${busSnapshot.label} bus`
        );
      }
    }
  };

  const flushAllPendingBuses = (targetProjectId: string): Promise<void> => {
    for (const timer of Object.values(debounceTimers.current)) {
      clearTimeout(timer);
    }
    debounceTimers.current = {};

    const pendingBusIds = Array.from(dirtyBusesRef.current);
    dirtyBusesRef.current.clear();
    if (pendingBusIds.length === 0 || !mixerRef.current) {
      return Promise.resolve();
    }

    const state = mixerRef.current.getState();
    const timelineSnap = latestTimelineRef.current;
    return Promise.allSettled(
      pendingBusIds.map((busId) =>
        flushBusSnapshot(targetProjectId, busId, state.buses[busId], timelineSnap)
      )
    ).then(() => undefined);
  };

  const persistBusToServer = (busId: MixerBusId, immediate = false) => {
    const existing = debounceTimers.current[busId];
    if (existing) {
      clearTimeout(existing);
      delete debounceTimers.current[busId];
    }
    dirtyBusesRef.current.add(busId);

    const run = () => {
      delete debounceTimers.current[busId];
      dirtyBusesRef.current.delete(busId);
      if (!mixerRef.current) return;
      const latestBus = mixerRef.current.getState().buses[busId];
      void flushBusSnapshot(project.id, busId, latestBus, latestTimelineRef.current);
    };

    if (immediate) {
      run();
      return;
    }
    debounceTimers.current[busId] = setTimeout(run, 160);
  };

  // 1. Subscribe + Unmount cleanup (flush pending dirty buses BEFORE dispose, revoke blob URL)
  useEffect(() => {
    isMountedRef.current = true;
    const unsubMixer = mixerRef.current!.subscribe(setMixerState);
    const unsubMidi = midiRef.current!.subscribe(setMidiState);
    return () => {
      isMountedRef.current = false;
      void flushAllPendingBuses(activeProjectIdRef.current);
      if (bouncedWavUrlRef.current) {
        URL.revokeObjectURL(bouncedWavUrlRef.current);
        bouncedWavUrlRef.current = null;
      }
      unsubMixer();
      unsubMidi();
      mixerRef.current?.dispose();
      midiRef.current?.dispose();
    };
  }, []);

  // 2. Flush pending dirty buses when switching away from a project
  useEffect(() => {
    const currentId = project.id;
    activeProjectIdRef.current = currentId;
    return () => {
      void flushAllPendingBuses(currentId);
    };
  }, [project.id]);

  // 3. Hydrate from timeline on mount, project switch, or EXTERNAL timeline updates
  useEffect(() => {
    const projectChanged = prevHydratedProjectIdRef.current !== project.id;
    if (!projectChanged && project.timeline && project.timeline === lastSelfTimelineRef.current) {
      return;
    }

    prevHydratedProjectIdRef.current = project.id;
    if (projectChanged) {
      lastSelfTimelineRef.current = null;
      latestTimelineRef.current = project.timeline;
    } else if (
      project.timeline &&
      (!latestTimelineRef.current || project.timeline.revision >= latestTimelineRef.current.revision)
    ) {
      latestTimelineRef.current = project.timeline;
    }

    const storedComp = readStoredMasterCompressor(project.id);
    mixerRef.current?.hydrateFromTimeline(project.timeline, {
      compressorEnabledOverride: storedComp,
      preserveCompressor: !projectChanged,
    });
  }, [project.id, project.timeline]);

  useEffect(() => {
    studioApi
      .listDawConnectors(project.id)
      .then((res) => {
        setConnectors(res.connectors);
        setCompanionScripts(res.companionScripts);
      })
      .catch(() => undefined);
  }, [project.id]);

  const timelineClips = useMemo<MixerClipInput[]>(() => {
    const tracks = project.timeline?.tracks ?? [];
    const assetById = new Map(project.assets.map((a) => [a.assetId, a]));
    const inputs: MixerClipInput[] = [];
    for (const track of tracks) {
      if (!STEM_BUS_IDS.includes(track.kind as StemBusId)) continue;
      for (const clip of track.clips) {
        const asset = clip.assetId ? assetById.get(clip.assetId) : undefined;
        inputs.push({
          clipId: clip.id,
          busId: track.kind as StemBusId,
          assetId: clip.assetId,
          audioUrl: asset?.url,
          startSec: clip.startSec,
          durationSec: clip.durationSec,
          sourceInSec: clip.sourceInSec,
          speed: clip.speed,
          volumeDb: clip.volumeDb,
          fadeInSec: clip.fadeInSec,
          fadeOutSec: clip.fadeOutSec,
        });
      }
    }
    return inputs;
  }, [project.timeline, project.assets]);

  const hasMasterMixTrack = useMemo(() => {
    const masterTrack = project.timeline?.tracks.find((t) => t.kind === 'master_mix');
    return Boolean(masterTrack && masterTrack.clips.length > 0);
  }, [project.timeline]);

  const handleBounceBrowserWav = async (alsoUploadToServer: boolean) => {
    setBusy(alsoUploadToServer ? 'upload-wav' : 'bounce-wav');
    setError(null);
    setNotice(null);
    try {
      const result = await mixerRef.current!.renderMixdownWav(timelineClips);
      if (bouncedWavUrlRef.current) {
        URL.revokeObjectURL(bouncedWavUrlRef.current);
      }
      const objUrl = URL.createObjectURL(result.blob);
      bouncedWavUrlRef.current = objUrl;
      setBouncedWavUrl(objUrl);
      setBouncedWavBlob(result.blob);

      if (alsoUploadToServer) {
        await flushAllPendingBuses(project.id);
        const imported = await studioApi.importDawMixdown(
          project.id,
          result.blob,
          'studio_browser_mixdown.wav',
          true
        );
        latestTimelineRef.current = imported.timeline;
        onTimelineUpdated?.(project.id, imported.timeline);
        mixerRef.current!.setUseDawMixdown(imported.masterMixActive, imported.asset.assetId);
        await onProjectMutated();
        setNotice(
          `Rendered 48kHz stereo WAV (${result.engine}) & imported to Master Mix track (${imported.asset.filename}).`
        );
      } else {
        setNotice(
          `Rendered 48kHz stereo 16-bit WAV mixdown (${(result.bytes.byteLength / 1024).toFixed(1)} KB, ${result.durationSec.toFixed(1)}s via ${result.engine}).`
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Browser WAV mixdown failed');
    } finally {
      setBusy(null);
    }
  };

  const handleToggleMasterMix = async () => {
    const previous = mixerState.useDawMixdown;
    const next = !previous;
    const currentTimeline = latestTimelineRef.current ?? project.timeline;
    if (!currentTimeline?.tracks.some((t) => t.kind === 'master_mix' && t.clips.length > 0)) {
      setError('Import or bounce a Master Mix WAV first to enable A/B comparison.');
      return;
    }

    setBusy('toggle-ab');
    setError(null);
    mixerRef.current!.setUseDawMixdown(next);
    try {
      await flushAllPendingBuses(project.id);
      const refreshedTimeline = latestTimelineRef.current ?? project.timeline;
      const res = await studioApi.updateDawMix(project.id, {
        trackId: resolveSyncTrackId('master', refreshedTimeline),
        enableMasterMix: next,
        useDawMixdown: next,
      });
      latestTimelineRef.current = res.timeline;
      onTimelineUpdated?.(project.id, res.timeline);
      await onProjectMutated();
      setNotice(
        next
          ? 'A/B Master: Monitoring imported DAW Master Mixdown.'
          : 'A/B Master: Monitoring live individual stems.'
      );
    } catch (err) {
      mixerRef.current!.setUseDawMixdown(previous);
      setError(err instanceof Error ? err.message : 'Failed to toggle Master Mix A/B');
    } finally {
      setBusy(null);
    }
  };

  const handleExportDaw = async (format: DAWExportFormat) => {
    setBusy(`export-${format}`);
    setError(null);
    setNotice(null);
    try {
      const res = await studioApi.exportDaw(project.id, {
        format,
        includeSpottingSheet: true,
        bpm,
      });
      setExportsList((prev) => [res, ...prev.slice(0, 5)]);
      setNotice(
        `Exported ${res.filename} (${(res.fileSizeBytes / 1024).toFixed(1)} KB). Click Download below.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : `DAW export (${format}) failed`);
    } finally {
      setBusy(null);
    }
  };

  const handleRegisterConnector = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy('add-connector');
    setError(null);
    try {
      const safeSendPort = Math.max(1, Math.min(65535, Math.round(Number(connSendPort) || 8000)));
      const safeListenPort = Math.max(
        1,
        Math.min(65535, Math.round(Number(connListenPort) || 9000))
      );
      const res = await studioApi.registerDawConnector(project.id, {
        name: connName.trim() || 'External DAW',
        dawPreset: connPreset,
        transport: connTransport,
        ...(connTransport === 'osc'
          ? {
              host: connHost.trim() || '127.0.0.1',
              sendPort: safeSendPort,
              listenPort: safeListenPort,
            }
          : {}),
        ...(connTransport === 'http-ws-bridge' && connBridgeUrl.trim()
          ? { bridgeUrl: connBridgeUrl.trim() }
          : {}),
        ...(connTransport === 'watch-folder' && connWatchFolderPath.trim()
          ? { watchFolderPath: connWatchFolderPath.trim() }
          : {}),
        enabled: true,
      });
      setConnectors((prev) => [...prev.filter((c) => c.id !== res.connector.id), res.connector]);
      setNotice(`Registered DAW connector "${res.connector.name}".`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to register DAW connector');
    } finally {
      setBusy(null);
    }
  };

  const handleSyncConnector = async (
    connectorId: string,
    action: 'connect' | 'play' | 'stop' | 'push_stems'
  ) => {
    setBusy(`sync-${connectorId}`);
    setError(null);
    try {
      const res = await studioApi.syncDawConnector(project.id, {
        connectorId,
        action,
        bpm,
      });
      setNotice(`DAW sync "${action}" -> ${res.ok ? 'OK' : 'Reported warning'}.`);
      const refreshed = await studioApi.listDawConnectors(project.id);
      setConnectors(refreshed.connectors);
    } catch (err) {
      setError(err instanceof Error ? err.message : `DAW sync "${action}" failed`);
    } finally {
      setBusy(null);
    }
  };

  const handleUploadMixdownFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setBusy('import-mixdown');
    setError(null);
    try {
      await flushAllPendingBuses(project.id);
      const res = await studioApi.importDawMixdown(project.id, file, file.name, true);
      latestTimelineRef.current = res.timeline;
      onTimelineUpdated?.(project.id, res.timeline);
      mixerRef.current!.setUseDawMixdown(res.masterMixActive, res.asset.assetId);
      await onProjectMutated();
      setNotice(
        `Imported DAW mixdown "${res.asset.filename}" (${res.wavMetadata.sampleRate ?? 48000}Hz). Master Mix active.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'WAV mixdown import failed');
    } finally {
      e.target.value = '';
      setBusy(null);
    }
  };

  return (
    <section className="stack-md" aria-label="Audio and DAW Mixer workspace">
      <div className="section-header">
        <div>
          <h2>Audio Mixer &amp; Pluggable DAW Hub</h2>
          <div className="muted" style={{ fontSize: 12 }}>
            5-bus browser Web Audio console with OfflineAudioContext 48kHz WAV mixdown, pluggable
            external DAW interchange (.dawproject, WAV stems, REAPER .rpp, MIDI), live OSC sync,
            and WebMIDI MTC/MMC transport.
          </div>
        </div>
        <div className="pill-row">
          <span className="badge badge-cyan">Web Audio: {mixerState.audioStatus}</span>
          <span
            className={`badge ${
              midiState.status === 'connected'
                ? 'badge-emerald'
                : midiState.status === 'supported'
                  ? 'badge-amber'
                  : 'badge-violet'
            }`}
            data-testid="webmidi-status-badge"
          >
            WebMIDI: {midiState.status}
          </span>
        </div>
      </div>

      {notice && <div className="alert alert-success">{notice}</div>}
      {error && (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      )}

      {/* In-Studio 5-Bus Web Audio Console */}
      <div className="card stack-sm">
        <div className="section-header" style={{ marginBottom: 4 }}>
          <h3>In-Studio 5-Bus Web Audio Console</h3>
          <div className="toolbar">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => {
                if (mixerState.isPlaying) {
                  mixerRef.current!.stop();
                } else {
                  void mixerRef.current!.play(timelineClips, 0);
                }
              }}
            >
              {mixerState.isPlaying ? 'Stop Preview' : 'Play Mix Preview'}
            </button>
            <button
              type="button"
              className="btn btn-cyan btn-sm"
              disabled={busy !== null}
              onClick={() => void handleBounceBrowserWav(false)}
            >
              {busy === 'bounce-wav' ? 'Rendering…' : 'Export Browser WAV Mixdown'}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={busy !== null}
              onClick={() => void handleBounceBrowserWav(true)}
            >
              {busy === 'upload-wav' ? 'Importing…' : 'Bounce & Import to Timeline'}
            </button>
            <button
              type="button"
              className={`btn btn-sm ${mixerState.useDawMixdown ? 'btn-active' : ''}`}
              disabled={busy !== null || !hasMasterMixTrack}
              title={
                hasMasterMixTrack
                  ? 'Toggle A/B monitoring between imported DAW Master Mixdown and live stems'
                  : 'Import or bounce a Master Mix WAV first to enable A/B comparison'
              }
              onClick={() => void handleToggleMasterMix()}
            >
              A/B: {mixerState.useDawMixdown ? 'Master Mix' : 'Live Stems'}
            </button>
          </div>
        </div>

        <div className="mixer-scroll" role="region" aria-label="5-Bus Audio Mixer Channels">
          {ALL_BUS_IDS.map((busId) => {
            const bus = mixerState.buses[busId];
            const isMaster = busId === 'master';
            return (
              <div
                key={busId}
                className={`mixer-strip ${isMaster ? 'mixer-strip-master' : ''}`}
                data-bus-id={busId}
              >
                <div className="toolbar" style={{ justifyContent: 'space-between' }}>
                  <strong>{bus.label}</strong>
                  <span className="mono muted" style={{ fontSize: 11 }}>
                    {bus.volumeDb <= -60 ? '-∞' : `${bus.volumeDb.toFixed(1)} dB`}
                  </span>
                </div>

                {/* Live VU Meter */}
                <div
                  className="vu-meter-track"
                  role="meter"
                  aria-label={`${bus.label} VU meter`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(bus.vuLevel * 100)}
                >
                  <div
                    className="vu-meter-fill"
                    style={{ width: `${Math.round(bus.vuLevel * 100)}%` }}
                  />
                </div>

                {/* Fader */}
                <label className="field">
                  <span className="field-label">Fader (-60 to +12 dB)</span>
                  <input
                    type="range"
                    aria-label={`${bus.label} volume`}
                    min={-60}
                    max={12}
                    step={0.5}
                    value={bus.volumeDb}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      mixerRef.current!.setBusVolume(busId, val);
                      persistBusToServer(busId);
                    }}
                  />
                </label>

                {/* Pan */}
                <label className="field">
                  <span className="field-label">
                    Pan ({bus.pan === 0 ? 'C' : bus.pan < 0 ? `L${Math.round(-bus.pan * 100)}` : `R${Math.round(bus.pan * 100)}`})
                  </span>
                  <input
                    type="range"
                    aria-label={`${bus.label} pan`}
                    min={-1}
                    max={1}
                    step={0.05}
                    value={bus.pan}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      mixerRef.current!.setBusPan(busId, val);
                      persistBusToServer(busId);
                    }}
                  />
                </label>

                {/* Mute & Solo */}
                <div className="toolbar">
                  <button
                    type="button"
                    className={`btn btn-sm ${bus.muted ? 'btn-danger' : ''}`}
                    aria-pressed={bus.muted}
                    aria-label={`Mute ${bus.label}`}
                    onClick={() => {
                      const next = !bus.muted;
                      mixerRef.current!.setBusMute(busId, next);
                      persistBusToServer(busId, true);
                    }}
                  >
                    M
                  </button>
                  {!isMaster && (
                    <button
                      type="button"
                      className={`btn btn-sm ${bus.solo ? 'btn-active' : ''}`}
                      aria-pressed={bus.solo}
                      aria-label={`Solo ${bus.label}`}
                      onClick={() => {
                        const next = !bus.solo;
                        mixerRef.current!.setBusSolo(busId, next);
                        persistBusToServer(busId, true);
                      }}
                    >
                      S
                    </button>
                  )}
                  {isMaster && (
                    <button
                      type="button"
                      className={`btn btn-sm ${bus.compressorEnabled ? 'btn-active' : ''}`}
                      aria-pressed={bus.compressorEnabled}
                      onClick={() => {
                        const next = !bus.compressorEnabled;
                        mixerRef.current!.setCompressorEnabled(next);
                        writeStoredMasterCompressor(project.id, next);
                      }}
                    >
                      Comp
                    </button>
                  )}
                </div>

                {/* 3-Band EQ */}
                <div className="stack-sm" style={{ fontSize: 11 }}>
                  <label className="field">
                    <span className="muted">EQ Low ({bus.eq.lowDb}dB)</span>
                    <input
                      type="range"
                      aria-label={`${bus.label} EQ Low`}
                      min={-12}
                      max={12}
                      step={1}
                      value={bus.eq.lowDb}
                      onChange={(e) => {
                        const lowDb = Number(e.target.value);
                        mixerRef.current!.setBusEq(busId, { lowDb });
                        persistBusToServer(busId);
                      }}
                    />
                  </label>
                  <label className="field">
                    <span className="muted">EQ Mid ({bus.eq.midDb}dB)</span>
                    <input
                      type="range"
                      aria-label={`${bus.label} EQ Mid`}
                      min={-12}
                      max={12}
                      step={1}
                      value={bus.eq.midDb}
                      onChange={(e) => {
                        const midDb = Number(e.target.value);
                        mixerRef.current!.setBusEq(busId, { midDb });
                        persistBusToServer(busId);
                      }}
                    />
                  </label>
                  <label className="field">
                    <span className="muted">EQ High ({bus.eq.highDb}dB)</span>
                    <input
                      type="range"
                      aria-label={`${bus.label} EQ High`}
                      min={-12}
                      max={12}
                      step={1}
                      value={bus.eq.highDb}
                      onChange={(e) => {
                        const highDb = Number(e.target.value);
                        mixerRef.current!.setBusEq(busId, { highDb });
                        persistBusToServer(busId);
                      }}
                    />
                  </label>
                </div>
              </div>
            );
          })}
        </div>

        {bouncedWavUrl && (
          <div className="card-subtle stack-sm">
            <div className="toolbar" style={{ justifyContent: 'space-between' }}>
              <strong>Browser 48kHz Stereo WAV Mixdown Ready</strong>
              <a
                href={bouncedWavUrl}
                download="seedance_browser_mixdown.wav"
                className="btn btn-sm btn-cyan"
              >
                Download WAV ({bouncedWavBlob ? `${(bouncedWavBlob.size / 1024).toFixed(1)} KB` : 'WAV'})
              </a>
            </div>
            <audio controls src={bouncedWavUrl} />
          </div>
        )}
      </div>

      {/* Pluggable External DAW Hub & WebMIDI */}
      <div className="split-grid">
        {/* DAW Interchange & Round-Trip Import */}
        <div className="card stack-sm">
          <h3>Pluggable External DAW Interchange</h3>
          <div className="toolbar">
            <label className="field" style={{ width: 96 }}>
              <span className="field-label">BPM</span>
              <input
                type="number"
                min={40}
                max={240}
                value={bpm}
                onChange={(e) => setBpm(Number(e.target.value))}
              />
            </label>
            <div className="btn-group" style={{ alignSelf: 'flex-end' }}>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busy !== null}
                onClick={() => void handleExportDaw('dawproject')}
              >
                .dawproject
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy !== null}
                onClick={() => void handleExportDaw('stems-zip')}
              >
                WAV Stems ZIP
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy !== null}
                onClick={() => void handleExportDaw('rpp')}
              >
                REAPER .rpp
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy !== null}
                onClick={() => void handleExportDaw('midi')}
              >
                MIDI .mid
              </button>
            </div>
          </div>

          {exportsList.length > 0 && (
            <div className="stack-sm">
              {exportsList.map((ex) => (
                <div
                  key={ex.exportId}
                  className="card-subtle toolbar"
                  style={{ justifyContent: 'space-between' }}
                >
                  <span className="mono truncate" style={{ fontSize: 12 }}>
                    {ex.filename} ({(ex.fileSizeBytes / 1024).toFixed(1)} KB)
                  </span>
                  <a href={ex.downloadUrl} download={ex.filename} className="btn btn-sm btn-cyan">
                    Download
                  </a>
                </div>
              ))}
            </div>
          )}

          <div className="card-subtle stack-sm">
            <strong>Round-Trip Mixdown WAV Importer</strong>
            <div className="muted" style={{ fontSize: 12 }}>
              Bounce your final mix from REAPER, Ableton, Logic, or Pro Tools as 48kHz WAV and
              import it back onto the timeline Master Mix track.
            </div>
            <input
              type="file"
              accept=".wav,audio/wav"
              aria-label="Import DAW mixdown WAV"
              onChange={(e) => void handleUploadMixdownFile(e)}
            />
          </div>

          {companionScripts && (
            <div className="card-subtle stack-sm">
              <strong>DAW Companion Helper Scripts</strong>
              <div className="toolbar">
                <a
                  href={companionScripts.reaperLuaUrl}
                  download="seedance_reaper_sync.lua"
                  className="btn btn-sm"
                >
                  REAPER ReaScript (.lua)
                </a>
                <a
                  href={companionScripts.watchFolderMjsUrl}
                  download="seedance_watch_folder.mjs"
                  className="btn btn-sm"
                >
                  Watch-Folder CLI (.mjs)
                </a>
                <a
                  href={companionScripts.watchFolderShUrl}
                  download="seedance_watch_folder.sh"
                  className="btn btn-sm"
                >
                  Shell Script (.sh)
                </a>
              </div>
            </div>
          )}
        </div>

        {/* Live OSC / Companion Connector & WebMIDI MTC/MMC */}
        <div className="stack-md">
          <div className="card stack-sm">
            <h3>Live DAW Connectors (OSC / Bridge / Watch-Folder)</h3>
            <form className="stack-sm" onSubmit={handleRegisterConnector}>
              <div className="form-grid">
                <label className="field">
                  <span className="field-label">Connector Name</span>
                  <input
                    type="text"
                    value={connName}
                    onChange={(e) => setConnName(e.target.value)}
                  />
                </label>
                <label className="field">
                  <span className="field-label">DAW Preset</span>
                  <select
                    value={connPreset}
                    onChange={(e) => {
                      const preset = e.target.value as DAWConnectorConfig['dawPreset'];
                      setConnPreset(preset);
                      if (preset === 'ableton') {
                        setConnSendPort(11000);
                        setConnListenPort(11001);
                      } else if (preset === 'reaper') {
                        setConnSendPort(8000);
                        setConnListenPort(9000);
                      }
                    }}
                  >
                    <option value="reaper">REAPER (OSC)</option>
                    <option value="ableton">Ableton Live (AbletonOSC)</option>
                    <option value="logic">Logic Pro</option>
                    <option value="protools">Pro Tools</option>
                    <option value="flstudio">FL Studio</option>
                    <option value="ardour">Ardour</option>
                    <option value="bitwig">Bitwig Studio</option>
                    <option value="cubase">Cubase</option>
                    <option value="custom">Custom OSC</option>
                  </select>
                </label>
                <label className="field">
                  <span className="field-label">Transport</span>
                  <select
                    value={connTransport}
                    onChange={(e) =>
                      setConnTransport(e.target.value as DAWConnectorConfig['transport'])
                    }
                  >
                    <option value="osc">UDP OSC</option>
                    <option value="http-ws-bridge">Companion Bridge</option>
                    <option value="watch-folder">Watch-Folder</option>
                  </select>
                </label>
                {connTransport === 'osc' && (
                  <>
                    <label className="field">
                      <span className="field-label">Host</span>
                      <input
                        type="text"
                        value={connHost}
                        onChange={(e) => setConnHost(e.target.value)}
                      />
                    </label>
                    <label className="field">
                      <span className="field-label">Send Port</span>
                      <input
                        type="number"
                        min={1}
                        max={65535}
                        value={connSendPort}
                        onChange={(e) => setConnSendPort(Number(e.target.value))}
                      />
                    </label>
                  </>
                )}
                {connTransport === 'http-ws-bridge' && (
                  <label className="field">
                    <span className="field-label">Bridge URL</span>
                    <input
                      type="url"
                      placeholder="http://127.0.0.1:47890"
                      value={connBridgeUrl}
                      onChange={(e) => setConnBridgeUrl(e.target.value)}
                    />
                  </label>
                )}
                {connTransport === 'watch-folder' && (
                  <label className="field">
                    <span className="field-label">Watch Folder Path</span>
                    <input
                      type="text"
                      placeholder="/path/to/daw/watch-folder"
                      value={connWatchFolderPath}
                      onChange={(e) => setConnWatchFolderPath(e.target.value)}
                    />
                  </label>
                )}
              </div>
              <div className="toolbar">
                <button type="submit" className="btn btn-sm btn-cyan" disabled={busy !== null}>
                  Add DAW Connector
                </button>
              </div>
            </form>

            {connectors.length > 0 && (
              <div className="stack-sm">
                {connectors.map((c) => (
                  <div key={c.id} className="card-subtle stack-sm">
                    <div className="toolbar" style={{ justifyContent: 'space-between' }}>
                      <strong>
                        {c.name} ({c.dawPreset} · {c.transport})
                      </strong>
                      <span
                        className={`badge ${c.connected ? 'badge-emerald' : 'badge-amber'}`}
                      >
                        {c.connected ? 'Connected' : 'Ready'}
                      </span>
                    </div>
                    <div className="toolbar">
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void handleSyncConnector(c.id, 'connect')}
                      >
                        Test / Connect
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void handleSyncConnector(c.id, 'play')}
                      >
                        Play
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void handleSyncConnector(c.id, 'stop')}
                      >
                        Stop
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void handleSyncConnector(c.id, 'push_stems')}
                      >
                        Push Stems
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* WebMIDI MTC/MMC Transport Sync */}
          <div className="card stack-sm" aria-label="WebMIDI MTC and MMC Transport">
            <div className="toolbar" style={{ justifyContent: 'space-between' }}>
              <h3>WebMIDI MTC / MMC Transport</h3>
              <span
                className={`badge ${
                  midiState.status === 'connected'
                    ? 'badge-emerald'
                    : midiState.status === 'supported'
                      ? 'badge-cyan'
                      : 'badge-amber'
                }`}
              >
                {midiState.status}
              </span>
            </div>
            <div className="muted" style={{ fontSize: 12 }}>
              {midiState.guidance}
            </div>

            <div className="toolbar">
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => void midiRef.current!.connect()}
              >
                Connect WebMIDI
              </button>

              <select
                aria-label="MIDI Output Port"
                value={midiState.selectedOutputId ?? ''}
                disabled={midiState.outputs.length === 0}
                onChange={(e) => midiRef.current!.selectOutput(e.target.value || null)}
                style={{ width: 'auto', flex: '1 1 150px' }}
              >
                {midiState.outputs.length === 0 && (
                  <option value="">No MIDI output ports</option>
                )}
                {midiState.outputs.map((out) => (
                  <option key={out.id} value={out.id}>
                    {out.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="toolbar">
              <button
                type="button"
                className="btn btn-sm"
                disabled={midiState.status !== 'connected'}
                onClick={() => midiRef.current!.sendMmcPlay(mixerState.currentTimeSec, 24)}
              >
                MMC Play + 24fps MTC
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={midiState.status !== 'connected'}
                onClick={() => midiRef.current!.sendMmcStop()}
              >
                MMC Stop
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={midiState.status !== 'connected'}
                onClick={() => midiRef.current!.sendMtcLocate(mixerState.currentTimeSec, 24)}
              >
                MTC Locate {formatMmSs(mixerState.currentTimeSec)}
              </button>
            </div>

            {midiState.lastSentSummary && (
              <div className="muted mono" style={{ fontSize: 11 }}>
                {midiState.lastSentSummary}
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
};
