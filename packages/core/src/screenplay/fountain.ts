import type {
  BoneyardBlock,
  ParseWarning,
  ScreenplayAST,
  ScreenplayElement,
  TitlePage,
} from '../schemas/index.js';
import { buildSceneNodes } from './ast-builder.js';
import { parseInlineEmphasis } from './emphasis.js';

interface NumberedLine {
  text: string;
  lineNo: number; // 1-based original line number
}

function isTrulyBlank(line: string): boolean {
  return line.trim() === '';
}

function isDialogueTerminator(line: string): boolean {
  // E15: a line with >=2 spaces or tabs does NOT terminate a Dialogue or Note block
  return line === '' || line === ' ';
}

function stripBoneyards(
  rawLines: string[],
  warnings: ParseWarning[]
): { lines: NumberedLine[]; boneyardBlocks: BoneyardBlock[] } {
  const full = rawLines.join('\n');
  const boneyardBlocks: BoneyardBlock[] = [];
  let out = '';
  let i = 0;
  let lineNo = 1;
  const len = full.length;

  while (i < len) {
    if (full[i] === '/' && full[i + 1] === '*') {
      const startLine = lineNo;
      i += 2;
      const startContent = i;
      let closed = false;
      let newlinesInside = 0;
      while (i < len) {
        if (full[i] === '*' && full[i + 1] === '/') {
          const body = full.slice(startContent, i);
          boneyardBlocks.push({
            text: body.trim(),
            lineStart: startLine,
            lineEnd: lineNo,
          });
          i += 2;
          closed = true;
          break;
        }
        if (full[i] === '\n') {
          lineNo += 1;
          newlinesInside += 1;
        }
        i += 1;
      }
      if (!closed) {
        const body = full.slice(startContent);
        boneyardBlocks.push({
          text: body.trim(),
          lineStart: startLine,
          lineEnd: lineNo,
        });
        warnings.push({
          code: 'UNCLOSED_BONEYARD',
          severity: 'warning',
          line: startLine,
          message: `Unclosed boneyard comment "/*" started at line ${startLine} reached EOF.`,
        });
      }
      // Mark stripped boneyard lines with a sentinel so we preserve exact line numbers
      // while removing boneyard-only lines cleanly without phantom blank lines
      for (let n = 0; n < newlinesInside; n++) {
        out += '\uE00F\n';
      }
      out += '\uE00F';
    } else {
      if (full[i] === '\n') lineNo += 1;
      out += full[i]!;
      i += 1;
    }
  }

  const splitOut = out.split('\n');
  const numbered: NumberedLine[] = [];
  for (let idx = 0; idx < splitOut.length; idx++) {
    const raw = splitOut[idx]!;
    if (raw.includes('\uE00F')) {
      const cleaned = raw.replaceAll('\uE00F', '');
      // Drop line completely if it was purely boneyard content
      if (cleaned.trim() === '') continue;
      numbered.push({ text: cleaned, lineNo: idx + 1 });
    } else {
      numbered.push({ text: raw, lineNo: idx + 1 });
    }
  }

  return { lines: numbered, boneyardBlocks };
}

function extractInlineNotes(
  text: string,
  lineNo: number,
  warnings: ParseWarning[]
): { cleanedText: string; inlineNotes: string[] } {
  const inlineNotes: string[] = [];
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === '[' && text[i + 1] === '[') {
      const closeIdx = text.indexOf(']]', i + 2);
      const doubleNewlineIdx = text.indexOf('\n\n', i + 2);
      // E16: Never cross double-newline boundary
      if (closeIdx !== -1 && (doubleNewlineIdx === -1 || closeIdx < doubleNewlineIdx)) {
        const noteText = text.slice(i + 2, closeIdx).trim();
        if (noteText) inlineNotes.push(noteText);
        i = closeIdx + 2;
        continue;
      } else {
        warnings.push({
          code: 'UNCLOSED_NOTE',
          severity: 'warning',
          line: lineNo,
          message: `Unclosed [[Note]] at line ${lineNo}; kept as literal text.`,
        });
        out += '[[';
        i += 2;
        continue;
      }
    }
    out += text[i]!;
    i += 1;
  }
  return { cleanedText: out, inlineNotes };
}

function parseTitlePage(lines: NumberedLine[]): { titlePage: TitlePage; bodyStartIdx: number } {
  const titlePage: TitlePage = { custom: {} };
  if (lines.length === 0) return { titlePage, bodyStartIdx: 0 };

  const keyLineRegex = /^([A-Za-z0-9 _-]+):(.*)$/;
  const firstMatch = lines[0]!.text.match(keyLineRegex);
  if (!firstMatch) return { titlePage, bodyStartIdx: 0 };

  // Avoid mistaking a transition ("CUT TO:") or slugline for a title page
  if (/^(?:INT|EXT|EST|I\/E|FADE|CUT|DISSOLVE|SMASH)/i.test(firstMatch[1]!.trim())) {
    return { titlePage, bodyStartIdx: 0 };
  }

  const rawEntries: Array<{ key: string; values: string[] }> = [];
  let idx = 0;

  while (idx < lines.length) {
    const text = lines[idx]!.text;
    if (isTrulyBlank(text)) {
      idx += 1;
      break;
    }

    const contMatch = text.match(/^(?:\t| {3,})(.*)$/);
    if (contMatch && rawEntries.length > 0) {
      rawEntries[rawEntries.length - 1]!.values.push(contMatch[1]!.trim());
      idx += 1;
      continue;
    }

    const kvMatch = text.match(keyLineRegex);
    if (kvMatch) {
      const key = kvMatch[1]!.trim();
      const val = kvMatch[2]!.trim();
      rawEntries.push({ key, values: val ? [val] : [] });
      idx += 1;
      continue;
    }

    // Not a valid title page block; abort and treat from line 0 as body
    if (rawEntries.length === 0) return { titlePage, bodyStartIdx: 0 };
    break;
  }

  for (const entry of rawEntries) {
    const joined = entry.values.join('\n').trim();
    const lowerKey = entry.key.toLowerCase();
    if (lowerKey === 'title') titlePage.title = joined;
    else if (lowerKey === 'credit') titlePage.credit = joined;
    else if (lowerKey === 'author' || lowerKey === 'authors') {
      titlePage.authors = entry.values
        .flatMap((v) => v.split(/\s*,\s*|\s+&\s+/))
        .map((s) => s.replace(/^&\s+/, '').trim())
        .filter(Boolean);
    } else if (lowerKey === 'source') titlePage.source = joined;
    else if (lowerKey === 'draft date') titlePage.draftDate = joined;
    else if (lowerKey === 'contact') titlePage.contact = joined;
    else if (lowerKey === 'copyright') titlePage.copyright = joined;
    else if (lowerKey === 'notes') titlePage.notes = joined;
    else titlePage.custom[entry.key] = joined;
  }

  return { titlePage, bodyStartIdx: idx };
}

function parseCharacterCue(rawLine: string, forced: boolean): {
  characterName: string;
  characterExtensions: string[];
  isDualDialogue: boolean;
} {
  let working = rawLine.trim();
  if (forced && working.startsWith('@')) {
    working = working.slice(1).trim();
  }

  let isDualDialogue = false;
  if (working.endsWith('^')) {
    isDualDialogue = true;
    working = working.slice(0, -1).trim();
  }

  const extensions: string[] = [];
  const extRegex = /\s*\(([^)]+)\)\s*$/;
  let extMatch: RegExpExecArray | null;
  while ((extMatch = extRegex.exec(working)) !== null) {
    extensions.unshift(extMatch[1]!.trim());
    working = working.slice(0, extMatch.index).trim();
  }

  return {
    characterName: working,
    characterExtensions: extensions,
    isDualDialogue,
  };
}

function isStandardCharacterLine(line: string): boolean {
  let trimmed = line.trim();
  if (!trimmed) return false;
  if (trimmed.endsWith('^')) trimmed = trimmed.slice(0, -1).trim();
  // Strip trailing parenthetical extensions for uppercase check
  const stripped = trimmed.replace(/(?:\s*\([^)]+\))+$/g, '').trim();
  if (!stripped) return false;
  // Must contain at least 1 uppercase ASCII letter and ZERO lowercase ASCII letters (e.g. R2D2 passes, 23 fails)
  return /[A-Z]/.test(stripped) && !/[a-z]/.test(stripped);
}

/**
 * Full 19-element Fountain screenplay parser handling E12, E13, E14, E15, and E16.
 */
export function parseFountain(rawInput: string): ScreenplayAST {
  const normalized = rawInput.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rawLines = normalized.split('\n');
  const warnings: ParseWarning[] = [];

  const { lines, boneyardBlocks } = stripBoneyards(rawLines, warnings);
  const { titlePage, bodyStartIdx } = parseTitlePage(lines);

  const elements: ScreenplayElement[] = [];
  let elCounter = 0;
  let dualDialogueCounter = 0;
  let lastDialogueBlockIndices: number[] = [];

  const pushElement = (
    partial: Omit<ScreenplayElement, 'id'>
  ): number => {
    elCounter += 1;
    const id = `el_${String(elCounter).padStart(4, '0')}`;
    elements.push({ id, ...partial });
    return elements.length - 1;
  };

  let i = bodyStartIdx;
  while (i < lines.length) {
    const curr = lines[i]!;
    const line = curr.text;

    if (isTrulyBlank(line)) {
      i += 1;
      continue;
    }

    const prevBlank = i === bodyStartIdx || isTrulyBlank(lines[i - 1]!.text);
    const nextBlank = i === lines.length - 1 || isTrulyBlank(lines[i + 1]!.text);

    // 1. Standalone Note [[ ... ]] (E15 2-space blank line inside note, E16 never cross double newline)
    if (line.trimStart().startsWith('[[')) {
      const startIdx = i;
      const startLineNo = curr.lineNo;
      const collected: string[] = [line];
      let closed = line.includes(']]');
      let j = i;
      while (!closed && j + 1 < lines.length) {
        const nextLine = lines[j + 1]!.text;
        // E16: stop at truly empty double-newline boundary (allowing >=2-space E15 lines)
        if (isDialogueTerminator(nextLine)) {
          break;
        }
        j += 1;
        collected.push(nextLine);
        if (nextLine.includes(']]')) {
          closed = true;
          break;
        }
      }
      const joined = collected.join('\n');
      const trimmedJoined = joined.trim();
      if (closed && trimmedJoined.startsWith('[[') && trimmedJoined.endsWith(']]')) {
        const noteInner = trimmedJoined.slice(2, -2).trim();
        pushElement({
          type: 'note',
          text: noteInner,
          rawText: joined,
          lineStart: startLineNo,
          lineEnd: lines[j]!.lineNo,
        });
        i = j + 1;
        continue;
      } else if (!closed) {
        warnings.push({
          code: 'UNCLOSED_NOTE',
          severity: 'warning',
          line: startLineNo,
          message: `Unclosed [[Note]] at line ${startLineNo} did not close before paragraph break; degraded to Action.`,
        });
        // Fall through to Action at startIdx
        i = startIdx;
      }
    }

    // 2. Page Break ===
    if (/^\s*={3,}\s*$/.test(line)) {
      lastDialogueBlockIndices = [];
      pushElement({
        type: 'page_break',
        text: '',
        rawText: line,
        lineStart: curr.lineNo,
        lineEnd: curr.lineNo,
      });
      i += 1;
      continue;
    }

    // 3. Section #..######
    const sectionMatch = line.match(/^(#{1,6})\s*(.+?)\s*$/);
    if (sectionMatch) {
      lastDialogueBlockIndices = [];
      pushElement({
        type: 'section',
        text: sectionMatch[2]!.trim(),
        rawText: line,
        lineStart: curr.lineNo,
        lineEnd: curr.lineNo,
        sectionDepth: sectionMatch[1]!.length,
      });
      i += 1;
      continue;
    }

    // 4. Synopsis =
    const synMatch = line.match(/^=(?!=)\s*(.*)$/);
    if (synMatch) {
      lastDialogueBlockIndices = [];
      pushElement({
        type: 'synopsis',
        text: synMatch[1]!.trim(),
        rawText: line,
        lineStart: curr.lineNo,
        lineEnd: curr.lineNo,
      });
      i += 1;
      continue;
    }

    // 5. Centered Text > ... < (MUST come before Transition >)
    const centerMatch = line.match(/^\s*>\s*(.*?)\s*<\s*$/);
    if (centerMatch) {
      lastDialogueBlockIndices = [];
      const startLineNo = curr.lineNo;
      const rawLinesCentered: string[] = [line];
      const textLines: string[] = [centerMatch[1]!.trim()];
      let endLineNo = curr.lineNo;
      while (i + 1 < lines.length) {
        const nextCenter = lines[i + 1]!.text.match(/^\s*>\s*(.*?)\s*<\s*$/);
        if (!nextCenter) break;
        i += 1;
        rawLinesCentered.push(lines[i]!.text);
        textLines.push(nextCenter[1]!.trim());
        endLineNo = lines[i]!.lineNo;
      }
      const rawJoined = textLines.join('\n');
      const { cleanedText, inlineNotes } = extractInlineNotes(rawJoined, startLineNo, warnings);
      const emph = parseInlineEmphasis(cleanedText);
      pushElement({
        type: 'centered',
        text: emph.plainText,
        rawText: rawLinesCentered.join('\n'),
        lineStart: startLineNo,
        lineEnd: endLineNo,
        runs: emph.runs,
        inlineNotes: inlineNotes.length > 0 ? inlineNotes : undefined,
      });
      i += 1;
      continue;
    }

    // 6. Forced Action ! (E13)
    if (line.startsWith('!')) {
      lastDialogueBlockIndices = [];
      const body = line.slice(1);
      const { cleanedText, inlineNotes } = extractInlineNotes(body, curr.lineNo, warnings);
      const emph = parseInlineEmphasis(cleanedText);
      if (emph.hasUnclosedMarker) {
        warnings.push({
          code: 'UNCLOSED_EMPHASIS',
          severity: 'warning',
          line: curr.lineNo,
          message: `Unclosed emphasis marker at line ${curr.lineNo} preserved as literal text.`,
        });
      }
      pushElement({
        type: 'action',
        text: emph.plainText,
        rawText: line.replace(/\t/g, '    '),
        lineStart: curr.lineNo,
        lineEnd: curr.lineNo,
        forced: true,
        runs: emph.runs,
        inlineNotes: inlineNotes.length > 0 ? inlineNotes : undefined,
      });
      i += 1;
      continue;
    }

    // 7. Lyrics ~
    if (line.startsWith('~')) {
      lastDialogueBlockIndices = [];
      const body = line.slice(1).trimStart();
      const { cleanedText, inlineNotes } = extractInlineNotes(body, curr.lineNo, warnings);
      const emph = parseInlineEmphasis(cleanedText);
      pushElement({
        type: 'lyric',
        text: emph.plainText,
        rawText: line,
        lineStart: curr.lineNo,
        lineEnd: curr.lineNo,
        forced: true,
        runs: emph.runs,
        inlineNotes: inlineNotes.length > 0 ? inlineNotes : undefined,
      });
      i += 1;
      continue;
    }

    // 8. Scene Heading (Standard & Forced '.') — E12 guards against '...' ellipsis
    const forcedHeadingMatch = prevBlank
      ? line.match(/^\.(?!\.)([A-Za-z0-9\u00C0-\uFFFF].*)$/)
      : null;
    const stdHeadingMatch =
      prevBlank && /^(?:INT\.\/EXT|INT\/EXT|I\/E|INT|EXT|EST)(?:\.|\s).*/i.test(line.trim());

    if (forcedHeadingMatch || stdHeadingMatch) {
      lastDialogueBlockIndices = [];
      let rawHeading = forcedHeadingMatch ? forcedHeadingMatch[1]!.trim() : line.trim();
      let sceneNumber: string | undefined;
      const numMatch = rawHeading.match(/\s+#([A-Za-z0-9.-]+)#\s*$/);
      if (numMatch) {
        sceneNumber = numMatch[1]!;
        rawHeading = rawHeading.slice(0, numMatch.index).trim();
      }
      const { cleanedText, inlineNotes } = extractInlineNotes(rawHeading, curr.lineNo, warnings);
      pushElement({
        type: 'scene_heading',
        text: cleanedText.trim(),
        rawText: line,
        lineStart: curr.lineNo,
        lineEnd: curr.lineNo,
        forced: Boolean(forcedHeadingMatch),
        sceneNumber,
        inlineNotes: inlineNotes.length > 0 ? inlineNotes : undefined,
      });
      i += 1;
      continue;
    }

    // 9. Transition (Forced '>' & Standard 'TO:')
    const forcedTransMatch = line.match(/^\s*>\s*([^<].*)$/);
    if (forcedTransMatch && !line.trimEnd().endsWith('<')) {
      lastDialogueBlockIndices = [];
      pushElement({
        type: 'transition',
        text: forcedTransMatch[1]!.trim(),
        rawText: line,
        lineStart: curr.lineNo,
        lineEnd: curr.lineNo,
        forced: true,
      });
      i += 1;
      continue;
    }

    // Standard transition: prevBlank && nextBlank && ends with TO: (NO trailing whitespace!)
    if (prevBlank && nextBlank && /^[A-Z0-9\s.'"-]+TO:$/.test(line)) {
      lastDialogueBlockIndices = [];
      pushElement({
        type: 'transition',
        text: line.trim(),
        rawText: line,
        lineStart: curr.lineNo,
        lineEnd: curr.lineNo,
      });
      i += 1;
      continue;
    }

    // 10. Character (Forced '@' E14 & Standard ALL-CAPS) + Dual Dialogue '^' + Dialogue Block (E15)
    const forcedCharMatch = prevBlank && !nextBlank && line.trimStart().startsWith('@');
    const stdCharMatch = prevBlank && !nextBlank && isStandardCharacterLine(line);

    if (forcedCharMatch || stdCharMatch) {
      const parsedChar = parseCharacterCue(line, forcedCharMatch);
      let dualGroupId: string | undefined;
      let dualPos: 'left' | 'right' | undefined;

      if (parsedChar.isDualDialogue && lastDialogueBlockIndices.length > 0) {
        dualDialogueCounter += 1;
        dualGroupId = `dd_${String(dualDialogueCounter).padStart(2, '0')}`;
        dualPos = 'right';
        for (const prevIdx of lastDialogueBlockIndices) {
          const prevEl = elements[prevIdx];
          if (prevEl) {
            prevEl.isDualDialogue = true;
            prevEl.dualDialogueGroupId = dualGroupId;
            prevEl.dualDialoguePosition = 'left';
          }
        }
      }

      const currentBlockIndices: number[] = [];
      const charIdx = pushElement({
        type: 'character',
        text: parsedChar.characterName,
        rawText: line,
        lineStart: curr.lineNo,
        lineEnd: curr.lineNo,
        forced: forcedCharMatch || undefined,
        characterName: parsedChar.characterName,
        characterExtensions:
          parsedChar.characterExtensions.length > 0
            ? parsedChar.characterExtensions
            : undefined,
        isDualDialogue: parsedChar.isDualDialogue || undefined,
        dualDialogueGroupId: dualGroupId,
        dualDialoguePosition: dualPos,
      });
      currentBlockIndices.push(charIdx);

      // Consume Dialogue Block until truly empty terminator line (E15 preserves 2-space blank lines!)
      i += 1;
      let pendingDialogueLines: NumberedLine[] = [];

      const flushPendingDialogue = () => {
        if (pendingDialogueLines.length === 0) return;
        const rawJoined = pendingDialogueLines.map((l) => l.text).join('\n');
        const startNo = pendingDialogueLines[0]!.lineNo;
        const endNo = pendingDialogueLines[pendingDialogueLines.length - 1]!.lineNo;
        const { cleanedText, inlineNotes } = extractInlineNotes(rawJoined, startNo, warnings);
        const emph = parseInlineEmphasis(cleanedText);
        if (emph.hasUnclosedMarker) {
          warnings.push({
            code: 'UNCLOSED_EMPHASIS',
            severity: 'warning',
            line: startNo,
            message: `Unclosed emphasis marker in dialogue at line ${startNo} preserved as literal text.`,
          });
        }
        const dIdx = pushElement({
          type: 'dialogue',
          text: emph.plainText,
          rawText: rawJoined,
          lineStart: startNo,
          lineEnd: endNo,
          runs: emph.runs,
          inlineNotes: inlineNotes.length > 0 ? inlineNotes : undefined,
          characterName: parsedChar.characterName,
          isDualDialogue: parsedChar.isDualDialogue || undefined,
          dualDialogueGroupId: dualGroupId,
          dualDialoguePosition: dualPos,
        });
        currentBlockIndices.push(dIdx);
        pendingDialogueLines = [];
      };

      while (i < lines.length && !isDialogueTerminator(lines[i]!.text)) {
        const dLineObj = lines[i]!;
        const dText = dLineObj.text;

        // E15: 2+ spaces or tabs line inside dialogue continues the SAME dialogue element
        if (/^(?: {2,}|\t+)$/.test(dText)) {
          pendingDialogueLines.push({ text: '', lineNo: dLineObj.lineNo });
          i += 1;
          continue;
        }

        // Lyric inside dialogue
        if (dText.startsWith('~')) {
          flushPendingDialogue();
          const lIdx = pushElement({
            type: 'lyric',
            text: dText.slice(1).trimStart(),
            rawText: dText,
            lineStart: dLineObj.lineNo,
            lineEnd: dLineObj.lineNo,
            characterName: parsedChar.characterName,
            dualDialogueGroupId: dualGroupId,
            dualDialoguePosition: dualPos,
          });
          currentBlockIndices.push(lIdx);
          i += 1;
          continue;
        }

        // Parenthetical (...)
        if (/^\s*\((.+)\)\s*$/.test(dText)) {
          flushPendingDialogue();
          const pIdx = pushElement({
            type: 'parenthetical',
            text: dText.trim(),
            rawText: dText,
            lineStart: dLineObj.lineNo,
            lineEnd: dLineObj.lineNo,
            characterName: parsedChar.characterName,
            dualDialogueGroupId: dualGroupId,
            dualDialoguePosition: dualPos,
          });
          currentBlockIndices.push(pIdx);
          i += 1;
          continue;
        }

        pendingDialogueLines.push(dLineObj);
        i += 1;
      }
      flushPendingDialogue();
      lastDialogueBlockIndices = currentBlockIndices;
      continue;
    }

    // 11. Default Fallback: Action (preserves indentation & literal typewriter punctuation)
    lastDialogueBlockIndices = [];
    const { cleanedText, inlineNotes } = extractInlineNotes(line, curr.lineNo, warnings);
    const emph = parseInlineEmphasis(cleanedText);
    if (emph.hasUnclosedMarker) {
      warnings.push({
        code: 'UNCLOSED_EMPHASIS',
        severity: 'warning',
        line: curr.lineNo,
        message: `Unclosed emphasis marker at line ${curr.lineNo} preserved as literal text.`,
      });
    }
    pushElement({
      type: 'action',
      text: emph.plainText,
      rawText: line.replace(/\t/g, '    '),
      lineStart: curr.lineNo,
      lineEnd: curr.lineNo,
      runs: emph.runs,
      inlineNotes: inlineNotes.length > 0 ? inlineNotes : undefined,
    });
    i += 1;
  }

  const { scenes, stats } = buildSceneNodes(elements, rawLines.length);

  return {
    format: 'fountain',
    titlePage,
    elements,
    scenes,
    boneyardBlocks,
    fdxTags: [],
    warnings,
    stats,
  };
}
