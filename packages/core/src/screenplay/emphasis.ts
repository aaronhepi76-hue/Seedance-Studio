import type { TextRun } from '../schemas/index.js';

export interface ParsedEmphasis {
  plainText: string;
  runs: TextRun[];
  hasUnclosedMarker: boolean;
}

/**
 * Parses Fountain inline emphasis (*italic*, **bold**, ***bold italic***, _underline_)
 * within a single paragraph block (never crossing \n\n per E16).
 * Respects backslash escapes (\*, \_, \\) and preserves literal typewriter quotes.
 */
export function parseInlineEmphasis(text: string): ParsedEmphasis {
  // Never span across double-newline boundaries (E16)
  if (text.includes('\n\n')) {
    const parts = text.split('\n\n');
    const parsedParts = parts.map((p) => parseInlineEmphasis(p));
    const runs: TextRun[] = [];
    parsedParts.forEach((pp, idx) => {
      if (idx > 0) runs.push({ text: '\n\n' });
      runs.push(...pp.runs);
    });
    return {
      plainText: parsedParts.map((p) => p.plainText).join('\n\n'),
      runs,
      hasUnclosedMarker: parsedParts.some((p) => p.hasUnclosedMarker),
    };
  }

  // Temporarily protect escaped characters
  const ESC_STAR = '\uE001';
  const ESC_UNDER = '\uE002';
  const ESC_SLASH = '\uE003';
  const protectedText = text
    .replace(/\\\\/g, ESC_SLASH)
    .replace(/\\\*/g, ESC_STAR)
    .replace(/\\_/g, ESC_UNDER);

  const restoreEscapes = (s: string) =>
    s
      .replaceAll(ESC_STAR, '*')
      .replaceAll(ESC_UNDER, '_')
      .replaceAll(ESC_SLASH, '\\');

  const runs: TextRun[] = [];
  const tokenRegex =
    /(\*\*\*([^\s*](?:[^*\n]*?[^\s*])?)\*\*\*|\*\*([^\s*](?:[^*\n]*?[^\s*])?)\*\*|\*([^\s*](?:[^*\n]*?[^\s*])?)\*|_([^\s_](?:[^_\n]*?[^\s_])?)_)/g;

  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let unmatchedText = '';

  while ((match = tokenRegex.exec(protectedText)) !== null) {
    if (match.index > lastIndex) {
      const plainSeg = protectedText.slice(lastIndex, match.index);
      unmatchedText += plainSeg;
      runs.push({ text: restoreEscapes(plainSeg) });
    }

    if (match[2] !== undefined) {
      runs.push({ text: restoreEscapes(match[2]), bold: true, italic: true });
    } else if (match[3] !== undefined) {
      runs.push({ text: restoreEscapes(match[3]), bold: true });
    } else if (match[4] !== undefined) {
      runs.push({ text: restoreEscapes(match[4]), italic: true });
    } else if (match[5] !== undefined) {
      runs.push({ text: restoreEscapes(match[5]), underline: true });
    }
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < protectedText.length) {
    const tail = protectedText.slice(lastIndex);
    unmatchedText += tail;
    runs.push({ text: restoreEscapes(tail) });
  }

  if (runs.length === 0) {
    runs.push({ text: restoreEscapes(protectedText) });
  }

  // Detect genuinely unclosed emphasis markers left in unmatched segments
  const hasUnclosedMarker =
    /(?:^|[\s(])\*[^\s*]/.test(unmatchedText) || /(?:^|[\s(])_[^\s_]/.test(unmatchedText);

  const plainText = runs.map((r) => r.text).join('');
  return { plainText, runs, hasUnclosedMarker };
}
