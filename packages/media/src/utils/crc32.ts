/**
 * IEEE 802.3 CRC-32 (polynomial 0xEDB88320).
 * Used for PNG chunks and PKZIP entries.
 */

const CRC32_TABLE = new Uint32Array(256);

for (let i = 0; i < 256; i++) {
  let c = i;
  for (let bit = 0; bit < 8; bit++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

/**
 * Computes IEEE 802.3 CRC-32 over a byte array.
 * Known test vector: crc32(Buffer.from('123456789')) === 0xcbf43926.
 */
export function crc32(data: Uint8Array, seed = 0): number {
  let crc = (seed ^ 0xffffffff) >>> 0;
  for (let i = 0; i < data.length; i++) {
    crc = (CRC32_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Computes IEEE 802.3 CRC-32 incrementally across multiple chunks without concatenating them.
 */
export function crc32Concat(chunks: readonly Uint8Array[]): number {
  let crc = 0;
  for (const chunk of chunks) {
    crc = crc32(chunk, crc);
  }
  return crc >>> 0;
}
