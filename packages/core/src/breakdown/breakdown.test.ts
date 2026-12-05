import { describe, expect, it } from 'vitest';
import {
  auditShotContinuity,
  buildVisualBible,
  estimateDialogueDurationSec,
  extractScreenplayElements,
  generateShotBreakdown,
  parseScreenplay,
  resolveEffectiveProfile,
  validateVisualBible,
} from '../index.js';

const DIALOGUE_SCENE_FOUNTAIN = `Title: ROOFTOP SIGNAL

INT. RAIN-SLICK ALLEY - NIGHT #1#

MARA (30s, sharp features, dark bob) stands wearing a soaked olive trenchcoat. She picks up the BRASS COMPASS as THUNDER booms overhead and boots splash through puddles.

MARA
(quietly)
You brought the cipher key?

KAI
It's inside the envelope. Don't open it until we clear the alley.

MARA
Listen carefully because this plan only works once: we cross the east bridge before the patrol sweeps the canal, trigger the rooftop relay on the third bell, wait for the blue flare over the harbor, and vanish into the subway tunnels before anyone realizes the vault signal was mirrored.

KAI nods and slips into the shadows.
`;

describe('F11 & F12 — Element Extraction, Visual Bible, Shot Breakdown & 180° Continuity', () => {
  it('extracts Cast, Locations, Props, Wardrobe, Audio cues, and Page-Eighths (F11)', () => {
    const ast = parseScreenplay(DIALOGUE_SCENE_FOUNTAIN);
    const breakdown = extractScreenplayElements(ast);

    expect(breakdown.cast.map((c) => c.displayName)).toEqual(['MARA', 'KAI']);
    expect(breakdown.locations[0]?.name).toBe('RAIN-SLICK ALLEY');
    expect(breakdown.props.some((p) => p.name.toLowerCase().includes('brass compass'))).toBe(true);
    expect(breakdown.wardrobeCues.some((w) => w.label.includes('trenchcoat'))).toBe(true);
    expect(breakdown.audioCues.some((a) => a.stem === 'SFX')).toBe(true);
    expect(breakdown.audioCues.some((a) => a.stem === 'FOLEY')).toBe(true);
    expect(breakdown.totalPageEighths).toBeGreaterThanOrEqual(1);
    expect(breakdown.totalEstimatedDurationSec).toBe(Math.round(breakdown.totalPageEighths * 7.5));
  });

  it('builds Visual Bible with 4-angle turnarounds and validates real-face asset:// policy', () => {
    const ast = parseScreenplay(DIALOGUE_SCENE_FOUNTAIN);
    const bible = buildVisualBible(ast);

    expect(bible.characters).toHaveLength(2);
    expect(bible.characters[0]?.turnaroundPrompts?.front).toContain('front-facing');
    expect(bible.characters[0]?.turnaroundPrompts?.threeQuarter).toContain('three-quarter');
    expect(bible.characters[0]?.turnaroundPrompts?.side).toContain('90-degree side profile');
    expect(bible.characters[0]?.turnaroundPrompts?.back).toContain('full back view');
    expect(bible.locations[0]?.lightingSpec).toBeTruthy();

    // Test F9 validation when switching to asset_library_verified without asset:// URI
    bible.characters[0]!.realHumanFacePolicy = 'asset_library_verified';
    const invalidRes = validateVisualBible(bible);
    expect(invalidRes.valid).toBe(false);
    expect(invalidRes.issues.some((i) => i.code === 'UNVERIFIED_REAL_HUMAN_FACE')).toBe(true);

    bible.characters[0]!.assetLibraryUri = 'asset://actor_mara_001';
    const validRes = validateVisualBible(bible);
    expect(validRes.valid).toBe(true);
  });

  it('generates Master-first coverage (1A..1N), valid 180° floorplan, 30° jump-cut safety, and auto-splits long monologues (E18)', () => {
    const ast = parseScreenplay(DIALOGUE_SCENE_FOUNTAIN);
    const bible = buildVisualBible(ast);
    const breakdown = generateShotBreakdown(ast, bible, {
      targetModelProfile: 'seedance-2.0', // 15s max forces Mara's 47-word monologue to split!
    });

    expect(breakdown.shots.length).toBeGreaterThanOrEqual(4);
    expect(breakdown.shots[0]?.shotCode).toBe('1A');
    expect(['establishing', 'master']).toContain(breakdown.shots[0]?.coverageRole);

    // Explicit 180° floorplan
    const fp = breakdown.floorplans[0]!;
    expect(fp.cameraZoneSide).toBe('A');
    expect(fp.lineOfActionDeg).toBe(0);
    expect(fp.subjectPositions['char_01']?.frameSide).toBe('left');
    expect(fp.subjectPositions['char_01']?.eyeline).toBe('L->R');
    expect(fp.subjectPositions['char_02']?.frameSide).toBe('right');
    expect(fp.subjectPositions['char_02']?.eyeline).toBe('R->L');

    // Generated breakdown passes continuity audit with 0 errors!
    expect(breakdown.continuityAudit.valid).toBe(true);
    expect(breakdown.continuityAudit.errorCount).toBe(0);
  });

  it('audits 180° axis violations, eyeline flips, 30° jump cuts, CJK/English E18 dialogue overflow, and wardrobe drift', () => {
    // Exact E18 dialogue formula check (English & CJK)
    const enBudget = estimateDialogueDurationSec([
      { speakerId: 'c1', line: Array.from({ length: 46 }, () => 'word').join(' ') },
    ]);
    expect(enBudget.estimatedSec).toBe(20.5); // 46/2.3 + 0.5 = 20.5s

    const cjkBudget = estimateDialogueDurationSec([
      { speakerId: 'c1', line: '醉里挑灯看剑梦回吹角连营八百里分麾下炙' },
    ]);
    expect(cjkBudget.estimatedSec).toBeGreaterThan(4);

    const ast = parseScreenplay(DIALOGUE_SCENE_FOUNTAIN);
    const bible = buildVisualBible(ast);
    const plan = generateShotBreakdown(ast, bible, { targetModelProfile: 'seedance-2.5' });

    // Inject intentional violations on shot index 1 & 2
    const mutatedShots = structuredClone(plan.shots);
    mutatedShots[1]!.cameraZoneSide = 'B'; // 180° axis flip from shot 0 (Zone A)
    mutatedShots[1]!.continuity.framePositions[0]!.eyeline = 'R->L'; // Eyeline flip
    mutatedShots[2]!.cameraZoneSide = 'B';
    mutatedShots[2]!.cameraAzimuthDeg = mutatedShots[1]!.cameraAzimuthDeg + 10; // <30°
    mutatedShots[2]!.shotSize = mutatedShots[1]!.shotSize; // <2 size steps -> JUMP_CUT_30_DEG
    mutatedShots[2]!.continuity.framePositions = structuredClone(mutatedShots[1]!.continuity.framePositions);
    mutatedShots[2]!.continuity.wardrobeStateMap['char_01'] = 'w2'; // Wardrobe drift

    const audit = auditShotContinuity(plan.scenes, mutatedShots, resolveEffectiveProfile('seedance-2.5'));
    const codes = new Set(audit.issues.map((i) => i.code));
    expect(codes.has('AXIS_180_VIOLATION')).toBe(true);
    expect(codes.has('EYELINE_FLIP')).toBe(true);
    expect(codes.has('JUMP_CUT_30_DEG')).toBe(true);
    expect(codes.has('WARDROBE_DRIFT')).toBe(true);

    // Neutral cutaway bridge exempts 180° violation on bridged shot 1 (while unbridged B->A on shot 3 still catches!)
    mutatedShots[1]!.isNeutralAxisBridge = true;
    const bridgeAudit = auditShotContinuity(plan.scenes, mutatedShots, resolveEffectiveProfile('seedance-2.5'));
    expect(
      bridgeAudit.issues.some(
        (i) => i.code === 'AXIS_180_VIOLATION' && i.shotId === mutatedShots[1]!.shotId
      )
    ).toBe(false);
  });

  it('Items 12, 13 & 14: catches 1A(establishing)->1B 180° flip, splits oversized multi-sentence & CJK monologues, and prevents closing-beat 30° jump cut', () => {
    // Item 12: Flipping Shot 1B to Zone B immediately after character-bearing Shot 1A (establishing)
    const cafeAst = parseScreenplay(
      'INT. CAFE - NIGHT\n\nMARA sits opposite THEO.\n\nMARA\nHello.\n\nTHEO\nHi.\n'
    );
    const cafeBible = buildVisualBible(cafeAst);
    const cafeRes = generateShotBreakdown(cafeAst, cafeBible, { targetModelProfile: 'seedance-2.5' });
    expect(cafeRes.shots[0]?.coverageRole).toBe('establishing');
    const flipped = structuredClone(cafeRes.shots);
    flipped[1]!.cameraZoneSide = 'B';
    flipped[2]!.cameraZoneSide = 'B';
    const flippedAudit = auditShotContinuity(cafeRes.scenes, flipped);
    expect(flippedAudit.valid).toBe(false);
    expect(
      flippedAudit.issues.some(
        (i) => i.code === 'AXIS_180_VIOLATION' && i.shotId === flipped[1]!.shotId
      )
    ).toBe(true);

    // Item 13a: Multi-sentence monologue containing a 43-word sentence + 14-word sentence on Seedance 2.0
    const s1 =
      'We never asked for this assignment when the station went dark last winter and every single sensor along the outer perimeter failed within twelve seconds of the massive power surge while all the emergency blast doors sealed shut under the trembling concrete floor.';
    const s2 = 'Now you want me to trust that exact same broken computer system again tonight.';
    const monoAst = parseScreenplay(`INT. BUNKER - NIGHT\n\nMARA\n${s1} ${s2}\n`);
    const monoRes = generateShotBreakdown(monoAst, buildVisualBible(monoAst), {
      targetModelProfile: 'seedance-2.0',
    });
    expect(monoRes.continuityAudit.valid).toBe(true);
    expect(
      monoRes.continuityAudit.issues.some((i) => i.code === 'DIALOGUE_DURATION_OVERFLOW')
    ).toBe(false);

    // Item 13b: Space-free CJK monologue splits cleanly within Seedance 2.0 15s budget
    const cjkMonologue =
      '我们从未要求接下这个任务去年冬天空间站断电时外围的每一个传感器都在十二秒内失灵了所有的紧急防爆门在震动的混凝土地板下全部锁死现在你竟然让我今晚再次相信那套完全坏掉的系统而且外面还有风暴正在逼近没有退路也没有备用电源我们必须自己找到出口';
    const cjkAst = parseScreenplay(`INT. 地下室 - NIGHT\n\n@陈默\n${cjkMonologue}\n`);
    const cjkRes = generateShotBreakdown(cjkAst, buildVisualBible(cjkAst), {
      targetModelProfile: 'seedance-2.0',
    });
    expect(cjkRes.shots.length).toBeGreaterThanOrEqual(3);
    expect(cjkRes.continuityAudit.valid).toBe(true);
    expect(
      cjkRes.continuityAudit.issues.some((i) => i.code === 'DIALOGUE_DURATION_OVERFLOW')
    ).toBe(false);

    // Item 14: 2-chunk split monologue followed by closing action produces ZERO JUMP_CUT_30_DEG warnings
    const m =
      'We never asked for this assignment when the station went dark last winter. Every single sensor along the perimeter failed within twelve seconds of the power surge. Nobody came down the stairwell to check if we survived the blackout.';
    const closeAst = parseScreenplay(
      `INT. BUNKER - NIGHT\n\nMARA stands by the console.\n\nMARA\n${m}\n\nMARA shuts down the screen.\n`
    );
    const closeRes = generateShotBreakdown(closeAst, buildVisualBible(closeAst), {
      targetModelProfile: 'seedance-2.0',
    });
    expect(closeRes.continuityAudit.valid).toBe(true);
    expect(closeRes.continuityAudit.issues.some((i) => i.code === 'JUMP_CUT_30_DEG')).toBe(false);
  });

  it('M6-T4 regression [P1-2]: associates FDX Wardrobe tags with character wardrobeStates and excludes them from ALL-CAPS prop misclassification', () => {
    const fdx = `<?xml version="1.0" encoding="UTF-8"?>
<FinalDraft DocumentType="Script" Template="No" Version="5">
  <Content>
    <Paragraph Number="1" Type="Scene Heading">
      <SceneProperties Length="4/8" Page="1"/>
      <Text>EXT. HELIPAD ROOFTOP - NIGHT</Text>
    </Paragraph>
    <Paragraph Type="Action">
      <Text>ELENA stands beside a SILVER BRIEFCASE, collar turned up on her CHARCOAL OVERCOAT while wearing a Crimson Velvet Scarf.</Text>
    </Paragraph>
    <Paragraph Type="Character"><Text>ELENA</Text></Paragraph>
    <Paragraph Type="Dialogue"><Text>Check the seal.</Text></Paragraph>
  </Content>
  <TagData>
    <TagCategories>
      <TagCategory Id="c1" Name="Cast Members"/>
      <TagCategory Id="c2" Name="Props"/>
      <TagCategory Id="c3" Name="Wardrobe"/>
    </TagCategories>
    <TagDefinitions>
      <TagDefinition CatId="c1" Id="d1" Label="ELENA"/>
      <TagDefinition CatId="c2" Id="d2" Label="SILVER BRIEFCASE"/>
      <TagDefinition CatId="c3" Id="d3" Label="CHARCOAL OVERCOAT"/>
      <TagDefinition CatId="c3" Id="d4" Label="Crimson Velvet Scarf"/>
    </TagDefinitions>
    <Tags>
      <Tag Number="1"><TagId>d1</TagId></Tag>
      <Tag Number="2"><TagId>d2</TagId></Tag>
      <Tag Number="3"><TagId>d3</TagId></Tag>
      <Tag Number="4"><TagId>d4</TagId></Tag>
    </Tags>
  </TagData>
</FinalDraft>`;

    const ast = parseScreenplay(fdx, { format: 'fdx' });
    const bible = buildVisualBible(ast);

    const elena = bible.characters.find((c) => c.name.toUpperCase() === 'ELENA');
    expect(elena).toBeDefined();
    const wardrobeLabels = elena!.wardrobeStates.map((w) => w.label);
    expect(wardrobeLabels).toContain('CHARCOAL OVERCOAT');
    expect(wardrobeLabels).toContain('Crimson Velvet Scarf');

    // Props must include SILVER BRIEFCASE, and must NOT misclassify CHARCOAL OVERCOAT as a prop
    const propNames = bible.props.map((p) => p.name.toUpperCase());
    expect(propNames).toContain('SILVER BRIEFCASE');
    expect(propNames).not.toContain('CHARCOAL OVERCOAT');
  });

  it('M6-T5 R2 regression [F-R2A05]: auditShotContinuity computes circular angular distance across 0/360 azimuth wrap-around', () => {
    const ast = parseScreenplay(`INT. CORRIDOR - NIGHT\n\nMARA turns slowly.\n\nMARA\nWho is there?\n`);
    const bible = buildVisualBible(ast);
    const breakdown = generateShotBreakdown(ast, bible, { targetModelProfile: 'seedance-2.0' });
    const baseShot = breakdown.shots[0]!;
    const scene = breakdown.scenes[0]!;

    const makeShot = (shotId: string, shotCode: string, orderIndex: number, azimuth: number) => ({
      ...baseShot,
      shotId,
      shotCode,
      orderIndex,
      shotSize: 'MCU' as const,
      cameraAzimuthDeg: azimuth,
      continuity: {
        ...baseShot.continuity,
        cameraZoneSide: 'B' as const,
        intentionalJumpCut: false,
        framePositions: [
          {
            characterId: 'char_mara',
            characterName: 'MARA',
            side: 'left' as const,
            eyeline: 'L->R' as const,
          },
        ],
      },
    });

    // 355° -> 5° is a 10° shift (< 30°) on the circle -> MUST emit JUMP_CUT_30_DEG with 10° shift
    const wrapJumpAudit = auditShotContinuity(
      [scene],
      [makeShot('sh_wrap_1', '1A', 0, 355), makeShot('sh_wrap_2', '1B', 1, 5)]
    );
    const jumpIssue = wrapJumpAudit.issues.find((i) => i.code === 'JUMP_CUT_30_DEG');
    expect(jumpIssue).toBeDefined();
    expect(jumpIssue!.message).toContain('angle shift 10°');

    // 355° -> 30° is a 35° shift (>= 30°) on the circle -> MUST NOT emit JUMP_CUT_30_DEG
    const wrapOkAudit = auditShotContinuity(
      [scene],
      [makeShot('sh_ok_1', '1A', 0, 355), makeShot('sh_ok_2', '1B', 1, 30)]
    );
    expect(wrapOkAudit.issues.some((i) => i.code === 'JUMP_CUT_30_DEG')).toBe(false);
  });
});

