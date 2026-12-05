import type {
  IntExt,
  ScreenplayAST,
  SpottingStem,
} from '../schemas/index.js';
import { detectScriptLanguage } from '../seedance/compiler.js';

export interface ExtractedCastMember {
  normalizedKey: string;
  displayName: string;
  speakingLines: number;
  wordCount: number;
  sceneIds: string[];
  extensions: string[];
  firstAppearanceLine: number;
  inferredLanguage: string;
}

export interface ExtractedLocation {
  normalizedKey: string;
  name: string;
  intExt: IntExt;
  timesOfDay: string[];
  sceneIds: string[];
}

export interface ExtractedProp {
  name: string;
  sceneIds: string[];
  source: 'fdx_tag' | 'all_caps' | 'verb_object';
}

export interface ExtractedWardrobeCue {
  characterName: string;
  label: string;
  sceneIds: string[];
}

export interface ExtractedAudioCue {
  stem: SpottingStem;
  description: string;
  sceneId: string;
  lineNumber: number;
}

export interface ExtractedSceneTiming {
  sceneId: string;
  sceneNumber: string;
  slugline: string;
  omitted: boolean;
  pageEighths: number;
  estimatedDurationSec: number;
  source: 'fdx_length' | 'line_estimate';
}

export interface ElementBreakdown {
  cast: ExtractedCastMember[];
  locations: ExtractedLocation[];
  props: ExtractedProp[];
  wardrobeCues: ExtractedWardrobeCue[];
  audioCues: ExtractedAudioCue[];
  sceneTimings: ExtractedSceneTiming[];
  totalPageEighths: number;
  totalEstimatedDurationSec: number;
}

const CAMERA_AND_STOP_CAPS = new Set([
  'INT',
  'EXT',
  'EST',
  'DAY',
  'NIGHT',
  'DUSK',
  'DAWN',
  'CONTINUOUS',
  'LATER',
  'CLOSE',
  'CLOSE ON',
  'WIDE',
  'WIDE ON',
  'POV',
  'ANGLE',
  'ANGLE ON',
  'INSERT',
  'ECU',
  'CU',
  'MCU',
  'MS',
  'WS',
  'OTS',
  'SFX',
  'BGM',
  'CUT',
  'CUT TO',
  'FADE',
  'FADE IN',
  'FADE OUT',
  'SUPER',
  'CHYRON',
  'TITLE',
  'BEAT',
  'OMITTED',
  'BACK TO',
  'THE',
  'AND',
  'WITH',
  'FROM',
  'INTO',
  'OVER',
  'OFF',
]);

const SFX_PATTERN =
  /\b(THUNDER|GUNSHOT|CRASH|SLAM|SIREN|RING|RINGS|BEEP|EXPLOSION|SHATTER|SCREAM|BANG|BOOM|WHOOSH|ALARM|CHIME|BUZZ|CLICK)\b/;
const FOLEY_PATTERN =
  /\b(footsteps|door\s+creaks?|glass\s+clinks?|rustles?|zipper|keys\s+jingle|chair\s+scrapes?|paper\s+tears?|rain\s+patter|boots\s+splash|coat\s+rustles?)\b/i;
const MUSIC_PATTERN =
  /\b(MUSIC:|SCORE:|SONG:|piano|cello|violin|orchestra|synth\s+pad|radio\s+plays|guitar|soundtrack|melody|hum(?:s|ming)?)\b/i;
const AMBIENCE_PATTERN =
  /\b(rain|wind|traffic|crowd\s+murmur|room\s+tone|city\s+hum|ocean\s+waves|crickets|birds\s+chirping|distant\s+sirens|neon\s+buzz)\b/i;

const WARDROBE_PATTERN =
  /\b(?:wearing|dressed\s+in|clad\s+in|in\s+a|in\s+an|in\s+her|in\s+his)\s+([a-z0-9 ,'-]{3,42}?\b(?:coat|trenchcoat|jacket|suit|dress|hoodie|uniform|armor|helmet|shirt|sweater|vest|robe|cloak|jeans|boots|glasses|hat|scarf|gloves|blazer|overcoat))\b/gi;

const PROP_VERB_PATTERN =
  /\b(?:picks?\s+up|holds?|draws?|grabs?|opens?|hands?|drops?|activates?|checks?|places?|pulls?\s+out|clutches?|raises?)\s+(?:a|an|the|her|his|their)\s+([a-z0-9][a-z0-9 -]{2,26}?)(?=[.,;!?\n]|(?:\s+(?:and|to|from|in|on|with|into|onto|at|as)\b)|$)/gi;

function normalizeCharKey(name: string): string {
  // Uppercase ASCII while preserving CJK/non-Latin characters
  return name
    .trim()
    .replace(/[a-z]+/g, (m) => m.toUpperCase());
}

/**
 * F11: Extracts Cast, Locations, Props, Wardrobe States, Sound/Music cues, and Page-Eighths
 * from a parsed ScreenplayAST.
 */
export function extractScreenplayElements(ast: ScreenplayAST): ElementBreakdown {
  const castMap = new Map<
    string,
    {
      displayName: string;
      speakingLines: number;
      wordCount: number;
      sceneIds: Set<string>;
      extensions: Set<string>;
      firstAppearanceLine: number;
      langCounts: Map<string, number>;
    }
  >();

  const locMap = new Map<
    string,
    {
      name: string;
      intExt: IntExt;
      timesOfDay: Set<string>;
      sceneIds: Set<string>;
    }
  >();

  const propMap = new Map<
    string,
    { name: string; sceneIds: Set<string>; source: ExtractedProp['source'] }
  >();

  const wardrobeCues: ExtractedWardrobeCue[] = [];
  const fdxWardrobeTags: Array<{ label: string; sceneIds: string[] }> = [];
  const knownFdxWardrobeLabels = new Set<string>();
  const audioCues: ExtractedAudioCue[] = [];
  const sceneTimings: ExtractedSceneTiming[] = [];

  // Pre-seed from FDX TagData
  for (const tag of ast.fdxTags) {
    const catLower = tag.category.toLowerCase();
    if (catLower.includes('cast')) {
      const key = normalizeCharKey(tag.label);
      if (!castMap.has(key)) {
        castMap.set(key, {
          displayName: tag.label,
          speakingLines: 0,
          wordCount: 0,
          sceneIds: new Set(tag.sceneIds),
          extensions: new Set(),
          firstAppearanceLine: 1,
          langCounts: new Map(),
        });
      }
    } else if (catLower.includes('prop')) {
      const key = tag.label.trim().toLowerCase();
      if (!propMap.has(key)) {
        propMap.set(key, {
          name: tag.label.trim(),
          sceneIds: new Set(tag.sceneIds),
          source: 'fdx_tag',
        });
      }
    } else if (catLower.includes('wardrobe') || catLower.includes('costume')) {
      const cleanLabel = tag.label.trim();
      if (cleanLabel) {
        knownFdxWardrobeLabels.add(cleanLabel.toLowerCase());
        fdxWardrobeTags.push({
          label: cleanLabel,
          sceneIds: [...tag.sceneIds],
        });
      }
    } else if (catLower.includes('sound') || catLower.includes('sfx')) {
      audioCues.push({
        stem: 'SFX',
        description: tag.label.trim(),
        sceneId: tag.sceneIds[0] ?? 'sc_01',
        lineNumber: 1,
      });
    } else if (catLower.includes('music')) {
      audioCues.push({
        stem: 'MX',
        description: tag.label.trim(),
        sceneId: tag.sceneIds[0] ?? 'sc_01',
        lineNumber: 1,
      });
    }
  }

  // First pass: register all speaking characters & locations from active scenes
  for (const scene of ast.scenes) {
    sceneTimings.push({
      sceneId: scene.sceneId,
      sceneNumber: scene.sceneNumber,
      slugline: scene.slugline,
      omitted: scene.omitted,
      pageEighths: scene.pageEighths,
      estimatedDurationSec: scene.estimatedDurationSec,
      source: scene.fdxPageEighths !== undefined ? 'fdx_length' : 'line_estimate',
    });

    if (scene.omitted) continue;

    // Location extraction
    const locKey = scene.location.trim().toUpperCase();
    const existingLoc = locMap.get(locKey);
    if (existingLoc) {
      existingLoc.timesOfDay.add(scene.timeOfDay);
      existingLoc.sceneIds.add(scene.sceneId);
    } else {
      locMap.set(locKey, {
        name: scene.location.trim(),
        intExt: scene.intExt,
        timesOfDay: new Set([scene.timeOfDay]),
        sceneIds: new Set([scene.sceneId]),
      });
    }

    let currentSpeakerKey: string | null = null;
    for (const el of scene.elements) {
      if (el.type === 'character') {
        const displayName = (el.characterName ?? el.text).trim();
        const key = normalizeCharKey(displayName);
        currentSpeakerKey = key;
        const entry = castMap.get(key) ?? {
          displayName,
          speakingLines: 0,
          wordCount: 0,
          sceneIds: new Set<string>(),
          extensions: new Set<string>(),
          firstAppearanceLine: el.lineStart,
          langCounts: new Map<string, number>(),
        };
        entry.sceneIds.add(scene.sceneId);
        for (const ext of el.characterExtensions ?? []) {
          entry.extensions.add(ext);
        }
        castMap.set(key, entry);
      } else if (el.type === 'dialogue' && currentSpeakerKey) {
        const entry = castMap.get(currentSpeakerKey);
        if (entry) {
          entry.speakingLines += 1;
          const words = el.text.trim().split(/\s+/).filter(Boolean).length;
          entry.wordCount += words;
          const detected = detectScriptLanguage(el.text) ?? 'en';
          entry.langCounts.set(detected, (entry.langCounts.get(detected) ?? 0) + 1);
        }
        audioCues.push({
          stem: 'DX',
          description: `${entry?.displayName ?? currentSpeakerKey}: ${el.text.slice(0, 80)}`,
          sceneId: scene.sceneId,
          lineNumber: el.lineStart,
        });
      } else if (el.type === 'lyric') {
        audioCues.push({
          stem: 'MX',
          description: `Lyrics: ${el.text}`,
          sceneId: scene.sceneId,
          lineNumber: el.lineStart,
        });
      }
    }
  }

  const knownCastKeys = new Set(castMap.keys());

  // Resolve FDX Wardrobe/Costume tag ownership now that castMap is populated
  if (fdxWardrobeTags.length > 0) {
    const activeScenes = ast.scenes.filter((s) => !s.omitted);
    const castEntries = Array.from(castMap.entries());
    const findCastInText = (text: string, targetIdx?: number): string | null => {
      let bestKey: string | null = null;
      let bestScore = Number.POSITIVE_INFINITY;
      for (const [cKey, cVal] of castEntries) {
        const escaped = cVal.displayName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`\\b${escaped}\\b`, 'gi');
        let m: RegExpExecArray | null;
        while ((m = re.exec(text)) !== null) {
          if (targetIdx === undefined) {
            return cKey;
          }
          // Prefer character mentioned just before the wardrobe item; fallback to closest mention
          const delta = m.index <= targetIdx ? targetIdx - m.index : (m.index - targetIdx) + 10000;
          if (delta < bestScore) {
            bestScore = delta;
            bestKey = cKey;
          }
        }
      }
      return bestKey;
    };

    for (const fdxW of fdxWardrobeTags) {
      const escapedLabel = fdxW.label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const labelRegex = new RegExp(`\\b${escapedLabel}\\b`, 'i');
      const matchedSceneIds = new Set<string>(fdxW.sceneIds);
      let owner = 'UNASSIGNED';

      // 1. Prefer character mentioned in the same action line as the wardrobe tag
      const prioritizedScenes =
        fdxW.sceneIds.length > 0
          ? [
              ...activeScenes.filter((s) => fdxW.sceneIds.includes(s.sceneId)),
              ...activeScenes.filter((s) => !fdxW.sceneIds.includes(s.sceneId)),
            ]
          : activeScenes;

      for (const scene of prioritizedScenes) {
        for (const el of scene.elements) {
          if (el.type !== 'action' && el.type !== 'note') continue;
          const hit = labelRegex.exec(el.text);
          if (hit) {
            matchedSceneIds.add(scene.sceneId);
            const foundOwner = findCastInText(el.text, hit.index);
            if (foundOwner && owner === 'UNASSIGNED') {
              owner = foundOwner;
            }
          }
        }
        if (owner !== 'UNASSIGNED') break;
      }

      // 2. Fallback to primary cast member appearing in matched/tagged sceneIds
      if (owner === 'UNASSIGNED' && matchedSceneIds.size > 0) {
        let bestCast: { key: string; lines: number } | null = null;
        for (const [cKey, cVal] of castEntries) {
          const appearsInScene = Array.from(matchedSceneIds).some((sid) => cVal.sceneIds.has(sid));
          if (appearsInScene) {
            if (!bestCast || cVal.speakingLines > bestCast.lines) {
              bestCast = { key: cKey, lines: cVal.speakingLines };
            }
          }
        }
        if (bestCast) {
          owner = bestCast.key;
        }
      }

      wardrobeCues.push({
        characterName: owner,
        label: fdxW.label,
        sceneIds: Array.from(matchedSceneIds),
      });
    }
  }

  // Second pass: Action lines for Props, Wardrobe States, and Sound/Music cues
  for (const scene of ast.scenes) {
    if (scene.omitted) continue;

    // Scene room tone / ambience from slugline + action
    const sceneActionText = scene.elements
      .filter((e) => e.type === 'action')
      .map((e) => e.text)
      .join(' ');
    const ambMatch = sceneActionText.match(AMBIENCE_PATTERN);
    if (ambMatch) {
      audioCues.push({
        stem: 'BG',
        description: `${scene.location} ambience (${ambMatch[0].toLowerCase()})`,
        sceneId: scene.sceneId,
        lineNumber: scene.elements[0]?.lineStart ?? 1,
      });
    }

    for (const el of scene.elements) {
      if (el.type !== 'action' && el.type !== 'note') continue;
      const text = el.text;

      // Props via handling verbs
      PROP_VERB_PATTERN.lastIndex = 0;
      let vMatch: RegExpExecArray | null;
      while ((vMatch = PROP_VERB_PATTERN.exec(text)) !== null) {
        const candidate = vMatch[1]!.trim();
        const key = candidate.toLowerCase();
        if (
          key.length < 3 ||
          knownCastKeys.has(key.toUpperCase()) ||
          knownFdxWardrobeLabels.has(key)
        ) {
          continue;
        }
        const existing = propMap.get(key);
        if (existing) {
          existing.sceneIds.add(scene.sceneId);
        } else {
          propMap.set(key, {
            name: candidate,
            sceneIds: new Set([scene.sceneId]),
            source: 'verb_object',
          });
        }
      }

      // Props via ALL-CAPS emphasized tokens (excluding cast names, wardrobe tags, and camera/SFX tokens)
      const capsMatches = text.match(/\b[A-Z][A-Z0-9-]{2,}(?:\s+[A-Z0-9-]{2,})?\b/g) ?? [];
      for (const token of capsMatches) {
        const key = token.toLowerCase();
        if (
          knownCastKeys.has(token) ||
          CAMERA_AND_STOP_CAPS.has(token) ||
          SFX_PATTERN.test(token) ||
          knownFdxWardrobeLabels.has(key)
        ) {
          continue;
        }
        // Skip words that are part of an ALL-CAPS forced action sentence
        if (text === text.toUpperCase() && text.length > 20) continue;
        if (!propMap.has(key)) {
          propMap.set(key, {
            name: token,
            sceneIds: new Set([scene.sceneId]),
            source: 'all_caps',
          });
        } else {
          propMap.get(key)!.sceneIds.add(scene.sceneId);
        }
      }

      // Wardrobe states near character mentions
      WARDROBE_PATTERN.lastIndex = 0;
      let wMatch: RegExpExecArray | null;
      while ((wMatch = WARDROBE_PATTERN.exec(text)) !== null) {
        const garment = wMatch[1]!.trim();
        // Associate with closest character mentioned in same action line
        let owner = 'UNASSIGNED';
        for (const [cKey, cVal] of castMap.entries()) {
          if (new RegExp(`\\b${cVal.displayName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text)) {
            owner = cKey;
            break;
          }
        }
        wardrobeCues.push({
          characterName: owner,
          label: garment,
          sceneIds: [scene.sceneId],
        });
      }

      // Audio cue extraction (SFX / FOLEY / MX)
      const sfxHit = text.match(SFX_PATTERN);
      if (sfxHit) {
        audioCues.push({
          stem: 'SFX',
          description: sfxHit[0].toLowerCase(),
          sceneId: scene.sceneId,
          lineNumber: el.lineStart,
        });
      }
      const foleyHit = text.match(FOLEY_PATTERN);
      if (foleyHit) {
        audioCues.push({
          stem: 'FOLEY',
          description: foleyHit[0].toLowerCase(),
          sceneId: scene.sceneId,
          lineNumber: el.lineStart,
        });
      }
      const mxHit = text.match(MUSIC_PATTERN);
      if (mxHit) {
        audioCues.push({
          stem: 'MX',
          description: text.length <= 100 ? text : mxHit[0],
          sceneId: scene.sceneId,
          lineNumber: el.lineStart,
        });
      }
    }
  }

  const cast: ExtractedCastMember[] = Array.from(castMap.entries()).map(
    ([normalizedKey, entry]) => {
      let bestLang = 'en';
      let bestCount = -1;
      for (const [lang, count] of entry.langCounts.entries()) {
        if (count > bestCount) {
          bestCount = count;
          bestLang = lang;
        }
      }
      return {
        normalizedKey,
        displayName: entry.displayName,
        speakingLines: entry.speakingLines,
        wordCount: entry.wordCount,
        sceneIds: Array.from(entry.sceneIds),
        extensions: Array.from(entry.extensions),
        firstAppearanceLine: entry.firstAppearanceLine,
        inferredLanguage: bestLang,
      };
    }
  );

  const locations: ExtractedLocation[] = Array.from(locMap.entries()).map(
    ([normalizedKey, entry]) => ({
      normalizedKey,
      name: entry.name,
      intExt: entry.intExt,
      timesOfDay: Array.from(entry.timesOfDay),
      sceneIds: Array.from(entry.sceneIds),
    })
  );

  const props: ExtractedProp[] = Array.from(propMap.values()).map((p) => ({
    name: p.name,
    sceneIds: Array.from(p.sceneIds),
    source: p.source,
  }));

  const totalPageEighths = sceneTimings
    .filter((s) => !s.omitted)
    .reduce((sum, s) => sum + s.pageEighths, 0);
  const totalEstimatedDurationSec = sceneTimings
    .filter((s) => !s.omitted)
    .reduce((sum, s) => sum + s.estimatedDurationSec, 0);

  return {
    cast,
    locations,
    props,
    wardrobeCues,
    audioCues,
    sceneTimings,
    totalPageEighths,
    totalEstimatedDurationSec,
  };
}
