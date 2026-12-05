import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type { AssetRecord } from '@seedance/core';
import { assertSafePathSegment } from '@seedance/media';
import { StudioError, notFound } from '../errors.js';

export type ParsedByteRange =
  | { ok: true; start: number; end: number; length: number }
  | { ok: false };

/**
 * Parses a single RFC 9110 byte range header:
 * - `bytes=start-end`
 * - `bytes=start-`
 * - `bytes=-suffix`
 */
export function parseHttpRange(rangeHeader: string, totalSize: number): ParsedByteRange {
  if (totalSize <= 0) {
    return { ok: false };
  }
  const trimmed = rangeHeader.trim();
  const match = /^bytes=([^,\s]+)$/.exec(trimmed);
  if (!match) {
    return { ok: false };
  }
  const spec = match[1]!;
  const dashIdx = spec.indexOf('-');
  if (dashIdx === -1) {
    return { ok: false };
  }
  const startStr = spec.slice(0, dashIdx);
  const endStr = spec.slice(dashIdx + 1);

  if (startStr === '' && endStr === '') {
    return { ok: false };
  }

  let start: number;
  let end: number;

  if (startStr === '') {
    // Suffix byte range: bytes=-N
    if (!/^\d+$/.test(endStr)) return { ok: false };
    const suffixLength = Number(endStr);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return { ok: false };
    }
    start = Math.max(0, totalSize - suffixLength);
    end = totalSize - 1;
  } else {
    if (!/^\d+$/.test(startStr)) return { ok: false };
    start = Number(startStr);
    if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
      return { ok: false };
    }
    if (endStr === '') {
      end = totalSize - 1;
    } else {
      if (!/^\d+$/.test(endStr)) return { ok: false };
      end = Number(endStr);
      if (!Number.isSafeInteger(end) || end < start) {
        return { ok: false };
      }
      if (end >= totalSize) {
        end = totalSize - 1;
      }
    }
  }

  return {
    ok: true,
    start,
    end,
    length: end - start + 1,
  };
}

export function sanitizeFilename(rawName: string | undefined, fallback = 'asset.bin'): string {
  const trimmed = (rawName ?? '').trim();
  const lastSegment = trimmed.split(/[/\\]/).pop() ?? '';
  const base = path.basename(lastSegment || fallback);
  const cleaned = base.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^\.+/, '');
  return cleaned.length > 0 ? cleaned.slice(0, 128) : fallback;
}

const MAX_SYMLINK_DEPTH = 20;

function canonicalizeForContainment(targetPath: string, depth = 0): string {
  if (depth > MAX_SYMLINK_DEPTH) {
    throw new StudioError(400, 'PATH_TRAVERSAL', 'Path escapes managed storage boundary');
  }

  let cur = path.resolve(targetPath);
  const remainingSegments: string[] = [];

  while (true) {
    if (existsSync(cur)) {
      let realCur: string;
      try {
        realCur = realpathSync(cur);
      } catch {
        throw new StudioError(400, 'PATH_TRAVERSAL', 'Path escapes managed storage boundary');
      }
      return path.resolve(realCur, ...remainingSegments);
    }

    // Handle dangling symlinks (existsSync is false while lstatSync reports a symlink)
    let isSymlink = false;
    try {
      isSymlink = lstatSync(cur).isSymbolicLink();
    } catch {
      isSymlink = false;
    }

    if (isSymlink) {
      let realParent: string;
      let linkTarget: string;
      try {
        realParent = realpathSync(path.dirname(cur));
        linkTarget = readlinkSync(cur);
      } catch {
        throw new StudioError(400, 'PATH_TRAVERSAL', 'Path escapes managed storage boundary');
      }
      const nextTarget = path.resolve(realParent, linkTarget, ...remainingSegments);
      return canonicalizeForContainment(nextTarget, depth + 1);
    }

    const parent = path.dirname(cur);
    if (parent === cur) {
      return path.resolve(cur, ...remainingSegments);
    }
    remainingSegments.unshift(path.basename(cur));
    cur = parent;
  }
}

export function assertContainedInDir(rootDir: string, candidatePath: string): string {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const resolvedRootPrefix = resolvedRoot.endsWith(path.sep)
    ? resolvedRoot
    : resolvedRoot + path.sep;
  if (
    resolvedCandidate !== resolvedRoot &&
    !resolvedCandidate.startsWith(resolvedRootPrefix)
  ) {
    throw new StudioError(400, 'PATH_TRAVERSAL', 'Path escapes managed storage boundary');
  }

  const canonicalRoot = canonicalizeForContainment(resolvedRoot);
  const canonicalCandidate = canonicalizeForContainment(resolvedCandidate);
  const canonicalRootPrefix = canonicalRoot.endsWith(path.sep)
    ? canonicalRoot
    : canonicalRoot + path.sep;
  if (
    canonicalCandidate !== canonicalRoot &&
    !canonicalCandidate.startsWith(canonicalRootPrefix)
  ) {
    throw new StudioError(400, 'PATH_TRAVERSAL', 'Path escapes managed storage boundary');
  }

  return canonicalCandidate;
}

const SAFE_HTTP_MEDIA_TYPE_RE =
  /^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+(?:[ ]*;[ ]*[a-zA-Z0-9!#$&^_.+-]+=(?:[a-zA-Z0-9!#$&^_.+-]+|"[\x20-\x21\x23-\x5b\x5d-\x7e]*"))*$/;

/**
 * Validates that a MIME type conforms to strict RFC 9110 printable-ASCII media-type syntax
 * (rejecting control characters, non-ASCII Unicode, and Unicode whitespace to prevent
 * HTTP header injection and Node ERR_INVALID_CHAR crashes).
 */
export function isValidHttpMediaType(value: string): boolean {
  if (!value || value.length > 255) return false;
  if (/[^\x20-\x7e]/.test(value)) return false;
  return SAFE_HTTP_MEDIA_TYPE_RE.test(value);
}

export function computeAssetEtag(fileSizeBytes: number, mtimeMs: number): string {
  const hash = createHash('sha1')
    .update(`${fileSizeBytes}:${Math.floor(mtimeMs)}`)
    .digest('hex')
    .slice(0, 16);
  return `"${hash}"`;
}

export class AssetStorage {
  public readonly assetsDir: string;

  constructor(assetsDir: string) {
    const resolved = path.resolve(assetsDir);
    mkdirSync(resolved, { recursive: true });
    this.assetsDir = canonicalizeForContainment(resolved);
  }

  public getContentUrl(assetId: string): string {
    return `/api/assets/${encodeURIComponent(assetId)}/content`;
  }

  public writeAssetBytes(
    assetId: string,
    filename: string,
    bytes: Buffer
  ): { localPath: string; safeFilename: string; fileSizeBytes: number } {
    assertSafePathSegment(assetId, 'assetId', /^[a-zA-Z0-9._-]+$/);
    const safeFilename = sanitizeFilename(filename);
    const targetPath = assertContainedInDir(
      this.assetsDir,
      path.join(this.assetsDir, `${assetId}_${safeFilename}`)
    );
    writeFileSync(targetPath, bytes);
    return {
      localPath: targetPath,
      safeFilename,
      fileSizeBytes: bytes.byteLength,
    };
  }

  public resolveAssetFile(asset: AssetRecord): {
    localPath: string;
    size: number;
    mtimeMs: number;
    etag: string;
  } {
    assertSafePathSegment(asset.assetId, 'assetId', /^[a-zA-Z0-9._-]+$/);
    if (!asset.localPath) {
      throw notFound(`Asset ${asset.assetId} has no local content stored`);
    }
    const safePath = assertContainedInDir(this.assetsDir, asset.localPath);
    if (!existsSync(safePath)) {
      throw notFound(`Asset file missing on disk for ${asset.assetId}`);
    }
    const stats = statSync(safePath);
    return {
      localPath: safePath,
      size: stats.size,
      mtimeMs: stats.mtimeMs,
      etag: computeAssetEtag(stats.size, stats.mtimeMs),
    };
  }

  public readAssetBuffer(asset: AssetRecord): Buffer | undefined {
    try {
      const { localPath } = this.resolveAssetFile(asset);
      return readFileSync(localPath);
    } catch {
      return undefined;
    }
  }

  public deleteAssetFile(asset: AssetRecord): void {
    if (!asset.localPath) return;
    try {
      const safePath = assertContainedInDir(this.assetsDir, asset.localPath);
      if (existsSync(safePath)) {
        unlinkSync(safePath);
      }
    } catch {
      // Ignore cleanup failures
    }
  }
}
