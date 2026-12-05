/**
 * Pure isomorphic UUID/ID generator (Node 22 + Browser safe, zero node:crypto import).
 */
export function generateId(prefix?: string): string {
  let uuid: string;
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function') {
    uuid = globalThis.crypto.randomUUID();
  } else {
    // RFC 4122 v4 fallback using Math.random when crypto.randomUUID is unavailable
    uuid = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      const v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }
  return prefix ? `${prefix}_${uuid.slice(0, 8)}` : uuid;
}

/**
 * Pure UTF-8 byte length calculation (Node + Browser safe, zero Buffer dependency).
 */
export function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).length;
  }
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      i += 1;
      bytes += 4;
    } else bytes += 3;
  }
  return bytes;
}

/**
 * Safe deep clone (structuredClone with JSON fallback).
 */
export function deepClone<T>(value: T): T {
  if (typeof globalThis.structuredClone === 'function') {
    return globalThis.structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value)) as T;
}
