import { deflateSync } from 'node:zlib';
import { crc32Concat } from './crc32.js';
import { escapeXml } from './xml.js';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface StoryboardPngOptions {
  width: number;
  height: number;
  seedHex: string;
  prompt?: string;
  aspectRatio?: string;
}

export interface StoryboardSvgOptions {
  width: number;
  height: number;
  prompt: string;
  shotId?: string;
  aspectRatio?: string;
  seedHex: string;
  cameraNote?: string;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length >>> 0, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32Concat([typeBuf, data]) >>> 0, 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function seedByte(seedHex: string, index: number): number {
  const clean = seedHex.replace(/[^0-9a-fA-F]/g, '') || '42a5c8f1';
  const offset = (index * 2) % Math.max(2, clean.length - 1);
  const parsed = Number.parseInt(clean.slice(offset, offset + 2), 16);
  return Number.isNaN(parsed) ? 0x42 : parsed;
}

/**
 * Encodes a genuine binary PNG (8-bit RGB, IHDR + zlib IDAT + IEND + IEEE CRC-32)
 * depicting a deterministic cinema storyboard frame with letterbox framing,
 * rule-of-thirds guides, subject framing box, and palette bar.
 */
export function encodeStoryboardPng(options: StoryboardPngOptions): Buffer {
  const width = Math.max(16, Math.min(4096, Math.round(options.width)));
  const height = Math.max(16, Math.min(4096, Math.round(options.height)));

  const r1 = 22 + (seedByte(options.seedHex, 0) % 70);
  const g1 = 26 + (seedByte(options.seedHex, 1) % 70);
  const b1 = 38 + (seedByte(options.seedHex, 2) % 90);

  const r2 = 80 + (seedByte(options.seedHex, 3) % 140);
  const g2 = 70 + (seedByte(options.seedHex, 4) % 130);
  const b2 = 90 + (seedByte(options.seedHex, 5) % 140);

  const accR = 170 + (seedByte(options.seedHex, 6) % 85);
  const accG = 120 + (seedByte(options.seedHex, 7) % 110);
  const accB = 60 + (seedByte(options.seedHex, 8) % 130);

  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);

  const marginX = Math.max(4, Math.floor(width * 0.08));
  const marginY = Math.max(4, Math.floor(height * 0.1));
  const thirdX1 = Math.floor(width / 3);
  const thirdX2 = Math.floor((width * 2) / 3);
  const thirdY1 = Math.floor(height / 3);
  const thirdY2 = Math.floor((height * 2) / 3);

  const boxLeft = Math.floor(width * (0.28 + (seedByte(options.seedHex, 9) % 16) / 100));
  const boxTop = Math.floor(height * (0.26 + (seedByte(options.seedHex, 10) % 16) / 100));
  const boxRight = Math.min(width - marginX - 2, boxLeft + Math.floor(width * 0.34));
  const boxBottom = Math.min(height - marginY - 2, boxTop + Math.floor(height * 0.36));

  const barHeight = Math.max(4, Math.floor(height * 0.04));

  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // PNG filter type 0 (None)
    const ty = y / Math.max(1, height - 1);

    for (let x = 0; x < width; x++) {
      const tx = x / Math.max(1, width - 1);
      const px = rowStart + 1 + x * 3;

      let r = Math.round(r1 * (1 - ty) + r2 * ty * (0.65 + 0.35 * tx));
      let g = Math.round(g1 * (1 - ty) + g2 * ty * (0.75 + 0.25 * (1 - tx)));
      let b = Math.round(b1 * (1 - ty) + b2 * ty);

      // Subtle cinema letterbox bars at top/bottom
      if (y < marginY * 0.45 || y > height - marginY * 0.45) {
        r = Math.round(r * 0.35);
        g = Math.round(g * 0.35);
        b = Math.round(b * 0.35);
      }

      // Rule-of-thirds reticle lines
      if (x === thirdX1 || x === thirdX2 || y === thirdY1 || y === thirdY2) {
        r = Math.min(255, r + 36);
        g = Math.min(255, g + 36);
        b = Math.min(255, b + 42);
      }

      // Subject framing box border
      const onBoxEdge =
        ((x === boxLeft || x === boxRight) && y >= boxTop && y <= boxBottom) ||
        ((y === boxTop || y === boxBottom) && x >= boxLeft && x <= boxRight);
      if (onBoxEdge) {
        r = accR;
        g = accG;
        b = accB;
      }

      // Deterministic color palette swatch bar along bottom edge
      if (y >= height - barHeight) {
        const swatch = Math.floor((x * 4) / width);
        if (swatch === 0) {
          r = r1;
          g = g1;
          b = b1;
        } else if (swatch === 1) {
          r = r2;
          g = g2;
          b = b2;
        } else if (swatch === 2) {
          r = accR;
          g = accG;
          b = accB;
        } else {
          r = 235;
          g = 238;
          b = 244;
        }
      }

      raw[px] = Math.max(0, Math.min(255, r));
      raw[px + 1] = Math.max(0, Math.min(255, g));
      raw[px + 2] = Math.max(0, Math.min(255, b));
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth = 8
  ihdr[9] = 2; // color type = 2 (Truecolor RGB)
  ihdr[10] = 0; // compression = deflate
  ihdr[11] = 0; // filter = standard
  ihdr[12] = 0; // interlace = none

  const compressed = deflateSync(raw, { level: 6 });

  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Generates a valid, XSS-safe UTF-8 SVG storyboard frame with strict XML entity escaping.
 */
export function generateStoryboardSvg(options: StoryboardSvgOptions): string {
  const width = Math.max(160, Math.round(options.width));
  const height = Math.max(90, Math.round(options.height));

  const bg1 = `rgb(${24 + (seedByte(options.seedHex, 0) % 55)},${28 + (seedByte(options.seedHex, 1) % 55)},${42 + (seedByte(options.seedHex, 2) % 70)})`;
  const bg2 = `rgb(${75 + (seedByte(options.seedHex, 3) % 110)},${65 + (seedByte(options.seedHex, 4) % 105)},${90 + (seedByte(options.seedHex, 5) % 120)})`;
  const accent = `rgb(${180 + (seedByte(options.seedHex, 6) % 70)},${130 + (seedByte(options.seedHex, 7) % 100)},${70 + (seedByte(options.seedHex, 8) % 110)})`;

  const safeShot = escapeXml(options.shotId ?? 'SHOT');
  const safeAspect = escapeXml(options.aspectRatio ?? `${width}x${height}`);
  const safeCamera = escapeXml(options.cameraNote ?? 'CINEMA STORYBOARD');
  const trimmedPrompt = options.prompt.length > 140 ? `${options.prompt.slice(0, 137)}...` : options.prompt;
  const safePrompt = escapeXml(trimmedPrompt);

  const tX1 = Math.round(width / 3);
  const tX2 = Math.round((width * 2) / 3);
  const tY1 = Math.round(height / 3);
  const tY2 = Math.round((height * 2) / 3);

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `  <defs>`,
    `    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">`,
    `      <stop offset="0%" stop-color="${bg1}"/>`,
    `      <stop offset="100%" stop-color="${bg2}"/>`,
    `    </linearGradient>`,
    `  </defs>`,
    `  <rect width="${width}" height="${height}" fill="url(#bg)"/>`,
    `  <g stroke="rgba(255,255,255,0.22)" stroke-width="1">`,
    `    <line x1="${tX1}" y1="0" x2="${tX1}" y2="${height}"/>`,
    `    <line x1="${tX2}" y1="0" x2="${tX2}" y2="${height}"/>`,
    `    <line x1="0" y1="${tY1}" x2="${width}" y2="${tY1}"/>`,
    `    <line x1="0" y1="${tY2}" x2="${width}" y2="${tY2}"/>`,
    `  </g>`,
    `  <rect x="${Math.round(width * 0.28)}" y="${Math.round(height * 0.24)}" width="${Math.round(width * 0.44)}" height="${Math.round(height * 0.44)}" fill="none" stroke="${accent}" stroke-width="2.5" stroke-dasharray="8 4"/>`,
    `  <rect x="0" y="${height - 72}" width="${width}" height="72" fill="rgba(0,0,0,0.68)"/>`,
    `  <text x="20" y="34" fill="#ffffff" font-family="sans-serif" font-size="18" font-weight="700">${safeShot} · ${safeAspect} · ${safeCamera}</text>`,
    `  <text x="20" y="${height - 32}" fill="#f1f5f9" font-family="sans-serif" font-size="15">${safePrompt}</text>`,
    `</svg>`,
  ].join('\n');
}
