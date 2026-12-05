export type DeepLinkScreenplayFormat =
  | 'auto'
  | 'fountain'
  | 'fdx'
  | 'markdown'
  | 'plaintext';

export interface ParsedDeepLinkImport {
  title?: string;
  screenplay: string;
  format: DeepLinkScreenplayFormat;
  targetModel?: string;
}

export interface ParsedStudioUrlParams {
  importPayload?: ParsedDeepLinkImport;
  projectId?: string;
  sharedId?: string;
  wasImportedFlag: boolean;
  pairCode?: string;
  parseError?: string;
}

const VALID_FORMATS = new Set<DeepLinkScreenplayFormat>([
  'auto',
  'fountain',
  'fdx',
  'markdown',
  'plaintext',
]);

/**
 * Encodes a UTF-8 string into URL-safe base64url without padding.
 */
export function encodeBase64UrlUtf8(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/**
 * Decodes a base64url (or standard base64) UTF-8 string cleanly, supporting CJK/emoji/Unicode.
 */
export function decodeBase64UrlUtf8(encoded: string): string {
  const cleaned = encoded.trim().replace(/\s+/g, '');
  if (!cleaned) {
    throw new Error('Empty base64url payload');
  }
  const base64 = cleaned.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (base64.length % 4)) % 4;
  const padded = base64 + '='.repeat(padLen);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

/**
 * Encodes a screenplay object or plain screenplay string into a `/?import=` parameter value.
 */
export function encodeDeepLinkImport(
  payload:
    | string
    | {
        title?: string;
        screenplay: string;
        format?: DeepLinkScreenplayFormat;
        targetModel?: string;
      }
): string {
  if (typeof payload === 'string') {
    return encodeBase64UrlUtf8(payload);
  }
  return encodeBase64UrlUtf8(
    JSON.stringify({
      ...(payload.title ? { title: payload.title } : {}),
      screenplay: payload.screenplay,
      ...(payload.format ? { format: payload.format } : {}),
      ...(payload.targetModel ? { targetModel: payload.targetModel } : {}),
    })
  );
}

function extractTitleFromScript(script: string): string | undefined {
  const match = script.match(/^\s*Title\s*:\s*(.+)$/im);
  if (match && match[1]) {
    const trimmed = match[1].trim();
    if (trimmed.length > 0) return trimmed.slice(0, 120);
  }
  return undefined;
}

/**
 * Parses raw `?import=<base64url>` payload as either JSON ({ title?, screenplay|content|text, format?, targetModel? })
 * or plain screenplay text.
 */
export function decodeDeepLinkImport(rawImportParam: string): ParsedDeepLinkImport {
  const decoded = decodeBase64UrlUtf8(rawImportParam);
  const trimmed = decoded.trim();
  if (!trimmed) {
    throw new Error('Decoded deep-link payload is empty');
  }

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      const rawScript =
        typeof obj['screenplay'] === 'string'
          ? obj['screenplay']
          : typeof obj['content'] === 'string'
            ? obj['content']
            : typeof obj['text'] === 'string'
              ? obj['text']
              : undefined;

      if (rawScript && rawScript.trim().length > 0) {
        const rawFmt =
          typeof obj['format'] === 'string' ? obj['format'].toLowerCase() : 'auto';
        const format: DeepLinkScreenplayFormat = VALID_FORMATS.has(
          rawFmt as DeepLinkScreenplayFormat
        )
          ? (rawFmt as DeepLinkScreenplayFormat)
          : 'auto';
        const title =
          typeof obj['title'] === 'string' && obj['title'].trim().length > 0
            ? obj['title'].trim()
            : extractTitleFromScript(rawScript);
        const targetModel =
          typeof obj['targetModel'] === 'string' && obj['targetModel'].trim().length > 0
            ? obj['targetModel'].trim()
            : undefined;
        return {
          title,
          screenplay: rawScript,
          format,
          targetModel,
        };
      }
    }
  } catch {
    // Plain screenplay text — fall through cleanly
  }

  return {
    title: extractTitleFromScript(decoded) ?? 'Mobile Imported Script',
    screenplay: decoded,
    format: 'auto',
  };
}

/**
 * Parses Studio startup query string (`window.location.search`):
 * - `/?import=<base64url>`
 * - `/?project=<id>`
 * - `/?shared=<intakeOrProjectId>` (including `/share-intake` redirect `/?project=<id>&shared=<intakeId>&imported=1`)
 * - `/?pair=<6-digit-code>`
 */
export function parseStudioUrlParams(search: string): ParsedStudioUrlParams {
  const params = new URLSearchParams(search);
  const importParam = params.get('import');
  const projectId =
    params.get('project')?.trim() || params.get('projectId')?.trim() || undefined;
  const sharedId = params.get('shared')?.trim() || undefined;
  const importedFlag = params.get('imported');
  const pairCode = params.get('pair')?.trim() || undefined;

  let importPayload: ParsedDeepLinkImport | undefined;
  let parseError: string | undefined;

  if (importParam && importParam.trim().length > 0) {
    try {
      importPayload = decodeDeepLinkImport(importParam);
    } catch (err) {
      parseError =
        err instanceof Error
          ? `Failed to decode deep-link import: ${err.message}`
          : 'Failed to decode deep-link import';
    }
  }

  return {
    importPayload,
    projectId,
    sharedId,
    wasImportedFlag: importedFlag === '1' || importedFlag === 'true',
    pairCode,
    parseError,
  };
}
