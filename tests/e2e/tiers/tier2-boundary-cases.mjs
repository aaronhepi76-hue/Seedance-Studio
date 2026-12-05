import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import httpNode from 'node:http';
import path from 'node:path';
import {
  assertStatus,
  extractApiPayload,
  extractCompiledPrompt,
  extractLintIssues,
  extractProject,
  extractScenes,
  extractShotId,
  extractTimeline,
  extractToolCalls,
  extractWorkflows,
  fetchArtifactBuffer,
  fetchArtifactText,
  sha256Hex,
} from '../lib/extractors.mjs';
import { FIX_FOUNTAIN_FULL, FIX_WORKFLOW_CUSTOM, loadFixture } from '../lib/fixtures.mjs';
import { HttpClient } from '../lib/http-client.mjs';
import { extractMcpToolPayload, McpStdioClient } from '../lib/mcp-client.mjs';
import { spawnIsolatedServer } from '../lib/server-lifecycle.mjs';
import {
  assertErrorDiagnostic,
  createProject,
  createProjectWithShots,
  generateLocalMedia,
  parseProjectScript,
  resolvePluginDir,
  withTempDir,
} from '../lib/test-helpers.mjs';
import {
  validateChatGptMcp,
  validateDawProject,
  validateEdl,
  validateFcpxml,
  validateGeminiExtension,
  validateGeminiTools,
  validateMp4,
  validateOpenApi31,
  validateOtio,
  validateSkillMd,
  validateStemsZip,
} from '../lib/validators.mjs';

function t(id, area, features, name, run) {
  return { tier: 2, id, area, features, name, run };
}

export const TIER2_TESTS = [
  // ==========================================================================
  // AREA A: Screenplay Parser, FDX & Continuity Edge Cases (8 tests)
  // ==========================================================================
  t('T2-A1', 'A', ['F10'], 'E12: Ellipsis "..." stays Action while single "." forces Scene Heading', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T2-A1 E12 Ellipsis vs Forced Scene' });
    const content = 'INT. HARBOR - NIGHT\n\n...where the carnival waits.\n\n.SNIPER SCOPE POV\n\nCrosshairs lock onto the pier.\n';
    const res = await parseProjectScript(http, projectId, { format: 'fountain', content });
    const scenes = extractScenes(res.data);
    const headings = scenes.map((s) => String(s.heading ?? s.slugline ?? s.title ?? '')).join('\n');
    assert.ok(!/where the carnival waits/i.test(headings), 'E12: "...where the carnival waits." must NOT become a Scene Heading');
    assert.match(headings, /SNIPER SCOPE POV/i, 'E12: ".SNIPER SCOPE POV" MUST be parsed as a Scene Heading');
  }),

  t('T2-A2', 'A', ['F10'], 'E13: Forced action "!" prevents uppercase line becoming Character cue', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T2-A2 E13 Forced Action' });
    const content = 'INT. CORRIDOR - NIGHT\n\n!EXPLOSION ROCKS THE HALLWAY\nGlass rains down.\n';
    const res = await parseProjectScript(http, projectId, { format: 'fountain', content });
    const proj = await http.getJson(`/api/projects/${encodeURIComponent(projectId)}`);
    const chars = (extractProject(proj.data).visualBible?.characters ?? []).map((c) => String(c.name ?? c).toUpperCase());
    assert.ok(!chars.some((c) => c.includes('EXPLOSION')), 'E13: "!EXPLOSION ROCKS THE HALLWAY" must NOT become a Character');
    assert.match(JSON.stringify(res.data), /EXPLOSION ROCKS THE HALLWAY/, 'Forced action text must be preserved');
  }),

  t('T2-A3', 'A', ['F10'], 'E14: Forced "@" character cues preserve mixed-case (@McCLANE) and CJK (@辛弃疾)', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T2-A3 E14 Forced Character' });
    const content = 'INT. TOWER - NIGHT\n\n@McCLANE\nYippee-ki-yay.\n\n@辛弃疾\n醉里挑灯看剑。\n';
    const res = await parseProjectScript(http, projectId, { format: 'fountain', content });
    const raw = JSON.stringify(res.data);
    assert.ok(raw.includes('McCLANE'), 'E14: Mixed-case character McCLANE missing');
    assert.ok(raw.includes('辛弃疾'), 'E14: CJK character 辛弃疾 missing');
    assert.ok(!raw.includes('"@McCLANE"'), 'E14: Leading "@" should be stripped from character name');
    assert.ok(!raw.includes('"@辛弃疾"'), 'E14: Leading "@" should be stripped from CJK character name');
  }),

  t('T2-A4', 'A', ['F10'], 'E15 & E16: Two-space dialogue blank line, unclosed *italic & multi-scene boneyard', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T2-A4 E15 E16 Fountain Edge Cases' });
    const content = loadFixture('fountain-edge-cases.fountain');
    const res = await parseProjectScript(http, projectId, { format: 'fountain', content });
    const scenes = extractScenes(res.data);
    const raw = JSON.stringify(res.data);

    // E16 multi-scene boneyard stripped
    assert.ok(!raw.includes('DELETED SUBWAY CAR'), 'E16: Multi-scene /* boneyard */ leaked INT. DELETED SUBWAY CAR');
    assert.ok(!raw.includes('PHANTOM CHARACTER'), 'E16: Boneyard PHANTOM CHARACTER leaked');
    // E16 unclosed italic does not swallow subsequent paragraphs
    assert.match(raw, /EXPLOSION ROCKS THE CORRIDOR/, 'E16: Unclosed *italic corrupted following paragraph');
    // E15 two-space blank line inside McCLANE dialogue stays in single dialogue block
    const scene1 = scenes[0];
    const elements = scene1?.elements ?? scene1?.blocks ?? [];
    const dialogueMatches = elements.filter((el) =>
      JSON.stringify(el).includes('Drop the drive, Kenji.') && JSON.stringify(el).includes("We don't walk off this roof")
    );
    assert.ok(
      dialogueMatches.length >= 1 || /Drop the drive, Kenji\.[\s\S]{1,10}We don't walk off this roof/.test(raw),
      'E15: Two-space blank line should keep both lines inside McCLANE dialogue block'
    );
  }),

  t('T2-A5', 'A', ['F10'], 'E17: Final Draft .fdx DualDialogue overlap warning & Omitted scene exclusion', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T2-A5 E17 FDX Omitted & DualDialogue' });
    const fdx = loadFixture('production-sample.fdx');
    const res = await parseProjectScript(http, projectId, { format: 'fdx', content: fdx });
    const scenes = extractScenes(res.data);
    const activeHeadings = scenes.filter((s) => !s.omitted).map((s) => String(s.heading ?? s.slugline ?? ''));
    assert.ok(!activeHeadings.some((h) => /^OMITTED$/i.test(h.trim())), 'E17: Omitted scene must be excluded from active scenes');
    assert.ok(activeHeadings.some((h) => /HELIPAD ROOFTOP/i.test(h)), 'Scene 1 must remain active');
    assert.ok(activeHeadings.some((h) => /HARBOR SKYLINE/i.test(h)), 'Scene 3 must remain active');
    assert.match(JSON.stringify(res.data), /dual|simultaneous|overlap/i, 'E17: DualDialogue metadata/warning missing');
  }),

  t('T2-A6', 'A', ['F10'], 'Malformed FDX XML & empty screenplay fail cleanly (never 500)', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T2-A6 Malformed Screenplay' });
    const badFdx = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/screenplay/parse`, {
      format: 'fdx',
      content: '<FinalDraft><Content><Paragraph>Unclosed',
    });
    assertStatus(badFdx.status, [400, 422], 'Malformed FDX XML must return 400/422');
    assertErrorDiagnostic(badFdx, /xml|parse|malformed|invalid|fdx|unclosed|syntax/i, 'Malformed FDX XML');

    const emptyRes = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/screenplay/parse`, {
      format: 'fountain',
      content: '',
    });
    assert.ok(emptyRes.status !== 500, `Empty screenplay caused HTTP 500: ${emptyRes.text()}`);
    assertStatus(emptyRes.status, [200, 400, 422], 'Empty screenplay must return 400/422 or clean warning');
    if (emptyRes.status === 200) {
      const scenes = extractScenes(emptyRes.data);
      assert.ok(Array.isArray(scenes) && scenes.length === 0, 'Empty screenplay with HTTP 200 must return empty scenes array');
    } else {
      assertErrorDiagnostic(emptyRes, /empty|script|content|required|screenplay|invalid/i, 'Empty screenplay');
    }
  }),

  t('T2-A7', 'A', ['F12'], 'E18: Dialogue duration overflow detection (45 words in 10s shot)', async ({ http }) => {
    const { projectId, firstShotId } = await createProjectWithShots(http, { title: 'T2-A7 E18 Dialogue Overflow' });
    const monologue =
      'Listen carefully because we have only one opportunity tonight to cross the perimeter wall before the automated radar sweeps the eastern courtyard and locks down every exit across the entire harbor district leaving us trapped beneath the floodlights with zero backup from headquarters.';
    const val = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/validate`,
      {
        modelProfile: 'seedance-2.5',
        durationSec: 10,
        dialogue: [{ speaker: 'MARA', text: monologue }],
      }
    );
    assertStatus(val.status, [200, 400, 422], 'Validate dialogue overflow');
    const lint = extractLintIssues(val.data);
    assert.match(lint.allText, /dialogue|speech|word|duration|overflow|pacing|split/i, `E18: Expected dialogue duration overflow warning, got: ${lint.allText}`);
  }),

  t('T2-A8', 'A', ['F12'], '180° Axis Flip / Eyeline Violation & 30° Jump-Cut detection', async ({ http }) => {
    const { projectId, shots } = await createProjectWithShots(http, { title: 'T2-A8 180 Axis & 30deg Cut' });
    assert.ok(shots.length >= 2, 'Need >= 2 shots');
    const shotB = extractShotId(shots[0]);
    const shotC = extractShotId(shots[1]);

    const valFlip = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(shotC)}/validate`,
      {
        modelProfile: 'seedance-2.5',
        durationSec: 6,
        shotSize: 'MS',
        cameraAngle: 'eye_level',
        previousShot: {
          shotId: shotB,
          shotSize: 'MS',
          cameraAngle: 'eye_level',
          framePositions: [{ character: 'MARA', side: 'left', eyeline: 'right-level' }],
        },
        framePositions: [{ character: 'MARA', side: 'right', eyeline: 'left-level' }],
      }
    );
    assertStatus(valFlip.status, [200, 400, 422], 'Validate 180 axis flip & 30deg jump cut');
    const lint = extractLintIssues(valFlip.data);
    assert.match(lint.allText, /180|axis|eyeline|continuity/i, `Expected 180° Axis/Eyeline diagnostic, got: ${lint.allText}`);
    assert.match(lint.allText, /30|jump[- ]?cut|framing|angle/i, `Expected 30° jump-cut diagnostic, got: ${lint.allText}`);
  }),

  // ==========================================================================
  // AREA B: Seedance 2.0 vs 2.5 Limits, Linter & Pro-Mode Guardrails (12 tests)
  // ==========================================================================
  t('T2-B1', 'B', ['F1', 'F4'], 'E6 & Duration/Resolution bounds: 2.0 (4-15s) vs 2.5 (4-30s, 1080p native)', async ({ http }) => {
    const { projectId, firstShotId } = await createProjectWithShots(http, { title: 'T2-B1 Duration & 4K Caps' });
    const url = `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/validate`;

    for (const [label, body, rx] of [
      ['2.0 >15s', { modelProfile: 'seedance-2.0', durationSec: 25 }, /15|duration/i],
      ['2.0 <4s', { modelProfile: 'seedance-2.0', durationSec: 3 }, /4|duration|min/i],
      ['2.5 >30s', { modelProfile: 'seedance-2.5', durationSec: 35 }, /30|duration/i],
      ['2.5 native 4k (E6)', { modelProfile: 'seedance-2.5', durationSec: 10, resolution: '4k' }, /4k|1080p|resolution/i],
    ]) {
      const r = await http.postJson(url, body);
      assertStatus(r.status, [200, 400, 422], `Validate ${label}`);
      const lint = extractLintIssues(r.data);
      assert.ok(lint.all.length > 0, `${label} must emit validation error/warning`);
      assert.match(lint.allText, rx, `${label} diagnostic mismatch: ${lint.allText}`);
    }
  }),

  t('T2-B2', 'B', ['F1', 'F4'], 'E9: Reference ceilings on 2.0 (>15), 2.5 (>30 img / >50 total), 2.5 Flash (>20) & gateway (12)', async ({ http }) => {
    const { projectId, firstShotId } = await createProjectWithShots(http, { title: 'T2-B2 Ref Ceilings' });
    const url = `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/validate`;
    const makeRefs = (n, role = 'reference_image') =>
      Array.from({ length: n }, (_, i) => ({ index: i + 1, role, uri: `https://assets.example.com/r${i + 1}.png` }));

    const cases = [
      ['2.0 16 refs', { modelProfile: 'seedance-2.0', durationSec: 8, multimodalRefs: [...makeRefs(10), ...makeRefs(3, 'reference_video'), ...makeRefs(3, 'reference_audio')] }, /15|reference|limit|cap/i],
      ['2.5 31 images', { modelProfile: 'seedance-2.5', durationSec: 8, multimodalRefs: makeRefs(31) }, /30|50|image|reference/i],
      ['2.5 Flash 21 refs', { modelProfile: 'seedance-2.5-flash', durationSec: 8, multimodalRefs: [...makeRefs(11), ...makeRefs(5, 'reference_video'), ...makeRefs(5, 'reference_audio')] }, /20|reference|flash/i],
      ['Gateway 12 cap', { modelProfile: 'seedance-2.0', durationSec: 8, gatewayOverrides: { maxTotalRefs: 12 }, multimodalRefs: makeRefs(14) }, /12|gateway|reference/i],
    ];
    for (const [label, body, rx] of cases) {
      const r = await http.postJson(url, body);
      assertStatus(r.status, [200, 400, 422], `Validate ${label}`);
      const lint = extractLintIssues(r.data);
      assert.ok(lint.errors.length > 0 || !lint.valid, `${label} must fail validation`);
      assert.match(lint.allText, rx, `${label} diagnostic mismatch: ${lint.allText}`);
    }
  }),

  t('T2-B3', 'B', ['F4', 'F5'], 'E1: Framing (first_frame) + Omni-Ref (reference_image) mutual exclusion & auto-workaround', async ({ http }) => {
    const { projectId, firstShotId } = await createProjectWithShots(http, { title: 'T2-B3 E1 Role Exclusion' });
    const refs = [
      { index: 1, role: 'first_frame', uri: 'https://assets.example.com/frame1.png' },
      { index: 2, role: 'reference_image', uri: 'https://assets.example.com/mara.png' },
    ];
    const val = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/validate`,
      { modelProfile: 'seedance-2.5', durationSec: 8, multimodalRefs: refs }
    );
    assertStatus(val.status, [200, 400, 422], 'Validate E1 role collision');
    const lint = extractLintIssues(val.data);
    assert.ok(lint.errors.length > 0 || !lint.valid, 'E1: Mixing first_frame + reference_image must fail validation');
    assert.match(lint.allText, /first_frame|framing|mutual|conflict|omni|reference/i, `E1 message mismatch: ${lint.allText}`);

    const comp = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/compile`,
      { modelProfile: 'seedance-2.5', durationSec: 8, autoFix: true, multimodalRefs: refs }
    );
    assertStatus(comp.status, 200, 'Compile E1 auto-workaround');
    const prompt = extractCompiledPrompt(comp.data);
    assert.match(prompt, /@Image\s*1\s+as\s+(the\s+)?first\s+frame/i, `E1 auto-workaround must inject "@Image 1 as the first frame", got: ${prompt}`);
  }),

  t('T2-B4', 'B', ['F4'], 'E2: Accidental 2.5 Edit/Extend trigger verbs alongside reference_video in omni_r2v', async ({ http }) => {
    const { projectId, firstShotId } = await createProjectWithShots(http, { title: 'T2-B4 E2 Trigger Verbs' });
    const url = `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/validate`;

    const r1 = await http.postJson(url, {
      modelProfile: 'seedance-2.5',
      seedanceTaskMode: 'omni_r2v',
      durationSec: 8,
      prompt: 'Replace her jacket with red leather and change to a neon rooftop, modify the sky',
      multimodalRefs: [{ index: 1, role: 'reference_video', uri: 'https://assets.example.com/cam.mp4', durationSec: 8 }],
    });
    assertStatus(r1.status, [200, 400, 422], 'Validate E2 edit verbs');
    assert.match(extractLintIssues(r1.data).allText, /edit|replace|change|modify|trigger|locked/i, 'E2 failed to flag accidental edit verbs');

    const r2 = await http.postJson(url, {
      modelProfile: 'seedance-2.5',
      seedanceTaskMode: 'omni_r2v',
      durationSec: 8,
      prompt: 'Continue from the alley as rain pours',
      multimodalRefs: [{ index: 1, role: 'reference_video', uri: 'https://assets.example.com/cam.mp4', durationSec: 8 }],
    });
    assertStatus(r2.status, [200, 400, 422], 'Validate E2 extend verb');
    assert.match(extractLintIssues(r2.data).allText, /extend|continue|trigger|locked/i, 'E2 failed to flag accidental extend trigger');
  }),

  t('T2-B5', 'B', ['F4', 'F7'], 'E4: Locked Mode parameter enforcement (ratio: adaptive, duration: -1, 4-30s ref video)', async ({ http }) => {
    const { projectId, firstShotId } = await createProjectWithShots(http, { title: 'T2-B5 E4 Locked Mode' });
    const url = `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/validate`;

    for (const [label, body, rx] of [
      ['edit_video wrong ratio/dur', { modelProfile: 'seedance-2.5', seedanceTaskMode: 'edit_video', ratio: '16:9', durationSec: 10, multimodalRefs: [{ index: 1, role: 'reference_video', uri: 'https://a.test/v.mp4', durationSec: 10 }] }, /adaptive|-1/i],
      ['edit_video ref 3s', { modelProfile: 'seedance-2.5', seedanceTaskMode: 'edit_video', ratio: 'adaptive', durationSec: -1, multimodalRefs: [{ index: 1, role: 'reference_video', uri: 'https://a.test/v.mp4', durationSec: 3 }] }, /4|30|duration/i],
      ['first_frame_i2v non-adaptive', { modelProfile: 'seedance-2.5', seedanceTaskMode: 'first_frame_i2v', ratio: '21:9', durationSec: 6, multimodalRefs: [{ index: 1, role: 'first_frame', uri: 'https://a.test/f.png' }] }, /adaptive/i],
      ['extend_forward non-adaptive', { modelProfile: 'seedance-2.5', seedanceTaskMode: 'extend_forward', ratio: '16:9', durationSec: 6, multimodalRefs: [{ index: 1, role: 'reference_video', uri: 'https://a.test/v.mp4', durationSec: 8 }] }, /adaptive/i],
    ]) {
      const r = await http.postJson(url, body);
      assertStatus(r.status, [200, 400, 422], `Validate ${label}`);
      const lint = extractLintIssues(r.data);
      assert.ok(lint.errors.length > 0 || !lint.valid, `E4: ${label} must fail pre-flight validation`);
      assert.match(lint.allText, rx, `E4 ${label} mismatch: ${lint.allText}`);
    }
  }),

  t('T2-B6', 'B', ['F6'], 'E5: Draft Mode blocked on Seedance 2.5 Flash and Seedance 2.0 (validate + generate)', async ({ http }) => {
    const { projectId, firstShotId } = await createProjectWithShots(http, { title: 'T2-B6 E5 Draft Unsupported' });
    const valUrl = `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/validate`;

    for (const modelProfile of ['seedance-2.5-flash', 'seedance-2.0']) {
      const vr = await http.postJson(valUrl, { modelProfile, draft: true, durationSec: 8 });
      assertStatus(vr.status, [200, 400, 422], `Validate draft on ${modelProfile}`);
      const lint = extractLintIssues(vr.data);
      assert.ok(lint.errors.length > 0 || !lint.valid, `E5: Draft mode must fail on ${modelProfile}`);
      assert.match(lint.allText, /draft/i, `E5 diagnostic must cite draft mode on ${modelProfile}`);
    }

    const genRes = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/media/generate`, {
      kind: 'video',
      providerId: 'seedance-ark',
      modelId: 'dreamina-seedance-2-5-flash-261115',
      draft: true,
      durationSec: 8,
      prompt: 'Test draft on flash',
    });
    assertStatus(genRes.status, [400, 422], 'Submitting Draft Mode to 2.5 Flash must fail fast with 400/422');
  }),

  t('T2-B7', 'B', ['F4'], 'E3: First/Last frame aspect ratio mismatch triggers stretching warning/error', async ({ http }) => {
    const { projectId, firstShotId } = await createProjectWithShots(http, { title: 'T2-B7 E3 AR Mismatch' });
    const r = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/validate`,
      {
        modelProfile: 'seedance-2.5',
        seedanceTaskMode: 'first_last_frame_i2v',
        durationSec: 8,
        multimodalRefs: [
          { index: 1, role: 'first_frame', uri: 'https://a.test/first.png', width: 1920, height: 1080 },
          { index: 2, role: 'last_frame', uri: 'https://a.test/last.png', width: 1600, height: 1200 },
        ],
      }
    );
    assertStatus(r.status, [200, 400, 422], 'Validate E3 AR mismatch');
    assert.match(extractLintIssues(r.data).allText, /aspect|ratio|mismatch|stretch|crop/i, 'E3 failed to detect first/last frame AR mismatch');
  }),

  t('T2-B8', 'B', ['F9', 'F4'], 'E8: Raw real-human face URL triggers asset:// moderation compliance warning', async ({ http }) => {
    const { projectId, firstShotId } = await createProjectWithShots(http, { title: 'T2-B8 E8 Face Policy' });
    const r = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/validate`,
      {
        modelProfile: 'seedance-2.5',
        durationSec: 8,
        multimodalRefs: [
          {
            index: 1,
            role: 'reference_image',
            uri: 'https://example.com/actor-headshot.jpg',
            isRealHumanFace: true,
            realHumanFacePolicy: 'asset_library_verified',
          },
        ],
      }
    );
    assertStatus(r.status, [200, 400, 422], 'Validate E8 raw human face');
    assert.match(extractLintIssues(r.data).allText, /asset:\/\/|face|human|moderation|portrait/i, 'E8 must warn on raw photoreal human face URL');
  }),

  t('T2-B9', 'B', ['F4', 'F6'], 'E7 & Media MB/px/duration/10k prompt caps + unmeasurable video billing warning', async ({ http }) => {
    const { projectId, firstShotId } = await createProjectWithShots(http, { title: 'T2-B9 Media & Prompt Caps' });
    const url = `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/validate`;

    const cases = [
      ['Image 35MB', { modelProfile: 'seedance-2.5', durationSec: 8, multimodalRefs: [{ index: 1, role: 'reference_image', uri: 'https://a.test/big.png', sizeBytes: 35 * 1024 * 1024 }] }, /30\s*mb|size|mb/i],
      ['Image 200x200px', { modelProfile: 'seedance-2.5', durationSec: 8, multimodalRefs: [{ index: 1, role: 'reference_image', uri: 'https://a.test/tiny.png', width: 200, height: 200 }] }, /300|pixel|dimension|resolution/i],
      ['Audio 20MB', { modelProfile: 'seedance-2.5', durationSec: 8, multimodalRefs: [{ index: 1, role: 'reference_audio', uri: 'https://a.test/big.wav', sizeBytes: 20 * 1024 * 1024 }] }, /15\s*mb|audio|size/i],
      ['Prompt >10000 chars', { modelProfile: 'seedance-2.5', durationSec: 8, prompt: 'A'.repeat(10_500) }, /10,?000|length|character|prompt/i],
      ['E7 Unmeasurable video duration', { modelProfile: 'seedance-2.5', durationSec: 8, multimodalRefs: [{ index: 1, role: 'reference_video', uri: 'https://a.test/unknown-len.mp4' }] }, /billing|duration|unknown|unmeasurable|max/i],
    ];
    for (const [label, body, rx] of cases) {
      const r = await http.postJson(url, body);
      assertStatus(r.status, [200, 400, 422], `Validate ${label}`);
      const lint = extractLintIssues(r.data);
      assert.ok(lint.all.length > 0, `${label} must emit diagnostic`);
      assert.match(lint.allText, rx, `${label} mismatch: ${lint.allText}`);
    }
  }),

  t('T2-B10', 'B', ['F4'], 'E11: Visual negative-prompt boomerang flagged while allowing "No subtitles, No BGM"', async ({ http }) => {
    const { projectId, firstShotId } = await createProjectWithShots(http, { title: 'T2-B10 E11 Negative Boomerang' });
    const url = `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/validate`;

    const rBad = await http.postJson(url, {
      modelProfile: 'seedance-2.0',
      durationSec: 8,
      prompt: "Rainy neon street, don't show hands, no blur, avoid crowds. No subtitles, No BGM.",
    });
    assertStatus(rBad.status, [200, 400, 422], 'Validate E11 visual negatives');
    assert.match(extractLintIssues(rBad.data).allText, /negative|boomerang|don't|no blur|avoid|positive/i, 'E11 must flag visual negative prompts');

    const rGood = await http.postJson(url, {
      modelProfile: 'seedance-2.0',
      durationSec: 8,
      prompt: 'Rainy neon street, crisp 85mm focus, solitary figure walking. No subtitles, No BGM.',
    });
    assertStatus(rGood.status, 200, 'Validate allowed No subtitles / No BGM');
    assert.ok(!/boomerang/i.test(extractLintIssues(rGood.data).allText), 'E11 must NOT falsely flag "No subtitles, No BGM" as visual negative boomerang');
  }),

  t('T2-B11', 'B', ['F13', 'F4'], 'E20: BGM bleed warning & auto-injection of (No music) / No BGM in DAW mode', async ({ http }) => {
    const { projectId, firstShotId } = await createProjectWithShots(http, {
      title: 'T2-B11 E20 BGM Bleed Guard',
      globalStyle: { audioMode: 'native_dialogue_sfx_no_bgm' },
    });

    const val = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/validate`,
      {
        modelProfile: 'seedance-2.5',
        audioMode: 'native_dialogue_sfx_no_bgm',
        durationSec: 8,
        prompt: 'Mara enters the alley (epic orchestral music swells).',
      }
    );
    assertStatus(val.status, [200, 400, 422], 'Validate E20 BGM bleed');
    assert.match(extractLintIssues(val.data).allText, /bgm|music|daw|bleed/i, 'E20 must warn of BGM bleed in DAW mode');

    const comp = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/compile`,
      {
        modelProfile: 'seedance-2.5',
        audioMode: 'native_dialogue_sfx_no_bgm',
        durationSec: 8,
        prompt: 'Mara enters the alley.',
      }
    );
    assertStatus(comp.status, 200, 'Compile E20 auto-suppress BGM');
    assert.match(extractCompiledPrompt(comp.data), /no\s*music|no\s*bgm/i, 'E20 compile must auto-inject (No music)/No BGM');
  }),

  t('T2-B12', 'B', ['F2', 'F4'], 'E10: Non-EN/ZH dialogue explicit language tagging (Japanese & French)', async ({ http }) => {
    const { projectId, firstShotId } = await createProjectWithShots(http, { title: 'T2-B12 E10 Language Tagging' });

    const comp = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/compile`,
      {
        modelProfile: 'seedance-2.5',
        durationSec: 10,
        dialogue: [
          { speaker: 'KENJI', language: 'ja', text: 'こんにちは' },
          { speaker: 'CLAIRE', language: 'fr', text: 'Bonjour tout le monde' },
        ],
      }
    );
    assertStatus(comp.status, 200, 'Compile E10 ja/fr dialogue');
    const prompt = extractCompiledPrompt(comp.data);
    assert.match(prompt, /Japanese\s*\{こんにちは\}/i, `Expected Japanese language tag before braces, got: ${prompt}`);
    assert.match(prompt, /French\s*\{Bonjour tout le monde\}/i, `Expected French language tag before braces, got: ${prompt}`);

    const val = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/validate`,
      { modelProfile: 'seedance-2.5', durationSec: 8, prompt: 'Kenji speaks {こんにちは、まだ間に合うか？}' }
    );
    assertStatus(val.status, [200, 400, 422], 'Validate untagged Japanese dialogue');
    assert.match(extractLintIssues(val.data).allText, /language|japanese|tag/i, 'E10 must warn on untagged non-EN/ZH dialogue');
  }),

  // ==========================================================================
  // AREA C: Media Generation Provider & Asset Edge Cases (6 tests)
  // ==========================================================================
  t('T2-C1', 'C', ['F16', 'F17'], 'Missing external API keys return structured error without crashing server', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T2-C1 Missing API Keys' });
    for (const [providerId, kind] of [
      ['seedance-ark', 'video'],
      ['runway', 'video'],
      ['kling', 'video'],
      ['elevenlabs', 'audio'],
    ]) {
      const r = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/media/generate`, {
        providerId,
        kind,
        prompt: 'Test without keys',
        durationSec: 4,
      });
      assert.ok(r.status !== 500, `${providerId} without key returned HTTP 500: ${r.text()}`);
      const okFailure =
        [400, 401, 422, 503].includes(r.status) ||
        r.data?.status === 'failed' ||
        r.data?.job?.status === 'failed';
      assert.ok(okFailure, `${providerId} without API key should fail cleanly, got HTTP ${r.status}: ${r.text()}`);
      assertErrorDiagnostic(
        r,
        /api\s*key|key|unconfigured|missing|credential|provider|configure/i,
        `${providerId} missing API key`
      );
      assert.ok(!r.text().includes('PATH='), 'Error response must never leak process.env');
    }
    assertStatus((await http.getJson('/api/health')).status, 200, 'Server remains healthy after missing-key calls');
  }),

  t('T2-C2', 'C', ['F16', 'F17'], 'Invalid API key produces zero secret leakage in HTTP response or job record', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T2-C2 Secret Redaction' });
    const sentinel = 'sk-SENTINEL-DO-NOT-LEAK-987654';
    let mock401Hits = 0;

    // Ephemeral local 401 server to avoid real external network calls
    const mock401 = httpNode.createServer((_req, res) => {
      mock401Hits++;
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: `Invalid API key ${sentinel}` }));
    });
    await new Promise((resolve) => mock401.listen(0, '127.0.0.1', resolve));
    const port = mock401.address().port;
    try {
      const r = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/media/generate`, {
        providerId: 'openai-compatible-media',
        kind: 'image',
        prompt: 'Secret leak check',
        providerOptions: { baseUrl: `http://127.0.0.1:${port}`, apiKey: sentinel },
      });
      assert.ok(!r.text().includes(sentinel), 'HTTP response leaked sentinel API key!');

      let jobFailed =
        r.status >= 400 ||
        r.data?.status === 'failed' ||
        r.data?.job?.status === 'failed';

      const jobId = r.data?.jobId ?? r.data?.job?.jobId ?? (r.data?.status ? r.data?.id : undefined);
      if (jobId) {
        const deadline = Date.now() + 5000;
        let jr = await http.getJson(`/api/media/jobs/${encodeURIComponent(jobId)}`);
        while (Date.now() < deadline && jr.status === 200) {
          assert.ok(!jr.text().includes(sentinel), 'GET /api/media/jobs/:jobId leaked sentinel API key!');
          const st = String(jr.data?.status ?? jr.data?.job?.status ?? '').toLowerCase();
          if (st === 'failed' || st === 'error') {
            jobFailed = true;
            break;
          }
          if (st === 'completed' || st === 'succeeded' || st === 'done') break;
          await new Promise((res) => setTimeout(res, 100));
          jr = await http.getJson(`/api/media/jobs/${encodeURIComponent(jobId)}`);
        }
        assert.ok(!jr.text().includes(sentinel), 'GET /api/media/jobs/:jobId leaked sentinel API key!');
      }

      assert.ok(mock401Hits >= 1, `Expected provider to contact mock 401 upstream at least once, got ${mock401Hits} hits`);
      assert.ok(jobFailed, `Expected request/job to fail cleanly after upstream 401, got HTTP ${r.status}: ${r.text()}`);
    } finally {
      await new Promise((resolve) => mock401.close(() => resolve()));
    }
  }),

  t('T2-C3', 'C', ['F16'], 'Seedance Ark adapter pre-flight fails fast on Locked Edit & >30 ref image violations', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T2-C3 Ark Pre-Flight' });
    const r1 = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/media/generate`, {
      providerId: 'seedance-ark',
      kind: 'video',
      modelId: 'dreamina-seedance-2-5-260628',
      seedanceTaskMode: 'edit_video',
      durationSec: 10,
      ratio: '16:9',
      prompt: 'Invalid locked edit',
    });
    assertStatus(r1.status, [400, 422], 'Ark pre-flight invalid edit_video');
    assert.match(r1.text(), /adaptive|-1|edit/i, `Ark pre-flight message unclear: ${r1.text()}`);

    const refs35 = Array.from({ length: 35 }, (_, i) => ({ index: i + 1, role: 'reference_image', uri: `https://a.test/${i}.png` }));
    const r2 = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/media/generate`, {
      providerId: 'seedance-ark',
      kind: 'video',
      modelId: 'dreamina-seedance-2-5-260628',
      durationSec: 8,
      prompt: 'Too many refs',
      multimodalRefs: refs35,
    });
    assertStatus(r2.status, [400, 422], 'Ark pre-flight >30 reference images');
    assert.match(r2.text(), /30|reference|limit/i, `Ark >30 ref message unclear: ${r2.text()}`);
  }),

  t('T2-C4', 'C', ['F17'], 'Unknown provider and unsupported media kind return 400/422', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T2-C4 Invalid Provider/Kind' });
    for (const [body, rx] of [
      [{ providerId: 'nonexistent-provider', kind: 'image', prompt: 'x' }, /provider|unknown|not\s*found|unregistered|unsupported|invalid/i],
      [{ providerId: 'runway', kind: 'audio', prompt: 'x' }, /audio|kind|unsupported|provider|runway|invalid/i],
      [{ providerId: 'elevenlabs', kind: 'video', prompt: 'x' }, /video|kind|unsupported|provider|elevenlabs|invalid/i],
    ]) {
      const r = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/media/generate`, body);
      assertStatus(r.status, [400, 422], `Expected 400/422 for ${body.providerId}/${body.kind}`);
      assertErrorDiagnostic(r, rx, `${body.providerId}/${body.kind}`);
    }
  }),

  t('T2-C5', 'C', ['F21'], 'Asset ingest corrupt payload (400/415/422), missing asset (404) & out-of-range Range (416)', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T2-C5 Asset Errors' });
    const badIngest = await http.postJson('/api/assets/ingest', {
      projectId,
      kind: 'image',
      contentBase64: '!!!NOT_BASE64!!!',
    });
    assertStatus(badIngest.status, [400, 415, 422], 'Corrupt ingest must return 400/415/422');

    const missing = await http.getBuffer('/api/assets/does-not-exist-e2e/content');
    assertStatus(missing.status, 404, 'Missing asset must return 404');

    const img = await generateLocalMedia(http, projectId, { kind: 'image', prompt: 'Range test' });
    const oobRange = await http.getRange(`/api/assets/${encodeURIComponent(img.assetId)}/content`, 999_999_999, null);
    assert.ok(oobRange.status !== 500, 'Out-of-range Range header must never return 500');
    assertStatus(oobRange.status, [416, 200], 'Out-of-range Range status must be 416 or 200 (never 206)');
  }),

  t('T2-C6', 'C', ['F15'], 'Antigravity native bridge without MCP proxy returns structured handoff or clean 503 guidance', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T2-C6 Antigravity No Proxy' });
    const r = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/media/generate`, {
      providerId: 'antigravity-native',
      kind: 'video',
      prompt: 'Crane up over city',
    });
    assert.ok(r.status !== 500, `Antigravity bridge threw 500: ${r.text()}`);
    assertStatus(r.status, [200, 201, 202, 503], 'Antigravity bridge status without proxy');
    assert.match(r.text(), /handoff|invoke_native_tool|ingest|local-deterministic/i, `Expected handoff or fallback guidance: ${r.text()}`);
  }),

  // ==========================================================================
  // AREA D: Non-Linear Video Editor (NLE) & FFmpeg Boundary Cases (6 tests)
  // ==========================================================================
  t('T2-D1', 'D', ['F19'], 'Malformed JSON, unknown edit op & out-of-bounds split preserve timeline uncorrupted', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T2-D1 Invalid Timeline Ops' });
    const v1 = await generateLocalMedia(http, projectId, { kind: 'video', prompt: 'Safe clip', durationSec: 4, resolution: '480p' });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'add_clip', trackKind: 'video', assetId: v1.assetId, startSec: 0, durationSec: 4,
    });
    const beforeTl = extractTimeline((await http.getJson(`/api/projects/${encodeURIComponent(projectId)}/timeline`)).data);
    const before = JSON.stringify(beforeTl);
    const firstClip = beforeTl.tracks.find((tr) => String(tr.kind ?? tr.type).toLowerCase() === 'video')?.clips?.[0];
    const clipId = firstClip?.clipId ?? firstClip?.id;
    assert.ok(clipId, 'Video track missing initial clipId');

    assertStatus((await http.postRaw(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, '{not-json')).status, [400, 422], 'Malformed JSON');
    assertStatus((await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, { op: 'unknown_op', clipId })).status, [400, 422], 'Unknown op');
    assertStatus((await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, { op: 'split', clipId, splitTimeSec: 999 })).status, [400, 422], 'Out-of-bounds split');

    const after = JSON.stringify(extractTimeline((await http.getJson(`/api/projects/${encodeURIComponent(projectId)}/timeline`)).data));
    assert.equal(after, before, 'Invalid timeline ops corrupted prior timeline state');
  }),

  t('T2-D2', 'D', ['F19'], 'Out-of-bounds trim (-2, 100, inverted 3..1) rejected or safely clamped', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T2-D2 OOB Trim' });
    const v1 = await generateLocalMedia(http, projectId, { kind: 'video', prompt: 'Trim clip', durationSec: 4, resolution: '480p' });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'add_clip', trackKind: 'video', assetId: v1.assetId, startSec: 0, durationSec: 4,
    });
    const tl = extractTimeline((await http.getJson(`/api/projects/${encodeURIComponent(projectId)}/timeline`)).data);
    const firstClip = tl.tracks.find((tr) => String(tr.kind ?? tr.type).toLowerCase() === 'video')?.clips?.[0];
    const clipId = firstClip?.clipId ?? firstClip?.id;
    assert.ok(clipId, 'Video track missing clipId for trim');

    for (const [label, body] of [
      ['negative sourceIn', { op: 'trim', clipId, sourceInSec: -2, sourceOutSec: 3 }],
      ['excess sourceOut', { op: 'trim', clipId, sourceInSec: 0, sourceOutSec: 100 }],
      ['inverted trim', { op: 'trim', clipId, sourceInSec: 3.0, sourceOutSec: 1.0 }],
    ]) {
      const r = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, body);
      assert.ok(r.status !== 500, `${label} caused 500`);
      if (r.status === 200) {
        const cur = extractTimeline((await http.getJson(`/api/projects/${encodeURIComponent(projectId)}/timeline`)).data);
        const clip = cur.tracks.find((tr) => String(tr.kind ?? tr.type).toLowerCase() === 'video').clips[0];
        assert.ok(clip.sourceInSec >= 0 && clip.sourceOutSec > clip.sourceInSec && clip.durationSec > 0, `Clamped invariants broken after ${label}`);
      } else {
        assertStatus(r.status, [400, 422], label);
      }
    }
  }),

  t('T2-D3', 'D', ['F19'], 'Invalid clip speed (0, -1, 0.1, 10) rejected or bounded within 0.25x-4.0x', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T2-D3 Invalid Speed' });
    const v1 = await generateLocalMedia(http, projectId, { kind: 'video', prompt: 'Speed clip', durationSec: 4, resolution: '480p' });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'add_clip', trackKind: 'video', assetId: v1.assetId, startSec: 0, durationSec: 4,
    });
    const tl = extractTimeline((await http.getJson(`/api/projects/${encodeURIComponent(projectId)}/timeline`)).data);
    const firstClip = tl.tracks.find((tr) => String(tr.kind ?? tr.type).toLowerCase() === 'video')?.clips?.[0];
    const clipId = firstClip?.clipId ?? firstClip?.id;
    assert.ok(clipId, 'Video track missing clipId for speed');

    for (const badSpeed of [0, -1]) {
      const r = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
        op: 'set_speed', clipId, speed: badSpeed,
      });
      assertStatus(r.status, [400, 422], `speed=${badSpeed} must be rejected`);
    }
    for (const oobSpeed of [0.1, 10.0]) {
      const r = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
        op: 'set_speed', clipId, speed: oobSpeed,
      });
      assert.ok(r.status !== 500, `speed=${oobSpeed} caused 500`);
      if (r.status === 200) {
        const cur = extractTimeline((await http.getJson(`/api/projects/${encodeURIComponent(projectId)}/timeline`)).data);
        const clip = cur.tracks.find((tr) => String(tr.kind ?? tr.type).toLowerCase() === 'video').clips[0];
        assert.ok(clip.speed >= 0.25 && clip.speed <= 4.0, `Speed ${clip.speed} outside [0.25, 4.0]`);
      } else {
        assertStatus(r.status, [400, 422], `speed=${oobSpeed}`);
      }
    }
  }),

  t('T2-D4', 'D', ['F19'], 'Transition duration > half clip duration rejected or clamped safely for FFmpeg render', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T2-D4 Excessive Crossfade' });
    const v1 = await generateLocalMedia(http, projectId, { kind: 'video', prompt: 'Short A', durationSec: 2, resolution: '480p' });
    const v2 = await generateLocalMedia(http, projectId, { kind: 'video', prompt: 'Short B', durationSec: 2, resolution: '480p' });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'add_clip', trackKind: 'video', assetId: v1.assetId, startSec: 0, durationSec: 2,
    });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'add_clip', trackKind: 'video', assetId: v2.assetId, startSec: 2, durationSec: 2,
    });
    const tl = extractTimeline((await http.getJson(`/api/projects/${encodeURIComponent(projectId)}/timeline`)).data);
    const secondClip = tl.tracks.find((tr) => String(tr.kind ?? tr.type).toLowerCase() === 'video')?.clips?.[1];
    const clipBId = secondClip?.clipId ?? secondClip?.id;
    assert.ok(clipBId, 'Video track missing second clipId for crossfade');

    const r = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'set_transition', clipId: clipBId, transitionIn: { type: 'crossfade', durationSec: 1.8 },
    });
    assert.ok(r.status !== 500, 'Excessive crossfade returned 500');
    if (r.status === 200) {
      const cur = extractTimeline((await http.getJson(`/api/projects/${encodeURIComponent(projectId)}/timeline`)).data);
      const clipB = cur.tracks.find((tr) => String(tr.kind ?? tr.type).toLowerCase() === 'video').clips[1];
      assert.ok(Number(clipB.transitionIn?.durationSec ?? 0) <= 1.0, 'Crossfade must clamp to <= min(dur)/2 = 1.0s');
      const render = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/render`, { format: 'mp4' });
      assertStatus(render.status, [200, 201, 202], 'Clamped crossfade render');
    } else {
      assertStatus(r.status, [400, 422], 'Excessive crossfade rejection');
    }
  }),

  t('T2-D5', 'D', ['F19'], 'Empty timeline render & FCPXML empty-event guard (never 500 or empty <event/>)', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T2-D5 Empty Timeline' });

    const mp4 = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/render`, { format: 'mp4' });
    assertStatus(mp4.status, [400, 422], 'Empty timeline MP4 render must return 400/422');
    assertErrorDiagnostic(mp4, /empty|no\s*clip|clip|timeline|nothing/i, 'Empty timeline MP4 render');

    const fcpxml = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/render`, { format: 'fcpxml' });
    assert.ok(fcpxml.status !== 500, 'Empty timeline FCPXML caused 500');
    if (fcpxml.status === 200) {
      const { text } = await fetchArtifactText(http, fcpxml);
      validateFcpxml(text); // Strictly rejects empty <event/> and 0-clip spine
    } else {
      assertStatus(fcpxml.status, [400, 422], 'Empty FCPXML status');
      assertErrorDiagnostic(fcpxml, /empty|no\s*clip|clip|timeline/i, 'Empty timeline FCPXML');
    }

    const otio = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/render`, { format: 'otio' });
    assert.ok(otio.status !== 500, 'Empty timeline OTIO caused 500');
    if (otio.status === 200) {
      validateOtio((await fetchArtifactText(http, otio)).text, { allowEmpty: true });
    } else {
      assertStatus(otio.status, [400, 422], 'Empty OTIO status');
      assertErrorDiagnostic(otio, /empty|no\s*clip|clip|timeline/i, 'Empty timeline OTIO');
    }
  }),

  t('T2-D6', 'D', ['F19'], 'Source-file immutability, fractional non-keyframe cut (1.5s..3.2s) & EDL 8-char reel cap', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T2-D6 Immutability & EDL Reel' });
    const v1 = await generateLocalMedia(http, projectId, { kind: 'video', prompt: 'Fractional cut', durationSec: 4, resolution: '480p', generateAudio: true });

    const srcBefore = await http.getBuffer(`/api/assets/${encodeURIComponent(v1.assetId)}/content`);
    const hashBefore = sha256Hex(srcBefore.buffer);

    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'add_clip',
      trackKind: 'video',
      assetId: v1.assetId,
      startSec: 0,
      sourceInSec: 1.5,
      sourceOutSec: 3.2,
      durationSec: 1.7,
      label: 'extremely_long_scene_01_shot_1A_take_03.mp4',
    });

    const mp4Res = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/render`, { format: 'mp4' }, { timeoutMs: 60_000 });
    assertStatus(mp4Res.status, [200, 201, 202], 'Fractional render MP4');
    const mp4Art = await fetchArtifactBuffer(http, mp4Res, { timeoutMs: 60_000 });
    await withTempDir('seedance-t2d6-', async (dir) => {
      const p = path.join(dir, 'cut.mp4');
      await fsp.writeFile(p, mp4Art.buffer);
      validateMp4(p, { minDurationSec: 1.35, maxDurationSec: 2.05, requireAudio: false });
    });

    const srcAfter = await http.getBuffer(`/api/assets/${encodeURIComponent(v1.assetId)}/content`);
    assert.equal(sha256Hex(srcAfter.buffer), hashBefore, 'Source video asset was mutated during render!');

    const edlRes = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/render`, { format: 'edl' });
    assertStatus(edlRes.status, [200, 201, 202], 'Export EDL');
    const { text: edlText } = await fetchArtifactText(http, edlRes);
    validateEdl(edlText); // Strictly validates <=8-char reel IDs
    assert.match(edlText, /extremely_long_scene_01_shot_1A_take_03/, '* FROM CLIP NAME: must preserve full original clip label');
  }),

  // ==========================================================================
  // AREA E: DAW Interchange, Connectors & Web Audio/WebMIDI Boundary Cases (5 tests)
  // ==========================================================================
  t('T2-E1', 'E', ['F20'], 'Video-only timeline exports valid .dawproject & stems-zip with silence-padded WAVs', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T2-E1 Silent DAW Export' });
    const v1 = await generateLocalMedia(http, projectId, { kind: 'video', prompt: 'Silent video', durationSec: 3, resolution: '480p', generateAudio: false });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'add_clip', trackKind: 'video', assetId: v1.assetId, startSec: 0, durationSec: 3,
    });

    const dpRes = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/export`, { format: 'dawproject' });
    assertStatus(dpRes.status, [200, 201, 202], 'Export video-only dawproject');
    validateDawProject((await fetchArtifactBuffer(http, dpRes)).buffer);

    const stemsRes = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/export`, { format: 'stems-zip' });
    assertStatus(stemsRes.status, [200, 201, 202], 'Export video-only stems-zip');
    validateStemsZip((await fetchArtifactBuffer(http, stemsRes)).buffer);
  }),

  t('T2-E2', 'E', ['F20'], 'Unsupported DAW export format (400/422) & nonexistent project (404)', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T2-E2 Invalid DAW Format' });
    const badFmt = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/export`, {
      format: 'protools_ptx_invalid',
    });
    assertStatus(badFmt.status, [400, 422], 'Unsupported DAW export format');

    const badProj = await http.postJson('/api/projects/nonexistent-project-id-e2e/daw/export', {
      format: 'dawproject',
    });
    assertStatus(badProj.status, 404, 'DAW export on nonexistent project');
  }),

  t('T2-E3', 'E', ['F20'], 'Unreachable Companion HTTP/WS bridge returns bounded error within 5s without hanging server', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T2-E3 Unreachable Bridge' });
    const reg = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/connectors`, {
      name: 'Dead Bridge',
      dawPreset: 'reaper',
      transport: 'http-ws-bridge',
      endpoint: 'http://127.0.0.1:1',
      host: '127.0.0.1',
      sendPort: 1,
    });
    assertStatus(reg.status, [200, 201], 'Register dead bridge');
    const connectorId = reg.data?.id ?? reg.data?.connector?.id;

    const t0 = Date.now();
    const sync = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/daw/sync`,
      { connectorId, command: 'play' },
      { timeoutMs: 8000 }
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 5500, `Unreachable bridge took ${elapsed}ms (must fail within 5s)`);
    const reportedFailure =
      sync.status >= 400 ||
      sync.data?.ok === false ||
      sync.data?.connected === false ||
      Boolean(sync.data?.error);
    assert.ok(
      reportedFailure,
      `Unreachable bridge must report connection failure, got HTTP ${sync.status}: ${sync.text()}`
    );
    assert.match(
      sync.text(),
      /connect|unreachable|refused|timeout|econnrefused|fail|error/i,
      `Unreachable bridge response missing failure diagnostic: ${sync.text()}`
    );
    assertStatus((await http.getJson('/api/health')).status, 200, 'Server healthy after unreachable bridge');
  }),

  t('T2-E4', 'E', ['F20', 'F27'], 'Extreme mix bus gain/pan (+999dB, pan -5) & corrupt non-WAV mixdown rejection', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T2-E4 Mix Bounds & Corrupt WAV' });
    const mixRes = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/mix`, {
      bus: 'dialogue',
      volumeDb: 999,
      pan: -5,
    });
    assert.ok(mixRes.status !== 500, 'Extreme mix values caused 500');
    if (mixRes.status === 200) {
      const bus = mixRes.data?.bus ?? mixRes.data?.buses?.dialogue ?? mixRes.data;
      assert.equal(typeof bus?.volumeDb, 'number', `Expected numeric clamped bus.volumeDb, got ${JSON.stringify(bus)}`);
      assert.equal(typeof bus?.pan, 'number', `Expected numeric clamped bus.pan, got ${JSON.stringify(bus)}`);
      assert.ok(bus.volumeDb <= 12, `volumeDb must clamp <= 12, got ${bus.volumeDb}`);
      assert.ok(bus.pan >= -1 && bus.pan <= 1, `pan must clamp in [-1, 1], got ${bus.pan}`);
    } else {
      assertStatus(mixRes.status, [400, 422], 'Extreme mix values status');
      assertErrorDiagnostic(mixRes, /volume|gain|pan|range|clamp|bound|invalid/i, 'Extreme mix values');
    }

    const badWav = Buffer.from('NOT_A_VALID_WAV_FILE', 'ascii');
    const fd = new FormData();
    fd.append('file', new Blob([badWav], { type: 'audio/wav' }), 'corrupt.wav');
    let impRes = await http.postMultipart(`/api/projects/${encodeURIComponent(projectId)}/daw/import-mixdown`, fd);
    if (impRes.status === 415) {
      // 415 is an expected clean rejection
    } else if (impRes.status === 200 || impRes.status === 201) {
      assert.fail('Corrupt non-WAV upload MUST NOT succeed');
    }
    assertStatus(impRes.status, [400, 415, 422], 'Corrupt WAV mixdown upload must be rejected');
    assertErrorDiagnostic(impRes, /wav|audio|format|invalid|corrupt|header|riff|media|unsupported/i, 'Corrupt WAV mixdown');
  }),

  t('T2-E5', 'E', ['F27'], 'WebMIDI unavailable (deleted navigator.requestMIDIAccess) shows graceful notice with 0 errors', async ({ baseUrl, getBrowser }) => {
    const browser = await getBrowser();
    await browser.openDesktop({
      initScript: 'delete Navigator.prototype.requestMIDIAccess; try { delete navigator.requestMIDIAccess; } catch {}',
    });
    try {
      await browser.goto(`${baseUrl}/`);
      const clickedMixer = await browser.evaluate(() => {
        for (const el of document.querySelectorAll('button, a, [role="tab"]')) {
          if (/audio|daw|mixer/i.test(el.innerText || el.getAttribute('aria-label') || '')) {
            el.click();
            return true;
          }
        }
        return false;
      });
      assert.ok(clickedMixer, 'Could not locate Audio/DAW Mixer navigation tab');
      await browser.waitForFunction(
        "() => /mixer|dialogue|master/i.test(document.body.innerText)",
        undefined,
        { timeoutMs: 10_000 }
      );
      // Click WebMIDI button if present
      await browser.evaluate(() => {
        for (const el of document.querySelectorAll('button')) {
          if (/midi|webmidi|daw\s*connect/i.test(el.innerText || el.getAttribute('aria-label') || '')) {
            el.click();
            break;
          }
        }
      });
      const text = await browser.evaluate(() => document.body.innerText);
      assert.match(
        text,
        /not supported|unavailable|unsupported|safari|fallback|use osc|dawproject export/i,
        'UI must display explicit graceful WebMIDI unavailable/fallback guidance'
      );
      const diag = await browser.getDiagnostics();
      assert.equal(diag.pageErrors.length, 0, `WebMIDI unavailable caused pageError: ${diag.pageErrors.join('; ')}`);
      assert.equal(diag.consoleErrors.length, 0, `WebMIDI unavailable caused consoleError: ${diag.consoleErrors.join('; ')}`);
    } finally {
      await browser.closeContext();
    }
  }),

  // ==========================================================================
  // AREA F: Backend API, Concurrency, Persistence, Chat & MCP Boundary (5 tests)
  // ==========================================================================
  t('T2-F1', 'F', ['F22'], '5x Concurrent POST /mcp with mixed/omitted Accept headers (zero 406 or Already connected)', async ({ http, mcpHttp }) => {
    const { projectId } = await createProject(http, { title: 'T2-F1 Concurrent MCP' });
    const results = await mcpHttp.runConcurrentBatch([
      { method: 'tools/call', params: { name: 'list_workflows', arguments: {} }, withAcceptHeader: true },
      { method: 'tools/call', params: { name: 'list_media_providers', arguments: {} }, withAcceptHeader: true },
      { method: 'tools/call', params: { name: 'get_project_state', arguments: { projectId } }, withAcceptHeader: 'wildcard' },
      { method: 'tools/list', params: {}, withAcceptHeader: 'wildcard' },
      { method: 'tools/call', params: { name: 'list_workflows', arguments: {} }, withAcceptHeader: false },
    ]);

    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      assertStatus(r.status, 200, `Concurrent MCP call #${i + 1} (body: ${r.text.slice(0, 200)})`);
      assert.ok(!/already connected/i.test(r.text), `Concurrent call #${i + 1} hit "Already connected" bug`);
      assert.ok(r.message && r.message.id === r.id, `Concurrent call #${i + 1} JSON-RPC id mismatch`);
      assert.ok(!r.error, `Concurrent call #${i + 1} returned JSON-RPC error: ${JSON.stringify(r.error)}`);
    }
  }),

  t('T2-F2', 'F', ['F22'], 'Invalid JSON-RPC, unknown MCP tool & missing required args on both HTTP /mcp & stdio', async ({ baseUrl, mcpHttp, repoRoot }) => {
    const badJson = await mcpHttp.postRaw('{broken json', { withAcceptHeader: true });
    assert.ok([400, 200].includes(badJson.status), `Malformed JSON on /mcp returned HTTP ${badJson.status}`);
    if (badJson.status === 200) {
      assert.ok(badJson.messages[0]?.error, 'Malformed JSON on /mcp must return JSON-RPC error');
    }

    const unknownHttp = await mcpHttp.callTool('nonexistent_tool_xyz', {}, { withAcceptHeader: true });
    assert.ok(unknownHttp.error || unknownHttp.result?.isError, 'Unknown MCP tool over HTTP must return error or isError:true');

    const badArgsHttp = await mcpHttp.callTool('validate_seedance_shot', {}, { withAcceptHeader: true });
    assert.ok(badArgsHttp.error || badArgsHttp.result?.isError, 'Missing required args over HTTP must return error or isError:true');

    const stdio = new McpStdioClient({ baseUrl, repoRoot });
    try {
      await stdio.initialize();
      const unkStdio = await stdio.callTool('nonexistent_tool_xyz', {});
      assert.ok(unkStdio.error || unkStdio.result?.isError, 'Unknown MCP tool over stdio must return error or isError:true');
      // Verify stdio process stays alive and serves subsequent valid call cleanly
      const toolsAfter = await stdio.listTools();
      assert.equal(toolsAfter.length, 18, 'MCP stdio must remain alive after invalid tool call');
    } finally {
      await stdio.close();
    }
  }),

  t('T2-F3', 'F', ['F21'], 'SQLite persistence across full server stop/restart + delete isolation & 404 checks', async ({ repoRoot, verbose }) => {
    await withTempDir('seedance-t2f3-', async (dataDir) => {
      const srv1 = await spawnIsolatedServer({ dataDir, keepDataDirOnStop: true, repoRoot, verbose });
      let idA;
      let idB;
      try {
        const c1 = new HttpClient(srv1.baseUrl);
        idA = (await createProject(c1, { title: 'Persist Project A' })).projectId;
        idB = (await createProject(c1, { title: 'Delete Project B' })).projectId;
        await parseProjectScript(c1, idA, { format: 'fountain', content: FIX_FOUNTAIN_FULL });
      } finally {
        await srv1.stop({ removeDataDir: false });
      }

      const srv2 = await spawnIsolatedServer({ dataDir, keepDataDirOnStop: false, repoRoot, verbose });
      try {
        const c2 = new HttpClient(srv2.baseUrl);
        const getA = await c2.getJson(`/api/projects/${encodeURIComponent(idA)}`);
        assertStatus(getA.status, 200, 'Project A must survive server restart');
        assert.equal(extractProject(getA.data).title, 'Persist Project A');
        assert.ok(extractScenes(getA.data).length >= 2, 'Parsed scenes of Project A must survive restart');

        assertStatus((await c2.deleteJson(`/api/projects/${encodeURIComponent(idB)}`)).status, [200, 204], 'Delete B');
        assertStatus((await c2.getJson(`/api/projects/${encodeURIComponent(idB)}`)).status, 404, 'Deleted B returns 404');
        assertStatus((await c2.getJson('/api/projects/unknown-id-t2f3')).status, 404, 'Unknown project returns 404');
      } finally {
        await srv2.stop({ removeDataDir: true });
      }
    });
  }),

  t('T2-F4', 'F', ['F23'], 'Chat Composer empty message (400/422), unconfigured Claude key handling & <=8 tool-loop bound', async ({ http }) => {
    const { projectId } = await createProjectWithShots(http, { title: 'T2-F4 Chat Guardrails' });

    const empty = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/chat`, { message: '' });
    assertStatus(empty.status, [400, 422], 'Empty chat message must return 400/422');

    const claudeNoKey = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/chat`, {
      provider: 'claude',
      message: 'Compile shots',
    });
    assert.ok(claudeNoKey.status !== 500, `Unconfigured Claude provider caused 500: ${claudeNoKey.text()}`);

    const multi = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/chat`, {
      provider: 'deterministic',
      message: 'Parse screenplay, generate shots, compile all shots, validate continuity, update mix bus, and prepare DAW export.',
    });
    assertStatus(multi.status, 200, 'Complex deterministic chat request');
    const calls = extractToolCalls(multi.data);
    assert.ok(calls.length <= 8, `Chat tool loop exceeded 8-turn cap: ${calls.length}`);
  }),

  t('T2-F5', 'F', ['F21', 'F24'], 'Mobile webhook auth rejection (401/403) & /share-intake XSS sanitization', async ({ baseUrl, http, getBrowser }) => {
    const { projectId } = await createProject(http, { title: 'T2-F5 Auth & XSS' });

    const noAuth = await http.postJson('/api/mobile/bridge/webhook', { projectId, action: 'ping' });
    assertStatus(noAuth.status, [401, 403], 'Webhook without Bearer token must return 401/403');

    const badAuth = await http.postJson(
      '/api/mobile/bridge/webhook',
      { projectId, action: 'ping' },
      { headers: { Authorization: 'Bearer invalid-000000' } }
    );
    assertStatus(badAuth.status, [401, 403], 'Webhook with invalid Bearer token must return 401/403');

    const fd = new FormData();
    fd.append('title', '<script>alert(1)</script>XSS Test');
    fd.append('text', 'INT. LAB - DAY\n\n<script>alert("xss")</script>\nMARA\nSafe line.');
    const xssRes = await http.postMultipart('/share-intake', fd);
    assert.ok(xssRes.status !== 500, '/share-intake crashed on script tag');

    const browser = await getBrowser();
    await browser.openDesktop();
    try {
      const targetUrl = xssRes.headers.get('location')
        ? new URL(xssRes.headers.get('location'), baseUrl).toString()
        : `${baseUrl}/`;
      await browser.goto(targetUrl);
      const diag = await browser.getDiagnostics();
      assert.equal(diag.dialogs.length, 0, `XSS alert() dialog fired: ${JSON.stringify(diag.dialogs)}`);
      assert.equal(diag.pageErrors.length, 0, `XSS check pageErrors: ${diag.pageErrors.join('; ')}`);
    } finally {
      await browser.closeContext();
    }
  }),

  // ==========================================================================
  // AREA G: Workflow DAG Validation & Security Sandbox Edge Cases (5 tests)
  // ==========================================================================
  t('T2-G1', 'G', ['F14'], 'E19: Cyclic workflow DAGs (2-node, 3-node, self-loop) rejected via REST & MCP', async ({ http, mcpHttp }) => {
    const cyclicPayloads = [
      ['2-node A<->B', {
        apiVersion: 'seedance-studio/v1', kind: 'WorkflowPlugin',
        metadata: { id: 'com.qa.cycle-2', name: 'Cycle 2', version: '1.0.0' },
        steps: [
          { id: 'a', type: 'builtin_tool', tool: 'list_workflows', dependsOn: ['b'] },
          { id: 'b', type: 'builtin_tool', tool: 'list_workflows', dependsOn: ['a'] },
        ],
      }],
      ['3-node A->B->C->A', {
        apiVersion: 'seedance-studio/v1', kind: 'WorkflowPlugin',
        metadata: { id: 'com.qa.cycle-3', name: 'Cycle 3', version: '1.0.0' },
        steps: [
          { id: 'a', type: 'builtin_tool', tool: 'list_workflows', dependsOn: ['c'] },
          { id: 'b', type: 'builtin_tool', tool: 'list_workflows', dependsOn: ['a'] },
          { id: 'c', type: 'builtin_tool', tool: 'list_workflows', dependsOn: ['b'] },
        ],
      }],
      ['self-loop A->A', {
        apiVersion: 'seedance-studio/v1', kind: 'WorkflowPlugin',
        metadata: { id: 'com.qa.cycle-self', name: 'Self Cycle', version: '1.0.0' },
        steps: [{ id: 'a', type: 'builtin_tool', tool: 'list_workflows', dependsOn: ['a'] }],
      }],
    ];

    for (const [label, wf] of cyclicPayloads) {
      const r = await http.postJson('/api/workflows', wf);
      assertStatus(r.status, [400, 422], `E19 cyclic DAG ${label} must be rejected`);
      assert.match(r.text(), /cycle|circular|dag/i, `E19 ${label} error should cite cycle: ${r.text()}`);
    }

    const mcpCyclic = await mcpHttp.callTool('register_workflow', {
      workflowYaml: loadFixture('custom-workflow-cyclic.sdworkflow.yaml'),
    }, { withAcceptHeader: true });
    assert.ok(extractMcpToolPayload(mcpCyclic).isError, 'MCP register_workflow must reject cyclic YAML');

    const ids = extractWorkflows((await http.getJson('/api/workflows')).data).map((w) => w.id ?? w.metadata?.id);
    for (const badId of ['com.qa.cycle-2', 'com.qa.cycle-3', 'com.qa.cycle-self', 'com.e2e.invalid-cyclic-dag']) {
      assert.ok(!ids.includes(badId), `Rejected cyclic workflow ${badId} appeared in GET /api/workflows`);
    }
  }),

  t('T2-G2', 'G', ['F14'], 'E19: Unknown builtin tool & dangling dependsOn reference rejected (400/422)', async ({ http }) => {
    const badTool = await http.postJson('/api/workflows', {
      apiVersion: 'seedance-studio/v1', kind: 'WorkflowPlugin',
      metadata: { id: 'com.qa.bad-tool', name: 'Bad Tool', version: '1.0.0' },
      steps: [{ id: 's1', type: 'builtin_tool', tool: 'rm_rf_system_tool' }],
    });
    assertStatus(badTool.status, [400, 422], 'Unknown builtin tool must be rejected');
    assertErrorDiagnostic(badTool, /tool|unknown|unregistered|builtin/i, 'Unknown builtin tool');

    const badDep = await http.postJson('/api/workflows', {
      apiVersion: 'seedance-studio/v1', kind: 'WorkflowPlugin',
      metadata: { id: 'com.qa.bad-dep', name: 'Bad Dep', version: '1.0.0' },
      steps: [{ id: 's1', type: 'builtin_tool', tool: 'list_workflows', dependsOn: ['step_does_not_exist'] }],
    });
    assertStatus(badDep.status, [400, 422], 'Dangling dependsOn must be rejected');
    assertErrorDiagnostic(badDep, /depend|step|missing|dangling|unknown/i, 'Dangling dependsOn');

    const listRes = await http.getJson('/api/workflows');
    assertStatus(listRes.status, 200, 'GET /api/workflows after T2-G2 rejections');
    const ids = extractWorkflows(listRes.data).map((w) => w.id ?? w.metadata?.id);
    assert.ok(!ids.includes('com.qa.bad-tool'), 'Rejected com.qa.bad-tool appeared in GET /api/workflows');
    assert.ok(!ids.includes('com.qa.bad-dep'), 'Rejected com.qa.bad-dep appeared in GET /api/workflows');
  }),

  t('T2-G3', 'G', ['F14'], 'E19: Path traversal hook & undeclared hook permission fail closed (400/403/422)', async ({ http }) => {
    const traversal = await http.postJson('/api/workflows', {
      apiVersion: 'seedance-studio/v1', kind: 'WorkflowPlugin',
      metadata: { id: 'com.qa.hook-traversal', name: 'Traversal', version: '1.0.0' },
      permissions: ['hooks:prompt_transform'],
      hooks: { afterPromptCompile: '../../etc/passwd' },
      steps: [{ id: 's1', type: 'builtin_tool', tool: 'list_workflows' }],
    });
    assertStatus(traversal.status, [400, 403, 422], 'Hook path traversal must fail closed');
    assertErrorDiagnostic(traversal, /path|travers|hook|sandbox|escape|invalid|forbidden/i, 'Hook path traversal');

    const noPerm = await http.postJson('/api/workflows', {
      apiVersion: 'seedance-studio/v1', kind: 'WorkflowPlugin',
      metadata: { id: 'com.qa.hook-noperm', name: 'No Perm', version: '1.0.0' },
      permissions: ['project:read'],
      hooks: { afterPromptCompile: './transform.js' },
      steps: [{ id: 's1', type: 'builtin_tool', tool: 'list_workflows' }],
    });
    assertStatus(noPerm.status, [400, 403, 422], 'Unauthorized hook without permission must fail closed');
    assertErrorDiagnostic(noPerm, /permission|hook|unauthoriz|forbidden|scope|denied/i, 'Unauthorized hook permission');

    const listRes = await http.getJson('/api/workflows');
    assertStatus(listRes.status, 200, 'GET /api/workflows after T2-G3 rejections');
    const ids = extractWorkflows(listRes.data).map((w) => w.id ?? w.metadata?.id);
    assert.ok(!ids.includes('com.qa.hook-traversal'), 'Rejected com.qa.hook-traversal appeared in GET /api/workflows');
    assert.ok(!ids.includes('com.qa.hook-noperm'), 'Rejected com.qa.hook-noperm appeared in GET /api/workflows');
  }),

  t('T2-G4', 'G', ['F14'], 'Workflow missing required input (400/422), unknown ID (404) & onError skip vs fail', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T2-G4 Runtime Errors' });
    await http.postJson('/api/workflows', FIX_WORKFLOW_CUSTOM);

    const missingInput = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/workflows/com.qa.commercial-30s/run`,
      { inputs: { projectId } } // missing required productImageUrl
    );
    assertStatus(missingInput.status, [400, 422], 'Missing required workflow input');

    const unknownWf = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/workflows/does-not-exist-wf/run`,
      { inputs: { projectId } }
    );
    assertStatus(unknownWf.status, 404, 'Unknown workflow ID must return 404');

    const skipWf = {
      apiVersion: 'seedance-studio/v1', kind: 'WorkflowPlugin',
      metadata: { id: 'com.qa.onerror-skip', name: 'OnError Skip', version: '1.0.0' },
      permissions: ['project:read'],
      steps: [
        { id: 'ok_step', type: 'builtin_tool', tool: 'list_workflows' },
        { id: 'fail_skippable', type: 'builtin_tool', tool: 'validate_seedance_shot', onError: 'skip', with: { projectId: 'nonexistent-shot-project', shotId: 'missing' } },
        { id: 'after_skip', type: 'builtin_tool', tool: 'list_media_providers', dependsOn: ['ok_step'] },
      ],
    };
    assertStatus((await http.postJson('/api/workflows', skipWf)).status, [200, 201], 'Register onError:skip workflow');
    const skipRun = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/workflows/com.qa.onerror-skip/run`, {
      inputs: { projectId },
    });
    assertStatus(skipRun.status, [200, 201, 202], 'Run onError:skip workflow');
    assert.match(String((skipRun.data?.trace ?? skipRun.data)?.status ?? ''), /completed|partial/i);
  }),

  t('T2-G5', 'G', ['F14'], 'Malformed workflow schema (bad apiVersion, empty steps, invalid YAML) rejected 400/422', async ({ http }) => {
    const badVer = await http.postJson('/api/workflows', {
      apiVersion: 'unknown/v99', kind: 'WorkflowPlugin',
      metadata: { id: 'com.qa.bad-ver', name: 'Bad Ver', version: '1.0.0' },
      steps: [{ id: 's1', type: 'builtin_tool', tool: 'list_workflows' }],
    });
    assertStatus(badVer.status, [400, 422], 'Invalid apiVersion');
    assertErrorDiagnostic(badVer, /apiversion|version|schema|invalid|unsupported/i, 'Invalid apiVersion');

    const emptySteps = await http.postJson('/api/workflows', {
      apiVersion: 'seedance-studio/v1', kind: 'WorkflowPlugin',
      metadata: { id: 'com.qa.empty-steps', name: 'Empty', version: '1.0.0' },
      steps: [],
    });
    assertStatus(emptySteps.status, [400, 422], 'Empty steps[]');
    assertErrorDiagnostic(emptySteps, /step|empty|required|at least|invalid/i, 'Empty steps[]');

    const badYaml = await http.postRaw('/api/workflows', 'apiVersion: seedance-studio/v1\nsteps: [unclosed', 'application/yaml');
    assertStatus(badYaml.status, [400, 415, 422], 'Malformed YAML');
    assertErrorDiagnostic(badYaml, /yaml|parse|syntax|invalid|malformed|unsupported/i, 'Malformed YAML');

    const listRes = await http.getJson('/api/workflows');
    assertStatus(listRes.status, 200, 'GET /api/workflows after T2-G5 rejections');
    const ids = extractWorkflows(listRes.data).map((w) => w.id ?? w.metadata?.id);
    assert.ok(!ids.includes('com.qa.bad-ver'), 'Rejected com.qa.bad-ver appeared in GET /api/workflows');
    assert.ok(!ids.includes('com.qa.empty-steps'), 'Rejected com.qa.empty-steps appeared in GET /api/workflows');
  }),

  // ==========================================================================
  // AREA H: 5-Platform Plugin Pack Compliance & Responsive UI Edge Cases (5 tests)
  // ==========================================================================
  t('T2-H1', 'H', ['F24'], 'ChatGPT pack compliance: <=30 OpenAPI 3.1 ops, unique operationId & zero clientSecret', async ({ http, repoRoot }) => {
    const live = (await http.getJson('/api/openapi.json')).data;
    validateOpenApi31(live);

    const cgDir = resolvePluginDir('chatgpt', repoRoot);
    const diskOaiPath = path.join(cgDir, 'openapi.json');
    if (fs.existsSync(diskOaiPath)) {
      validateOpenApi31(JSON.parse(fs.readFileSync(diskOaiPath, 'utf8')));
    }
    const mcpPath = path.join(cgDir, 'mcp.json');
    assert.ok(fs.existsSync(mcpPath), `Missing ${mcpPath}`);
    const mcpDoc = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
    validateChatGptMcp(mcpDoc);
    assert.match(JSON.stringify(mcpDoc), /\/mcp/i, 'ChatGPT mcp.json should reference /mcp endpoint');
  }),

  t('T2-H2', 'H', ['F24'], 'Gemini pack compliance: settings[].envVar coverage & cleaned OpenAPI-subset tool schemas', async ({ repoRoot }) => {
    const gemDir = resolvePluginDir('gemini', repoRoot);
    const extPath = path.join(gemDir, 'gemini-extension.json');
    const toolsPath = path.join(gemDir, 'gemini-tools.json');
    assert.ok(fs.existsSync(extPath), `Missing ${extPath}`);
    assert.ok(fs.existsSync(toolsPath), `Missing ${toolsPath}`);

    validateGeminiExtension(JSON.parse(fs.readFileSync(extPath, 'utf8')));
    validateGeminiTools(JSON.parse(fs.readFileSync(toolsPath, 'utf8')));
  }),

  t('T2-H3', 'H', ['F24'], 'Claude/Antigravity/Kimi disk integrity, SKILL.md YAML frontmatter & unknown platform 404', async ({ http, repoRoot }) => {
    const skillPath = path.join(repoRoot, '.agents', 'skills', 'seedance-director', 'SKILL.md');
    assert.ok(fs.existsSync(skillPath), `Missing ${skillPath}`);
    validateSkillMd(fs.readFileSync(skillPath, 'utf8'));

    const mcpCfgPath = path.join(repoRoot, '.agents', 'mcp_config.json');
    assert.ok(fs.existsSync(mcpCfgPath), `Missing ${mcpCfgPath}`);
    const mcpCfg = JSON.parse(fs.readFileSync(mcpCfgPath, 'utf8'));
    assert.ok(mcpCfg.mcpServers && Object.keys(mcpCfg.mcpServers).length >= 1, '.agents/mcp_config.json missing mcpServers');

    // Verify plugin.json relative file references exist on disk
    for (const [plat, relManifest] of [
      ['claude', '.claude-plugin/plugin.json'],
      ['antigravity', '.antigravity-plugin/plugin.json'],
    ]) {
      const dir = resolvePluginDir(plat, repoRoot);
      const manifestPath = path.join(dir, relManifest);
      assert.ok(fs.existsSync(manifestPath), `Missing ${manifestPath}`);
      const doc = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      assert.ok(doc.name && doc.version && doc.description, `${manifestPath} missing name/version/description`);
      for (const field of ['skills', 'agents', 'rules', 'hooks']) {
        const val = doc[field];
        const rels = typeof val === 'string' ? [val] : Array.isArray(val) ? val.filter((x) => typeof x === 'string') : [];
        for (const r of rels) {
          if (r.startsWith('.') || r.includes('/')) {
            assert.ok(fs.existsSync(path.resolve(dir, r)), `${manifestPath} references missing path "${r}"`);
          }
        }
      }
    }

    const badPlat = await http.getJson('/api/plugins/invalid-platform-e2e');
    assertStatus(badPlat.status, 404, 'GET /api/plugins/invalid-platform must return 404');
  }),

  t('T2-H4', 'H', ['F26'], 'Mobile Phone (390x844) zero horizontal overflow & >=44x44px bottom-nav touch targets across all tabs', async ({ baseUrl, getBrowser }) => {
    const browser = await getBrowser();
    await browser.openMobile();
    try {
      await browser.goto(`${baseUrl}/`);
      await browser.waitForSelector('nav', { timeoutMs: 12_000 });

      const initial = await browser.checkLayout();
      assert.equal(initial.hasHorizontalOverflow, false, `Mobile overflow: ${initial.scrollWidth} > ${initial.innerWidth}`);
      assert.ok(initial.navTargets.length >= 4, `Expected >= 4 mobile bottom-nav targets, found ${initial.navTargets.length}`);
      for (const btn of initial.navTargets) {
        assert.ok(
          btn.width >= 44 && btn.height >= 44,
          `Mobile nav button "${btn.text}" touch target too small: ${btn.width}x${btn.height}px (min 44x44)`
        );
      }

      // Check every mobile tab
      for (let i = 0; i < initial.navTargets.length; i++) {
        const clicked = await browser.evaluate((idx) => {
          const isVisible = (el) => {
            const s = window.getComputedStyle(el);
            if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity) === 0) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          let nav = null;
          for (const sel of ['nav[aria-label*="mobile" i]', 'nav[data-mobile]', 'nav', '[role="tablist"]']) {
            const vis = [...document.querySelectorAll(sel)].filter(isVisible);
            if (vis.length > 0) {
              if (window.innerWidth < 768 && vis.length > 1) {
                vis.sort((a, b) => b.getBoundingClientRect().y - a.getBoundingClientRect().y);
              }
              nav = vis[0];
              break;
            }
          }
          const btns = [...(nav?.querySelectorAll('button, a, [role="tab"], [role="button"]') ?? [])].filter(isVisible);
          const target = btns[idx];
          if (!target) return false;
          target.click();
          return true;
        }, i);
        assert.ok(clicked, `Mobile nav tab #${i} ("${initial.navTargets[i]?.text || ''}") could not be located/clicked`);
        const lay = await browser.checkLayout();
        assert.equal(lay.hasHorizontalOverflow, false, `Mobile overflow on tab #${i}: ${lay.scrollWidth} > ${lay.innerWidth}`);
      }

      const diag = await browser.getDiagnostics();
      assert.equal(diag.pageErrors.length, 0, `Mobile pageErrors: ${diag.pageErrors.join('; ')}`);
      assert.equal(diag.consoleErrors.length, 0, `Mobile consoleErrors: ${diag.consoleErrors.join('; ')}`);
    } finally {
      await browser.closeContext();
    }
  }),

  t('T2-H5', 'H', ['F26'], 'Malformed deep-link /?import= & empty Screenplay UI resilience (zero crash/white screen)', async ({ baseUrl, getBrowser }) => {
    const browser = await getBrowser();
    await browser.openMobile();
    try {
      await browser.goto(`${baseUrl}/?import=!!!NOT_VALID_BASE64_OR_JSON!!!`);
      await browser.waitForSelector('main', { timeoutMs: 12_000 });
      const lay = await browser.checkLayout();
      const text = await browser.evaluate(() => document.body.innerText.trim());
      assert.ok(text.length > 20, 'Malformed /?import= rendered blank/white screen');

      let hasTextarea = await browser.evaluate(() => Boolean(document.querySelector('textarea')));
      assert.ok(
        lay.landmarks.nav >= 1 || hasTextarea,
        'Studio app shell failed to render on malformed /?import= (missing <nav> landmark and <textarea>)'
      );
      if (!hasTextarea) {
        await browser.evaluate(() => {
          for (const el of document.querySelectorAll('button, a, [role="tab"]')) {
            if (/script|screenplay/i.test(el.innerText || el.getAttribute('aria-label') || '')) {
              el.click();
              break;
            }
          }
        });
        await browser.waitForSelector('textarea', { timeoutMs: 8_000 });
        hasTextarea = await browser.evaluate(() => Boolean(document.querySelector('textarea')));
      }
      assert.ok(hasTextarea, 'Screenplay <textarea> must be present in Studio UI');

      // Trigger parse on empty screenplay textarea
      await browser.fill('textarea', '');
      const clickedParse = await browser.evaluate(() => {
        for (const btn of document.querySelectorAll('button')) {
          if (/parse|breakdown/i.test(btn.innerText || btn.getAttribute('aria-label') || '')) {
            btn.click();
            return true;
          }
        }
        return false;
      });
      assert.ok(clickedParse, 'Could not find Parse/Breakdown button in Screenplay view');

      const diag = await browser.getDiagnostics();
      assert.equal(diag.pageErrors.length, 0, `Malformed deep-link/empty parse caused pageError: ${diag.pageErrors.join('; ')}`);
      assert.equal(diag.consoleErrors.length, 0, `Malformed deep-link/empty parse caused consoleError: ${diag.consoleErrors.join('; ')}`);
    } finally {
      await browser.closeContext();
    }
  }),
];
