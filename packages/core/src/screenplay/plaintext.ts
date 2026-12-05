import type {
  ParseWarning,
  ScreenplayAST,
  ScreenplayElement,
  ScreenplayFormat,
  TitlePage,
} from '../schemas/index.js';
import { buildSceneNodes } from './ast-builder.js';

const NON_CHARACTER_LABELS = new Set([
  'INT',
  'EXT',
  'EST',
  'I/E',
  'CUT TO',
  'FADE TO',
  'FADE IN',
  'FADE OUT',
  'NOTE',
  'NOTES',
  'SFX',
  'MUSIC',
  'BGM',
  'TITLE',
  'TITLE CARD',
  'SUPER',
  'CHYRON',
  'AUTHOR',
  'SCENE',
  'ACT',
  'CAMERA',
  'SHOT',
  'ANGLE',
  'TIME',
  'LOCATION',
]);

const SUSPICIOUS_ACTION_WORDS =
  /\b(EXPLOSION|CRASHES|SLAMS|ENTERS|EXITS|RUNS|WALKS|FADES|CUTS|SILENCE|DARKNESS|GUNSHOT|ALARM|SCREAMS|THUNDER|SHATTERS|FLASHES|ROCKS)\b/;

function stripMarkdownWrappers(line: string): string {
  let out = line.trim();
  // Strip Markdown heading prefix when followed by slugline or Scene N
  out = out.replace(/^#{1,6}\s+(?=(?:Scene\s+\d+|INT|EXT|EST|I\/E))/i, '');
  // Strip full-line bold/italic wrappers (**INT. LAB - NIGHT** or *EXT. ALLEY - DAY*)
  const boldWrap = out.match(/^\*\*(.+)\*\*$/);
  if (boldWrap) out = boldWrap[1]!.trim();
  const italicWrap = out.match(/^\*([^*]+)\*$/);
  if (italicWrap) out = italicWrap[1]!.trim();
  return out;
}

/**
 * Plain-Text and Markdown heuristic screenplay parser with E13 ALL-CAPS action guard
 * and automatic default scene synthesis for slugline-free treatments.
 */
export function parsePlaintextScreenplay(
  rawInput: string,
  format: Extract<ScreenplayFormat, 'markdown' | 'plaintext'> = 'plaintext'
): ScreenplayAST {
  const normalized = rawInput.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  const warnings: ParseWarning[] = [];
  const elements: ScreenplayElement[] = [];
  const titlePage: TitlePage = { custom: {} };
  let elCounter = 0;

  const pushEl = (partial: Omit<ScreenplayElement, 'id'>) => {
    elCounter += 1;
    elements.push({ id: `el_${String(elCounter).padStart(4, '0')}`, ...partial });
  };

  let i = 0;
  // Capture optional Markdown H1 title at top
  if (format === 'markdown' && lines[0]?.trim().startsWith('# ')) {
    const h1Text = lines[0].trim().slice(2).trim();
    if (!/^(?:Scene\s+\d+|INT|EXT|EST)/i.test(h1Text)) {
      titlePage.title = h1Text;
      i = 1;
    }
  }

  while (i < lines.length) {
    const rawLine = lines[i]!;
    const trimmedRaw = rawLine.trim();
    if (!trimmedRaw) {
      i += 1;
      continue;
    }

    // 0. Leading Markdown bullet metadata before first screenplay element (e.g. "- **Client**: ...")
    if (format === 'markdown' && elements.length === 0) {
      const metaBullet = trimmedRaw.match(/^[-+*]\s+\*\*([^*:]{1,40})\*\*\s*:\s*(.+)$/);
      if (metaBullet) {
        titlePage.custom[metaBullet[1]!.trim()] = metaBullet[2]!.trim();
        i += 1;
        continue;
      }
    }

    const cleaned = format === 'markdown' ? stripMarkdownWrappers(rawLine) : trimmedRaw;

    // 1. Scene Heading
    const scenePrefix = cleaned.match(/^Scene\s+(\d+[A-Za-z]?)\s*[:.-]\s*(.+)$/i);
    if (scenePrefix) {
      const sceneNum = scenePrefix[1]!;
      const rest = scenePrefix[2]!.trim();
      if (!/^(?:INT\.\/EXT|INT\/EXT|I\/E|INT|EXT|EST)(?:\.|\s)/i.test(rest)) {
        let look = i + 1;
        while (look < lines.length && lines[look]!.trim() === '') {
          look += 1;
        }
        if (look < lines.length) {
          const nextRaw = lines[look]!;
          const nextCleaned =
            format === 'markdown' ? stripMarkdownWrappers(nextRaw) : nextRaw.trim();
          if (/^(?:INT\.\/EXT|INT\/EXT|I\/E|INT|EXT|EST)(?:\.|\s).+/i.test(nextCleaned)) {
            pushEl({
              type: 'scene_heading',
              text: nextCleaned,
              rawText: nextRaw,
              lineStart: look + 1,
              lineEnd: look + 1,
              sceneNumber: sceneNum,
            });
            i = look + 1;
            continue;
          }
        }
      }
      pushEl({
        type: 'scene_heading',
        text: rest,
        rawText: rawLine,
        lineStart: i + 1,
        lineEnd: i + 1,
        sceneNumber: sceneNum,
      });
      i += 1;
      continue;
    }
    if (/^(?:INT\.\/EXT|INT\/EXT|I\/E|INT|EXT|EST)(?:\.|\s).+/i.test(cleaned)) {
      pushEl({
        type: 'scene_heading',
        text: cleaned,
        rawText: rawLine,
        lineStart: i + 1,
        lineEnd: i + 1,
      });
      i += 1;
      continue;
    }

    // 2. Transition
    if (/^(?:CUT TO:|FADE OUT\.|FADE IN:|FADE TO:|DISSOLVE TO:|SMASH CUT TO:)$/i.test(cleaned)) {
      pushEl({
        type: 'transition',
        text: cleaned.toUpperCase(),
        rawText: rawLine,
        lineStart: i + 1,
        lineEnd: i + 1,
      });
      i += 1;
      continue;
    }

    // 3. Stage / Chat Colon Dialogue Pattern: "MARA (quietly): We should move." / "**ARIA:** Hello."
    const colonMatch = trimmedRaw.match(
      /^\*{0,2}([A-Za-z0-9\u00C0-\uFFFF][A-Za-z0-9\u00C0-\uFFFF .'-]{0,29}?)\*{0,2}(?:\s*\(([^)]+)\))?\*{0,2}\s*:\*{0,2}\s+(.+)$/
    );
    if (colonMatch) {
      const candidateName = colonMatch[1]!.trim();
      const paren = colonMatch[2]?.trim();
      const spoken = colonMatch[3]!.trim();
      if (!NON_CHARACTER_LABELS.has(candidateName.toUpperCase())) {
        pushEl({
          type: 'character',
          text: candidateName.toUpperCase(),
          rawText: rawLine,
          lineStart: i + 1,
          lineEnd: i + 1,
          characterName: candidateName.toUpperCase(),
        });
        if (paren) {
          pushEl({
            type: 'parenthetical',
            text: `(${paren})`,
            rawText: `(${paren})`,
            lineStart: i + 1,
            lineEnd: i + 1,
            characterName: candidateName.toUpperCase(),
          });
        }
        pushEl({
          type: 'dialogue',
          text: spoken,
          rawText: spoken,
          lineStart: i + 1,
          lineEnd: i + 1,
          characterName: candidateName.toUpperCase(),
        });
        i += 1;
        continue;
      }
    }

    const prevBlank = i === 0 || lines[i - 1]!.trim() === '';
    const nextLineTrimmed = i + 1 < lines.length ? lines[i + 1]!.trim() : '';
    const nextNonBlank = nextLineTrimmed !== '';
    const isMarkdownHeading = /^#{1,6}\s/.test(trimmedRaw);
    const isMarkdownListItem = /^[-+*]\s/.test(trimmedRaw);

    // 3b. Standalone Multi-Line Colon-Terminated Speaker Cue: "**ARIA:**", "*Aria:*", "**Aria (V.O.):**", "ARIA:"
    if (nextNonBlank && !isMarkdownHeading && !isMarkdownListItem) {
      const nextIsStructural =
        /^#{1,6}\s/.test(nextLineTrimmed) ||
        /^(?:Scene\s+\d+[A-Za-z]?\s*[:.-]|(?:INT\.\/EXT|INT\/EXT|I\/E|INT|EXT|EST)(?:\.|\s))/i.test(
          nextLineTrimmed
        ) ||
        /^(?:CUT TO:|FADE OUT\.|FADE IN:|FADE TO:|DISSOLVE TO:|SMASH CUT TO:)$/i.test(
          nextLineTrimmed
        );

      const standaloneColonMatch = !nextIsStructural
        ? trimmedRaw.match(
            /^(\*{1,2})?([A-Za-z0-9\u00C0-\uFFFF][A-Za-z0-9\u00C0-\uFFFF .'-]{0,29}?)(?:\*{1,2})?((?:\s*\([^)]+\))*)(?:\*{1,2})?\s*:(?:\*{1,2})?$/
          )
        : null;

      if (standaloneColonMatch) {
        const hasEmphasisMarker = Boolean(standaloneColonMatch[1]);
        const rawCandidate = standaloneColonMatch[2]!.trim();
        const extRaw = standaloneColonMatch[3] ?? '';
        const upperName = rawCandidate.toUpperCase();
        const characterExtensions: string[] = [];
        const extRegex = /\(([^)]+)\)/g;
        let extHit: RegExpExecArray | null;
        while ((extHit = extRegex.exec(extRaw)) !== null) {
          const ext = extHit[1]!.trim();
          if (ext) characterExtensions.push(ext);
        }

        const isAllCapsCandidate = /[A-Z]/.test(rawCandidate) && !/[a-z]/.test(rawCandidate);
        const words = upperName.split(/\s+/);
        const isTransitionLike =
          /\bTO$/.test(upperName) ||
          /^(?:FADE\s+(?:IN|OUT|TO)|CUT\s+TO|DISSOLVE\s+TO|SMASH\s+CUT\s+TO)$/.test(upperName);

        const isAllowedStandaloneCue =
          (prevBlank || hasEmphasisMarker || isAllCapsCandidate || characterExtensions.length > 0) &&
          words.length <= 4 &&
          !/[!?]$/.test(upperName) &&
          !NON_CHARACTER_LABELS.has(upperName) &&
          !isTransitionLike &&
          !/^SCENE\s+\d/.test(upperName) &&
          !SUSPICIOUS_ACTION_WORDS.test(upperName);

        if (isAllowedStandaloneCue) {
          pushEl({
            type: 'character',
            text: upperName,
            rawText: rawLine,
            lineStart: i + 1,
            lineEnd: i + 1,
            characterName: upperName,
            ...(characterExtensions.length > 0 ? { characterExtensions } : {}),
          });
          i += 1;
          while (i < lines.length && lines[i]!.trim() !== '') {
            const dLine = lines[i]!.trim();
            if (/^\((.+)\)$/.test(dLine)) {
              pushEl({
                type: 'parenthetical',
                text: dLine,
                rawText: lines[i]!,
                lineStart: i + 1,
                lineEnd: i + 1,
                characterName: upperName,
              });
            } else {
              pushEl({
                type: 'dialogue',
                text: dLine,
                rawText: lines[i]!,
                lineStart: i + 1,
                lineEnd: i + 1,
                characterName: upperName,
              });
            }
            i += 1;
          }
          continue;
        }
      }
    }

    // 4. Standard ALL-CAPS Character Cue with E13 Suspicious ALL-CAPS Action Guard
    const cleanedNoColon = cleaned.replace(/:+$/, '').trim();
    const capsExtensions: string[] = [];
    const capsExtTailMatch = cleanedNoColon.match(/((?:\s*\([^)]+\))+)$/);
    if (capsExtTailMatch) {
      const extRegex = /\(([^)]+)\)/g;
      let extHit: RegExpExecArray | null;
      while ((extHit = extRegex.exec(capsExtTailMatch[1]!)) !== null) {
        const ext = extHit[1]!.trim();
        if (ext) capsExtensions.push(ext);
      }
    }
    const strippedForCaps = cleanedNoColon.replace(/(?:\s*\([^)]+\))+$/g, '').trim();
    const isAllCaps =
      !isMarkdownHeading &&
      strippedForCaps.length > 0 &&
      /[A-Z]/.test(strippedForCaps) &&
      !/[a-z]/.test(strippedForCaps) &&
      !NON_CHARACTER_LABELS.has(strippedForCaps);

    if (prevBlank && nextNonBlank && isAllCaps) {
      const words = strippedForCaps.split(/\s+/);
      const isSuspiciousAction =
        words.length > 4 ||
        /[.!?]$/.test(strippedForCaps) ||
        SUSPICIOUS_ACTION_WORDS.test(strippedForCaps);

      if (isSuspiciousAction) {
        warnings.push({
          code: 'AMBIGUOUS_ALLCAPS_ACTION',
          severity: 'warning',
          line: i + 1,
          confidence: 0.65,
          message: `Line ${i + 1} ("${cleaned}") looks like an ALL-CAPS action line rather than a character cue; kept as Action (prefix with "!" in Fountain to force).`,
        });
        pushEl({
          type: 'action',
          text: cleaned,
          rawText: rawLine,
          lineStart: i + 1,
          lineEnd: i + 1,
        });
        i += 1;
        continue;
      }

      pushEl({
        type: 'character',
        text: strippedForCaps,
        rawText: rawLine,
        lineStart: i + 1,
        lineEnd: i + 1,
        characterName: strippedForCaps,
        ...(capsExtensions.length > 0 ? { characterExtensions: capsExtensions } : {}),
      });
      i += 1;
      while (i < lines.length && lines[i]!.trim() !== '') {
        const dLine = lines[i]!.trim();
        if (/^\((.+)\)$/.test(dLine)) {
          pushEl({
            type: 'parenthetical',
            text: dLine,
            rawText: lines[i]!,
            lineStart: i + 1,
            lineEnd: i + 1,
            characterName: strippedForCaps,
          });
        } else {
          pushEl({
            type: 'dialogue',
            text: dLine,
            rawText: lines[i]!,
            lineStart: i + 1,
            lineEnd: i + 1,
            characterName: strippedForCaps,
          });
        }
        i += 1;
      }
      continue;
    }

    // 5. Fallback Action
    pushEl({
      type: 'action',
      text: cleaned,
      rawText: rawLine,
      lineStart: i + 1,
      lineEnd: i + 1,
    });
    i += 1;
  }

  // Synthesize default scene if treatment had no explicit sluglines
  const hasExplicitHeading = elements.some((e) => e.type === 'scene_heading');
  if (!hasExplicitHeading && elements.length > 0) {
    warnings.push({
      code: 'SYNTHESIZED_DEFAULT_SCENE',
      severity: 'info',
      line: 1,
      message:
        'No explicit scene headings found; synthesized default scene "INT./EXT. UNSPECIFIED LOCATION - DAY".',
    });
  }

  const { scenes, stats } = buildSceneNodes(elements, lines.length);

  return {
    format,
    titlePage,
    elements,
    scenes,
    boneyardBlocks: [],
    fdxTags: [],
    warnings,
    stats,
  };
}
