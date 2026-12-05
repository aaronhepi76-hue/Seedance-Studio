import type { ScreenplayFormat } from '../schemas/index.js';

export interface FormatDetectionResult {
  format: ScreenplayFormat;
  confidence: number;
  reasons: string[];
}

/**
 * Deterministic multi-format screenplay auto-detector ('fountain' | 'fdx' | 'markdown' | 'plaintext').
 * Content always overrides contradictory file extensions.
 */
export function detectScreenplayFormat(
  rawContent: string,
  filename?: string
): FormatDetectionResult {
  const cleaned = rawContent.replace(/^\uFEFF/, '').trimStart();
  const lowerFile = (filename ?? '').toLowerCase();
  const reasons: string[] = [];

  // 1. Final Draft XML (.fdx)
  if (
    /^<\?xml[\s\S]*?<FinalDraft\b/i.test(cleaned) ||
    /^<FinalDraft\b/i.test(cleaned)
  ) {
    reasons.push('XML root <FinalDraft> detected');
    return { format: 'fdx', confidence: 0.99, reasons };
  }
  if (lowerFile.endsWith('.fdx') && cleaned.startsWith('<')) {
    reasons.push('.fdx extension with XML markup');
    return { format: 'fdx', confidence: 0.9, reasons };
  }

  // 2. Score Markdown-specific cues vs Fountain-specific cues
  let mdScore = 0;
  const mdReasons: string[] = [];
  if (/^\*{1,2}(?:INT|EXT|EST|I\/E)[\.\s]/im.test(cleaned)) {
    mdScore += 2;
    mdReasons.push('Bold/italic wrapped slugline');
  }
  if (/^#{1,4}\s+(?:Scene\s+\d+|INT\.|EXT\.|EST\.)/im.test(cleaned)) {
    mdScore += 2;
    mdReasons.push('Markdown heading slugline');
  }
  const colonDialogueMatches = cleaned.match(
    /^\*{0,2}[A-Z\u00C0-\uFFFF][A-Za-z0-9\u00C0-\uFFFF .'-]{0,29}\*{0,2}(?:\s*\([^)]+\))?\*{0,2}\s*:\*{0,2}\s+.+$/gm
  );
  // Exclude Fountain Title Page lines at top (Title:, Author:, Credit:, etc.)
  const nonTitleColonLines = (colonDialogueMatches ?? []).filter(
    (line) =>
      !/^(?:Title|Credit|Author|Authors|Source|Draft date|Contact|Copyright|Notes|Aspect Ratio|Target Model):/i.test(
        line.trim().replace(/^\*+/, '')
      )
  );
  if (nonTitleColonLines.length >= 2) {
    mdScore += 2;
    mdReasons.push('Stage/chat colon dialogue lines');
  }
  if (/^```/m.test(cleaned) || /^[-*]\s+\S/m.test(cleaned)) {
    mdScore += 1;
    mdReasons.push('Markdown list or fenced block');
  }

  const hasFountainOnlyMarkers =
    /(?:^|\n)(?:![^\n]+|@[^\n]+|~[^\n]+|={3,}\s*$|>\s*[^<\n]+\s*<\s*$|.*#\w+#\s*$|\[\[[\s\S]+?\]\]|\/\*[\s\S]+?\*\/|\^\s*$)/m.test(
      cleaned
    );

  if ((lowerFile.endsWith('.md') || lowerFile.endsWith('.markdown') || mdScore >= 2) && !hasFountainOnlyMarkers) {
    if (mdScore >= 2 || lowerFile.endsWith('.md') || lowerFile.endsWith('.markdown')) {
      return {
        format: 'markdown',
        confidence: Math.min(0.95, 0.65 + mdScore * 0.1),
        reasons: mdReasons.length > 0 ? mdReasons : ['.md filename extension'],
      };
    }
  }

  // 3. Score Fountain signals
  let fountainScore = 0;
  const fReasons: string[] = [];
  if (lowerFile.endsWith('.fountain') || lowerFile.endsWith('.spmd')) {
    fountainScore += 3;
    fReasons.push('.fountain extension');
  }
  if (/^(?:Title|Credit|Author|Authors|Draft date):/i.test(cleaned)) {
    fountainScore += 2;
    fReasons.push('Fountain Title Page header');
  }
  if (hasFountainOnlyMarkers) {
    fountainScore += 3;
    fReasons.push('Fountain forcing/structural markers');
  }
  const hasStdSlugline = /^(?:INT\.\/EXT|INT\/EXT|I\/E|INT|EXT|EST)(?:\.|\s).+/im.test(cleaned);
  const hasCapsCue = /\n\n[A-Z][A-Z0-9 .'-]{1,28}(?:\s*\([^)]+\))?\n[^\n]+/.test(cleaned);
  if (hasStdSlugline) {
    fountainScore += 1;
    fReasons.push('Standard screenplay slugline');
  }
  if (hasStdSlugline && hasCapsCue) {
    fountainScore += 2;
    fReasons.push('Slugline paired with uppercase character cue');
  }

  if (fountainScore >= 2) {
    return {
      format: 'fountain',
      confidence: Math.min(0.98, 0.6 + fountainScore * 0.08),
      reasons: fReasons,
    };
  }

  // 4. Plain-text fallback
  return {
    format: 'plaintext',
    confidence: nonTitleColonLines.length > 0 || hasStdSlugline ? 0.75 : 0.6,
    reasons: ['Default plain-text screenplay heuristic'],
  };
}
