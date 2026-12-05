import { describe, expect, it, vi } from 'vitest';
import {
  buildMmcPlay,
  buildMmcStop,
  buildMtcFullFrame,
  buildMtcQuarterFrames,
  detectWebMidiSupport,
  secondsToSmpte,
  WebMidiBridge,
} from './webmidi-bridge';

describe('WebMIDI MTC/MMC Bridge', () => {
  it('detects unsupported, insecure HTTP, and supported environments cleanly', () => {
    const insecure = detectWebMidiSupport({
      isSecureContext: false,
      navigator: { requestMIDIAccess: vi.fn() },
    });
    expect(insecure.supported).toBe(false);
    expect(insecure.status).toBe('unsupported');
    expect(insecure.guidance).toContain('HTTPS');

    const safari = detectWebMidiSupport({
      isSecureContext: true,
      navigator: {},
    });
    expect(safari.supported).toBe(false);
    expect(safari.status).toBe('unsupported');

    const chrome = detectWebMidiSupport({
      isSecureContext: true,
      navigator: { requestMIDIAccess: vi.fn() },
    });
    expect(chrome.supported).toBe(true);
    expect(chrome.status).toBe('supported');
  });

  it('builds exact MMC Play, MMC Stop, 24fps MTC Full Frame, and 8 Quarter Frame messages', () => {
    expect(Array.from(buildMmcPlay())).toEqual([0xf0, 0x7f, 0x7f, 0x06, 0x02, 0xf7]);
    expect(Array.from(buildMmcStop())).toEqual([0xf0, 0x7f, 0x7f, 0x06, 0x01, 0xf7]);

    expect(Array.from(buildMtcFullFrame(0, 24))).toEqual([
      0xf0, 0x7f, 0x7f, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0xf7,
    ]);

    // 01:02:03:12 = 3600 + 120 + 3 + 0.5 = 3723.5s @ 24fps
    expect(secondsToSmpte(3723.5, 24)).toEqual({
      hours: 1,
      minutes: 2,
      seconds: 3,
      frames: 12,
    });
    expect(Array.from(buildMtcFullFrame(3723.5, 24))).toEqual([
      0xf0, 0x7f, 0x7f, 0x01, 0x01, 0x01, 0x02, 0x03, 0x0c, 0xf7,
    ]);

    const qf = buildMtcQuarterFrames(3723.5, 24);
    expect(qf).toHaveLength(8);
    qf.forEach((msg, piece) => {
      expect(msg[0]).toBe(0xf1);
      expect((msg[1]! >> 4) & 0x07).toBe(piece);
    });
    // Reconstruct from nibbles
    const frames = (qf[0]![1]! & 0x0f) | ((qf[1]![1]! & 0x01) << 4);
    const seconds = (qf[2]![1]! & 0x0f) | ((qf[3]![1]! & 0x03) << 4);
    const minutes = (qf[4]![1]! & 0x0f) | ((qf[5]![1]! & 0x03) << 4);
    const hours = (qf[6]![1]! & 0x0f) | ((qf[7]![1]! & 0x01) << 4);
    const rateCode = (qf[7]![1]! >> 1) & 0x03;
    expect({ hours, minutes, seconds, frames, rateCode }).toEqual({
      hours: 1,
      minutes: 2,
      seconds: 3,
      frames: 12,
      rateCode: 0,
    });
  });

  it('connects to mocked MIDIAccess, lists ports, sends MMC/MTC, and handles SysEx denial gracefully', async () => {
    const sent: number[][] = [];
    const mockOutput = {
      id: 'out-1',
      name: 'IAC Driver Bus 1',
      manufacturer: 'Apple',
      state: 'connected',
      send: (bytes: Uint8Array | number[]) => {
        sent.push(Array.from(bytes));
      },
    };
    const bridge = new WebMidiBridge({
      isSecureContext: true,
      navigator: {
        requestMIDIAccess: vi.fn().mockResolvedValue({
          outputs: new Map([['out-1', mockOutput]]),
          onstatechange: null,
        }),
      },
    });

    const connected = await bridge.connect();
    expect(connected.status).toBe('connected');
    expect(connected.sysexEnabled).toBe(true);
    expect(connected.outputs).toHaveLength(1);
    expect(connected.selectedOutputId).toBe('out-1');

    bridge.sendMtcLocate(10, 24);
    bridge.sendMmcPlay(0, 24);
    bridge.sendMmcStop();
    bridge.dispose();

    expect(sent[0]).toEqual(Array.from(buildMtcFullFrame(10, 24)));
    expect(sent[1]).toEqual(Array.from(buildMtcFullFrame(0, 24)));
    expect(sent[2]).toEqual(Array.from(buildMmcPlay()));
    expect(sent[sent.length - 1]).toEqual(Array.from(buildMmcStop()));

    // Denied fallback without throwing
    const secErr = new Error('SysEx denied');
    secErr.name = 'SecurityError';
    const deniedBridge = new WebMidiBridge({
      isSecureContext: true,
      navigator: {
        requestMIDIAccess: vi.fn().mockRejectedValue(secErr),
      },
    });
    const denied = await deniedBridge.connect();
    expect(denied.status).toBe('denied');
    deniedBridge.dispose();
  });

  it('M6-T5 regression [F-B08]: guards SysEx calls when sysexEnabled is false, stops MTC on port disconnect, and detaches onstatechange on dispose()', async () => {
    const sent1: number[][] = [];
    const sent2: number[][] = [];
    const out1 = {
      id: 'out-1',
      name: 'Port 1',
      manufacturer: 'Test',
      state: 'connected',
      send: (bytes: Uint8Array | number[]) => {
        const arr = Array.from(bytes);
        if (arr[0] === 0xf0) {
          throw new Error('SysEx not permitted');
        }
        sent1.push(arr);
      },
    };
    const out2 = {
      id: 'out-2',
      name: 'Port 2',
      manufacturer: 'Test',
      state: 'connected',
      send: (bytes: Uint8Array | number[]) => {
        sent2.push(Array.from(bytes));
      },
    };
    const outputs = new Map([
      ['out-1', out1],
      ['out-2', out2],
    ]);
    const fakeAccess: {
      outputs: Map<string, typeof out1>;
      onstatechange: (() => void) | null;
    } = {
      outputs,
      onstatechange: null,
    };

    const bridge = new WebMidiBridge({
      isSecureContext: true,
      navigator: {
        requestMIDIAccess: vi.fn().mockImplementation(async (opts?: { sysex?: boolean }) => {
          if (opts?.sysex) {
            const err = new Error('SysEx denied');
            err.name = 'SecurityError';
            throw err;
          }
          return fakeAccess;
        }),
      },
    });

    const state = await bridge.connect();
    expect(state.status).toBe('connected');
    expect(state.sysexEnabled).toBe(false);
    expect(typeof fakeAccess.onstatechange).toBe('function');

    // Non-SysEx sendMtcLocate & sendMmcStop must NOT attempt SysEx (0xF0)
    bridge.sendMtcLocate(1.5, 24);
    expect(bridge.getState().lastSentSummary).not.toMatch(/blocked/i);
    expect(sent1.some((m) => m[0] === 0xf0)).toBe(false);

    // Start MTC on out-1, then disconnect/remove out-1 via onstatechange
    bridge.sendMmcPlay(0, 24);
    expect(bridge.getState().mtcRunning).toBe(true);
    outputs.delete('out-1');
    fakeAccess.onstatechange?.();
    expect(bridge.getState().mtcRunning).toBe(false);
    expect(bridge.getState().selectedOutputId).toBe('out-2');

    const countAfterDisconnect = sent1.length;
    await new Promise((r) => setTimeout(r, 40));
    expect(sent1.length).toBe(countAfterDisconnect);

    bridge.sendMmcStop();
    expect(bridge.getState().lastSentSummary).not.toMatch(/blocked/i);

    bridge.dispose();
    expect(fakeAccess.onstatechange).toBeNull();
  });
});

