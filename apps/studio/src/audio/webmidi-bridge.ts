export type WebMidiStatus = 'supported' | 'connected' | 'unsupported' | 'denied' | 'error';

export type MtcFps = 24 | 25 | 30;

export interface SmpteComponents {
  hours: number;
  minutes: number;
  seconds: number;
  frames: number;
}

export interface MidiOutputPortInfo {
  id: string;
  name: string;
  manufacturer: string;
  state: string;
}

export interface WebMidiBridgeState {
  status: WebMidiStatus;
  sysexEnabled: boolean;
  isSecureContext: boolean;
  guidance: string;
  outputs: MidiOutputPortInfo[];
  selectedOutputId: string | null;
  lastSentSummary: string | null;
  mtcRunning: boolean;
}

interface MidiOutputLike {
  id: string;
  name?: string | null;
  manufacturer?: string | null;
  state?: string;
  send(data: number[] | Uint8Array, timestamp?: number): void;
}

interface MidiAccessLike {
  outputs: Map<string, MidiOutputLike> | { values(): IterableIterator<MidiOutputLike> };
  onstatechange: ((event: unknown) => void) | null;
}

export interface WebMidiEnv {
  navigator?: {
    requestMIDIAccess?: (options?: { sysex?: boolean }) => Promise<MidiAccessLike>;
  };
  isSecureContext?: boolean;
}

export function mtcRateCode(fps: MtcFps): number {
  switch (fps) {
    case 24:
      return 0x00;
    case 25:
      return 0x01;
    case 30:
      return 0x03;
  }
}

export function secondsToSmpte(timeSec: number, fps: MtcFps = 24): SmpteComponents {
  const safeSec = Number.isFinite(timeSec) && timeSec > 0 ? timeSec : 0;
  const totalFrames = Math.floor(safeSec * fps + 1e-6);
  const frames = totalFrames % fps;
  const totalSeconds = Math.floor(totalFrames / fps);
  const seconds = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const minutes = totalMinutes % 60;
  const hours = Math.floor(totalMinutes / 60) % 24;
  return { hours, minutes, seconds, frames };
}

export function formatSmpte(comp: SmpteComponents): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(comp.hours)}:${p(comp.minutes)}:${p(comp.seconds)}:${p(comp.frames)}`;
}

/** MMC Play: F0 7F 7F 06 02 F7 */
export function buildMmcPlay(deviceId = 0x7f): Uint8Array {
  return new Uint8Array([0xf0, 0x7f, deviceId & 0x7f, 0x06, 0x02, 0xf7]);
}

/** MMC Stop: F0 7F 7F 06 01 F7 */
export function buildMmcStop(deviceId = 0x7f): Uint8Array {
  return new Uint8Array([0xf0, 0x7f, deviceId & 0x7f, 0x06, 0x01, 0xf7]);
}

/**
 * MTC Full Frame SysEx: F0 7F 7F 01 01 hrByte min sec frame F7
 * hrByte = (rateCode << 5) | (hours & 0x1F). For 24fps, rateCode = 0x00.
 */
export function buildMtcFullFrame(
  timeSec: number,
  fps: MtcFps = 24,
  deviceId = 0x7f
): Uint8Array {
  const { hours, minutes, seconds, frames } = secondsToSmpte(timeSec, fps);
  const hrByte = ((mtcRateCode(fps) & 0x03) << 5) | (hours & 0x1f);
  return new Uint8Array([
    0xf0,
    0x7f,
    deviceId & 0x7f,
    0x01,
    0x01,
    hrByte,
    minutes & 0x3f,
    seconds & 0x3f,
    frames & 0x1f,
    0xf7,
  ]);
}

/**
 * Builds 8 MTC Quarter Frame messages [0xF1, (piece << 4) | nibble] for a given SMPTE time.
 */
export function buildMtcQuarterFrames(timeSec: number, fps: MtcFps = 24): Uint8Array[] {
  const { hours, minutes, seconds, frames } = secondsToSmpte(timeSec, fps);
  const rate = mtcRateCode(fps) & 0x03;
  const nibbles = [
    frames & 0x0f,
    (frames >> 4) & 0x01,
    seconds & 0x0f,
    (seconds >> 4) & 0x03,
    minutes & 0x0f,
    (minutes >> 4) & 0x03,
    hours & 0x0f,
    (rate << 1) | ((hours >> 4) & 0x01),
  ];
  return nibbles.map((nibble, piece) => new Uint8Array([0xf1, (piece << 4) | nibble]));
}

export function detectWebMidiSupport(env?: WebMidiEnv): {
  supported: boolean;
  status: WebMidiStatus;
  isSecureContext: boolean;
  guidance: string;
} {
  const nav =
    env?.navigator ??
    (typeof navigator !== 'undefined'
      ? (navigator as unknown as WebMidiEnv['navigator'])
      : undefined);
  const isSecure =
    env?.isSecureContext ??
    (typeof window !== 'undefined' ? window.isSecureContext !== false : true);

  if (!isSecure) {
    return {
      supported: false,
      status: 'unsupported',
      isSecureContext: false,
      guidance:
        'WebMIDI requires HTTPS or localhost. On LAN HTTP, use the server OSC UDP Bridge (REAPER/Ableton) or export .dawproject / WAV Stems.',
    };
  }

  if (!nav || typeof nav.requestMIDIAccess !== 'function') {
    return {
      supported: false,
      status: 'unsupported',
      isSecureContext: true,
      guidance:
        'WebMIDI is not available in this browser (e.g., Safari/iOS). Use the server OSC Bridge, Watch-Folder Companion, or .dawproject export instead.',
    };
  }

  return {
    supported: true,
    status: 'supported',
    isSecureContext: true,
    guidance:
      'WebMIDI available. Click Connect MIDI to grant SysEx access for 24fps MTC/MMC DAW transport sync.',
  };
}

export class WebMidiBridge {
  private env?: WebMidiEnv;
  private access: MidiAccessLike | null = null;
  private outputMap = new Map<string, MidiOutputLike>();
  private state: WebMidiBridgeState;
  private mtcTimer: ReturnType<typeof setInterval> | null = null;
  private listeners = new Set<(state: WebMidiBridgeState) => void>();

  constructor(env?: WebMidiEnv) {
    this.env = env;
    const detection = detectWebMidiSupport(env);
    this.state = {
      status: detection.status,
      sysexEnabled: false,
      isSecureContext: detection.isSecureContext,
      guidance: detection.guidance,
      outputs: [],
      selectedOutputId: null,
      lastSentSummary: null,
      mtcRunning: false,
    };
  }

  subscribe(listener: (state: WebMidiBridgeState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snap = this.getState();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  getState(): WebMidiBridgeState {
    return {
      ...this.state,
      outputs: this.state.outputs.map((o) => ({ ...o })),
    };
  }

  private refreshOutputs(): void {
    const previousSelectedId = this.state.selectedOutputId;
    this.outputMap.clear();
    const list: MidiOutputPortInfo[] = [];
    if (this.access) {
      for (const out of this.access.outputs.values()) {
        this.outputMap.set(out.id, out);
        list.push({
          id: out.id,
          name: out.name || `MIDI Output ${out.id}`,
          manufacturer: out.manufacturer || 'Virtual MIDI',
          state: out.state || 'connected',
        });
      }
    }
    this.state.outputs = list;
    const prevPort = previousSelectedId ? this.outputMap.get(previousSelectedId) : undefined;
    const prevPortLost =
      Boolean(previousSelectedId) && (!prevPort || prevPort.state === 'disconnected');
    if (prevPortLost && this.state.mtcRunning) {
      this.stopQuarterFrameClock();
    }
    if (!this.state.selectedOutputId || prevPortLost) {
      const firstConnected = list.find((o) => o.state !== 'disconnected') ?? list[0];
      this.state.selectedOutputId = firstConnected?.id ?? null;
    }
  }

  async connect(): Promise<WebMidiBridgeState> {
    const detection = detectWebMidiSupport(this.env);
    if (!detection.supported) {
      this.state.status = 'unsupported';
      this.state.isSecureContext = detection.isSecureContext;
      this.state.guidance = detection.guidance;
      this.emit();
      return this.getState();
    }

    const nav =
      this.env?.navigator ??
      (navigator as unknown as NonNullable<WebMidiEnv['navigator']>);

    try {
      const access = await nav.requestMIDIAccess!({ sysex: true });
      this.access = access;
      this.state.sysexEnabled = true;
      this.refreshOutputs();
      access.onstatechange = () => {
        this.refreshOutputs();
        this.emit();
      };
      this.state.status = 'connected';
      this.state.guidance =
        this.state.outputs.length > 0
          ? 'Connected to WebMIDI output with SysEx enabled for MTC/MMC sync.'
          : 'MIDI access granted, but no MIDI output ports found (enable IAC Driver / loopMIDI virtual port or use OSC Bridge).';
      this.emit();
      return this.getState();
    } catch (err) {
      const errName = err instanceof Error ? err.name : '';
      if (errName === 'SecurityError' || errName === 'NotAllowedError') {
        try {
          const fallbackAccess = await nav.requestMIDIAccess!({ sysex: false });
          this.access = fallbackAccess;
          this.state.sysexEnabled = false;
          this.refreshOutputs();
          fallbackAccess.onstatechange = () => {
            this.refreshOutputs();
            this.emit();
          };
          this.state.status = 'connected';
          this.state.guidance =
            'MIDI connected without SysEx permission. MTC Quarter Frame (0xF1) is active; allow SysEx for MMC/MTC Full Frame.';
          this.emit();
          return this.getState();
        } catch {
          this.state.status = 'denied';
          this.state.guidance =
            'WebMIDI permission denied. Allow MIDI in browser settings or use the server OSC UDP Bridge.';
          this.emit();
          return this.getState();
        }
      }

      this.state.status = 'error';
      this.state.guidance = `WebMIDI unavailable: ${err instanceof Error ? err.message : String(err)}`;
      this.emit();
      return this.getState();
    }
  }

  selectOutput(outputId: string | null): void {
    this.state.selectedOutputId = outputId;
    this.emit();
  }

  private sendBytes(bytes: Uint8Array, label: string): boolean {
    const out = this.state.selectedOutputId
      ? this.outputMap.get(this.state.selectedOutputId)
      : undefined;
    if (!out) {
      this.state.lastSentSummary = `${label} skipped (no MIDI output port selected)`;
      this.emit();
      return false;
    }
    try {
      out.send(bytes);
      this.state.lastSentSummary = `Sent ${label} -> ${out.name || out.id}`;
      this.emit();
      return true;
    } catch (err) {
      this.state.lastSentSummary = `${label} blocked: ${err instanceof Error ? err.message : String(err)}`;
      this.emit();
      return false;
    }
  }

  sendMmcPlay(startTimeSec = 0, fps: MtcFps = 24): void {
    if (this.state.sysexEnabled) {
      this.sendBytes(buildMtcFullFrame(startTimeSec, fps), `MTC Full Frame (${formatSmpte(secondsToSmpte(startTimeSec, fps))})`);
      this.sendBytes(buildMmcPlay(), 'MMC Play');
    } else {
      const qf = buildMtcQuarterFrames(startTimeSec, fps);
      this.sendBytes(qf[0]!, 'MTC Quarter Frame');
    }
    this.startQuarterFrameClock(startTimeSec, fps);
  }

  sendMmcStop(): void {
    this.stopQuarterFrameClock();
    if (this.state.sysexEnabled) {
      this.sendBytes(buildMmcStop(), 'MMC Stop');
    } else {
      this.state.lastSentSummary = 'Stopped MTC Quarter Frame clock (SysEx disabled for MMC Stop)';
      this.emit();
    }
  }

  sendMtcLocate(timeSec: number, fps: MtcFps = 24): void {
    const label = `MTC Locate ${formatSmpte(secondsToSmpte(timeSec, fps))}`;
    if (this.state.sysexEnabled) {
      this.sendBytes(buildMtcFullFrame(timeSec, fps), label);
    } else {
      const qf = buildMtcQuarterFrames(timeSec, fps);
      this.sendBytes(qf[0]!, `${label} (Quarter Frame fallback; SysEx disabled)`);
    }
  }

  private startQuarterFrameClock(startTimeSec: number, fps: MtcFps): void {
    this.stopQuarterFrameClock();
    const initialPortId = this.state.selectedOutputId;
    const initialOut = initialPortId ? this.outputMap.get(initialPortId) : undefined;
    if (!initialOut || initialOut.state === 'disconnected') return;

    let currentSec = startTimeSec;
    let pieceIdx = 0;
    let currentMessages = buildMtcQuarterFrames(currentSec, fps);
    this.state.mtcRunning = true;
    this.emit();

    const intervalMs = 1000 / (fps * 4);
    this.mtcTimer = setInterval(() => {
      const activePortId = this.state.selectedOutputId;
      const currentOut = activePortId ? this.outputMap.get(activePortId) : undefined;
      if (!currentOut || currentOut.state === 'disconnected' || activePortId !== initialPortId) {
        this.stopQuarterFrameClock();
        return;
      }
      const msg = currentMessages[pieceIdx]!;
      try {
        currentOut.send(msg);
      } catch {
        this.stopQuarterFrameClock();
        return;
      }
      pieceIdx += 1;
      if (pieceIdx >= 8) {
        pieceIdx = 0;
        currentSec += 2 / fps;
        currentMessages = buildMtcQuarterFrames(currentSec, fps);
      }
    }, intervalMs);
  }

  private stopQuarterFrameClock(): void {
    if (this.mtcTimer !== null) {
      clearInterval(this.mtcTimer);
      this.mtcTimer = null;
    }
    if (this.state.mtcRunning) {
      this.state.mtcRunning = false;
      this.emit();
    }
  }

  dispose(): void {
    this.stopQuarterFrameClock();
    if (this.access) {
      this.access.onstatechange = null;
      this.access = null;
    }
    this.outputMap.clear();
    this.listeners.clear();
  }
}
