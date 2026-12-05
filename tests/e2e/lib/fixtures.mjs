import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const FIXTURES_DIR = path.resolve(__dirname, '..', 'fixtures');

/**
 * Load a named fixture file from tests/e2e/fixtures/.
 * @param {string} filename
 * @returns {string}
 */
export function loadFixture(filename) {
  const fullPath = path.join(FIXTURES_DIR, filename);
  return fs.readFileSync(fullPath, 'utf8');
}

export function getFixturePath(filename) {
  return path.join(FIXTURES_DIR, filename);
}

/**
 * All 6 canonical disk fixtures.
 */
export const DISK_FIXTURE_NAMES = Object.freeze([
  'sci-fi-short.fountain',
  'fountain-edge-cases.fountain',
  'production-sample.fdx',
  'commercial-4k.md',
  'custom-workflow-valid.sdworkflow.yaml',
  'custom-workflow-cyclic.sdworkflow.yaml',
]);

/**
 * Reusable Tier 1/2 Fountain fixture matching e2e_explorer_2 FIX-FOUNTAIN-FULL.
 */
export const FIX_FOUNTAIN_FULL = `Title: Neon Rain
Author: Studio QA
Aspect Ratio: 21:9

# ACT ONE

= Synopsis: Mara meets Theo in the rain.

> CHAPTER ONE <

INT. RAIN-SLICK ALLEY - NIGHT #1A#

Neon signs flicker across puddles. Mara clutches a SILVER FLASH DRIVE inside her CRIMSON TRENCHCOAT. Distant thunder cracks overhead before a heavy wooden door slams shut.

[[Director note: slow 85mm push-in]]

MARA (V.O.)
(hushed)
He was supposed to meet me ten minutes ago.

MARA
We leave now.

THEO ^
(urgent)
Give me the flash drive first!

~Rain keeps falling down

/* boneyard ignored scene
INT. DELETED WAREHOUSE - DAY #99#

GHOST
Never should appear.
*/

CUT TO:

INT. SAFEHOUSE - CONTINUOUS #2#

Warm tungsten lamp light illuminates maps pinned to concrete walls.

THEO
Lock the deadbolt.
`;

export const FIX_MARKDOWN_SCRIPT = `# Scene 1

**EXT. ROOFTOP - DUSK**

KAI: We only have ten seconds.

ZARA: Then jump.
`;

export const FIX_WORKFLOW_CUSTOM = {
  apiVersion: 'seedance-studio/v1',
  kind: 'WorkflowPlugin',
  metadata: {
    id: 'com.qa.commercial-30s',
    name: 'QA Commercial 30s Custom Workflow',
    version: '1.0.0',
    author: 'E2E QA',
    description: 'Custom workflow verifying inputs, builtin_tool, branch, and parallel_map.',
    tags: ['commercial', 'custom'],
  },
  permissions: ['project:read', 'project:write'],
  inputs: {
    type: 'object',
    required: ['projectId', 'productImageUrl'],
    properties: {
      projectId: { type: 'string' },
      productImageUrl: { type: 'string' },
      targetModel: { type: 'string', default: 'seedance-2.5' },
    },
  },
  steps: [
    {
      id: 'get_state',
      type: 'builtin_tool',
      tool: 'get_project_state',
      with: { projectId: '{{inputs.projectId}}' },
    },
    {
      id: 'gen_shots',
      type: 'builtin_tool',
      dependsOn: ['get_state'],
      tool: 'generate_shot_list',
      with: {
        projectId: '{{inputs.projectId}}',
        targetModelProfile: '{{inputs.targetModel}}',
      },
    },
    {
      id: 'compile_each',
      type: 'parallel_map',
      dependsOn: ['gen_shots'],
      items: '{{steps.gen_shots.output.shots}}',
      step: {
        type: 'builtin_tool',
        tool: 'compile_seedance_prompt',
        with: {
          projectId: '{{inputs.projectId}}',
          shotId: '{{item.shotId}}',
        },
      },
    },
  ],
};

// --- Pure-Node Deterministic PNG Encoder (CRC32 + zlib.deflateSync) ---

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/**
 * Pure-Node deterministic valid RGBA PNG generator (zero npm deps).
 * @param {number} width
 * @param {number} height
 * @param {{ r?: number, g?: number, b?: number, a?: number }} [color]
 * @returns {Buffer}
 */
export function makeSyntheticPng(width = 64, height = 64, color = { r: 28, g: 132, b: 224, a: 255 }) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError(`Invalid PNG dimensions: ${width}x${height}`);
  }
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  const { r = 28, g = 132, b = 224, a = 255 } = color;
  for (let y = 0; y < height; y++) {
    const rowOff = y * stride;
    raw[rowOff] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const px = rowOff + 1 + x * 4;
      raw[px] = (r + (x % 32)) & 0xff;
      raw[px + 1] = (g + (y % 32)) & 0xff;
      raw[px + 2] = b & 0xff;
      raw[px + 3] = a & 0xff;
    }
  }
  const compressed = zlib.deflateSync(raw, { level: 6 });

  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Pure-Node deterministic 16-bit PCM RIFF/WAVE audio generator (default 48kHz stereo 440Hz sine).
 * @param {number} durationSec
 * @param {number} [sampleRate=48000]
 * @param {{ channels?: number, freqHz?: number, amplitude?: number }} [opts]
 * @returns {Buffer}
 */
export function makeSyntheticWav(durationSec = 2, sampleRate = 48000, opts = {}) {
  if (!(durationSec > 0) || !(sampleRate > 0)) {
    throw new RangeError(`Invalid WAV parameters: durationSec=${durationSec}, sampleRate=${sampleRate}`);
  }
  const channels = opts.channels ?? 2;
  const freqHz = opts.freqHz ?? 440;
  const amplitude = opts.amplitude ?? 0.25;
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const numFrames = Math.max(1, Math.round(durationSec * sampleRate));
  const dataSize = numFrames * channels * bytesPerSample;
  const buf = Buffer.alloc(44 + dataSize);

  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16); // PCM fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * bytesPerSample, 28); // byteRate
  buf.writeUInt16LE(channels * bytesPerSample, 32); // blockAlign
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);

  let offset = 44;
  for (let i = 0; i < numFrames; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amplitude * 32767);
    for (let ch = 0; ch < channels; ch++) {
      buf.writeInt16LE(sample, offset);
      offset += 2;
    }
  }
  return buf;
}

/**
 * Pure-Node minimal valid Standard MIDI File (SMF Format 1) with optional marker meta-events.
 * @param {string[]} [markers]
 * @returns {Buffer}
 */
export function makeSyntheticMidi(markers = ['Shot 1A', 'Shot 1B']) {
  const mthd = Buffer.from([
    0x4d, 0x54, 0x68, 0x64, // MThd
    0x00, 0x00, 0x00, 0x06, // len = 6
    0x00, 0x01,             // format 1
    0x00, 0x01,             // 1 track
    0x01, 0xe0,             // 480 ticks/quarter
  ]);
  const events = [];
  // Set tempo 120 BPM (500000 us/quarter = 0x07A120)
  events.push(Buffer.from([0x00, 0xff, 0x51, 0x03, 0x07, 0xa1, 0x20]));
  for (const marker of markers) {
    const textBuf = Buffer.from(marker, 'utf8');
    events.push(Buffer.from([0x00, 0xff, 0x06, textBuf.length]), textBuf);
  }
  // End of Track
  events.push(Buffer.from([0x00, 0xff, 0x2f, 0x00]));
  const trackData = Buffer.concat(events);
  const trkHeader = Buffer.alloc(8);
  trkHeader.write('MTrk', 0, 'ascii');
  trkHeader.writeUInt32BE(trackData.length, 4);
  return Buffer.concat([mthd, trkHeader, trackData]);
}
