/**
 * Strict XML 1.0 escaping and sanitization utilities.
 */

// XML 1.0 forbids control characters 0x00-0x08, 0x0B, 0x0C, 0x0E-0x1F, and 0xFFFE/0xFFFF.
// eslint-disable-next-line no-control-regex
const INVALID_XML_10_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;

/**
 * Strips illegal XML 1.0 control characters and escapes &, <, >, ", and '.
 */
export function escapeXml(value: string): string {
  return value
    .replace(INVALID_XML_10_CHARS, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Sanitizes an identifier or filename for safe XML attribute usage.
 */
export function sanitizeXmlName(value: string, fallback = 'untitled'): string {
  const cleaned = value.replace(INVALID_XML_10_CHARS, '').trim();
  return cleaned.length > 0 ? cleaned : fallback;
}
