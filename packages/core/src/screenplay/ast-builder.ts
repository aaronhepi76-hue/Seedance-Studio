import type {
  IntExt,
  SceneNode,
  ScreenplayElement,
  ScreenplayStats,
} from '../schemas/index.js';

export interface ParsedSlugline {
  intExt: IntExt;
  location: string;
  timeOfDay: string;
  omitted: boolean;
}

const KNOWN_TIMES_OF_DAY = [
  'DAY',
  'NIGHT',
  'DUSK',
  'DAWN',
  'MORNING',
  'AFTERNOON',
  'EVENING',
  'CONTINUOUS',
  'LATER',
  'MOMENTS LATER',
  'SAME',
  'SAME TIME',
  'SUNSET',
  'SUNRISE',
  'MAGIC HOUR',
  'TWILIGHT',
  'MIDNIGHT',
];

export function parseSlugline(rawHeading: string): ParsedSlugline {
  const cleaned = rawHeading.trim();
  const omitted = /\bOMITTED\b/i.test(cleaned);
  if (omitted) {
    return {
      intExt: 'UNKNOWN',
      location: 'OMITTED',
      timeOfDay: 'DAY',
      omitted: true,
    };
  }

  let intExt: IntExt = 'UNKNOWN';
  let rest = cleaned;

  const prefixMatch = cleaned.match(
    /^(INT\.\/EXT\.?|INT\/EXT\.?|I\/E\.?|INT\.?|EXT\.?|EST\.?)(?:\s+|$)(.*)$/i
  );
  if (prefixMatch) {
    const rawPrefix = prefixMatch[1]!.toUpperCase().replace(/\./g, '');
    if (rawPrefix === 'INT/EXT' || rawPrefix === 'I/E') intExt = 'INT/EXT';
    else if (rawPrefix === 'INT') intExt = 'INT';
    else if (rawPrefix === 'EXT') intExt = 'EXT';
    else if (rawPrefix === 'EST') intExt = 'EST';
    rest = (prefixMatch[2] ?? '').trim();
  }

  let location = rest || cleaned;
  let timeOfDay = 'DAY';

  // Split on last dash separator ( - , – , — )
  const dashIdx = Math.max(
    rest.lastIndexOf(' - '),
    rest.lastIndexOf(' – '),
    rest.lastIndexOf(' — ')
  );
  if (dashIdx > 0) {
    const left = rest.slice(0, dashIdx).trim();
    const right = rest.slice(dashIdx + 3).trim();
    const rightUpper = right.toUpperCase();
    const matchesKnown = KNOWN_TIMES_OF_DAY.some(
      (t) => rightUpper === t || rightUpper.startsWith(`${t} `) || rightUpper.endsWith(` ${t}`)
    );
    if (matchesKnown || right.length <= 24) {
      location = left || rest;
      timeOfDay = right || 'DAY';
    }
  }

  return { intExt, location, timeOfDay, omitted: false };
}

/**
 * Computes screenplay page-eighths (55 lines/page, 1/8 page ≈ 7.5s) unless FDX provides an exact Length.
 */
export function computeScenePageEighths(
  elements: ScreenplayElement[],
  fdxPageEighths?: number
): { pageEighths: number; estimatedDurationSec: number } {
  if (fdxPageEighths !== undefined && fdxPageEighths >= 1) {
    return {
      pageEighths: fdxPageEighths,
      estimatedDurationSec: Math.round(fdxPageEighths * 7.5),
    };
  }

  let lineUnits = 0;
  for (const el of elements) {
    const len = Math.max(1, el.text.length);
    switch (el.type) {
      case 'scene_heading':
        lineUnits += 2;
        break;
      case 'action':
      case 'shot':
      case 'general':
      case 'cast_list':
        lineUnits += Math.ceil(len / 60) + 1;
        break;
      case 'character':
        lineUnits += 1;
        break;
      case 'parenthetical':
        lineUnits += 1;
        break;
      case 'dialogue':
        lineUnits += Math.ceil(len / 35) + 1;
        break;
      case 'transition':
        lineUnits += 2;
        break;
      case 'lyric':
        lineUnits += Math.ceil(len / 45) + 1;
        break;
      case 'centered':
        lineUnits += 2;
        break;
      default:
        break;
    }
  }

  const pageEighths = Math.max(1, Math.round((lineUnits / 55) * 8));
  const estimatedDurationSec = Math.round(pageEighths * 7.5);
  return { pageEighths, estimatedDurationSec };
}

/**
 * Groups flat ScreenplayElements into hierarchical SceneNodes, tracking enclosing # Sections,
 * = Synopses, [[Notes]], OMITTED scenes, and accurate page-eighths.
 */
export function buildSceneNodes(
  elements: ScreenplayElement[],
  totalLines: number
): { scenes: SceneNode[]; stats: ScreenplayStats } {
  const scenes: SceneNode[] = [];
  const activeSections: string[] = [];
  let seqSceneNumber = 0;
  let currentScene: {
    sceneId: string;
    sceneNumber: string;
    slugline: string;
    intExt: IntExt;
    location: string;
    timeOfDay: string;
    omitted: boolean;
    synopsis?: string;
    sectionPath: string[];
    startIdx: number;
    endIdx: number;
    elements: ScreenplayElement[];
    directorNotes: string[];
    fdxPageEighths?: number;
    fdxSceneTitle?: string;
    fdxArcBeats?: Array<{ name: string; text: string }>;
  } | null = null;

  const flushScene = () => {
    if (!currentScene) return;
    const { pageEighths, estimatedDurationSec } = computeScenePageEighths(
      currentScene.elements,
      currentScene.fdxPageEighths
    );
    scenes.push({
      sceneId: currentScene.sceneId,
      sceneNumber: currentScene.sceneNumber,
      slugline: currentScene.slugline,
      intExt: currentScene.intExt,
      location: currentScene.location,
      timeOfDay: currentScene.timeOfDay,
      omitted: currentScene.omitted,
      synopsis: currentScene.synopsis,
      sectionPath: currentScene.sectionPath,
      elementRange: [currentScene.startIdx, currentScene.endIdx],
      elements: currentScene.elements,
      directorNotes: currentScene.directorNotes,
      pageEighths,
      estimatedDurationSec: currentScene.omitted ? 0 : estimatedDurationSec,
      fdxPageEighths: currentScene.fdxPageEighths,
      fdxSceneTitle: currentScene.fdxSceneTitle,
      fdxArcBeats: currentScene.fdxArcBeats,
    });
    currentScene = null;
  };

  for (let i = 0; i < elements.length; i++) {
    const el = elements[i]!;

    if (el.type === 'section') {
      const depth = el.sectionDepth ?? 1;
      activeSections.length = Math.max(0, depth - 1);
      activeSections[depth - 1] = el.text;
      if (currentScene) {
        currentScene.endIdx = i;
      }
      continue;
    }

    if (el.type === 'scene_heading') {
      flushScene();
      seqSceneNumber += 1;
      const parsed = parseSlugline(el.text);
      const isOmitted = el.omitted ?? parsed.omitted;
      const sceneNumber = el.sceneNumber ?? String(seqSceneNumber);
      const sceneId = `sc_${String(scenes.length + 1).padStart(2, '0')}`;

      el.intExt = el.intExt ?? parsed.intExt;
      el.location = el.location ?? parsed.location;
      el.timeOfDay = el.timeOfDay ?? parsed.timeOfDay;
      el.omitted = isOmitted;
      el.sceneNumber = sceneNumber;

      currentScene = {
        sceneId,
        sceneNumber,
        slugline: el.text,
        intExt: el.intExt,
        location: el.location,
        timeOfDay: el.timeOfDay,
        omitted: isOmitted,
        sectionPath: activeSections.filter(Boolean),
        startIdx: i,
        endIdx: i,
        elements: [el],
        directorNotes: [...(el.inlineNotes ?? [])],
        fdxPageEighths: el.fdxPageEighths,
        fdxSceneTitle: el.fdxSceneTitle,
        fdxArcBeats: el.fdxArcBeats,
      };
      continue;
    }

    if (!currentScene) {
      // Content before first explicit scene heading (e.g. cold open or title note)
      if (el.type === 'note' || el.type === 'synopsis' || el.type === 'page_break') {
        continue;
      }
      seqSceneNumber += 1;
      currentScene = {
        sceneId: `sc_${String(scenes.length + 1).padStart(2, '0')}`,
        sceneNumber: String(seqSceneNumber),
        slugline: 'INT./EXT. UNSPECIFIED LOCATION - DAY',
        intExt: 'INT/EXT',
        location: 'UNSPECIFIED LOCATION',
        timeOfDay: 'DAY',
        omitted: false,
        sectionPath: activeSections.filter(Boolean),
        startIdx: i,
        endIdx: i,
        elements: [],
        directorNotes: [],
      };
    }

    currentScene.endIdx = i;
    currentScene.elements.push(el);
    if (el.type === 'synopsis') {
      currentScene.synopsis = currentScene.synopsis
        ? `${currentScene.synopsis}\n${el.text}`
        : el.text;
    }
    if (el.type === 'note') {
      currentScene.directorNotes.push(el.text);
    }
    if (el.inlineNotes && el.inlineNotes.length > 0) {
      currentScene.directorNotes.push(...el.inlineNotes);
    }
  }

  flushScene();

  const activeScenes = scenes.filter((s) => !s.omitted);
  const omittedScenes = scenes.filter((s) => s.omitted);
  const dialogueLineCount = elements.filter((e) => e.type === 'dialogue').length;
  const estimatedPageEighths = activeScenes.reduce((sum, s) => sum + s.pageEighths, 0);
  const estimatedTotalDurationSec = activeScenes.reduce(
    (sum, s) => sum + s.estimatedDurationSec,
    0
  );

  return {
    scenes,
    stats: {
      totalLines,
      totalScenes: scenes.length,
      activeScenes: activeScenes.length,
      omittedScenes: omittedScenes.length,
      dialogueLineCount,
      estimatedPageEighths,
      estimatedTotalDurationSec,
    },
  };
}
