import type {
  FdxConversionFidelityReport,
  FdxTagEntry,
  ParseWarning,
  ScreenplayAST,
  ScreenplayElement,
  TextRun,
  TitlePage,
} from '../schemas/index.js';
import { buildSceneNodes } from './ast-builder.js';
import {
  getChildElements,
  getTextContent,
  parseXml,
  type XmlNode,
  XmlParseError,
} from './xml-lite.js';

function parseFdxLengthToEighths(lengthStr?: string): number | undefined {
  if (!lengthStr) return undefined;
  const trimmed = lengthStr.trim();
  // Formats: "4/8", "1 3/8", "2", "1/8"
  const mixed = trimmed.match(/^(\d+)\s+(\d+)\/8$/);
  if (mixed) {
    return Number.parseInt(mixed[1]!, 10) * 8 + Number.parseInt(mixed[2]!, 10);
  }
  const frac = trimmed.match(/^(\d+)\/8$/);
  if (frac) {
    return Math.max(1, Number.parseInt(frac[1]!, 10));
  }
  const whole = trimmed.match(/^(\d+)$/);
  if (whole) {
    return Math.max(1, Number.parseInt(whole[1]!, 10) * 8);
  }
  return undefined;
}

function parseStyleTokens(styleAttr?: string): {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
} {
  if (!styleAttr) return {};
  const tokens = styleAttr.toLowerCase().split(/[+,\s]+/);
  return {
    bold: tokens.includes('bold') ? true : undefined,
    italic: tokens.includes('italic') ? true : undefined,
    underline: tokens.includes('underline') ? true : undefined,
  };
}

function parseCharacterText(raw: string): { name: string; extensions: string[] } {
  let working = raw.trim();
  const extensions: string[] = [];
  const extRegex = /\s*\(([^)]+)\)\s*$/;
  let m: RegExpExecArray | null;
  while ((m = extRegex.exec(working)) !== null) {
    extensions.unshift(m[1]!.trim());
    working = working.slice(0, m.index).trim();
  }
  return { name: working, extensions };
}

function parseFdxTitlePage(root: XmlNode): TitlePage {
  const titlePage: TitlePage = { custom: {} };
  const tpNode = getChildElements(root, 'TitlePage')[0];
  if (!tpNode) return titlePage;
  const contentNode = getChildElements(tpNode, 'Content')[0];
  if (!contentNode) return titlePage;

  const lines = getChildElements(contentNode, 'Paragraph')
    .map((p) =>
      getChildElements(p, 'Text')
        .map((t) => getTextContent(t))
        .join('')
        .trim()
    )
    .filter(Boolean);

  if (lines.length === 0) return titlePage;
  titlePage.title = lines[0];

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^(?:written\s+by|screenplay\s+by|by)$/i.test(line)) {
      titlePage.credit = line;
      if (lines[i + 1]) {
        titlePage.authors = [lines[i + 1]!];
        i += 1;
      }
    } else if (/draft|revised|\d{4}/i.test(line) && !titlePage.draftDate) {
      titlePage.draftDate = line;
    } else if (/©|copyright/i.test(line)) {
      titlePage.copyright = line;
    } else if (/@|\b\d{3}[-.\s]\d{3}\b/i.test(line)) {
      titlePage.contact = line;
    }
  }

  return titlePage;
}

/**
 * Pure-JS Final Draft (.fdx) XML parser producing ScreenplayAST + FdxConversionFidelityReport.
 * Handles <Paragraph>, <Text>, <DualDialogue>, <SceneProperties Length="X/8">,
 * <ScriptNote>, <TagData>, OMITTED scenes (E17), and exact line/col XML errors.
 */
export function parseFdx(rawXml: string): ScreenplayAST {
  const totalLines = rawXml.replace(/\r\n/g, '\n').split('\n').length;
  const warnings: ParseWarning[] = [];

  let root: XmlNode;
  try {
    root = parseXml(rawXml);
  } catch (err) {
    const xmlErr = err instanceof XmlParseError ? err : null;
    warnings.push({
      code: 'FDX_XML_PARSE_ERROR',
      severity: 'error',
      line: xmlErr?.line ?? 1,
      column: xmlErr?.column ?? 1,
      message: err instanceof Error ? err.message : 'Malformed FDX XML',
    });
    return {
      format: 'fdx',
      titlePage: { custom: {} },
      elements: [],
      scenes: [],
      boneyardBlocks: [],
      fdxTags: [],
      warnings,
      fidelityReport: {
        fdxVersion: 'unknown',
        documentType: 'unknown',
        preserved: [],
        approximated: [],
        dropped: [{ feature: 'Malformed XML', count: 1, reason: warnings[0]!.message }],
        omittedScenesCount: 0,
        dualDialogueCount: 0,
        scriptNotesCount: 0,
        revisionIdsFound: [],
        lockedPageNumbersPreserved: false,
      },
      stats: {
        totalLines,
        totalScenes: 0,
        activeScenes: 0,
        omittedScenes: 0,
        dialogueLineCount: 0,
        estimatedPageEighths: 0,
        estimatedTotalDurationSec: 0,
      },
    };
  }

  if (root.tag !== 'FinalDraft') {
    warnings.push({
      code: 'FDX_INVALID_ROOT',
      severity: 'error',
      line: root.line,
      column: root.column,
      message: `Expected root element <FinalDraft>, found <${root.tag}>.`,
    });
  }

  const fdxVersion = root.attributes.Version ?? '1';
  const documentType = root.attributes.DocumentType ?? 'Script';
  const titlePage = parseFdxTitlePage(root);

  const preservedCounts = new Map<string, number>();
  const approximatedCounts = new Map<string, { count: number; note: string }>();
  const droppedCounts = new Map<string, { count: number; reason: string }>();
  const revisionIds = new Set<string>();

  const incPreserved = (key: string) =>
    preservedCounts.set(key, (preservedCounts.get(key) ?? 0) + 1);
  const incApprox = (key: string, note: string) => {
    const cur = approximatedCounts.get(key);
    approximatedCounts.set(key, { count: (cur?.count ?? 0) + 1, note });
  };
  const incDropped = (key: string, reason: string) => {
    const cur = droppedCounts.get(key);
    droppedCounts.set(key, { count: (cur?.count ?? 0) + 1, reason });
  };

  // Parse <TagData>
  const categoryMap = new Map<string, string>();
  const defMap = new Map<string, { category: string; label: string }>();
  const tagNumberToDefId = new Map<string, string>();
  const tagSceneMap = new Map<string, Set<string>>();

  const tagDataNode = getChildElements(root, 'TagData')[0];
  if (tagDataNode) {
    const catsNode = getChildElements(tagDataNode, 'TagCategories')[0];
    if (catsNode) {
      for (const cat of getChildElements(catsNode, 'TagCategory')) {
        if (cat.attributes.Id && cat.attributes.Name) {
          categoryMap.set(cat.attributes.Id, cat.attributes.Name);
        }
      }
    }
    const defsNode = getChildElements(tagDataNode, 'TagDefinitions')[0];
    if (defsNode) {
      for (const def of getChildElements(defsNode, 'TagDefinition')) {
        const id = def.attributes.Id;
        const catName = categoryMap.get(def.attributes.CatId ?? '') ?? 'Uncategorized';
        const label = def.attributes.Label ?? getTextContent(def).trim();
        if (id && label) {
          defMap.set(id, { category: catName, label });
          tagSceneMap.set(id, new Set());
        }
      }
    }
    const tagsNode = getChildElements(tagDataNode, 'Tags')[0];
    if (tagsNode) {
      for (const tag of getChildElements(tagsNode, 'Tag')) {
        const num = tag.attributes.Number;
        const defIdNode =
          getChildElements(tag, 'TagDefId')[0] ?? getChildElements(tag, 'TagId')[0];
        const defId = defIdNode
          ? getTextContent(defIdNode).trim()
          : tag.attributes.TagDefId ?? tag.attributes.TagId;
        if (num && defId) {
          tagNumberToDefId.set(num, defId);
        }
      }
    }
    if (defMap.size > 0) incPreserved('TagData');
  }

  // Classify non-content top-level FDX children for Fidelity Report
  const DROPPABLE_LAYOUT_TAGS: Record<string, string> = {
    PageLayout: 'Print pagination margins and paper geometry are not rendered in video breakdown.',
    HeaderAndFooter: 'Running print headers and footers omitted from shot breakdown.',
    ElementSettings: 'Final Draft visual font/margin styling settings omitted.',
    SmartType: 'Autocomplete dictionaries omitted.',
    SpellCheckIgnoreLists: 'Editor spellcheck dictionary omitted.',
    MoresAndContinueds: 'Page-break MORE/CONT\'D print markers omitted.',
    Macros: 'Final Draft editor macros omitted.',
    Watermarking: 'Print PDF watermark configuration omitted.',
  };

  let lockedPageNumbersPreserved = false;
  for (const child of getChildElements(root)) {
    if (child.tag === 'Content' || child.tag === 'TitlePage' || child.tag === 'TagData') {
      continue;
    }
    if (child.tag === 'LockedPages' || child.tag === 'PageNumbers') {
      lockedPageNumbersPreserved = true;
      incApprox(child.tag, 'Locked page metadata recorded in fidelity report.');
    } else if (child.tag in DROPPABLE_LAYOUT_TAGS) {
      incDropped(child.tag, DROPPABLE_LAYOUT_TAGS[child.tag]!);
    } else if (child.tag === 'ScriptNotes') {
      incPreserved('ScriptNotes');
    } else {
      incDropped(child.tag, `FDX auxiliary node <${child.tag}> not mapped to screenplay AST.`);
    }
  }

  const elements: ScreenplayElement[] = [];
  let elCounter = 0;
  let dualDialogueCount = 0;
  let scriptNotesCount = 0;
  let omittedScenesCount = 0;
  let activeSceneId = 'sc_01';
  let sceneCounter = 0;
  let activeCharacterName: string | undefined;

  const pushEl = (partial: Omit<ScreenplayElement, 'id'>) => {
    elCounter += 1;
    elements.push({ id: `el_${String(elCounter).padStart(4, '0')}`, ...partial });
  };

  const processParagraph = (
    pNode: XmlNode,
    dualContext?: { groupId: string; position: 'left' | 'right' }
  ) => {
    const pType = pNode.attributes.Type ?? 'General';
    const startsNewPage = pNode.attributes.StartsNewPage === 'Yes';

    if (startsNewPage) {
      incApprox('StartsNewPage', 'Mapped StartsNewPage="Yes" to explicit page_break element.');
      pushEl({
        type: 'page_break',
        text: '',
        rawText: '',
        lineStart: pNode.line,
        lineEnd: pNode.line,
        startsNewPage: true,
      });
    }

    const runs: TextRun[] = [];
    let combinedText = '';
    const inlineNotes: string[] = [];

    for (const child of getChildElements(pNode)) {
      if (child.tag === 'Text') {
        const text = getTextContent(child);
        const styles = parseStyleTokens(child.attributes.Style);
        const revId = child.attributes.RevisionID;
        if (revId) revisionIds.add(revId);
        const tagNum = child.attributes.TagNumber;
        if (tagNum) {
          const defId = tagNumberToDefId.get(tagNum);
          if (defId) {
            tagSceneMap.get(defId)?.add(activeSceneId);
          }
        }
        runs.push({
          text,
          ...styles,
          ...(revId ? { revisionId: revId } : {}),
        });
        combinedText += text;
      } else if (child.tag === 'ScriptNote') {
        const noteText = getChildElements(child, 'Paragraph')
          .map((np) =>
            getChildElements(np, 'Text')
              .map((nt) => getTextContent(nt))
              .join('')
              .trim()
          )
          .filter(Boolean)
          .join('\n');
        if (noteText) {
          inlineNotes.push(noteText);
          scriptNotesCount += 1;
          incPreserved('ScriptNote');
        }
      }
    }

    const trimmed = combinedText.trim();
    const commonDual = dualContext
      ? {
          isDualDialogue: true,
          dualDialogueGroupId: dualContext.groupId,
          dualDialoguePosition: dualContext.position,
        }
      : {};

    if (pType === 'Scene Heading') {
      activeCharacterName = undefined;
      sceneCounter += 1;
      activeSceneId = `sc_${String(sceneCounter).padStart(2, '0')}`;
      incPreserved('Scene Heading');

      const spNode = getChildElements(pNode, 'SceneProperties')[0];
      let fdxPageEighths: number | undefined;
      let fdxSceneTitle: string | undefined;
      let fdxArcBeats: Array<{ name: string; text: string }> | undefined;

      if (spNode) {
        fdxPageEighths = parseFdxLengthToEighths(spNode.attributes.Length);
        fdxSceneTitle = spNode.attributes.Title;
        if (spNode.attributes.Page) lockedPageNumbersPreserved = true;
        incPreserved('SceneProperties');
        const arcBeatsContainer = getChildElements(spNode, 'SceneArcBeats')[0];
        if (arcBeatsContainer) {
          fdxArcBeats = getChildElements(arcBeatsContainer, 'SceneArcBeat').map((ab) => ({
            name: ab.attributes.Name ?? 'Beat',
            text: getTextContent(ab).trim(),
          }));
          if (fdxArcBeats.length > 0) incPreserved('SceneArcBeats');
        }
      }

      const isOmitted =
        pNode.attributes.Omitted === 'Yes' ||
        /\bOMITTED\b/i.test(trimmed) ||
        trimmed === '';
      if (isOmitted) omittedScenesCount += 1;

      pushEl({
        type: 'scene_heading',
        text: isOmitted && !trimmed ? 'OMITTED' : trimmed,
        rawText: combinedText,
        lineStart: pNode.line,
        lineEnd: pNode.line,
        sceneNumber: pNode.attributes.Number,
        omitted: isOmitted,
        fdxPageEighths,
        fdxSceneTitle,
        fdxArcBeats,
        runs: runs.length > 0 ? runs : undefined,
        inlineNotes: inlineNotes.length > 0 ? inlineNotes : undefined,
        startsNewPage: startsNewPage || undefined,
      });
      return;
    }

    if (pType === 'Character') {
      incPreserved('Character');
      const parsed = parseCharacterText(trimmed);
      activeCharacterName = parsed.name;
      pushEl({
        type: 'character',
        text: parsed.name,
        rawText: combinedText,
        lineStart: pNode.line,
        lineEnd: pNode.line,
        characterName: parsed.name,
        characterExtensions: parsed.extensions.length > 0 ? parsed.extensions : undefined,
        runs: runs.length > 0 ? runs : undefined,
        inlineNotes: inlineNotes.length > 0 ? inlineNotes : undefined,
        ...commonDual,
      });
      return;
    }

    if (pType === 'Parenthetical') {
      incPreserved('Parenthetical');
      pushEl({
        type: 'parenthetical',
        text: trimmed,
        rawText: combinedText,
        lineStart: pNode.line,
        lineEnd: pNode.line,
        characterName: activeCharacterName,
        runs: runs.length > 0 ? runs : undefined,
        inlineNotes: inlineNotes.length > 0 ? inlineNotes : undefined,
        ...commonDual,
      });
      return;
    }

    if (pType === 'Dialogue') {
      incPreserved('Dialogue');
      pushEl({
        type: 'dialogue',
        text: trimmed,
        rawText: combinedText,
        lineStart: pNode.line,
        lineEnd: pNode.line,
        characterName: activeCharacterName,
        runs: runs.length > 0 ? runs : undefined,
        inlineNotes: inlineNotes.length > 0 ? inlineNotes : undefined,
        ...commonDual,
      });
      return;
    }

    if (pType === 'Transition') {
      activeCharacterName = undefined;
      incPreserved('Transition');
      pushEl({
        type: 'transition',
        text: trimmed,
        rawText: combinedText,
        lineStart: pNode.line,
        lineEnd: pNode.line,
        runs: runs.length > 0 ? runs : undefined,
      });
      return;
    }

    if (pType === 'Lyrics') {
      activeCharacterName = undefined;
      incPreserved('Lyrics');
      pushEl({
        type: 'lyric',
        text: trimmed,
        rawText: combinedText,
        lineStart: pNode.line,
        lineEnd: pNode.line,
        runs: runs.length > 0 ? runs : undefined,
      });
      return;
    }

    if (pType === 'New Act' || pType === 'End of Act') {
      activeCharacterName = undefined;
      incApprox(pType, `Mapped FDX "${pType}" paragraph to top-level section element.`);
      pushEl({
        type: 'section',
        text: trimmed,
        rawText: combinedText,
        lineStart: pNode.line,
        lineEnd: pNode.line,
        sectionDepth: 1,
        fdxType: pType,
        runs: runs.length > 0 ? runs : undefined,
      });
      return;
    }

    if (pType === 'Shot') {
      activeCharacterName = undefined;
      incApprox('Shot', 'Mapped FDX Shot paragraph to action with isShotLine: true.');
      pushEl({
        type: 'action',
        text: trimmed,
        rawText: combinedText,
        lineStart: pNode.line,
        lineEnd: pNode.line,
        isShotLine: true,
        fdxType: 'Shot',
        runs: runs.length > 0 ? runs : undefined,
        inlineNotes: inlineNotes.length > 0 ? inlineNotes : undefined,
      });
      return;
    }

    if (pType === 'Cast List') {
      activeCharacterName = undefined;
      incApprox('Cast List', 'Mapped FDX Cast List paragraph to action with fdxType metadata.');
      pushEl({
        type: 'action',
        text: trimmed,
        rawText: combinedText,
        lineStart: pNode.line,
        lineEnd: pNode.line,
        fdxType: 'Cast List',
        runs: runs.length > 0 ? runs : undefined,
      });
      return;
    }

    // Action / General fallback
    activeCharacterName = undefined;
    incPreserved(pType === 'Action' ? 'Action' : 'General');
    if (trimmed || inlineNotes.length > 0) {
      pushEl({
        type: 'action',
        text: trimmed,
        rawText: combinedText,
        lineStart: pNode.line,
        lineEnd: pNode.line,
        fdxType: pType,
        runs: runs.length > 0 ? runs : undefined,
        inlineNotes: inlineNotes.length > 0 ? inlineNotes : undefined,
      });
    }
  };

  const contentNode = getChildElements(root, 'Content')[0];
  if (contentNode) {
    for (const child of getChildElements(contentNode)) {
      if (child.tag === 'Paragraph') {
        // Check if this Paragraph wraps a <DualDialogue> child (standard Final Draft structure)
        const nestedDual = getChildElements(child, 'DualDialogue')[0];
        if (nestedDual) {
          dualDialogueCount += 1;
          const groupId = `dd_${String(dualDialogueCount).padStart(2, '0')}`;
          incPreserved('DualDialogue');
          const dualParas = getChildElements(nestedDual, 'Paragraph');
          // Split into left speaker group and right speaker group at second Character paragraph
          let side: 'left' | 'right' = 'left';
          let sawFirstChar = false;
          for (const dp of dualParas) {
            if (dp.attributes.Type === 'Character') {
              if (sawFirstChar) side = 'right';
              sawFirstChar = true;
            }
            processParagraph(dp, { groupId, position: side });
          }
          warnings.push({
            code: 'DUAL_DIALOGUE_LIPSYNC_CAUTION',
            severity: 'warning',
            line: nestedDual.line,
            message:
              'FDX <DualDialogue> block detected; simultaneous lip-sync in a single Seedance clip has lower accuracy — consider alternating OTS coverage or DAW ADR.',
          });
        } else {
          processParagraph(child);
        }
      } else if (child.tag === 'DualDialogue') {
        dualDialogueCount += 1;
        const groupId = `dd_${String(dualDialogueCount).padStart(2, '0')}`;
        incPreserved('DualDialogue');
        const dualParas = getChildElements(child, 'Paragraph');
        let side: 'left' | 'right' = 'left';
        let sawFirstChar = false;
        for (const dp of dualParas) {
          if (dp.attributes.Type === 'Character') {
            if (sawFirstChar) side = 'right';
            sawFirstChar = true;
          }
          processParagraph(dp, { groupId, position: side });
        }
        warnings.push({
          code: 'DUAL_DIALOGUE_LIPSYNC_CAUTION',
          severity: 'warning',
          line: child.line,
          message:
            'FDX <DualDialogue> block detected; simultaneous lip-sync in a single Seedance clip has lower accuracy — consider alternating OTS coverage or DAW ADR.',
        });
      }
    }
  }

  const fdxTags: FdxTagEntry[] = [];
  for (const [defId, def] of defMap.entries()) {
    fdxTags.push({
      category: def.category,
      label: def.label,
      sceneIds: Array.from(tagSceneMap.get(defId) ?? []),
    });
  }

  const { scenes, stats } = buildSceneNodes(elements, totalLines);

  const fidelityReport: FdxConversionFidelityReport = {
    fdxVersion,
    documentType,
    preserved: Array.from(preservedCounts.entries()).map(([feature, count]) => ({
      feature,
      count,
    })),
    approximated: Array.from(approximatedCounts.entries()).map(([feature, data]) => ({
      feature,
      count: data.count,
      note: data.note,
    })),
    dropped: Array.from(droppedCounts.entries()).map(([feature, data]) => ({
      feature,
      count: data.count,
      reason: data.reason,
    })),
    omittedScenesCount,
    dualDialogueCount,
    scriptNotesCount,
    revisionIdsFound: Array.from(revisionIds),
    lockedPageNumbersPreserved,
  };

  return {
    format: 'fdx',
    titlePage,
    elements,
    scenes,
    boneyardBlocks: [],
    fdxTags,
    warnings,
    fidelityReport,
    stats,
  };
}
