import type {
  AudioMotif,
  CharacterEntry,
  IntExt,
  LocationEntry,
  PropEntry,
  ScreenplayAST,
  Shot,
  TurnaroundPrompts,
  VisualBible,
  WardrobeState,
} from '../schemas/index.js';
import { ASSET_LIBRARY_URI_REGEX } from '../seedance/linter.js';
import { extractScreenplayElements, type ElementBreakdown } from './extractor.js';

export interface VisualBibleValidationIssue {
  code:
    | 'UNANCHORED_CHARACTER'
    | 'UNANCHORED_LOCATION'
    | 'MISSING_WARDROBE_STATE'
    | 'UNVERIFIED_REAL_HUMAN_FACE';
  severity: 'error' | 'warning';
  entityId: string;
  entityName: string;
  message: string;
  remediation: string;
}

function buildTurnaroundPrompts(name: string, canonicalDescription: string): TurnaroundPrompts {
  const base = `${name}, ${canonicalDescription}, neutral studio turnaround sheet, even flat soft lighting, clean mid-gray background, full consistent proportions and wardrobe`;
  return {
    front: `${base}, front-facing straight-on view`,
    threeQuarter: `${base}, three-quarter angle portrait view`,
    side: `${base}, strict 90-degree side profile view`,
    back: `${base}, full back view showing hair and rear wardrobe details`,
  };
}

function inferLightingSpec(intExt: IntExt, timeOfDay: string): string {
  const tod = timeOfDay.toUpperCase();
  if (intExt === 'EXT' && tod.includes('NIGHT')) {
    return 'Cool moonlight and streetlamp rim light with practical neon accents, wet reflective surfaces';
  }
  if (intExt === 'EXT' && (tod.includes('DUSK') || tod.includes('SUNSET') || tod.includes('DAWN'))) {
    return 'Warm low-angle golden/blue-hour ambient light with soft long shadows';
  }
  if (intExt === 'EXT') {
    return 'Natural diffused daylight with crisp directional sun key and subtle sky fill';
  }
  if (tod.includes('NIGHT')) {
    return 'Motivated interior practical lamps with high-contrast shadows and cool window spill';
  }
  return 'Soft motivated window daylight key with balanced interior shadow fill';
}

function inferRoomTone(intExt: IntExt, locationName: string, timeOfDay: string): string {
  const lower = locationName.toLowerCase();
  if (intExt === 'EXT' && timeOfDay.toUpperCase().includes('NIGHT')) {
    return `Night exterior ${lower} wind and distant urban ambience`;
  }
  if (intExt === 'EXT') {
    return `Exterior ${lower} natural air, distant traffic, and subtle environment bed`;
  }
  return `Quiet interior ${lower} room tone with subtle practical air hum`;
}

function findCharacterIntroSnippet(ast: ScreenplayAST, charName: string): {
  snippet: string;
  ageBuildHair: string;
  locked: boolean;
} {
  const escaped = charName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const introRegex = new RegExp(`\\b${escaped}\\s*\\(([^)]{3,80})\\)`, 'i');
  const mentionRegex = new RegExp(`\\b${escaped}\\b`, 'i');

  for (const el of ast.elements) {
    if (el.type !== 'action') continue;
    const parenHit = el.text.match(introRegex);
    if (parenHit) {
      return {
        snippet: `${charName} (${parenHit[1]!.trim()}) — ${el.text.trim()}`,
        ageBuildHair: parenHit[1]!.trim(),
        locked: true,
      };
    }
    if (mentionRegex.test(el.text)) {
      return {
        snippet: el.text.trim(),
        ageBuildHair: '',
        locked: el.text.trim().length >= 25,
      };
    }
  }

  return {
    snippet: `[DEFINE VISUAL ANCHOR for ${charName}: age, facial features, hair, build, signature wardrobe]`,
    ageBuildHair: '',
    locked: false,
  };
}

/**
 * F11: Builds a complete VisualBible from ScreenplayAST and extracted elements,
 * including 4-angle turnaround prompt templates, wardrobe states, voice profiles,
 * lighting/room-tone specs, and real-human face asset:// policy tracking.
 */
export function buildVisualBible(
  ast: ScreenplayAST,
  breakdownInput?: ElementBreakdown
): VisualBible {
  const breakdown = breakdownInput ?? extractScreenplayElements(ast);

  const unassignedWardrobes = breakdown.wardrobeCues.filter(
    (w) => w.characterName === 'UNASSIGNED'
  );

  const characters: CharacterEntry[] = breakdown.cast.map((member, idx) => {
    const id = `char_${String(idx + 1).padStart(2, '0')}`;
    const intro = findCharacterIntroSnippet(ast, member.displayName);

    const matchingWardrobes = breakdown.wardrobeCues.filter(
      (w) => w.characterName === member.normalizedKey
    );
    const dedupedWardrobes: Array<{ label: string; sceneIds: Set<string> }> = [];
    const seenWardrobeIdx = new Map<string, number>();
    const addWardrobeCue = (label: string, sceneIds: string[]) => {
      const key = label.trim().toLowerCase();
      if (!key) return;
      const existingIdx = seenWardrobeIdx.get(key);
      if (existingIdx !== undefined) {
        for (const sid of sceneIds) dedupedWardrobes[existingIdx]!.sceneIds.add(sid);
      } else {
        seenWardrobeIdx.set(key, dedupedWardrobes.length);
        dedupedWardrobes.push({ label: label.trim(), sceneIds: new Set(sceneIds) });
      }
    };
    for (const w of matchingWardrobes) {
      addWardrobeCue(w.label, w.sceneIds);
    }
    // Preserve any UNASSIGNED wardrobe cues (e.g. untethered FDX Wardrobe tags) on the primary cast member
    if (idx === 0) {
      for (const w of unassignedWardrobes) {
        addWardrobeCue(w.label, w.sceneIds);
      }
    }

    const wardrobeStates: WardrobeState[] =
      dedupedWardrobes.length > 0
        ? dedupedWardrobes.map((w, wIdx) => ({
            stateId: `w${wIdx + 1}`,
            label: w.label,
            sceneIds: Array.from(w.sceneIds),
          }))
        : [
            {
              stateId: 'w1',
              label: 'default primary wardrobe',
              sceneIds: member.sceneIds,
            },
          ];

    return {
      id,
      name: member.displayName,
      canonicalDescription: intro.snippet,
      anchorLocked: intro.locked,
      ageBuildHair: intro.ageBuildHair,
      wardrobeStates,
      turnaroundSheetUrls: {},
      turnaroundPrompts: buildTurnaroundPrompts(member.displayName, intro.snippet),
      voiceProfile: {
        timbre: 'natural expressive voice',
        language: member.inferredLanguage || 'en',
      },
      realHumanFacePolicy: 'stylized_ai',
    };
  });

  const locations: LocationEntry[] = breakdown.locations.map((loc, idx) => {
    const primaryTod = loc.timesOfDay[0] ?? 'DAY';
    return {
      id: `loc_${String(idx + 1).padStart(2, '0')}`,
      name: loc.name,
      intExt: loc.intExt,
      timeOfDay: primaryTod,
      lightingSpec: inferLightingSpec(loc.intExt, primaryTod),
      keyLightDirection: 'screen-left',
      referenceImages: [],
      roomToneSpec: inferRoomTone(loc.intExt, loc.name, primaryTod),
      sceneIds: loc.sceneIds,
    };
  });

  const props: PropEntry[] = breakdown.props.map((prop, idx) => ({
    id: `prop_${String(idx + 1).padStart(2, '0')}`,
    name: prop.name,
    description: `Hero prop: ${prop.name}`,
    sceneIds: prop.sceneIds,
  }));

  const audioMotifs: AudioMotif[] = [];
  const seenMotifDesc = new Set<string>();
  breakdown.audioCues.forEach((cue) => {
    if (cue.stem === 'DX') return;
    const key = `${cue.stem}:${cue.description.toLowerCase()}`;
    if (seenMotifDesc.has(key)) return;
    seenMotifDesc.add(key);
    audioMotifs.push({
      id: `am_${String(audioMotifs.length + 1).padStart(2, '0')}`,
      name: `${cue.stem} — ${cue.description.slice(0, 32)}`,
      stem: cue.stem,
      description: cue.description,
    });
  });

  return {
    characters,
    locations,
    props,
    audioMotifs,
  };
}

/**
 * Validates VisualBible completeness and F9 real-human face asset:// URI compliance.
 */
export function validateVisualBible(
  bible: VisualBible,
  _shots?: Shot[]
): { valid: boolean; issues: VisualBibleValidationIssue[] } {
  const issues: VisualBibleValidationIssue[] = [];

  for (const char of bible.characters) {
    if (
      !char.canonicalDescription.trim() ||
      char.canonicalDescription.includes('[DEFINE VISUAL ANCHOR')
    ) {
      issues.push({
        code: 'UNANCHORED_CHARACTER',
        severity: 'warning',
        entityId: char.id,
        entityName: char.name,
        message: `Character "${char.name}" lacks a finalized verbatim visual description anchor.`,
        remediation: 'Fill in canonicalDescription with exact age, facial features, hair, and wardrobe.',
      });
    }

    if (char.wardrobeStates.length === 0) {
      issues.push({
        code: 'MISSING_WARDROBE_STATE',
        severity: 'warning',
        entityId: char.id,
        entityName: char.name,
        message: `Character "${char.name}" has no wardrobe states defined.`,
        remediation: 'Add at least one wardrobe state (w1) for visual continuity.',
      });
    }

    if (char.realHumanFacePolicy === 'asset_library_verified') {
      const hasValidAssetUri =
        (char.assetLibraryUri && ASSET_LIBRARY_URI_REGEX.test(char.assetLibraryUri)) ||
        char.wardrobeStates.some(
          (w) => w.assetLibraryUri && ASSET_LIBRARY_URI_REGEX.test(w.assetLibraryUri)
        );
      if (!hasValidAssetUri) {
        issues.push({
          code: 'UNVERIFIED_REAL_HUMAN_FACE',
          severity: 'error',
          entityId: char.id,
          entityName: char.name,
          message: `Character "${char.name}" is marked asset_library_verified without a valid BytePlus asset://<id> URI.`,
          remediation: 'Upload actor portrait to BytePlus Asset Library and assign asset://<id> to assetLibraryUri.',
        });
      }
    } else if (char.realHumanFacePolicy === 'unverified_real_photo') {
      issues.push({
        code: 'UNVERIFIED_REAL_HUMAN_FACE',
        severity: 'warning',
        entityId: char.id,
        entityName: char.name,
        message: `Character "${char.name}" uses an unverified real human photo that may fail ModelArk moderation.`,
        remediation: 'Register via BytePlus Asset Library (asset://<id>) or switch to stylized_ai turnaround.',
      });
    }
  }

  for (const loc of bible.locations) {
    if (!loc.lightingSpec.trim()) {
      issues.push({
        code: 'UNANCHORED_LOCATION',
        severity: 'warning',
        entityId: loc.id,
        entityName: loc.name,
        message: `Location "${loc.name}" has no lighting specification.`,
        remediation: 'Define lightingSpec and keyLightDirection to maintain shot-to-shot light continuity.',
      });
    }
  }

  return {
    valid: issues.every((i) => i.severity !== 'error'),
    issues,
  };
}
