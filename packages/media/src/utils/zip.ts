import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { crc32 } from './crc32.js';

const LFH_SIGNATURE = 0x04034b50;
const CD_SIGNATURE = 0x02014b50;
const EOCD_SIGNATURE = 0x06054b50;

const FLAG_UTF8 = 0x0800;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

// Unix (3) + PKZIP 2.0 (20) so Info-ZIP unzip applies Unix permissions properly
const VERSION_MADE_BY_UNIX = (3 << 8) | 20;
const VERSION_NEEDED = 20;
// Regular file 0100644 in high 16 bits
const EXTERNAL_ATTR_FILE_0644 = (0o100644 << 16) >>> 0;

const DEFAULT_MTIME = new Date('2026-01-01T00:00:00Z');

export interface ZipEntryInput {
  name: string;
  data: Buffer | Uint8Array | string;
  compression?: 'store' | 'deflate';
  mtime?: Date;
}

export interface ZipEntryInfo {
  name: string;
  data: Buffer;
  crc32: number;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
}

export interface ReadZipOptions {
  maxEntryBytes?: number;
  maxTotalUncompressedBytes?: number;
  maxEntries?: number;
}

const DEFAULT_MAX_ENTRY_BYTES = 128 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 4096;

function normalizeZipPath(rawName: string): string {
  if (/^[/\\]/.test(rawName) || /^[A-Za-z]:/.test(rawName) || rawName.includes('\0')) {
    throw new Error(`Invalid ZIP entry path (absolute path or NUL byte forbidden): ${rawName}`);
  }
  const normalized = rawName.replace(/\\/g, '/');
  if (normalized.length === 0) {
    throw new Error('ZIP entry name must not be empty');
  }
  const parts = normalized.split('/');
  for (const part of parts) {
    if (part === '..' || part === '.' || part.length === 0) {
      throw new Error(`Invalid ZIP entry path: ${rawName}`);
    }
  }
  return normalized;
}

function toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, Math.min(2107, date.getUTCFullYear()));
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

/**
 * Creates a spec-compliant PKZIP archive buffer (UTF-8 flag 0x0800, Unix 0644 external attrs,
 * STORE and DEFLATE via node:zlib with auto-STORE fallback when deflate does not shrink).
 */
export function createZip(entries: readonly ZipEntryInput[]): Buffer {
  const seenNames = new Set<string>();
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = normalizeZipPath(entry.name);
    if (seenNames.has(name)) {
      throw new Error(`Duplicate ZIP entry name: ${name}`);
    }
    seenNames.add(name);

    const nameBytes = Buffer.from(name, 'utf8');
    const rawData =
      typeof entry.data === 'string'
        ? Buffer.from(entry.data, 'utf8')
        : Buffer.isBuffer(entry.data)
          ? entry.data
          : Buffer.from(entry.data.buffer, entry.data.byteOffset, entry.data.byteLength);

    const crc = crc32(rawData);
    const { dosTime, dosDate } = toDosDateTime(entry.mtime ?? DEFAULT_MTIME);

    let method = METHOD_STORE;
    let payload: Buffer = rawData;

    if ((entry.compression ?? 'deflate') === 'deflate' && rawData.length > 0) {
      const deflated = deflateRawSync(rawData, { level: 6 });
      if (deflated.length < rawData.length) {
        method = METHOD_DEFLATE;
        payload = deflated;
      }
    }

    // Local File Header (30 bytes + filename)
    const lfh = Buffer.alloc(30 + nameBytes.length);
    lfh.writeUInt32LE(LFH_SIGNATURE, 0);
    lfh.writeUInt16LE(VERSION_NEEDED, 4);
    lfh.writeUInt16LE(FLAG_UTF8, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(crc >>> 0, 14);
    lfh.writeUInt32LE(payload.length >>> 0, 18);
    lfh.writeUInt32LE(rawData.length >>> 0, 22);
    lfh.writeUInt16LE(nameBytes.length, 26);
    lfh.writeUInt16LE(0, 28); // extra field length
    nameBytes.copy(lfh, 30);

    localParts.push(lfh, payload);

    // Central Directory File Header (46 bytes + filename)
    const cd = Buffer.alloc(46 + nameBytes.length);
    cd.writeUInt32LE(CD_SIGNATURE, 0);
    cd.writeUInt16LE(VERSION_MADE_BY_UNIX, 4);
    cd.writeUInt16LE(VERSION_NEEDED, 6);
    cd.writeUInt16LE(FLAG_UTF8, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(dosTime, 12);
    cd.writeUInt16LE(dosDate, 14);
    cd.writeUInt32LE(crc >>> 0, 16);
    cd.writeUInt32LE(payload.length >>> 0, 20);
    cd.writeUInt32LE(rawData.length >>> 0, 24);
    cd.writeUInt16LE(nameBytes.length, 28);
    cd.writeUInt16LE(0, 30); // extra length
    cd.writeUInt16LE(0, 32); // comment length
    cd.writeUInt16LE(0, 34); // disk number start
    cd.writeUInt16LE(0, 36); // internal file attrs
    cd.writeUInt32LE(EXTERNAL_ATTR_FILE_0644, 38);
    cd.writeUInt32LE(offset >>> 0, 42);
    nameBytes.copy(cd, 46);

    centralParts.push(cd);
    offset += lfh.length + payload.length;
  }

  const centralDirBuffer = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIGNATURE, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // disk with central dir
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuffer.length >>> 0, 12);
  eocd.writeUInt32LE(offset >>> 0, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, centralDirBuffer, eocd]);
}

/**
 * Reads and verifies all entries in a PKZIP archive buffer (CRC-32 verified).
 */
export function readZip(buffer: Buffer, options?: ReadZipOptions): ZipEntryInfo[] {
  if (buffer.length < 22) {
    throw new Error('Invalid ZIP buffer: too short for EOCD');
  }

  const maxEntryBytes = options?.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
  const maxTotalUncompressedBytes =
    options?.maxTotalUncompressedBytes ?? DEFAULT_MAX_TOTAL_UNCOMPRESSED_BYTES;
  const maxEntries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES;

  if (!Number.isFinite(maxEntryBytes) || maxEntryBytes < 0) {
    throw new RangeError(
      `Invalid ReadZipOptions.maxEntryBytes: expected non-negative finite number, received ${maxEntryBytes}`
    );
  }
  if (!Number.isFinite(maxTotalUncompressedBytes) || maxTotalUncompressedBytes < 0) {
    throw new RangeError(
      `Invalid ReadZipOptions.maxTotalUncompressedBytes: expected non-negative finite number, received ${maxTotalUncompressedBytes}`
    );
  }
  if (!Number.isFinite(maxEntries) || maxEntries < 0) {
    throw new RangeError(
      `Invalid ReadZipOptions.maxEntries: expected non-negative finite number, received ${maxEntries}`
    );
  }

  const minEocdOffset = Math.max(0, buffer.length - 22 - 65535);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= minEocdOffset; i--) {
    if (buffer.readUInt32LE(i) === EOCD_SIGNATURE) {
      const commentLen = buffer.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buffer.length) {
        eocdOffset = i;
        break;
      }
    }
  }

  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP buffer: EOCD record not found');
  }

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const centralDirSize = buffer.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (totalEntries > maxEntries) {
    throw new Error(`ZIP archive exceeds maximum entry count (${totalEntries} > ${maxEntries})`);
  }

  if (centralDirOffset + centralDirSize > eocdOffset) {
    throw new Error('Invalid ZIP buffer: central directory out of bounds');
  }

  const results: ZipEntryInfo[] = [];
  const seenNames = new Set<string>();
  let totalUncompressedBytes = 0;
  let cursor = centralDirOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== CD_SIGNATURE) {
      throw new Error(`Invalid ZIP central directory header at entry ${i}`);
    }

    const method = buffer.readUInt16LE(cursor + 10);
    const expectedCrc = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);

    if (cursor + 46 + nameLen + extraLen + commentLen > buffer.length) {
      throw new Error(`Truncated ZIP central directory header at entry ${i}`);
    }

    const rawName = buffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    const name = normalizeZipPath(rawName);
    if (seenNames.has(name)) {
      throw new Error(`Duplicate ZIP entry name: ${name}`);
    }
    seenNames.add(name);

    if (uncompressedSize > maxEntryBytes) {
      throw new Error(
        `ZIP entry "${name}" exceeds maxEntryBytes (${uncompressedSize} > ${maxEntryBytes})`
      );
    }
    if (totalUncompressedBytes + uncompressedSize > maxTotalUncompressedBytes) {
      throw new Error(
        `ZIP archive exceeds maxTotalUncompressedBytes (${totalUncompressedBytes + uncompressedSize} > ${maxTotalUncompressedBytes})`
      );
    }

    if (
      localHeaderOffset + 30 > buffer.length ||
      buffer.readUInt32LE(localHeaderOffset) !== LFH_SIGNATURE
    ) {
      throw new Error(`Invalid ZIP local file header for entry "${name}"`);
    }

    const lfhNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + compressedSize;

    if (dataEnd > buffer.length) {
      throw new Error(`ZIP entry "${name}" payload truncated`);
    }

    const compressedSlice = buffer.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (method === METHOD_STORE) {
      if (compressedSize > maxEntryBytes) {
        throw new Error(
          `ZIP entry "${name}" exceeds maxEntryBytes (${compressedSize} > ${maxEntryBytes})`
        );
      }
      data = Buffer.from(compressedSlice);
    } else if (method === METHOD_DEFLATE) {
      const inflateLimit = Math.max(1, Math.min(uncompressedSize, maxEntryBytes));
      try {
        data = inflateRawSync(compressedSlice, { maxOutputLength: inflateLimit });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(
          `ZIP entry "${name}" decompression failed or exceeded maxOutputLength (${inflateLimit} bytes): ${msg}`
        );
      }
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for "${name}"`);
    }

    if (data.length !== uncompressedSize) {
      throw new Error(
        `ZIP entry "${name}" size mismatch: expected ${uncompressedSize}, got ${data.length}`
      );
    }

    totalUncompressedBytes += data.length;
    if (totalUncompressedBytes > maxTotalUncompressedBytes) {
      throw new Error(
        `ZIP archive exceeds maxTotalUncompressedBytes (${totalUncompressedBytes} > ${maxTotalUncompressedBytes})`
      );
    }

    const actualCrc = crc32(data);
    if (actualCrc !== expectedCrc) {
      throw new Error(
        `ZIP entry "${name}" CRC-32 mismatch: expected 0x${expectedCrc.toString(16)}, got 0x${actualCrc.toString(16)}`
      );
    }

    results.push({
      name,
      data,
      crc32: actualCrc,
      compressionMethod: method,
      compressedSize,
      uncompressedSize,
    });
  }

  return results;
}

/**
 * Reads a PKZIP archive buffer into a Map<entryName, Buffer>.
 */
export function readZipMap(buffer: Buffer): Map<string, Buffer> {
  const map = new Map<string, Buffer>();
  for (const entry of readZip(buffer)) {
    map.set(entry.name, entry.data);
  }
  return map;
}
