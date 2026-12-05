import { describe, expect, it } from 'vitest';
import {
  applyReturnLastFrameChaining,
  auditRealFaceCompliance,
  autoFixSeedanceShot,
  buildDraftTask,
  buildDraftUpgradeTask,
  buildFirstFrameI2VTask,
  buildFirstLastFrameI2VTask,
  buildGreenScreenPhysicsTask,
  buildOmniReferenceTask,
  buildSeamlessTransitionTask,
  buildSeedanceTaskFromShot,
  buildSurgicalEditTask,
  buildT2VTask,
  buildVideoExtensionTask,
  buildWhiteModelRenderTask,
  clearCustomProfiles,
  compileSeedancePrompt,
  DEFAULT_FAL_PRICING,
  estimateDraftWorkflowCost,
  estimateShotTokenCost,
  extractReachableChainSubgraph,
  isValidAssetLibraryUri,
  lintSeedanceShot,
  listModelProfiles,
  mapSeedanceTaskModeToMediaTaskMode,
  OFFICIAL_SEEDANCE_PROFILES,
  registerCustomProfile,
  resolveCompliantRefs,
  resolveEffectiveProfile,
  resolveModelId,
  SeedanceUnsupportedFeatureError,
  UnknownModelProfileError,
  type Shot,
  type VisualBible,
} from '../index.js';

function makeBaseShot(overrides: Partial<Shot> = {}): Shot {
  return {
    shotId: 'sc_01_sh_01',
    sceneId: 'sc_01',
    shotCode: '1A',
    orderIndex: 0,
    description: 'Mara pauses beneath a glowing streetlamp in steady rain.',
    coverageRole: 'master',
    shotSize: 'MS',
    cameraAngle: 'eye_level',
    cameraAzimuthDeg: 90,
    cameraZoneSide: 'A',
    cameraMovement: 'slow_push_in',
    lensSpec: '35mm f/2.8',
    durationSec: 8,
    seedanceTaskMode: 't2v',
    continuity: {
      framePositions: [
        {
          characterId: 'char_01',
          characterName: 'MARA',
          side: 'left',
          eyeline: 'L->R',
          offscreenTarget: 'KAI screen-right',
        },
      ],
      startState: 'Mara standing beneath awning gripping brass compass',
      endState: 'Mara lowers compass and looks off screen-right in composed stillness',
      wardrobeStateMap: { char_01: 'w1' },
    },
    multimodalRefs: [],
    timedBeats: [
      {
        startSec: 0,
        endSec: 4,
        action: 'Mara turns toward the rain-slick street.',
        dialogue: [
          {
            speakerId: 'char_01',
            speakerName: 'MARA',
            language: 'en',
            delivery: 'quietly',
            line: 'We move at midnight.',
          },
        ],
        sfx: ['steady rain pattering on asphalt'],
        music: 'low pensive cello drone',
        subtitles: [],
      },
      {
        startSec: 4,
        endSec: 8,
        action: 'She lifts the brass compass toward the neon glow.',
        dialogue: [],
        sfx: ['brass lid clicks open'],
        subtitles: [],
      },
    ],
    compiledPrompt: '',
    lintResults: [],
    takes: [],
    ...overrides,
  };
}

const SAMPLE_BIBLE: VisualBible = {
  characters: [
    {
      id: 'char_01',
      name: 'MARA',
      canonicalDescription: 'Woman in her early 30s, sharp cheekbones, dark asymmetric bob, weathered olive trenchcoat',
      anchorLocked: true,
      ageBuildHair: '30s, dark bob',
      wardrobeStates: [
        {
          stateId: 'w1',
          label: 'rain-damp olive trenchcoat',
          sceneIds: ['sc_01'],
          assetLibraryUri: 'asset://actor_mara_verified_01',
        },
      ],
      turnaroundSheetUrls: {},
      voiceProfile: { timbre: 'calm contralto', language: 'en' },
      realHumanFacePolicy: 'asset_library_verified',
      assetLibraryUri: 'asset://actor_mara_verified_01',
    },
  ],
  locations: [
    {
      id: 'loc_01',
      name: 'RAIN-SLICK ALLEY',
      intExt: 'EXT',
      timeOfDay: 'NIGHT',
      lightingSpec: 'Cool cyan streetlamp rim light with warm amber neon bounce',
      keyLightDirection: 'screen-left',
      referenceImages: [],
      roomToneSpec: 'Night rain and distant city traffic',
      sceneIds: ['sc_01'],
    },
  ],
  props: [],
  audioMotifs: [],
};

describe('F1 — Seedance 2.0 & 2.5 Model Capability Profile Registry', () => {
  it('resolves all 5 official models, short aliases, and Volcengine doubao-* aliases with exact capabilities', () => {
    expect(resolveModelId('seedance-2.0')).toBe('dreamina-seedance-2-0-260128');
    expect(resolveModelId('seedance-2.0-fast')).toBe('dreamina-seedance-2-0-fast-260128');
    expect(resolveModelId('seedance-2.0-mini')).toBe('dreamina-seedance-2-0-mini-260615');
    expect(resolveModelId('seedance-2.5')).toBe('dreamina-seedance-2-5-260628');
    expect(resolveModelId('seedance-2.5-flash')).toBe('dreamina-seedance-2-5-flash-261115');
    expect(resolveModelId('doubao-seedance-2-5-260628')).toBe('dreamina-seedance-2-5-260628');

    const p20 = resolveEffectiveProfile('seedance-2.0');
    expect(p20.durationSec.min).toBe(4);
    expect(p20.durationSec.max).toBe(15);
    expect(p20.maxReferences).toEqual({ total: 15, images: 9, videos: 3, audios: 3 });
    expect(p20.native4k).toBe(true);
    expect(p20.bitDepthByResolution['4k']).toBe(10);
    expect(p20.supportsDraftMode).toBe(false);
    expect(p20.aspectRatios).not.toContain('9:21');
    expect(p20.fps).toBe(24);

    const p25 = resolveEffectiveProfile('seedance-2.5');
    expect(p25.durationSec.max).toBe(30);
    expect(p25.maxReferences).toEqual({ total: 50, images: 30, videos: 10, audios: 10 });
    expect(p25.native4k).toBe(false);
    expect(p25.resolutions).toEqual(['480p', '720p', '1080p']);
    expect(p25.supportsDraftMode).toBe(true);
    expect(p25.supportsLockedUnlockedModes).toBe(true);
    expect(p25.aspectRatios).toContain('9:21');
    expect(p25.outputFormats).toContain('mov');

    const p25f = resolveEffectiveProfile('seedance-2.5-flash');
    expect(p25f.maxReferences).toEqual({ total: 20, images: 10, videos: 5, audios: 5 });
    expect(p25f.supportsDraftMode).toBe(false);
    expect(p25f.resolutions).toEqual(['480p', '720p']);
  });

  it('throws UnknownModelProfileError listing supported IDs on invalid model', () => {
    expect(() => resolveModelId('seedance-9.9')).toThrow(UnknownModelProfileError);
  });

  it('applies provider overrides cleanly (E9 fal-ai 12-ref cap, volcengine-cn mp4/doubao, dreamina upscaled 4k, magnific seed)', () => {
    const fal20 = resolveEffectiveProfile('seedance-2.0', 'fal-ai');
    expect(fal20.maxReferences.total).toBe(12);

    const cn25 = resolveEffectiveProfile('seedance-2.5', 'volcengine-cn');
    expect(cn25.effectiveModelId).toBe('doubao-seedance-2-5-260628');
    expect(cn25.outputFormats).toEqual(['mp4']);

    const dreamina25 = resolveEffectiveProfile('seedance-2.5', 'dreamina-web');
    expect(dreamina25.resolutions).toContain('4k');
    expect(dreamina25.native4k).toBe(false);
    expect(dreamina25.upscaledResolutions).toContain('4k');

    const mag25 = resolveEffectiveProfile('seedance-2.5', 'magnific');
    expect(mag25.supportsSeed).toBe(true);
    expect(mag25.supportsDedicatedNegativePromptField).toBe(true);

    expect(listModelProfiles().length).toBe(5);
    registerCustomProfile({
      ...OFFICIAL_SEEDANCE_PROFILES['dreamina-seedance-2-5-260628'],
      id: 'dreamina-seedance-3-0-preview',
      shortAlias: 'seedance-3.0',
      displayName: 'Seedance 3.0 Preview',
    });
    expect(resolveModelId('seedance-3.0')).toBe('dreamina-seedance-3-0-preview');
    clearCustomProfiles();
  });
});

describe('F2 & F3 — 5-Layer Prompt Compiler, Dual-Format Timeline, E10 & E20', () => {
  it('emits Shot 1..N sequential grammar for Seedance 2.0 and [start-end] + End state for Seedance 2.5', () => {
    const shot = makeBaseShot({
      multimodalRefs: [
        {
          slotTag: '@Image 1',
          apiRole: 'reference_image',
          sourceType: 'character',
          characterId: 'char_01',
          uri: 'asset://actor_mara_verified_01',
          assignedJob: 'MARA front turnaround',
        },
      ],
    });

    const p20 = resolveEffectiveProfile('seedance-2.0');
    const c20 = compileSeedancePrompt(shot, {
      profile: p20,
      audioMode: 'native_full',
      visualBible: SAMPLE_BIBLE,
    });
    expect(c20.timelineFormat).toBe('seedance-2.0-shots');
    expect(c20.layers.layer5TimelineAndAudio).toContain('Shot 1:');
    expect(c20.layers.layer5TimelineAndAudio).toContain('Shot 2:');
    expect(c20.layers.layer5TimelineAndAudio).not.toContain('[0-4s]');
    expect(c20.compiledPrompt).toContain('<steady rain pattering on asphalt>');
    expect(c20.compiledPrompt).toContain('(low pensive cello drone)');
    expect(c20.compiledPrompt).toContain('{We move at midnight.}');
    expect(c20.compiledPrompt).toContain('No subtitles.');

    const p25 = resolveEffectiveProfile('seedance-2.5');
    const c25 = compileSeedancePrompt(shot, {
      profile: p25,
      audioMode: 'native_full',
      visualBible: SAMPLE_BIBLE,
    });
    expect(c25.timelineFormat).toBe('seedance-2.5-timecoded');
    expect(c25.layers.layer5TimelineAndAudio).toContain('[0-4s]');
    expect(c25.layers.layer5TimelineAndAudio).toContain('[4-8s]');
    expect(c25.layers.layer5TimelineAndAudio).toContain('End state:');
  });

  it('auto-injects explicit language tags for non-EN/ZH dialogue (E10) and omits for EN/ZH', () => {
    const shot = makeBaseShot({
      timedBeats: [
        {
          startSec: 0,
          endSec: 4,
          action: 'Mara greets the courier.',
          dialogue: [
            { speakerName: 'MARA', delivery: 'warmly', line: 'こんにちは' },
            { speakerName: 'KAI', language: 'fr', line: 'Bonjour tout le monde' },
          ],
          sfx: [],
          subtitles: [],
        },
      ],
    });
    const res = compileSeedancePrompt(shot, {
      profile: resolveEffectiveProfile('seedance-2.5'),
      audioMode: 'native_full',
    });
    expect(res.compiledPrompt).toContain('MARA (warmly) says in Japanese {こんにちは}');
    expect(res.compiledPrompt).toContain('KAI says in French {Bonjour tout le monde}');
    expect(res.languageTagsInjected).toHaveLength(2);
  });

  it('suppresses BGM in native_dialogue_sfx_no_bgm and strips audio in silent_for_daw (E20)', () => {
    const shot = makeBaseShot();
    const p25 = resolveEffectiveProfile('seedance-2.5');

    const noBgm = compileSeedancePrompt(shot, {
      profile: p25,
      audioMode: 'native_dialogue_sfx_no_bgm',
    });
    expect(noBgm.bgmSuppressed).toBe(true);
    expect(noBgm.generateAudioRecommended).toBe(true);
    expect(noBgm.compiledPrompt).toContain('(No music)');
    expect(noBgm.compiledPrompt).toContain('No BGM.');
    expect(noBgm.compiledPrompt).not.toContain('low pensive cello drone');

    const silent = compileSeedancePrompt(shot, {
      profile: p25,
      audioMode: 'silent_for_daw',
    });
    expect(silent.bgmSuppressed).toBe(true);
    expect(silent.generateAudioRecommended).toBe(false);
    expect(silent.compiledPrompt).not.toContain('{We move at midnight.}');
  });

  it('detects unbound @Image tags in prompt', () => {
    const shot = makeBaseShot({
      timedBeats: [
        {
          startSec: 0,
          endSec: 5,
          action: 'Match lighting from @Image 3 across the corridor.',
          dialogue: [],
          sfx: [],
          subtitles: [],
        },
      ],
    });
    const res = compileSeedancePrompt(shot, {
      profile: resolveEffectiveProfile('seedance-2.5'),
      audioMode: 'native_full',
    });
    expect(res.unboundTags).toContain('@Image 3');
  });
});

describe('F4 & F5 — Pre-Flight Linter, Auto-Fixer (E1–E11, E17, E18, E20) & Chaining', () => {
  const p25 = resolveEffectiveProfile('seedance-2.5');
  const p20 = resolveEffectiveProfile('seedance-2.0');

  it('E1: detects framing + reference collision and auto-fixes via Omni first-frame workaround & 2-pass plan', () => {
    const shot = makeBaseShot({
      seedanceTaskMode: 'first_frame_i2v',
      compiledPrompt: 'Keep @Image 1 identity consistent.',
      multimodalRefs: [
        {
          slotTag: '@Image 1',
          apiRole: 'first_frame',
          sourceType: 'storyboard',
          uri: 'https://cdn.example/frame1.png',
          assignedJob: 'opening composition',
        },
        {
          slotTag: '@Image 2',
          apiRole: 'reference_image',
          sourceType: 'character',
          uri: 'https://cdn.example/char.png',
          assignedJob: 'character sheet',
        },
      ],
    });

    const lint = lintSeedanceShot(shot, { profile: p25 });
    expect(lint.valid).toBe(false);
    expect(lint.issues.some((i) => i.ruleId === 'SEEDANCE_ROLE_COLLISION')).toBe(true);

    const fixed = autoFixSeedanceShot(shot, { profile: p25 });
    expect(fixed.shot.seedanceTaskMode).toBe('omni_r2v');
    expect(fixed.shot.compiledPrompt).toContain('@Image 1 as the first frame.');
    expect(fixed.shot.multimodalRefs.every((r) => r.apiRole === 'reference_image')).toBe(true);
    expect(fixed.remainingLint.issues.some((i) => i.ruleId === 'SEEDANCE_ROLE_COLLISION')).toBe(false);

    const twoPass = autoFixSeedanceShot(shot, { profile: p25, framingStrategy: 'two_pass' });
    expect(twoPass.twoPassWorkaroundPlan?.pass2TaskMode).toBe('first_frame_i2v');
  });

  it('E2: catches accidental Seedance 2.5 edit/extend triggers and rewrites cleanly', () => {
    const shot = makeBaseShot({
      seedanceTaskMode: 'omni_r2v',
      compiledPrompt: 'Replace the sunset with storm rain and change her jacket to crimson while following @Video 1.',
      multimodalRefs: [
        {
          slotTag: '@Video 1',
          apiRole: 'reference_video',
          sourceType: 'camera_motion',
          uri: 'https://cdn.example/motion.mp4',
          assignedJob: 'camera pace',
          mediaMeta: { durationSec: 6, supportsHttpRange: true, hasMoovFaststart: true },
        },
      ],
    });

    const lint = lintSeedanceShot(shot, { profile: p25 });
    expect(lint.issues.some((i) => i.ruleId === 'SEEDANCE_25_ACCIDENTAL_EDIT_TRIGGER')).toBe(true);

    const fixed = autoFixSeedanceShot(shot, { profile: p25 });
    expect(
      fixed.remainingLint.issues.some((i) => i.ruleId === 'SEEDANCE_25_ACCIDENTAL_EDIT_TRIGGER')
    ).toBe(false);
  });

  it('E3, E4, E5, E6: catches AR mismatch, Locked params, Draft guard, and 4K native routing', () => {
    // E3 AR mismatch
    const arShot = makeBaseShot({
      seedanceTaskMode: 'first_last_frame_i2v',
      multimodalRefs: [
        {
          slotTag: '@Image 1',
          apiRole: 'first_frame',
          sourceType: 'storyboard',
          uri: 'https://cdn.example/f1.png',
          assignedJob: 'start',
          mediaMeta: { width: 1920, height: 1080 },
        },
        {
          slotTag: '@Image 2',
          apiRole: 'last_frame',
          sourceType: 'storyboard',
          uri: 'https://cdn.example/f2.png',
          assignedJob: 'end',
          mediaMeta: { width: 1600, height: 1200 },
        },
      ],
    });
    expect(
      lintSeedanceShot(arShot, { profile: p25 }).issues.some(
        (i) => i.ruleId === 'SEEDANCE_FIRST_LAST_FRAME_AR_MISMATCH'
      )
    ).toBe(true);

    // E4 Locked params
    const editShot = makeBaseShot({
      seedanceTaskMode: 'edit_video',
      durationSec: 10,
      apiPayload: {
        model: p25.effectiveModelId,
        content: [{ type: 'text', text: 'Modify @Video 1 lighting' }],
        ratio: '16:9',
        duration: 10,
        resolution: '1080p',
        output_format: 'mov',
        generate_audio: true,
      },
    });
    const editLint = lintSeedanceShot(editShot, { profile: p25 });
    expect(
      editLint.issues.filter((i) => i.ruleId === 'SEEDANCE_25_LOCKED_PARAM_VIOLATION').length
    ).toBe(2);
    const editFixed = autoFixSeedanceShot(editShot, { profile: p25 });
    expect(editFixed.shot.apiPayload?.ratio).toBe('adaptive');
    expect(editFixed.shot.apiPayload?.duration).toBe(-1);

    // E5 Draft mode blocked on 2.5 Flash & 2.0
    const draftShot = makeBaseShot({ draftMode: true });
    expect(
      lintSeedanceShot(draftShot, { profile: resolveEffectiveProfile('seedance-2.5-flash') }).issues.some(
        (i) => i.ruleId === 'SEEDANCE_DRAFT_MODE_UNSUPPORTED'
      )
    ).toBe(true);
    expect(
      lintSeedanceShot(draftShot, { profile: p20 }).issues.some(
        (i) => i.ruleId === 'SEEDANCE_DRAFT_MODE_UNSUPPORTED'
      )
    ).toBe(true);

    // E6 Native 4K on 2.5 -> auto-routes <=15s shot to 2.0 Standard, clamps >15s shot to 1080p + upscale flag
    const short4k = makeBaseShot({
      durationSec: 10,
      apiPayload: {
        model: p25.effectiveModelId,
        content: [{ type: 'text', text: 'Wide neon skyline' }],
        ratio: '16:9',
        duration: 10,
        resolution: '4k',
        output_format: 'mp4',
        generate_audio: true,
      },
    });
    const short4kFix = autoFixSeedanceShot(short4k, { profile: p25 });
    expect(short4kFix.shot.modelProfileOverride).toBe('dreamina-seedance-2-0-260128');

    const long4k = makeBaseShot({
      durationSec: 22,
      apiPayload: {
        model: p25.effectiveModelId,
        content: [{ type: 'text', text: 'Long 22s tracking take' }],
        ratio: '16:9',
        duration: 22,
        resolution: '4k',
        output_format: 'mp4',
        generate_audio: true,
      },
    });
    const long4kFix = autoFixSeedanceShot(long4k, { profile: p25 });
    expect(long4kFix.shot.apiPayload?.resolution).toBe('1080p');
    expect(long4kFix.shot.postProcessUpscale4k).toBe(true);
  });

  it('E7, E8, E9, E11, E17, E18, E20 & Media Caps: all detected and auto-fixed accurately', () => {
    // E7 unmeasurable ref video + E8 real face raw URI + E11 visual negative + E20 silent DAW
    const badShot = makeBaseShot({
      audioModeOverride: 'silent_for_daw',
      compiledPrompt: 'Portrait of Mara, no blur, don\'t show hands, No subtitles, No BGM.',
      apiPayload: {
        model: p25.effectiveModelId,
        content: [{ type: 'text', text: 'Portrait' }],
        ratio: '16:9',
        duration: 8,
        resolution: '1080p',
        output_format: 'mp4',
        generate_audio: true,
      },
      multimodalRefs: [
        {
          slotTag: '@Image 1',
          apiRole: 'reference_image',
          sourceType: 'character',
          characterId: 'char_01',
          uri: 'https://raw.example/mara-face.jpg',
          assignedJob: 'MARA',
        },
        {
          slotTag: '@Video 1',
          apiRole: 'reference_video',
          sourceType: 'camera_motion',
          uri: 'https://raw.example/unmeasurable.mp4',
          assignedJob: 'camera ref',
          mediaMeta: { supportsHttpRange: false },
        },
      ],
    });

    const lint = lintSeedanceShot(badShot, { profile: p25, visualBible: SAMPLE_BIBLE });
    const ruleIds = new Set(lint.issues.map((i) => i.ruleId));
    expect(ruleIds.has('SEEDANCE_UNMEASURABLE_REF_VIDEO_BILLING')).toBe(true);
    expect(ruleIds.has('SEEDANCE_REAL_FACE_ASSET_POLICY')).toBe(true);
    expect(ruleIds.has('SEEDANCE_VISUAL_NEGATIVE_BOOMERANG')).toBe(true);
    expect(ruleIds.has('SEEDANCE_DAW_BGM_BLEED')).toBe(true);

    const fixed = autoFixSeedanceShot(badShot, { profile: p25, visualBible: SAMPLE_BIBLE });
    expect(fixed.shot.multimodalRefs[0]?.uri).toBe('asset://actor_mara_verified_01');
    expect(fixed.shot.apiPayload?.generate_audio).toBe(false);
    expect(fixed.shot.compiledPrompt).toContain('sharp crisp focus');
    expect(fixed.shot.compiledPrompt).toContain('No subtitles');

    // E9: 14 refs on 2.0 via fal-ai (12-ref cap) fails; 15 refs on ModelArk passes (<=9 img, <=3 vid, <=3 aud)
    const refs14 = [
      ...Array.from({ length: 9 }, (_, i) => ({
        slotTag: `@Image ${i + 1}`,
        apiRole: 'reference_image' as const,
        sourceType: 'style' as const,
        uri: `https://cdn.example/i${i}.png`,
        assignedJob: `style ${i}`,
      })),
      ...Array.from({ length: 3 }, (_, i) => ({
        slotTag: `@Video ${i + 1}`,
        apiRole: 'reference_video' as const,
        sourceType: 'camera_motion' as const,
        uri: `https://cdn.example/v${i}.mp4`,
        assignedJob: `vid ${i}`,
        mediaMeta: { durationSec: 4, supportsHttpRange: true, hasMoovFaststart: true },
      })),
      ...Array.from({ length: 2 }, (_, i) => ({
        slotTag: `@Audio ${i + 1}`,
        apiRole: 'reference_audio' as const,
        sourceType: 'audio_sfx' as const,
        uri: `https://cdn.example/a${i}.wav`,
        assignedJob: `aud ${i}`,
        mediaMeta: { durationSec: 4 },
      })),
    ];
    const shot14 = makeBaseShot({ multimodalRefs: refs14 });
    expect(
      lintSeedanceShot(shot14, { profile: resolveEffectiveProfile('seedance-2.0', 'fal-ai') }).issues.some(
        (i) => i.ruleId === 'SEEDANCE_REFERENCE_CAP_EXCEEDED'
      )
    ).toBe(true);
    expect(
      lintSeedanceShot(shot14, { profile: p20 }).issues.some(
        (i) => i.ruleId === 'SEEDANCE_REFERENCE_CAP_EXCEEDED'
      )
    ).toBe(false);

    // E18: 45-word monologue in 10s shot triggers overflow & autoFix extends duration
    const longDialogue = Array.from({ length: 45 }, (_, i) => `word${i}`).join(' ');
    const overflowShot = makeBaseShot({
      durationSec: 10,
      timedBeats: [
        {
          startSec: 0,
          endSec: 10,
          action: 'Mara speaks intently.',
          dialogue: [{ speakerId: 'char_01', speakerName: 'MARA', line: longDialogue }],
          sfx: [],
          subtitles: [],
        },
      ],
    });
    expect(
      lintSeedanceShot(overflowShot, { profile: p25 }).issues.some(
        (i) => i.ruleId === 'SEEDANCE_DIALOGUE_DURATION_OVERFLOW'
      )
    ).toBe(true);
    const extended = autoFixSeedanceShot(overflowShot, { profile: p25 });
    expect(extended.shot.durationSec).toBeGreaterThan(20);
    expect(extended.shot.durationSec).toBeLessThanOrEqual(30);
  });

  it('F5: applyReturnLastFrameChaining links shots, handles Omni conflict, and detects cycles', () => {
    const s1 = makeBaseShot({
      shotId: 'sh_1',
      shotCode: '1A',
      takes: [
        {
          takeId: 't1',
          status: 'approved',
          lastFrameUrl: 'https://cdn.example/sh1_last.png',
          createdAt: '2026-12-02T00:00:00Z',
        },
      ],
    });
    const s2 = makeBaseShot({
      shotId: 'sh_2',
      shotCode: '1B',
      continuity: {
        chainFromPreviousShotId: 'sh_1',
        framePositions: [],
        startState: '',
        endState: 'Holds still',
        wardrobeStateMap: {},
      },
      multimodalRefs: [
        {
          slotTag: '@Image 1',
          apiRole: 'reference_image',
          sourceType: 'character',
          uri: 'asset://actor_mara_verified_01',
          assignedJob: 'MARA',
        },
      ],
    });

    const chained = applyReturnLastFrameChaining([s1, s2], () => p25);
    expect(chained.errors).toHaveLength(0);
    expect(chained.shots[0]?.continuity.returnLastFrame).toBe(true);
    expect(chained.links[0]?.resolvedMode).toBe('omni_r2v_workaround');
    expect(chained.shots[1]?.multimodalRefs[0]?.uri).toBe('https://cdn.example/sh1_last.png');
    expect(chained.shots[1]?.multimodalRefs[1]?.slotTag).toBe('@Image 2');

    // Cycle detection (sh_1 -> sh_2 -> sh_1)
    const cyclic1 = makeBaseShot({
      shotId: 'c1',
      continuity: { ...s1.continuity, chainFromPreviousShotId: 'c2' },
    });
    const cyclic2 = makeBaseShot({
      shotId: 'c2',
      continuity: { ...s1.continuity, chainFromPreviousShotId: 'c1' },
    });
    const cycleRes = applyReturnLastFrameChaining([cyclic1, cyclic2], () => p25);
    expect(cycleRes.errors.some((e) => e.ruleId === 'SEEDANCE_CHAIN_CYCLE')).toBe(true);
  });
});

describe('F6–F9 — Cost Estimator, All 10 Task Builders & Real-Face Compliance', () => {
  const p25 = resolveEffectiveProfile('seedance-2.5');
  const p25Flash = resolveEffectiveProfile('seedance-2.5-flash');

  it('computes exact token formula with 1K ceil rounding, E7 unmeasurable spike, custom pricing & Draft savings', () => {
    const c1080 = estimateShotTokenCost(
      { resolution: '1080p', aspectRatio: '16:9', outputSeconds: 10 },
      p25
    );
    expect(c1080.billedTokens).toBe(486_000);

    const c480 = estimateShotTokenCost(
      { resolution: '480p', aspectRatio: '16:9', outputSeconds: 10 },
      p25
    );
    expect(c480.billedTokens).toBe(97_000);

    const with5sVid = estimateShotTokenCost(
      {
        resolution: '1080p',
        aspectRatio: '16:9',
        outputSeconds: 8,
        multimodalRefs: [
          {
            slotTag: '@Video 1',
            apiRole: 'reference_video',
            sourceType: 'camera_motion',
            uri: 'https://cdn.example/v.mp4',
            assignedJob: 'motion',
            mediaMeta: { durationSec: 5, supportsHttpRange: true, hasMoovFaststart: true },
          },
        ],
      },
      p25
    );
    expect(with5sVid.billedTokens).toBe(632_000);

    // E7 unmeasurable spike bills at 30s instead of 5s -> 1,847,000 tokens
    const spike = estimateShotTokenCost(
      {
        resolution: '1080p',
        aspectRatio: '16:9',
        outputSeconds: 8,
        multimodalRefs: [
          {
            slotTag: '@Video 1',
            apiRole: 'reference_video',
            sourceType: 'camera_motion',
            uri: 'https://cdn.example/v.mp4',
            assignedJob: 'motion',
            mediaMeta: { durationSec: 5, supportsHttpRange: false },
          },
        ],
      },
      p25
    );
    expect(spike.unmeasurableVideoSpike).toBe(true);
    expect(spike.billedTokens).toBe(1_847_000);
    expect(spike.potentialExtraTokens).toBe(1_215_000);

    // Custom Fal pricing table injection
    const falCost = estimateShotTokenCost(
      { resolution: '1080p', aspectRatio: '16:9', outputSeconds: 10 },
      p25,
      DEFAULT_FAL_PRICING
    );
    expect(falCost.estimatedUsd).toBeGreaterThan(c1080.estimatedUsd);

    // Draft savings on 2.5 Standard vs rejected on 2.5 Flash
    const savings = estimateDraftWorkflowCost(
      { aspectRatio: '16:9', outputSeconds: 10 },
      p25,
      { draftTakes: 3, targetResolution: '1080p' }
    );
    expect(savings.supported).toBe(true);
    expect(savings.savingsUsd).toBeGreaterThan(0);

    const flashDraft = estimateDraftWorkflowCost(
      { aspectRatio: '16:9', outputSeconds: 10 },
      p25Flash
    );
    expect(flashDraft.supported).toBe(false);
  });

  it('builds all 10 Seedance task payloads, enforces Locked mode & MOV/MP4 routing, and checks F9 real-face asset:// compliance', () => {
    expect(buildT2VTask({ prompt: 'Wide rainy street', duration: 6 }).payload.ratio).toBe('16:9');
    expect(
      buildFirstFrameI2VTask({
        prompt: 'Push in',
        firstFrame: {
          slotTag: '@Image 1',
          apiRole: 'first_frame',
          sourceType: 'storyboard',
          uri: 'https://cdn.example/f1.png',
          assignedJob: 'start',
        },
      }).payload.ratio
    ).toBe('adaptive');

    expect(
      buildFirstLastFrameI2VTask({
        prompt: 'Smooth transition',
        firstFrame: {
          slotTag: '@Image 1',
          apiRole: 'first_frame',
          sourceType: 'storyboard',
          uri: 'https://cdn.example/f1.png',
          assignedJob: 'start',
          mediaMeta: { width: 1920, height: 1080 },
        },
        lastFrame: {
          slotTag: '@Image 2',
          apiRole: 'last_frame',
          sourceType: 'storyboard',
          uri: 'https://cdn.example/f2.png',
          assignedJob: 'end',
          mediaMeta: { width: 1920, height: 1080 },
        },
      }).payload.content
    ).toHaveLength(3);

    expect(
      buildOmniReferenceTask({
        prompt: 'Use @Image 1 character',
        references: [
          {
            slotTag: '@Image 1',
            apiRole: 'reference_image',
            sourceType: 'character',
            uri: 'asset://actor_mara_verified_01',
            assignedJob: 'MARA',
          },
        ],
      }).payload.omni_reference_task_type
    ).toBe('auto');

    // Draft & Upgrade on 2.5 Std; throws on 2.5 Flash
    const draftTask = buildDraftTask({ prompt: 'Draft test', duration: 6 });
    expect(draftTask.payload.draft).toBe(true);
    expect(draftTask.payload.resolution).toBe('480p');
    const upgradeTask = buildDraftUpgradeTask({
      draftTaskId: 'cgt-draft-123',
      prompt: 'Draft test',
      targetResolution: '1080p',
    });
    expect(upgradeTask.payload.draft_task_id).toBe('cgt-draft-123');
    expect(() =>
      buildDraftTask({ prompt: 'Bad draft' }, { modelIdOrAlias: 'seedance-2.5-flash' })
    ).toThrow(SeedanceUnsupportedFeatureError);

    // Surgical Edit: ratio adaptive, duration -1, mov on BytePlus, mp4 on volcengine-cn
    const editBytePlus = buildSurgicalEditTask({
      sourceVideo: {
        slotTag: '@Video 1',
        apiRole: 'reference_video',
        sourceType: 'edit_source',
        uri: 'https://cdn.example/clip.mp4',
        assignedJob: 'source',
        mediaMeta: { durationSec: 8, supportsHttpRange: true, hasMoovFaststart: true },
      },
      editDomain: 'video',
      operation: 'modify',
      windowSec: { startSec: 2, endSec: 5 },
      instruction: 'Change neon sign from blue to amber.',
    });
    expect(editBytePlus.payload.ratio).toBe('adaptive');
    expect(editBytePlus.payload.duration).toBe(-1);
    expect(editBytePlus.payload.output_format).toBe('mov');

    const editCn = buildSurgicalEditTask(
      {
        sourceVideo: {
          slotTag: '@Video 1',
          apiRole: 'reference_video',
          sourceType: 'edit_source',
          uri: 'https://cdn.example/clip.mp4',
          assignedJob: 'source',
          mediaMeta: { durationSec: 8, supportsHttpRange: true, hasMoovFaststart: true },
        },
        editDomain: 'audio',
        operation: 'remove',
        audioTarget: 'music',
        instruction: 'Remove background score leaving dialogue intact.',
      },
      { providerId: 'volcengine-cn' }
    );
    expect(editCn.payload.output_format).toBe('mp4');

    // Extension (forward & backward) & Seamless Transition
    const extBack = buildVideoExtensionTask({
      sourceVideo: {
        slotTag: '@Video 1',
        apiRole: 'reference_video',
        sourceType: 'edit_source',
        uri: 'https://cdn.example/clip.mp4',
        assignedJob: 'base',
        mediaMeta: { durationSec: 6, supportsHttpRange: true, hasMoovFaststart: true },
      },
      direction: 'backward',
      extensionSec: 5,
      instruction: 'Show Mara walking into the alley before stopping.',
    });
    expect(extBack.payload.ratio).toBe('adaptive');

    const trans = buildSeamlessTransitionTask({
      outgoingVideo: {
        slotTag: '@Video 1',
        apiRole: 'reference_video',
        sourceType: 'edit_source',
        uri: 'https://cdn.example/a.mp4',
        assignedJob: 'out',
        mediaMeta: { durationSec: 5, supportsHttpRange: true, hasMoovFaststart: true },
      },
      incomingVideo: {
        slotTag: '@Video 2',
        apiRole: 'reference_video',
        sourceType: 'edit_source',
        uri: 'https://cdn.example/b.mp4',
        assignedJob: 'in',
        mediaMeta: { durationSec: 5, supportsHttpRange: true, hasMoovFaststart: true },
      },
      transitionDurationSec: 4,
      instruction: 'Whip pan through raindrop reflection.',
    });
    expect(trans.payload.output_format).toBe('mov');

    // F8: 3D White-Model (@白模1 & @WhiteModel 1) + Green-Screen physics
    const wm = buildWhiteModelRenderTask({
      whiteModelVideo: {
        slotTag: '@白模1',
        apiRole: 'reference_video',
        sourceType: 'white_model',
        uri: 'https://cdn.example/previs.mp4',
        assignedJob: 'clay previs',
        mediaMeta: {
          width: 1280,
          height: 720,
          fps: 24,
          durationSec: 6,
          supportsHttpRange: true,
          hasMoovFaststart: true,
        },
      },
      materialImageRefs: [
        {
          slotTag: '@Image 1',
          apiRole: 'reference_image',
          sourceType: 'location',
          uri: 'https://cdn.example/brick.png',
          assignedJob: 'wet brick texture',
        },
      ],
      tagStyle: 'zh',
      instruction: 'Render photoreal rain-soaked alley.',
    });
    expect(wm.payload.content[0]?.type === 'text' && wm.payload.content[0].text).toContain('@白模1');

    const gs = buildGreenScreenPhysicsTask({
      greenScreenVideo: {
        slotTag: '@Video 1',
        apiRole: 'reference_video',
        sourceType: 'green_screen',
        uri: 'https://cdn.example/gs.mp4',
        assignedJob: 'actor walk',
        mediaMeta: { durationSec: 5, supportsHttpRange: true, hasMoovFaststart: true },
      },
      environmentImageRefs: [
        {
          slotTag: '@Image 1',
          apiRole: 'reference_image',
          sourceType: 'location',
          uri: 'https://cdn.example/alley.png',
          assignedJob: 'alley plate',
        },
      ],
      instruction: 'Match cool neon rim lighting on coat and hair.',
    });
    expect(gs.payload.omni_reference_task_type).toBe('auto');

    // F9 Real-face compliance & substitution
    expect(isValidAssetLibraryUri('asset://actor_mara_verified_01')).toBe(true);
    expect(isValidAssetLibraryUri('https://example.com/face.jpg')).toBe(false);
    const rawRefs = [
      {
        slotTag: '@Image 1',
        apiRole: 'reference_image' as const,
        sourceType: 'character' as const,
        characterId: 'char_01',
        uri: 'https://example.com/raw.jpg',
        assignedJob: 'MARA',
      },
    ];
    expect(auditRealFaceCompliance(rawRefs, p25, SAMPLE_BIBLE).compliant).toBe(false);
    const resolved = resolveCompliantRefs(rawRefs, p25, SAMPLE_BIBLE);
    expect(resolved.substitutedSlots).toEqual(['@Image 1']);
    expect(resolved.report.compliant).toBe(true);

    // Bridge mapper & shot builder
    expect(mapSeedanceTaskModeToMediaTaskMode('first_frame_i2v').taskMode).toBe('i2v');
    expect(mapSeedanceTaskModeToMediaTaskMode('edit_video').taskMode).toBe('video_edit');
    const builtFromShot = buildSeedanceTaskFromShot(makeBaseShot(), { visualBible: SAMPLE_BIBLE });
    expect(builtFromShot.mediaRequest.providerId).toBe('seedance-ark');
  });
});

describe('Iteration 2 Remediation Regressions — Seedance Engine (Items 1–9)', () => {
  const p25 = resolveEffectiveProfile('seedance-2.5');
  const p20 = resolveEffectiveProfile('seedance-2.0');

  it('Item 1 (E1/F5): autoFixSeedanceShot preserves exact @Image permutation, reorders apiPayload.content, and handles last_frame-only collisions', () => {
    // Case 1a: [first_frame (@Image 1), reference_image (@Image 2)]
    const case1a = makeBaseShot({
      seedanceTaskMode: 'first_frame_i2v',
      compiledPrompt: '@Image 1 establishes the opening frame. Use Mara from @Image 2 as identity.',
      multimodalRefs: [
        {
          slotTag: '@Image 1',
          apiRole: 'first_frame',
          sourceType: 'storyboard',
          uri: 'https://cdn.example/first.png',
          assignedJob: 'opening frame',
        },
        {
          slotTag: '@Image 2',
          apiRole: 'reference_image',
          sourceType: 'character',
          uri: 'https://cdn.example/mara.png',
          assignedJob: 'MARA',
        },
      ],
      apiPayload: {
        model: p25.effectiveModelId,
        content: [
          { type: 'text', text: '@Image 1 establishes the opening frame. Use Mara from @Image 2 as identity.' },
          { type: 'image_url', image_url: { url: 'https://cdn.example/first.png' }, role: 'first_frame' },
          { type: 'image_url', image_url: { url: 'https://cdn.example/mara.png' }, role: 'reference_image' },
        ],
        ratio: 'adaptive',
        duration: 8,
        resolution: '1080p',
        output_format: 'mp4',
        generate_audio: true,
      },
    });
    const fix1a = autoFixSeedanceShot(case1a, { profile: p25 });
    expect(fix1a.remainingLint.valid).toBe(true);
    expect(fix1a.remainingLint.issues.some((i) => i.ruleId === 'SEEDANCE_UNBOUND_REF_TAG')).toBe(false);
    expect(fix1a.shot.compiledPrompt).toContain('@Image 1 as the first frame.');
    expect(fix1a.shot.compiledPrompt).toContain('Use Mara from @Image 2 as identity.');
    expect(fix1a.shot.compiledPrompt).not.toContain('@Image 3');

    // Case 1b: [reference_image (@Image 1), first_frame (@Image 2), reference_image (@Image 3)]
    const case1b = makeBaseShot({
      seedanceTaskMode: 'first_frame_i2v',
      compiledPrompt: 'Character @Image 1 enters scene from @Image 2 with lighting from @Image 3.',
      multimodalRefs: [
        {
          slotTag: '@Image 1',
          apiRole: 'reference_image',
          sourceType: 'character',
          uri: 'https://cdn.example/mara.png',
          assignedJob: 'MARA',
        },
        {
          slotTag: '@Image 2',
          apiRole: 'first_frame',
          sourceType: 'storyboard',
          uri: 'https://cdn.example/first.png',
          assignedJob: 'opening frame',
        },
        {
          slotTag: '@Image 3',
          apiRole: 'reference_image',
          sourceType: 'location',
          uri: 'https://cdn.example/alley.png',
          assignedJob: 'alley lighting',
        },
      ],
      apiPayload: {
        model: p25.effectiveModelId,
        content: [
          { type: 'text', text: 'Character @Image 1 enters scene from @Image 2 with lighting from @Image 3.' },
          { type: 'image_url', image_url: { url: 'https://cdn.example/mara.png' }, role: 'reference_image' },
          { type: 'image_url', image_url: { url: 'https://cdn.example/first.png' }, role: 'first_frame' },
          { type: 'image_url', image_url: { url: 'https://cdn.example/alley.png' }, role: 'reference_image' },
        ],
        ratio: 'adaptive',
        duration: 8,
        resolution: '1080p',
        output_format: 'mp4',
        generate_audio: true,
      },
    });
    const fix1b = autoFixSeedanceShot(case1b, { profile: p25 });
    expect(fix1b.remainingLint.valid).toBe(true);
    expect(fix1b.remainingLint.issues.some((i) => i.ruleId === 'SEEDANCE_UNBOUND_REF_TAG')).toBe(false);
    expect(fix1b.shot.compiledPrompt).toContain('Character @Image 2 enters scene from @Image 1 with lighting from @Image 3.');
    expect(fix1b.shot.multimodalRefs[0]?.uri).toBe('https://cdn.example/first.png');
    const payloadImages1b = fix1b.shot.apiPayload!.content.filter((c) => c.type === 'image_url');
    expect(payloadImages1b.map((c) => (c.type === 'image_url' ? c.image_url.url : ''))).toEqual([
      'https://cdn.example/first.png',
      'https://cdn.example/mara.png',
      'https://cdn.example/alley.png',
    ]);
    expect(payloadImages1b.every((c) => c.type === 'image_url' && c.role === 'reference_image')).toBe(true);

    // Case 1c: [reference_image (@Image 1), last_frame (@Image 2)] (no first_frame)
    const case1c = makeBaseShot({
      seedanceTaskMode: 'first_last_frame_i2v',
      compiledPrompt: 'Keep Mara @Image 1 consistent until ending composition @Image 2.',
      multimodalRefs: [
        {
          slotTag: '@Image 1',
          apiRole: 'reference_image',
          sourceType: 'character',
          uri: 'https://cdn.example/mara.png',
          assignedJob: 'MARA',
        },
        {
          slotTag: '@Image 2',
          apiRole: 'last_frame',
          sourceType: 'storyboard',
          uri: 'https://cdn.example/end.png',
          assignedJob: 'ending frame',
        },
      ],
    });
    const fix1c = autoFixSeedanceShot(case1c, { profile: p25 });
    expect(fix1c.remainingLint.valid).toBe(true);
    expect(fix1c.remainingLint.issues.some((i) => i.ruleId === 'SEEDANCE_UNBOUND_REF_TAG')).toBe(false);
    expect(fix1c.shot.omniFirstFrameSlotTag).toBeUndefined();
    expect(fix1c.shot.compiledPrompt).not.toContain('@Image 1 as the first frame.');
    expect(fix1c.shot.compiledPrompt).toContain('@Image 2 as the ending frame.');
  });

  it('Item 2 (F1/F7/F8): task builders default to 720p on 720p-capped models while preserving explicit unsupported resolution lint errors', () => {
    const imgRef = {
      slotTag: '@Image 1',
      apiRole: 'reference_image' as const,
      sourceType: 'location' as const,
      uri: 'https://cdn.example/alley.png',
      assignedJob: 'alley',
    };
    const vidRef = {
      slotTag: '@Video 1',
      apiRole: 'reference_video' as const,
      sourceType: 'edit_source' as const,
      uri: 'https://cdn.example/src.mp4',
      assignedJob: 'src',
      mediaMeta: { durationSec: 6, supportsHttpRange: true, hasMoovFaststart: true },
    };

    const flashOmni = buildOmniReferenceTask(
      { prompt: 'Render @Image 1 street scene.', references: [imgRef], duration: 6 },
      { modelIdOrAlias: 'seedance-2.5-flash' }
    );
    expect(flashOmni.payload.resolution).toBe('720p');
    expect(flashOmni.lint.valid).toBe(true);

    const flashEdit = buildSurgicalEditTask(
      { sourceVideo: vidRef, editDomain: 'video', operation: 'modify', instruction: 'Warm lighting.' },
      { modelIdOrAlias: 'seedance-2.5-flash' }
    );
    expect(flashEdit.payload.resolution).toBe('720p');
    expect(flashEdit.lint.valid).toBe(true);

    const flashExtend = buildVideoExtensionTask(
      { sourceVideo: vidRef, direction: 'forward', extensionSec: 5, instruction: 'Continue pan.' },
      { modelIdOrAlias: 'seedance-2.5-flash' }
    );
    expect(flashExtend.payload.resolution).toBe('720p');
    expect(flashExtend.lint.valid).toBe(true);

    const flashTrans = buildSeamlessTransitionTask(
      { outgoingVideo: vidRef, incomingVideo: vidRef, transitionDurationSec: 4, instruction: 'Morph.' },
      { modelIdOrAlias: 'seedance-2.5-flash' }
    );
    expect(flashTrans.payload.resolution).toBe('720p');
    expect(flashTrans.lint.valid).toBe(true);

    const flashWm = buildWhiteModelRenderTask(
      { whiteModelVideo: vidRef, materialImageRefs: [imgRef], instruction: 'Apply brick.' },
      { modelIdOrAlias: 'seedance-2.5-flash' }
    );
    expect(flashWm.payload.resolution).toBe('720p');
    expect(flashWm.lint.valid).toBe(true);

    const flashGs = buildGreenScreenPhysicsTask(
      { greenScreenVideo: vidRef, environmentImageRefs: [imgRef], instruction: 'Relight.' },
      { modelIdOrAlias: 'seedance-2.5-flash' }
    );
    expect(flashGs.payload.resolution).toBe('720p');
    expect(flashGs.lint.valid).toBe(true);

    const flashFromShot = buildSeedanceTaskFromShot(makeBaseShot(), {
      modelIdOrAlias: 'seedance-2.5-flash',
    });
    expect(flashFromShot.payload.resolution).toBe('720p');
    expect(flashFromShot.lint.valid).toBe(true);

    const fastOmni = buildOmniReferenceTask(
      { prompt: 'Render @Image 1.', references: [imgRef], duration: 6 },
      { modelIdOrAlias: 'seedance-2.0-fast' }
    );
    expect(fastOmni.payload.resolution).toBe('720p');
    expect(fastOmni.lint.valid).toBe(true);

    // Explicit unsupported resolution still rejected by lint
    const badExplicit = buildOmniReferenceTask(
      { prompt: 'Render @Image 1.', references: [imgRef], duration: 6, resolution: '1080p' },
      { modelIdOrAlias: 'seedance-2.5-flash' }
    );
    expect(badExplicit.payload.resolution).toBe('1080p');
    expect(badExplicit.lint.valid).toBe(false);
    expect(badExplicit.lint.issues.some((i) => i.ruleId === 'SEEDANCE_NATIVE_4K_UNSUPPORTED')).toBe(true);
  });

  it('Item 3 (E8/E11): catches general visual negatives ("no rain", "without glasses") with zero false positives on allowlisted audio/overlay negatives', () => {
    const negShot = makeBaseShot({
      compiledPrompt: 'Portrait of Mara, no rain, without glasses, cinematic lighting. (No music) No BGM. No subtitles. No watermark.',
    });
    const lint = lintSeedanceShot(negShot, { profile: p20 });
    expect(lint.issues.some((i) => i.ruleId === 'SEEDANCE_VISUAL_NEGATIVE_BOOMERANG')).toBe(true);

    const fixed = autoFixSeedanceShot(negShot, { profile: p20 });
    expect(fixed.remainingLint.issues.some((i) => i.ruleId === 'SEEDANCE_VISUAL_NEGATIVE_BOOMERANG')).toBe(false);
    expect(fixed.shot.compiledPrompt).toContain('(No music)');
    expect(fixed.shot.compiledPrompt).toContain('No BGM.');
    expect(fixed.shot.compiledPrompt).toContain('No subtitles.');
    expect(fixed.shot.compiledPrompt).toContain('No watermark.');

    // Allowlisted audio/overlay negatives alone must produce ZERO boomerang warnings
    const cleanShot = makeBaseShot({
      compiledPrompt:
        'Portrait of Mara in neon light. (No music) No BGM. No background music. No subtitles. No watermark. No audio. No dialogue. No narration.',
    });
    const cleanLint = lintSeedanceShot(cleanShot, { profile: p20 });
    expect(cleanLint.issues.some((i) => i.ruleId === 'SEEDANCE_VISUAL_NEGATIVE_BOOMERANG')).toBe(false);
  });

  it('Item 4 (E2): detects and cleanly rewrites bare replace, bare extend, bare continue, and extend forward without duplicating @Video 1', () => {
    const refVid = {
      slotTag: '@Video 1',
      apiRole: 'reference_video' as const,
      sourceType: 'camera_motion' as const,
      uri: 'https://cdn.example/m.mp4',
      assignedJob: 'motion',
      mediaMeta: { durationSec: 6, supportsHttpRange: true, hasMoovFaststart: true },
    };

    const cases = [
      'Match @Video 1 motion and replace her coat.',
      'Extend the shot while matching @Video 1.',
      'Continue walking through the alley matching @Video 1.',
      'Extend forward from @Video 1.',
    ];

    for (const prompt of cases) {
      const shot = makeBaseShot({
        seedanceTaskMode: 'omni_r2v',
        compiledPrompt: prompt,
        multimodalRefs: [refVid],
      });
      const lint = lintSeedanceShot(shot, { profile: p25 });
      expect(lint.issues.some((i) => i.ruleId === 'SEEDANCE_25_ACCIDENTAL_EDIT_TRIGGER')).toBe(true);

      const fixed = autoFixSeedanceShot(shot, { profile: p25 });
      expect(
        fixed.remainingLint.issues.some((i) => i.ruleId === 'SEEDANCE_25_ACCIDENTAL_EDIT_TRIGGER')
      ).toBe(false);
      expect(fixed.shot.compiledPrompt).not.toContain('from @Video 1 from @Video 1');
      expect(fixed.shot.compiledPrompt).not.toContain('of @Video 1 from @Video 1');
    }
  });

  it('Item 5 (E4): coerces edit_video durationSec to -1 even when apiPayload is undefined', () => {
    const shot = makeBaseShot({
      seedanceTaskMode: 'edit_video',
      durationSec: 10,
      apiPayload: undefined,
      compiledPrompt: 'Modify @Video 1 lighting.',
      multimodalRefs: [
        {
          slotTag: '@Video 1',
          apiRole: 'reference_video',
          sourceType: 'edit_source',
          uri: 'https://cdn.example/clip.mp4',
          assignedJob: 'source',
          mediaMeta: { durationSec: 8, supportsHttpRange: true, hasMoovFaststart: true },
        },
      ],
    });
    const fixed = autoFixSeedanceShot(shot, { profile: p25 });
    expect(fixed.shot.durationSec).toBe(-1);
    expect(fixed.remainingLint.valid).toBe(true);
  });

  it('Item 6 (E9): trimming excess refs syncs apiPayload.content and cleans dropped @Image tags so remainingLint is valid', () => {
    const refs14 = [
      ...Array.from({ length: 9 }, (_, i) => ({
        slotTag: `@Image ${i + 1}`,
        apiRole: 'reference_image' as const,
        sourceType: 'style' as const,
        uri: `https://cdn.example/i${i + 1}.png`,
        assignedJob: `style ${i + 1}`,
      })),
      ...Array.from({ length: 3 }, (_, i) => ({
        slotTag: `@Video ${i + 1}`,
        apiRole: 'reference_video' as const,
        sourceType: 'camera_motion' as const,
        uri: `https://cdn.example/v${i + 1}.mp4`,
        assignedJob: `vid ${i + 1}`,
        mediaMeta: { durationSec: 4, supportsHttpRange: true, hasMoovFaststart: true },
      })),
      ...Array.from({ length: 2 }, (_, i) => ({
        slotTag: `@Audio ${i + 1}`,
        apiRole: 'reference_audio' as const,
        sourceType: 'audio_sfx' as const,
        uri: `https://cdn.example/a${i + 1}.wav`,
        assignedJob: `aud ${i + 1}`,
        mediaMeta: { durationSec: 4 },
      })),
    ];
    const fal20 = resolveEffectiveProfile('seedance-2.0', 'fal-ai');
    const shot14 = makeBaseShot({
      seedanceTaskMode: 'omni_r2v',
      compiledPrompt: 'Use @Image 1 and @Image 9.',
      multimodalRefs: refs14,
      apiPayload: {
        model: fal20.effectiveModelId,
        content: [
          { type: 'text', text: 'Use @Image 1 and @Image 9.' },
          ...refs14.map((r) =>
            r.apiRole === 'reference_video'
              ? { type: 'video_url' as const, video_url: { url: r.uri }, role: 'reference_video' as const }
              : r.apiRole === 'reference_audio'
                ? { type: 'audio_url' as const, audio_url: { url: r.uri }, role: 'reference_audio' as const }
                : { type: 'image_url' as const, image_url: { url: r.uri }, role: 'reference_image' as const }
          ),
        ],
        ratio: '16:9',
        duration: 8,
        resolution: '1080p',
        output_format: 'mp4',
        generate_audio: true,
      },
    });

    const fixed = autoFixSeedanceShot(shot14, { profile: fal20 });
    expect(fixed.shot.multimodalRefs).toHaveLength(12);
    expect(fixed.shot.apiPayload!.content.filter((c) => c.type !== 'text')).toHaveLength(12);
    expect(fixed.shot.compiledPrompt).not.toContain('@Image 9');
    expect(fixed.remainingLint.valid).toBe(true);
    expect(fixed.remainingLint.issues.some((i) => i.ruleId === 'SEEDANCE_UNBOUND_REF_TAG')).toBe(false);
  });

  it('Item 7 (E10): auto-tags a second untagged dialogue line of the same non-EN/ZH language', () => {
    const shot = makeBaseShot({
      compiledPrompt: 'A says in Japanese {こんにちは}, then B says {さようなら}.',
      timedBeats: [
        {
          startSec: 0,
          endSec: 8,
          action: 'Two characters exchange greetings.',
          dialogue: [
            { speakerName: 'A', language: 'ja', line: 'こんにちは' },
            { speakerName: 'B', language: 'ja', line: 'さようなら' },
          ],
          sfx: [],
          subtitles: [],
        },
      ],
    });
    const fixed = autoFixSeedanceShot(shot, { profile: p25 });
    expect(fixed.shot.compiledPrompt).toContain('in Japanese {さようなら}');
    expect(
      fixed.remainingLint.issues.some((i) => i.ruleId === 'SEEDANCE_DIALOGUE_MISSING_LANG_TAG')
    ).toBe(false);
  });

  it('Item 8 (F3): flags gapped and non-zero-start timedBeats and auto-normalizes them', () => {
    const gappedShot = makeBaseShot({
      durationSec: 8,
      timedBeats: [
        { startSec: 0, endSec: 3, action: 'Beat 1', dialogue: [], sfx: [], subtitles: [] },
        { startSec: 5, endSec: 8, action: 'Beat 2 after gap', dialogue: [], sfx: [], subtitles: [] },
      ],
    });
    expect(
      lintSeedanceShot(gappedShot, { profile: p25 }).issues.some(
        (i) => i.ruleId === 'SEEDANCE_TIMED_BEATS_INVALID'
      )
    ).toBe(true);
    const fixedGap = autoFixSeedanceShot(gappedShot, { profile: p25 });
    expect(fixedGap.remainingLint.valid).toBe(true);
    expect(fixedGap.shot.timedBeats[0]?.startSec).toBe(0);
    expect(fixedGap.shot.timedBeats[1]?.startSec).toBe(fixedGap.shot.timedBeats[0]?.endSec);

    const nonZeroStart = makeBaseShot({
      durationSec: 8,
      timedBeats: [{ startSec: 2, endSec: 8, action: 'Late start', dialogue: [], sfx: [], subtitles: [] }],
    });
    expect(
      lintSeedanceShot(nonZeroStart, { profile: p25 }).issues.some(
        (i) => i.ruleId === 'SEEDANCE_TIMED_BEATS_INVALID'
      )
    ).toBe(true);
  });

  it('Item 9 (F1/F2/F6 Minor): case-insensitive canonical ID, white_model does not mask @Video 1, and surgical edit uses source video duration for cost', () => {
    // Case-insensitive canonical ID
    expect(resolveModelId('DREAMINA-SEEDANCE-2-0-260128')).toBe('dreamina-seedance-2-0-260128');
    expect(resolveModelId('Dreamina-Seedance-2-5-260628')).toBe('dreamina-seedance-2-5-260628');

    // white_model ref must NOT mask an unbound @Video 1 tag
    const wmShot = makeBaseShot({
      seedanceTaskMode: 'white_model_render',
      multimodalRefs: [
        {
          slotTag: '@WhiteModel 1',
          apiRole: 'reference_video',
          sourceType: 'white_model',
          uri: 'https://cdn.example/clay.mp4',
          assignedJob: '3D clay blocking',
          mediaMeta: { durationSec: 6, supportsHttpRange: true, hasMoovFaststart: true },
        },
      ],
      timedBeats: [
        {
          startSec: 0,
          endSec: 8,
          action: 'Follow motion from @Video 1 across the alley.',
          dialogue: [],
          sfx: [],
          subtitles: [],
        },
      ],
    });
    const compiled = compileSeedancePrompt(wmShot, { profile: p25, audioMode: 'native_full' });
    expect(compiled.unboundTags).toContain('@Video 1');
    const linted = lintSeedanceShot(
      { ...wmShot, compiledPrompt: compiled.compiledPrompt },
      { profile: p25 }
    );
    expect(linted.issues.some((i) => i.ruleId === 'SEEDANCE_UNBOUND_REF_TAG')).toBe(true);

    // Surgical edit with duration: -1 uses source video mediaMeta.durationSec (20s) for output token cost
    const edit20s = buildSurgicalEditTask({
      sourceVideo: {
        slotTag: '@Video 1',
        apiRole: 'reference_video',
        sourceType: 'edit_source',
        uri: 'https://cdn.example/20s.mp4',
        assignedJob: 'source clip',
        mediaMeta: { durationSec: 20, supportsHttpRange: true, hasMoovFaststart: true },
      },
      editDomain: 'video',
      operation: 'modify',
      instruction: 'Shift sky from dusk to night.',
    });
    expect(edit20s.payload.duration).toBe(-1);
    expect(edit20s.cost.inputVideoSeconds).toBe(20);
    expect(edit20s.cost.outputSeconds).toBe(20);
  });
});

describe('Iteration 3 Surgical Remediation Regressions — Linter E10 / E1+E9 / E1 two_pass', () => {
  const p25 = resolveEffectiveProfile('seedance-2.5');
  const fal25 = resolveEffectiveProfile('seedance-2.5', 'fal-ai');

  it('Regression 1 (E10): short consecutive same-language lines do not cross earlier {...} dialogue braces', () => {
    const shot = makeBaseShot({
      compiledPrompt: 'A says in Japanese {こんにちは}, B says {さようなら}.',
      timedBeats: [
        {
          startSec: 0,
          endSec: 8,
          action: 'Two characters exchange short greetings.',
          dialogue: [
            { speakerName: 'A', language: 'ja', line: 'こんにちは' },
            { speakerName: 'B', language: 'ja', line: 'さようなら' },
          ],
          sfx: [],
          subtitles: [],
        },
      ],
    });

    const initialLint = lintSeedanceShot(shot, { profile: p25 });
    const e10Warnings = initialLint.issues.filter(
      (i) => i.ruleId === 'SEEDANCE_DIALOGUE_MISSING_LANG_TAG'
    );
    expect(e10Warnings).toHaveLength(1);
    expect(e10Warnings[0]?.message).toContain('{さようなら}');

    const fixed = autoFixSeedanceShot(shot, { profile: p25 });
    expect(fixed.shot.compiledPrompt).toContain('in Japanese {こんにちは}');
    expect(fixed.shot.compiledPrompt).toContain('in Japanese {さようなら}');
    expect(
      fixed.remainingLint.issues.filter((i) => i.ruleId === 'SEEDANCE_DIALOGUE_MISSING_LANG_TAG')
    ).toHaveLength(0);
    expect(
      fixed.remainingLint.issues.filter((i) => i.severity === 'warning')
    ).toHaveLength(0);
    expect(fixed.remainingLint.valid).toBe(true);
  });

  it('Regression 2 (E1 + E9): preserves converted first_frame (storyboard) over 12 character refs on 12-ref cap and syncs omniFirstFrameSlotTag', () => {
    const characterRefs = Array.from({ length: 12 }, (_, idx) => ({
      slotTag: `@Image ${idx + 2}`,
      apiRole: 'reference_image' as const,
      sourceType: 'character' as const,
      uri: `https://cdn.example/char${idx + 1}.png`,
      assignedJob: `character ${idx + 1}`,
    }));
    const allRefs = [
      {
        slotTag: '@Image 1',
        apiRole: 'first_frame' as const,
        sourceType: 'storyboard' as const,
        uri: 'https://cdn.example/first_storyboard.png',
        assignedJob: 'opening storyboard keyframe',
      },
      ...characterRefs,
    ];

    const shot = makeBaseShot({
      seedanceTaskMode: 'first_frame_i2v',
      compiledPrompt: 'Start from @Image 1 with characters @Image 2 and @Image 13.',
      multimodalRefs: allRefs,
      apiPayload: {
        model: fal25.effectiveModelId,
        content: [
          { type: 'text', text: 'Start from @Image 1 with characters @Image 2 and @Image 13.' },
          ...allRefs.map((r) => ({
            type: 'image_url' as const,
            image_url: { url: r.uri },
            role: r.apiRole,
          })),
        ],
        ratio: 'adaptive',
        duration: 8,
        resolution: '1080p',
        output_format: 'mp4',
        generate_audio: true,
      },
    });

    const fixed = autoFixSeedanceShot(shot, { profile: fal25 });
    expect(fixed.shot.multimodalRefs).toHaveLength(12);
    expect(fixed.shot.multimodalRefs[0]?.uri).toBe('https://cdn.example/first_storyboard.png');
    expect(fixed.shot.multimodalRefs[0]?.slotTag).toBe('@Image 1');
    expect(fixed.shot.multimodalRefs[0]?.apiRole).toBe('reference_image');
    expect(fixed.shot.omniFirstFrameSlotTag).toBe('@Image 1');
    expect(fixed.shot.compiledPrompt).toContain('@Image 1 as the first frame.');
    expect(fixed.shot.compiledPrompt).not.toContain('additional visual detail as the first frame');
    expect(fixed.shot.compiledPrompt).not.toContain('@Image 13');
    expect(fixed.shot.apiPayload!.content.filter((c) => c.type !== 'text')).toHaveLength(12);
    const firstPayloadImg = fixed.shot.apiPayload!.content.find((c) => c.type === 'image_url');
    expect(firstPayloadImg?.type === 'image_url' && firstPayloadImg.image_url.url).toBe(
      'https://cdn.example/first_storyboard.png'
    );
    expect(fixed.remainingLint.valid).toBe(true);
    expect(fixed.remainingLint.issues.some((i) => i.ruleId === 'SEEDANCE_UNBOUND_REF_TAG')).toBe(
      false
    );

    // Also verify standalone E9 syncs omniFirstFrameSlotTag when its index shifts to @Image 1
    const preOmniRefs = [
      ...Array.from({ length: 12 }, (_, idx) => ({
        slotTag: `@Image ${idx + 1}`,
        apiRole: 'reference_image' as const,
        sourceType: 'character' as const,
        uri: `https://cdn.example/c${idx + 1}.png`,
        assignedJob: `char ${idx + 1}`,
      })),
      {
        slotTag: '@Image 13',
        apiRole: 'reference_image' as const,
        sourceType: 'storyboard' as const,
        uri: 'https://cdn.example/omni_first.png',
        assignedJob: 'omni opening frame',
      },
    ];
    const preOmniShot = makeBaseShot({
      seedanceTaskMode: 'omni_r2v',
      omniFirstFrameSlotTag: '@Image 13',
      compiledPrompt: '@Image 13 as the first frame.\n\nFeature @Image 1 and @Image 12.',
      multimodalRefs: preOmniRefs,
    });
    const fixedPreOmni = autoFixSeedanceShot(preOmniShot, { profile: fal25 });
    expect(fixedPreOmni.shot.multimodalRefs).toHaveLength(12);
    expect(fixedPreOmni.shot.multimodalRefs[0]?.uri).toBe('https://cdn.example/omni_first.png');
    expect(fixedPreOmni.shot.omniFirstFrameSlotTag).toBe('@Image 1');
    expect(fixedPreOmni.shot.compiledPrompt).toContain('@Image 1 as the first frame.');
    expect(fixedPreOmni.remainingLint.valid).toBe(true);
  });

  it('Regression 3 (E1 two_pass): reindexes surviving framing refs, cleans dropped tags, remaps surviving tags, and syncs apiPayload.content', () => {
    const shot = makeBaseShot({
      seedanceTaskMode: 'omni_r2v',
      compiledPrompt: 'Use Mara @Image 1, open from @Image 2, set in @Image 3.',
      multimodalRefs: [
        {
          slotTag: '@Image 1',
          apiRole: 'reference_image',
          sourceType: 'character',
          uri: 'https://cdn.example/mara.png',
          assignedJob: 'MARA',
        },
        {
          slotTag: '@Image 2',
          apiRole: 'first_frame',
          sourceType: 'storyboard',
          uri: 'https://cdn.example/first.png',
          assignedJob: 'opening frame',
        },
        {
          slotTag: '@Image 3',
          apiRole: 'reference_image',
          sourceType: 'location',
          uri: 'https://cdn.example/alley.png',
          assignedJob: 'alley plate',
        },
      ],
      apiPayload: {
        model: p25.effectiveModelId,
        content: [
          { type: 'text', text: 'Use Mara @Image 1, open from @Image 2, set in @Image 3.' },
          { type: 'image_url', image_url: { url: 'https://cdn.example/mara.png' }, role: 'reference_image' },
          { type: 'image_url', image_url: { url: 'https://cdn.example/first.png' }, role: 'first_frame' },
          { type: 'image_url', image_url: { url: 'https://cdn.example/alley.png' }, role: 'reference_image' },
        ],
        ratio: '16:9',
        duration: 8,
        resolution: '1080p',
        output_format: 'mp4',
        generate_audio: true,
      },
    });

    const fixed = autoFixSeedanceShot(shot, { profile: p25, framingStrategy: 'two_pass' });
    expect(fixed.twoPassWorkaroundPlan).toBeDefined();
    expect(fixed.twoPassWorkaroundPlan?.pass1References).toHaveLength(2);
    expect(fixed.shot.seedanceTaskMode).toBe('first_frame_i2v');
    expect(fixed.shot.multimodalRefs).toHaveLength(1);
    expect(fixed.shot.multimodalRefs[0]?.slotTag).toBe('@Image 1');
    expect(fixed.shot.multimodalRefs[0]?.apiRole).toBe('first_frame');
    expect(fixed.shot.multimodalRefs[0]?.uri).toBe('https://cdn.example/first.png');
    expect(fixed.shot.compiledPrompt).toContain('open from @Image 1');
    expect(fixed.shot.compiledPrompt).not.toContain('@Image 2');
    expect(fixed.shot.compiledPrompt).not.toContain('@Image 3');
    expect(fixed.shot.apiPayload?.ratio).toBe('adaptive');
    const payloadMedia = fixed.shot.apiPayload!.content.filter((c) => c.type !== 'text');
    expect(payloadMedia).toHaveLength(1);
    expect(
      payloadMedia[0]?.type === 'image_url' &&
        payloadMedia[0].image_url.url === 'https://cdn.example/first.png' &&
        payloadMedia[0].role === 'first_frame'
    ).toBe(true);
    const payloadText = fixed.shot.apiPayload!.content.find((c) => c.type === 'text');
    expect(payloadText?.type === 'text' && payloadText.text).toBe(fixed.shot.compiledPrompt);
    expect(fixed.remainingLint.valid).toBe(true);
    expect(fixed.remainingLint.issues.some((i) => i.ruleId === 'SEEDANCE_UNBOUND_REF_TAG')).toBe(
      false
    );
  });

  it('M6-T2 regression: compileSeedancePrompt defaults omniFirstFrameSlotTag from shot and E10 lints inline raw {...} non-EN/ZH dialogue', () => {
    const p25 = resolveEffectiveProfile('seedance-2.5');
    // 1. E1 auto-workaround sets shot.omniFirstFrameSlotTag; compileSeedancePrompt must use it by default
    const e1Shot = makeBaseShot({
      shotId: 'sh_m6_t2_e1',
      durationSec: 8,
      multimodalRefs: [
        {
          slotTag: '@Image 1',
          apiRole: 'first_frame',
          sourceType: 'storyboard',
          uri: 'https://cdn.example/frame1.png',
          assignedJob: 'opening frame',
        },
        {
          slotTag: '@Image 2',
          apiRole: 'reference_image',
          sourceType: 'character',
          uri: 'https://cdn.example/char.png',
          assignedJob: 'MARA',
        },
      ],
    });
    const fixed = autoFixSeedanceShot(e1Shot, { profile: p25, framingStrategy: 'omni_workaround' });
    expect(fixed.shot.omniFirstFrameSlotTag).toBe('@Image 1');
    const compiled = compileSeedancePrompt(fixed.shot, { profile: p25, audioMode: 'native_full' });
    expect(compiled.compiledPrompt).toMatch(/@Image 1 as the first frame/i);

    // 2. E10: raw prompt with untagged Japanese braced dialogue warns; tagged version does not
    const rawUntaggedShot = makeBaseShot({
      shotId: 'sh_m6_t2_e10_bad',
      durationSec: 8,
      timedBeats: [],
      compiledPrompt: 'Kenji speaks {こんにちは、まだ間に合うか？}',
    });
    const badLint = lintSeedanceShot(rawUntaggedShot, { profile: p25 });
    const e10Issue = badLint.issues.find((i) => i.ruleId === 'SEEDANCE_DIALOGUE_MISSING_LANG_TAG');
    expect(e10Issue).toBeDefined();
    expect(e10Issue?.edgeCaseId).toBe('E10');
    expect(e10Issue?.message).toMatch(/Japanese/i);

    const rawTaggedShot = makeBaseShot({
      shotId: 'sh_m6_t2_e10_ok',
      durationSec: 8,
      timedBeats: [],
      compiledPrompt: 'Kenji says in Japanese {こんにちは、まだ間に合うか？}',
    });
    const okLint = lintSeedanceShot(rawTaggedShot, { profile: p25 });
    expect(okLint.issues.some((i) => i.ruleId === 'SEEDANCE_DIALOGUE_MISSING_LANG_TAG')).toBe(false);
  });

  it('M6-T2 Wave 2 regression: E10 inline auto-fix resolves raw-prompt dialogue, respects newline/brace boundaries, and flags repeated untagged occurrences', () => {
    const p25 = resolveEffectiveProfile('seedance-2.5');

    // 1. Raw-prompt untagged Japanese dialogue is genuinely fixed by autoFixSeedanceShot
    const rawJapaneseShot = makeBaseShot({
      shotId: 'sh_e10_inline_fix',
      durationSec: 8,
      timedBeats: [],
      compiledPrompt: 'Character whispers {こんにちは}.',
    });
    const fixedRaw = autoFixSeedanceShot(rawJapaneseShot, { profile: p25 });
    expect(fixedRaw.appliedRuleIds).toContain('SEEDANCE_DIALOGUE_MISSING_LANG_TAG');
    expect(fixedRaw.shot.compiledPrompt).toBe('Character whispers in Japanese {こんにちは}.');
    expect(
      fixedRaw.remainingLint.issues.some((i) => i.ruleId === 'SEEDANCE_DIALOGUE_MISSING_LANG_TAG')
    ).toBe(false);

    // 2. Earlier newline-separated mention of "Japanese" does NOT suppress E10 on a later line
    const newlineShot = makeBaseShot({
      shotId: 'sh_e10_newline',
      durationSec: 8,
      timedBeats: [],
      compiledPrompt: 'Scene in a Japanese alley.\nKenji whispers {こんにちは}.',
    });
    const newlineLint = lintSeedanceShot(newlineShot, { profile: p25 });
    expect(
      newlineLint.issues.some((i) => i.ruleId === 'SEEDANCE_DIALOGUE_MISSING_LANG_TAG')
    ).toBe(true);
    const fixedNewline = autoFixSeedanceShot(newlineShot, { profile: p25 });
    expect(fixedNewline.shot.compiledPrompt).toBe(
      'Scene in a Japanese alley.\nKenji whispers in Japanese {こんにちは}.'
    );
    expect(
      fixedNewline.remainingLint.issues.some(
        (i) => i.ruleId === 'SEEDANCE_DIALOGUE_MISSING_LANG_TAG'
      )
    ).toBe(false);

    // 3. Second untagged duplicate phrase after a tagged first occurrence is STILL flagged and fixed
    const dupShot = makeBaseShot({
      shotId: 'sh_e10_duplicate',
      durationSec: 8,
      timedBeats: [],
      compiledPrompt: 'Alice says in Japanese {こんにちは}. Later Bob whispers {こんにちは}.',
    });
    const dupLint = lintSeedanceShot(dupShot, { profile: p25 });
    const dupWarnings = dupLint.issues.filter(
      (i) => i.ruleId === 'SEEDANCE_DIALOGUE_MISSING_LANG_TAG'
    );
    expect(dupWarnings).toHaveLength(1);
    const fixedDup = autoFixSeedanceShot(dupShot, { profile: p25 });
    expect(fixedDup.appliedRuleIds).toContain('SEEDANCE_DIALOGUE_MISSING_LANG_TAG');
    expect(fixedDup.shot.compiledPrompt).toBe(
      'Alice says in Japanese {こんにちは}. Later Bob whispers in Japanese {こんにちは}.'
    );
    expect(
      fixedDup.remainingLint.issues.some((i) => i.ruleId === 'SEEDANCE_DIALOGUE_MISSING_LANG_TAG')
    ).toBe(false);
  });

  it('M6-T3 Wave 3 regression (DEFECT-W3-B): autoFix coalesces timedBeats overflow (count > durationSec) into contiguous 1s buckets without dropping dialogue/SFX/action and is idempotent', () => {
    // 6 beats in a 4s shot with dialogue, sfx, camera, music, subtitles across every beat
    const sixInFour = makeBaseShot({
      shotId: 'sh_w3_6_in_4',
      durationSec: 4,
      timedBeats: [
        {
          startSec: 0,
          endSec: 1,
          action: 'Action one',
          camera: 'Wide dolly',
          dialogue: [{ speakerName: 'LIN', line: 'Go', language: 'English' }],
          sfx: ['rain hiss'],
          music: 'low drone',
          subtitles: ['Sub one'],
        },
        {
          startSec: 1,
          endSec: 2,
          action: 'Action two',
          camera: 'Push in',
          dialogue: [{ speakerName: 'LIN', line: 'Wait', language: 'English' }],
          sfx: ['footstep'],
          subtitles: ['Sub two'],
        },
        {
          startSec: 2,
          endSec: 3,
          action: 'Action three',
          dialogue: [],
          sfx: ['door creak'],
          subtitles: [],
        },
        {
          startSec: 3,
          endSec: 4,
          action: 'Action four',
          dialogue: [],
          sfx: ['neon buzz'],
          subtitles: [],
        },
        {
          startSec: 4,
          endSec: 5,
          action: 'Action five',
          dialogue: [{ speakerName: 'LIN', line: 'Now', language: 'English' }],
          sfx: ['thunder crack'],
          music: 'cellos swell',
          subtitles: ['Sub five'],
        },
        {
          startSec: 5,
          endSec: 6,
          action: 'Action six',
          dialogue: [],
          sfx: ['siren distant'],
          subtitles: ['Sub six'],
        },
      ],
    });

    const fixed6 = autoFixSeedanceShot(sixInFour, { profile: p25 });
    expect(fixed6.appliedRuleIds).toContain('SEEDANCE_TIMED_BEATS_INVALID');
    expect(
      fixed6.remainingLint.issues.filter((i) => i.ruleId === 'SEEDANCE_TIMED_BEATS_INVALID')
    ).toHaveLength(0);
    expect(fixed6.remainingLint.errorCount).toBe(0);
    expect(fixed6.shot.durationSec).toBe(4);
    expect(fixed6.shot.timedBeats).toHaveLength(4);
    expect(fixed6.shot.timedBeats.map((b) => [b.startSec, b.endSec])).toEqual([
      [0, 1],
      [1, 2],
      [2, 3],
      [3, 4],
    ]);

    // Zero content dropped across actions, dialogue, sfx, subtitles, camera, music
    const allActions = fixed6.shot.timedBeats.map((b) => b.action).join(' ');
    for (const expectedAction of [
      'Action one',
      'Action two',
      'Action three',
      'Action four',
      'Action five',
      'Action six',
    ]) {
      expect(allActions).toContain(expectedAction);
    }
    const allDialogueTexts = fixed6.shot.timedBeats.flatMap((b) => b.dialogue.map((d) => d.line));
    expect(allDialogueTexts).toEqual(['Go', 'Wait', 'Now']);
    const allSfx = fixed6.shot.timedBeats.flatMap((b) => b.sfx);
    expect(allSfx).toEqual([
      'rain hiss',
      'footstep',
      'door creak',
      'neon buzz',
      'thunder crack',
      'siren distant',
    ]);
    const allSubs = fixed6.shot.timedBeats.flatMap((b) => b.subtitles);
    expect(allSubs).toEqual(['Sub one', 'Sub two', 'Sub five', 'Sub six']);

    // Compile produces strictly valid integer tags and no [4-4s] / [5-4s]
    const compiled = compileSeedancePrompt(fixed6.shot, { profile: p25, audioMode: 'native_full' });
    expect(compiled.compiledPrompt).toContain('[0-1s]');
    expect(compiled.compiledPrompt).toContain('[3-4s]');
    expect(compiled.compiledPrompt).not.toContain('[4-4s]');
    expect(compiled.compiledPrompt).not.toContain('[5-4s]');

    // Double invocation is strictly idempotent
    const fixedAgain = autoFixSeedanceShot(fixed6.shot, { profile: p25 });
    expect(fixedAgain.shot.timedBeats).toEqual(fixed6.shot.timedBeats);
    expect(
      fixedAgain.remainingLint.issues.filter((i) => i.ruleId === 'SEEDANCE_TIMED_BEATS_INVALID')
    ).toHaveLength(0);

    // 5 beats in 4s and 10 beats in 3s
    for (const [beatCount, dur] of [
      [5, 4],
      [10, 3],
    ] as const) {
      const overflowShot = makeBaseShot({
        shotId: `sh_w3_${beatCount}_in_${dur}`,
        durationSec: dur,
        timedBeats: Array.from({ length: beatCount }, (_, i) => ({
          startSec: i,
          endSec: i + 1,
          action: `Beat ${i + 1}`,
          dialogue: [],
          sfx: [`sfx_${i + 1}`],
          subtitles: [],
        })),
      });
      const res = autoFixSeedanceShot(overflowShot, { profile: p25 });
      expect(
        res.remainingLint.issues.filter((i) => i.ruleId === 'SEEDANCE_TIMED_BEATS_INVALID')
      ).toHaveLength(0);
      expect(res.shot.timedBeats).toHaveLength(res.shot.durationSec);
      for (let i = 0; i < res.shot.timedBeats.length; i++) {
        const b = res.shot.timedBeats[i]!;
        expect(Number.isInteger(b.startSec)).toBe(true);
        expect(Number.isInteger(b.endSec)).toBe(true);
        expect(b.startSec).toBeLessThan(b.endSec);
        if (i === 0) expect(b.startSec).toBe(0);
        else expect(b.startSec).toBe(res.shot.timedBeats[i - 1]!.endSec);
      }
      expect(res.shot.timedBeats[res.shot.timedBeats.length - 1]!.endSec).toBe(
        res.shot.durationSec
      );
      expect(res.shot.timedBeats.flatMap((b) => b.sfx)).toHaveLength(beatCount);
    }
  });

  it('M6-T4 Iter 2 regression [FINDING 2]: extractReachableChainSubgraph isolates valid chains from unrelated dangling/cyclic shots while preserving reachable cycles & dangling refs', () => {
    const s1 = makeBaseShot({
      shotId: 'sh_iso_1',
      shotCode: '1A',
      takes: [
        {
          takeId: 't_iso_1',
          status: 'approved',
          lastFrameUrl: 'https://cdn.example/sh_iso_1_last.png',
          createdAt: '2026-12-03T00:00:00.000Z',
        },
      ],
      approvedTakeId: 't_iso_1',
    });
    const s2 = makeBaseShot({
      shotId: 'sh_iso_2',
      shotCode: '1B',
      continuity: { ...makeBaseShot().continuity, chainFromPreviousShotId: 'sh_iso_1' },
    });
    const sDangling = makeBaseShot({
      shotId: 'sh_iso_dangling',
      shotCode: '1C',
      continuity: { ...makeBaseShot().continuity, chainFromPreviousShotId: 'sh_missing_999' },
    });
    const sCycA = makeBaseShot({
      shotId: 'sh_cyc_a',
      shotCode: '2A',
      continuity: { ...makeBaseShot().continuity, chainFromPreviousShotId: 'sh_cyc_b' },
    });
    const sCycB = makeBaseShot({
      shotId: 'sh_cyc_b',
      shotCode: '2B',
      continuity: { ...makeBaseShot().continuity, chainFromPreviousShotId: 'sh_cyc_a' },
    });
    const allShots = [s1, s2, sDangling, sCycA, sCycB];

    // Valid target s2 gets only [s2, s1] and binds s1's lastFrameUrl cleanly
    const sub2 = extractReachableChainSubgraph(allShots, 'sh_iso_2');
    expect(sub2.map((s) => s.shotId)).toEqual(['sh_iso_2', 'sh_iso_1']);
    const chain2 = applyReturnLastFrameChaining(sub2, () => p25);
    expect(chain2.errors).toHaveLength(0);
    expect(chain2.links).toHaveLength(1);
    expect(chain2.links[0]?.frameSourceUri).toBe('https://cdn.example/sh_iso_1_last.png');

    // Dangling target still reports SEEDANCE_CHAIN_DANGLING_REF
    const subDangling = extractReachableChainSubgraph(allShots, 'sh_iso_dangling');
    expect(subDangling.map((s) => s.shotId)).toEqual(['sh_iso_dangling']);
    const chainDangling = applyReturnLastFrameChaining(subDangling, () => p25);
    expect(chainDangling.errors.some((e) => e.ruleId === 'SEEDANCE_CHAIN_DANGLING_REF')).toBe(true);

    // Cyclic target terminates cleanly and reports SEEDANCE_CHAIN_CYCLE
    const subCyc = extractReachableChainSubgraph(allShots, 'sh_cyc_a');
    expect(subCyc.map((s) => s.shotId)).toEqual(['sh_cyc_a', 'sh_cyc_b']);
    const chainCyc = applyReturnLastFrameChaining(subCyc, () => p25);
    expect(chainCyc.errors.some((e) => e.ruleId === 'SEEDANCE_CHAIN_CYCLE')).toBe(true);
  });

  it('M6-T5 regression [F-A06]: resolveCompliantRefs and autoFixSeedanceShot substitute only image roles to asset:// and preserve reference_audio & reference_video URIs', () => {
    const p25 = resolveEffectiveProfile('seedance-2.5', 'byteplus-modelark');
    const visualBible: VisualBible = {
      characters: [
        {
          id: 'char_elena',
          name: 'Elena',
          canonicalDescription: 'Elena, 30s, dark jacket',
          anchorLocked: true,
          ageBuildHair: '30s, dark hair',
          wardrobeStates: [],
          turnaroundSheetUrls: {},
          voiceProfile: { timbre: 'calm alto', language: 'en' },
          realHumanFacePolicy: 'asset_library_verified',
          assetLibraryUri: 'asset://elena_face_verified_01',
        },
      ],
      locations: [],
      props: [],
      audioMotifs: [],
    };
    const voiceUri = 'https://cdn.example/elena_voice_sample.wav';
    const motionUri = 'https://cdn.example/elena_motion.mp4';
    const rawPortraitUri = 'https://cdn.example/elena_photo.png';
    const refs: Shot['multimodalRefs'] = [
      {
        slotTag: '@Image 1',
        apiRole: 'reference_image',
        sourceType: 'character',
        characterId: 'char_elena',
        uri: rawPortraitUri,
        assignedJob: 'Elena',
        isRealHumanFace: true,
      },
      {
        slotTag: '@Audio 1',
        apiRole: 'reference_audio',
        sourceType: 'audio_voice',
        characterId: 'char_elena',
        uri: voiceUri,
        assignedJob: 'Elena',
        mediaMeta: { durationSec: 5 },
      },
      {
        slotTag: '@Video 1',
        apiRole: 'reference_video',
        sourceType: 'camera_motion',
        characterId: 'char_elena',
        uri: motionUri,
        assignedJob: 'Elena',
        mediaMeta: { durationSec: 5, supportsHttpRange: true, hasMoovFaststart: true },
      },
    ];

    const resolved = resolveCompliantRefs(refs, p25, visualBible);
    expect(resolved.substitutedSlots).toEqual(['@Image 1']);
    expect(resolved.refs.find((r) => r.apiRole === 'reference_image')?.uri).toBe(
      'asset://elena_face_verified_01'
    );
    expect(resolved.refs.find((r) => r.apiRole === 'reference_audio')?.uri).toBe(voiceUri);
    expect(resolved.refs.find((r) => r.apiRole === 'reference_video')?.uri).toBe(motionUri);

    const shot = makeBaseShot({
      seedanceTaskMode: 'omni_r2v',
      compiledPrompt: 'Elena walks in rain using @Image 1, voice @Audio 1, camera @Video 1.',
      multimodalRefs: refs,
      apiPayload: {
        model: p25.effectiveModelId,
        content: [
          { type: 'text', text: 'Elena walks in rain using @Image 1, voice @Audio 1, camera @Video 1.' },
          { type: 'image_url', image_url: { url: rawPortraitUri }, role: 'reference_image' },
          { type: 'audio_url', audio_url: { url: voiceUri }, role: 'reference_audio' },
          { type: 'video_url', video_url: { url: motionUri }, role: 'reference_video' },
        ],
        ratio: '16:9',
        duration: 8,
        resolution: '1080p',
        output_format: 'mp4',
        generate_audio: true,
      },
    });
    const fixed = autoFixSeedanceShot(shot, { profile: p25, visualBible });
    expect(fixed.appliedRuleIds).toContain('SEEDANCE_REAL_FACE_ASSET_POLICY');
    expect(fixed.shot.multimodalRefs.find((r) => r.apiRole === 'reference_image')?.uri).toBe(
      'asset://elena_face_verified_01'
    );
    expect(fixed.shot.multimodalRefs.find((r) => r.apiRole === 'reference_audio')?.uri).toBe(voiceUri);
    expect(fixed.shot.multimodalRefs.find((r) => r.apiRole === 'reference_video')?.uri).toBe(motionUri);
  });

  it('M6-T5 regression [F-A11]: applyReturnLastFrameChaining keeps curr.apiPayload.content synchronized in both Case A (first_frame_i2v) and Case B1 (omni_r2v_workaround)', () => {
    const p25 = resolveEffectiveProfile('seedance-2.5', 'byteplus-modelark');
    const chainUrl = 'https://cdn.example/sh1_last.png';
    const prevShot = makeBaseShot({
      shotId: 'sh_chain_prev',
      shotCode: '1A',
      takes: [
        {
          takeId: 'take_1',
          createdAt: '2026-12-03T00:00:00.000Z',
          modelId: p25.effectiveModelId,
          status: 'approved',
          lastFrameUrl: chainUrl,
        },
      ],
      approvedTakeId: 'take_1',
    });

    // Case A: clean first_frame_i2v with pre-existing apiPayload
    const currCaseA = makeBaseShot({
      shotId: 'sh_chain_a',
      shotCode: '1B',
      seedanceTaskMode: 't2v',
      compiledPrompt: 'Continuous tracking shot down the corridor.',
      multimodalRefs: [],
      continuity: { ...makeBaseShot().continuity, chainFromPreviousShotId: 'sh_chain_prev' },
      apiPayload: {
        model: p25.effectiveModelId,
        content: [{ type: 'text', text: 'Continuous tracking shot down the corridor.' }],
        ratio: '16:9',
        duration: 6,
        resolution: '1080p',
        output_format: 'mp4',
        generate_audio: true,
      },
    });
    const resA = applyReturnLastFrameChaining([prevShot, currCaseA], () => p25);
    const outA = resA.shots.find((s) => s.shotId === 'sh_chain_a')!;
    expect(outA.apiPayload?.ratio).toBe('adaptive');
    expect(
      outA.apiPayload?.content.some(
        (c) => c.type === 'image_url' && c.role === 'first_frame' && c.image_url.url === chainUrl
      )
    ).toBe(true);

    // Case B1: omni_r2v_workaround when shot already has reference_image + apiPayload
    const existingCharUrl = 'https://cdn.example/char_ref.png';
    const currCaseB1 = makeBaseShot({
      shotId: 'sh_chain_b1',
      shotCode: '1C',
      seedanceTaskMode: 'omni_r2v',
      compiledPrompt: 'Follow @Image 1 down the stairs.',
      multimodalRefs: [
        {
          slotTag: '@Image 1',
          apiRole: 'reference_image',
          sourceType: 'character',
          uri: existingCharUrl,
          assignedJob: 'character',
        },
      ],
      continuity: { ...makeBaseShot().continuity, chainFromPreviousShotId: 'sh_chain_prev' },
      apiPayload: {
        model: p25.effectiveModelId,
        content: [
          { type: 'text', text: 'Follow @Image 1 down the stairs.' },
          { type: 'image_url', image_url: { url: existingCharUrl }, role: 'reference_image' },
        ],
        ratio: '16:9',
        duration: 6,
        resolution: '1080p',
        output_format: 'mp4',
        generate_audio: true,
      },
    });
    const resB1 = applyReturnLastFrameChaining([prevShot, currCaseB1], () => p25);
    const outB1 = resB1.shots.find((s) => s.shotId === 'sh_chain_b1')!;
    expect(outB1.apiPayload?.omni_reference_task_type).toBe('auto');
    const textItem = outB1.apiPayload?.content.find((c) => c.type === 'text');
    expect(textItem && textItem.type === 'text' ? textItem.text : '').toContain(
      '@Image 1 as the first frame.'
    );
    expect(
      outB1.apiPayload?.content.some(
        (c) => c.type === 'image_url' && c.image_url.url === chainUrl
      )
    ).toBe(true);
    expect(
      outB1.apiPayload?.content.some(
        (c) => c.type === 'image_url' && c.image_url.url === existingCharUrl
      )
    ).toBe(true);
  });
});



