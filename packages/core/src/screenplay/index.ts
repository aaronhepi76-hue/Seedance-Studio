import type { ScreenplayAST, ScreenplayFormat } from '../schemas/index.js';
import { detectScreenplayFormat } from './detect.js';
import { parseFdx } from './fdx.js';
import { parseFountain } from './fountain.js';
import { parsePlaintextScreenplay } from './plaintext.js';

export interface ParseScreenplayOptions {
  format?: ScreenplayFormat | 'auto';
  filename?: string;
}

/**
 * Unified multi-format screenplay parser supporting .fountain, .fdx, .md, and .txt.
 */
export function parseScreenplay(
  content: string,
  options: ParseScreenplayOptions = {}
): ScreenplayAST {
  const chosenFormat: ScreenplayFormat =
    options.format && options.format !== 'auto'
      ? options.format
      : detectScreenplayFormat(content, options.filename).format;

  switch (chosenFormat) {
    case 'fdx':
      return parseFdx(content);
    case 'fountain':
      return parseFountain(content);
    case 'markdown':
      return parsePlaintextScreenplay(content, 'markdown');
    case 'plaintext':
    default:
      return parsePlaintextScreenplay(content, 'plaintext');
  }
}

export * from './detect.js';
export * from './emphasis.js';
export * from './ast-builder.js';
export * from './fountain.js';
export * from './xml-lite.js';
export * from './fdx.js';
export * from './plaintext.js';
