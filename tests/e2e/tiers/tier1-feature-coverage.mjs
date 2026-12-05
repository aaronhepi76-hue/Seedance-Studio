import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  assertStatus,
  extractApiPayload,
  extractAssetId,
  extractChatReply,
  extractCompiledPrompt,
  extractId,
  extractLintIssues,
  extractProject,
  extractProviders,
  extractScenes,
  extractShotId,
  extractShots,
  extractSpottingSheet,
  extractTimeline,
  extractToolCalls,
  extractVisualBible,
  extractWorkflows,
  fetchArtifactBuffer,
  fetchArtifactText,
  sha256Hex,
} from '../lib/extractors.mjs';
import {
  FIX_FOUNTAIN_FULL,
  FIX_MARKDOWN_SCRIPT,
  FIX_WORKFLOW_CUSTOM,
  loadFixture,
  makeSyntheticPng,
  makeSyntheticWav,
} from '../lib/fixtures.mjs';
import { extractMcpToolPayload, McpStdioClient } from '../lib/mcp-client.mjs';
import {
  assertExactSet,
  createProject,
  createProjectWithShots,
  extractManifestToolNames,
  generateLocalMedia,
  generateProjectShots,
  parseProjectScript,
  resolvePluginDir,
  submitChatAndAwaitReply,
  withTempDir,
} from '../lib/test-helpers.mjs';
import {
  BUILTIN_10_WORKFLOW_IDS,
  CANONICAL_18_TOOL_NAMES,
  CANONICAL_18_TOOLS,
  createOscLoopbackListener,
  validateDawProject,
  validateEdl,
  validateFcpxml,
  validateMidi,
  validateMp4,
  validateOpenApi31,
  validateOtio,
  validatePng,
  validatePwaManifest,
  validateRpp,
  validateSmpte24fps,
  validateSrt,
  validateStemsZip,
  validateWav,
} from '../lib/validators.mjs';

function t(id, area, features, name, run) {
  return { tier: 1, id, area, features, name, run };
}

/**
 * Helper to find and click a visible nav/tab/button matching any of the provided regex patterns in Playwright.
 */
async function clickMatchingControl(browser, patterns, { tap = false, label = 'control' } = {}) {
  const regexSources = patterns.map((r) => (r instanceof RegExp ? r.source : String(r)));
  const found = await browser.evaluate((sources) => {
    const regexes = sources.map((s) => new RegExp(s, 'i'));
    const candidates = [...document.querySelectorAll('button, a, [role="tab"], [role="button"]')];
    for (const el of candidates) {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const text = `${el.innerText || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''}`.trim();
      if (regexes.some((rx) => rx.test(text))) {
        el.setAttribute('data-e2e-target', 'active-click');
        return { matchedText: text.slice(0, 80) };
      }
    }
    return null;
  }, regexSources);
  assert.ok(found, `Could not find visible UI ${label} matching any of: ${regexSources.join(', ')}`);
  if (tap) {
    await browser.tap('[data-e2e-target="active-click"]');
  } else {
    await browser.click('[data-e2e-target="active-click"]');
  }
  await browser.evaluate(() => {
    for (const el of document.querySelectorAll('[data-e2e-target="active-click"]')) {
      el.removeAttribute('data-e2e-target');
    }
  });
  return found.matchedText;
}

export const TIER1_TESTS = [
  // ==========================================================================
  // AREA A: Screenplay Parsing, Visual Bible & 180° Continuity (5 tests)
  // ==========================================================================
  t('T1-A1', 'A', ['F10'], 'Parse full Fountain screenplay with title page, elements & boneyard strip', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T1-A1 Fountain Full' });
    const parseRes = await parseProjectScript(http, projectId, {
      format: 'fountain',
      content: FIX_FOUNTAIN_FULL,
    });
    const scenes = extractScenes(parseRes.data);
    assert.ok(scenes.length >= 2, `Expected >= 2 active scenes, got ${scenes.length}`);

    const rawStr = JSON.stringify(parseRes.data);
    assert.match(rawStr, /Neon Rain/i, 'Title page metadata must extract "Neon Rain"');
    assert.match(rawStr, /RAIN-SLICK ALLEY/i, 'Scene 1 slugline missing');
    assert.match(rawStr, /1A/, 'Scene 1 number "1A" missing');
    assert.match(rawStr, /MARA/i, 'Character MARA missing');
    assert.match(rawStr, /THEO/i, 'Character THEO missing');
    assert.match(rawStr, /Rain keeps falling down/i, 'Lyrics element (~) missing');
    assert.match(rawStr, /CHAPTER ONE/i, 'Centered text (> ... <) missing');
    assert.match(rawStr, /CUT TO/i, 'Transition CUT TO: missing');
    assert.match(rawStr, /slow 85mm push-in/i, '[[Director note]] missing');
    assert.ok(!rawStr.includes('DELETED WAREHOUSE'), 'Boneyard deleted scene leaked into active AST');
    assert.ok(!rawStr.includes('Never should appear'), 'Boneyard dialogue leaked into active AST');
  }),

  t('T1-A2', 'A', ['F10'], 'Parse Final Draft .fdx XML with SceneProperties, DualDialogue, ScriptNote & TagData', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T1-A2 FDX Full' });
    const fdx = loadFixture('production-sample.fdx');
    const parseRes = await parseProjectScript(http, projectId, { format: 'fdx', content: fdx });
    const scenes = extractScenes(parseRes.data);
    assert.ok(scenes.length >= 2, `Expected >= 2 active FDX scenes, got ${scenes.length}`);

    const scene1 = scenes[0];
    const eighths = scene1.pageEighths ?? scene1.lengthEighths ?? scene1.eighths;
    assert.equal(Number(eighths), 4, `Expected Scene 1 pageEighths === 4 from Length="4/8", got ${eighths}`);

    const rawStr = JSON.stringify(parseRes.data);
    assert.match(rawStr, /HELIPAD ROOFTOP/i, 'FDX Scene 1 heading missing');
    assert.match(rawStr, /ELENA/i, 'FDX Cast ELENA missing');
    assert.match(rawStr, /MARCUS/i, 'FDX Cast MARCUS missing');
    assert.match(rawStr, /Keep dialogue dry/i, 'FDX <ScriptNote> missing');
    assert.match(rawStr, /SILVER BRIEFCASE/i, 'FDX <TagData> prop missing');

    const fidelity =
      parseRes.data?.fidelityReport ??
      parseRes.data?.conversionFidelityReport ??
      parseRes.data?.report ??
      parseRes.data?.ast?.fidelityReport;
    assert.ok(fidelity && typeof fidelity === 'object', 'FDX parse must return a non-empty Conversion Fidelity Report');
  }),

  t('T1-A3', 'A', ['F10'], 'Parse Markdown and Plain-Text screenplays without dropping lines', async ({ http }) => {
    const { projectId: p1 } = await createProject(http, { title: 'T1-A3 Markdown' });
    const mdRes = await parseProjectScript(http, p1, { format: 'markdown', content: FIX_MARKDOWN_SCRIPT });
    const mdStr = JSON.stringify(mdRes.data);
    assert.match(mdStr, /ROOFTOP/i, 'Markdown slugline EXT. ROOFTOP - DUSK missing');
    assert.match(mdStr, /KAI/i, 'Markdown speaker KAI missing');
    assert.match(mdStr, /ZARA/i, 'Markdown speaker ZARA missing');
    assert.match(mdStr, /ten seconds/i, 'Markdown dialogue dropped');

    const { projectId: p2 } = await createProject(http, { title: 'T1-A3 Plaintext' });
    const txtRes = await parseProjectScript(http, p2, {
      format: 'plaintext',
      content: 'INT. LAB - DAY\n\nDR. LIN\nStart the sequence.\n',
    });
    const txtStr = JSON.stringify(txtRes.data);
    assert.match(txtStr, /LAB/i, 'Plain-text slugline INT. LAB - DAY missing');
    assert.match(txtStr, /DR\.\s*LIN/i, 'Plain-text character DR. LIN missing');
    assert.match(txtStr, /Start the sequence/i, 'Plain-text dialogue dropped');
  }),

  t('T1-A4', 'A', ['F11'], 'Auto-extract Visual Bible (Cast, Locations, Props, Sound) & page-eighths persistence', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T1-A4 Visual Bible' });
    await parseProjectScript(http, projectId, { format: 'fountain', content: FIX_FOUNTAIN_FULL });

    const getRes = await http.getJson(`/api/projects/${encodeURIComponent(projectId)}`);
    assertStatus(getRes.status, 200, 'GET /api/projects/:id');
    const vb = extractVisualBible(getRes.data);
    const vbStr = JSON.stringify(vb);
    assert.ok(Array.isArray(vb.characters) && vb.characters.length >= 2, 'VisualBible must populate >= 2 characters');
    assert.match(vbStr, /MARA/i, 'VisualBible missing MARA');
    assert.match(vbStr, /THEO/i, 'VisualBible missing THEO');
    assert.ok(Array.isArray(vb.locations) && vb.locations.length >= 2, 'VisualBible must populate >= 2 locations');
    assert.match(vbStr, /RAIN-SLICK ALLEY|ALLEY/i, 'VisualBible missing alley location');

    const scenes = extractScenes(getRes.data);
    assert.ok(scenes.length >= 2, 'Persisted project must retain scenes');
    const dur = Number(scenes[0].estimatedDurationSec ?? scenes[0].durationSec ?? 0);
    const eighths = Number(scenes[0].pageEighths ?? 0);
    assert.ok(eighths > 0, `Scene 1 pageEighths must be > 0, got ${eighths}`);
    assert.ok(dur > 0, `Scene 1 estimatedDurationSec must be > 0, got ${dur}`);
  }),

  t('T1-A5', 'A', ['F12'], 'Generate Master-first shot breakdown with 180° continuity floorplan & camera specs', async ({ http }) => {
    const { projectId, shots } = await createProjectWithShots(http, {
      title: 'T1-A5 Continuity Breakdown',
      targetModelProfile: 'seedance-2.5',
      pacing: 'cinematic',
    });
    assert.ok(shots.length >= 3, `Expected >= 3 shots, got ${shots.length}`);

    const projRes = await http.getJson(`/api/projects/${encodeURIComponent(projectId)}`);
    assertStatus(projRes.status, 200, 'GET project after shot generation');
    const scenes = extractScenes(projRes.data);
    const floorplan = scenes[0]?.continuityFloorplan ?? extractProject(projRes.data)?.continuityFloorplan;
    assert.ok(floorplan && typeof floorplan === 'object', 'Scene must include explicit continuityFloorplan');

    const firstCode = String(shots[0].shotCode ?? shots[0].code ?? shots[0].shotId ?? '');
    assert.match(firstCode, /1A/i, `First shot should carry industry code 1A, got "${firstCode}"`);

    for (const shot of shots) {
      const dur = Number(shot.durationSec ?? shot.duration ?? 0);
      assert.ok(dur >= 4 && dur <= 30, `Seedance 2.5 shot duration must be in [4, 30], got ${dur}`);
      assert.ok(shot.shotSize || shot.framing, `Shot ${firstCode} missing shotSize/framing`);
      assert.ok(shot.cameraMovement || shot.camera, `Shot ${firstCode} missing cameraMovement`);
      assert.ok(shot.lensSpec || shot.lens || shot.focalLengthMm, `Shot ${firstCode} missing lensSpec`);
    }
  }),

  // ==========================================================================
  // AREA B: Seedance 2.0 & 2.5 Profiles, Compiler, Linter & Pro Modes (7 tests)
  // ==========================================================================
  t('T1-B1', 'B', ['F1', 'F2', 'F3'], 'Compile Seedance 2.0 (Standard 4K, Fast, Mini) with @Image & (){}[]<> markup', async ({ http }) => {
    const { projectId, firstShotId } = await createProjectWithShots(http, {
      title: 'T1-B1 Seedance 2.0 Compile',
      targetModelProfile: 'seedance-2.0',
      globalStyle: { aspectRatio: '16:9', resolution: '4k', fps: 24 },
    });

    const compileRes = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/compile`,
      {
        modelProfile: 'seedance-2.0',
        model: 'dreamina-seedance-2-0-260128',
        durationSec: 8,
        resolution: '4k',
        aspectRatio: '16:9',
        multimodalRefs: [
          { index: 1, role: 'reference_image', uri: 'https://assets.example.com/mara.png', label: 'Mara character anchor' },
        ],
        dialogue: [{ speaker: 'MARA', text: 'We leave now.' }],
        sfx: ['distant thunder'],
        music: 'minimalist cello',
        subtitles: ['Chapter One'],
        beats: [
          { index: 1, description: 'Wide establishing push-in down rain-slick alley' },
          { index: 2, description: 'Close-up on Mara turning toward camera' },
        ],
      }
    );
    assertStatus(compileRes.status, 200, 'Compile Seedance 2.0 Standard');
    const prompt = extractCompiledPrompt(compileRes.data);
    const payload = extractApiPayload(compileRes.data);

    assert.match(prompt, /@Image\s*1\b/i, 'Compiled 2.0 prompt must include @Image 1 binding');
    assert.match(prompt, /Shot\s*1/i, 'Seedance 2.0 prompt must emit sequential Shot 1 block');
    assert.match(prompt, /\{[^}]*We leave now\.?[^}]*\}/i, 'Compiled prompt missing {} dialogue markup');
    assert.match(prompt, /<[^>]*distant thunder[^>]*>/i, 'Compiled prompt missing <> SFX markup');
    assert.match(prompt, /\([^)]*minimalist cello[^)]*\)/i, 'Compiled prompt missing () music markup');
    assert.match(prompt, /\[[^\]]*Chapter One[^\]]*\]/i, 'Compiled prompt missing [] subtitle markup');
    assert.equal(payload.model, 'dreamina-seedance-2-0-260128', 'apiPayload.model must be dreamina-seedance-2-0-260128');
    assert.equal(Number(payload.duration ?? payload.durationSec), 8, 'apiPayload duration must be 8');
    assert.match(String(payload.resolution ?? ''), /4k/i, 'apiPayload resolution must be 4k');

    // Verify 2.0 Fast & 2.0 Mini also compile cleanly
    for (const profile of [
      { modelProfile: 'seedance-2.0-fast', resolution: '720p', durationSec: 6 },
      { modelProfile: 'seedance-2.0-mini', resolution: '480p', durationSec: 5 },
    ]) {
      const r = await http.postJson(
        `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/compile`,
        profile
      );
      assertStatus(r.status, 200, `Compile ${profile.modelProfile}`);
      assert.ok(extractCompiledPrompt(r.data).length > 10, `${profile.modelProfile} produced empty prompt`);
    }
  }),

  t('T1-B2', 'B', ['F1', 'F2', 'F3'], 'Compile Seedance 2.5 (Standard 24s time-coded + End state, Flash 20s)', async ({ http }) => {
    const { projectId, firstShotId } = await createProjectWithShots(http, {
      title: 'T1-B2 Seedance 2.5 Compile',
      targetModelProfile: 'seedance-2.5',
      globalStyle: { aspectRatio: '21:9', resolution: '1080p', fps: 24 },
    });

    const compileRes = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/compile`,
      {
        modelProfile: 'seedance-2.5',
        model: 'dreamina-seedance-2-5-260628',
        durationSec: 24,
        resolution: '1080p',
        aspectRatio: '21:9',
        multimodalRefs: [
          { index: 1, role: 'reference_image', uri: 'https://assets.example.com/mara.png', label: 'Mara face & coat' },
          { index: 1, role: 'reference_audio', uri: 'https://assets.example.com/mara-voice.wav', label: 'Mara voice timbre' },
        ],
        timedBeats: [
          { startSec: 0, endSec: 5, description: 'Mara enters the foggy neon alley from screen-left.' },
          { startSec: 5, endSec: 12, description: 'Camera dollies around her as thunder rolls overhead.' },
          { startSec: 12, endSec: 18, description: 'She lifts the glowing silver drive into rainlight.' },
          { startSec: 18, endSec: 24, description: 'Slow push-in to tight close-up as footsteps approach.' },
        ],
        endState: 'Mara freezes looking screen-right, rain dripping from coat',
      }
    );
    assertStatus(compileRes.status, 200, 'Compile Seedance 2.5 Standard');
    const prompt = extractCompiledPrompt(compileRes.data);
    const payload = extractApiPayload(compileRes.data);

    assert.match(prompt, /\[0\s*[-–]\s*5s?\]/i, 'Seedance 2.5 prompt missing [0-5s] time-coded beat');
    assert.match(prompt, /\[18\s*[-–]\s*24s?\]/i, 'Seedance 2.5 prompt missing [18-24s] time-coded beat');
    assert.match(prompt, /end\s*state/i, 'Seedance 2.5 prompt missing explicit End state');
    assert.match(prompt, /@Image\s*1\b/i, 'Seedance 2.5 prompt missing @Image 1');
    assert.match(prompt, /@Audio\s*1\b/i, 'Seedance 2.5 prompt missing @Audio 1');
    assert.equal(payload.model, 'dreamina-seedance-2-5-260628', 'apiPayload.model must be dreamina-seedance-2-5-260628');
    assert.equal(Number(payload.duration ?? payload.durationSec), 24, 'apiPayload duration must be 24');

    const flashRes = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/compile`,
      { modelProfile: 'seedance-2.5-flash', durationSec: 20, resolution: '720p' }
    );
    assertStatus(flashRes.status, 200, 'Compile Seedance 2.5 Flash');
    assert.ok(extractCompiledPrompt(flashRes.data).length > 10, 'Seedance 2.5 Flash produced empty prompt');
  }),

  t('T1-B3', 'B', ['F4', 'F5'], 'Validate return_last_frame chaining across consecutive shots 1A -> 1B', async ({ http }) => {
    const { projectId, shots } = await createProjectWithShots(http, {
      title: 'T1-B3 Return Last Frame Chain',
      targetModelProfile: 'seedance-2.5',
    });
    assert.ok(shots.length >= 2, 'Need >= 2 shots for chaining');
    const shotA = extractShotId(shots[0]);
    const shotB = extractShotId(shots[1]);

    const valA = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(shotA)}/validate`,
      {
        modelProfile: 'seedance-2.5',
        seedanceTaskMode: 'omni_r2v',
        return_last_frame: true,
        durationSec: 8,
        multimodalRefs: [
          { index: 1, role: 'reference_image', uri: 'https://assets.example.com/mara.png' },
          { index: 2, role: 'reference_image', uri: 'https://assets.example.com/alley.png' },
        ],
      }
    );
    assertStatus(valA.status, 200, 'Validate shot 1A');
    const lintA = extractLintIssues(valA.data);
    assert.equal(lintA.errors.length, 0, `Shot 1A expected 0 hard errors, got: ${lintA.errors.join('; ')}`);

    const compA = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(shotA)}/compile`,
      { modelProfile: 'seedance-2.5', seedanceTaskMode: 'omni_r2v', return_last_frame: true, durationSec: 8 }
    );
    assertStatus(compA.status, 200, 'Compile shot 1A');
    assert.equal(extractApiPayload(compA.data).return_last_frame, true, 'Shot 1A apiPayload must set return_last_frame: true');

    const valB = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(shotB)}/validate`,
      {
        modelProfile: 'seedance-2.5',
        seedanceTaskMode: 'first_frame_i2v',
        chainFromPreviousShotId: shotA,
        ratio: 'adaptive',
        durationSec: 6,
        multimodalRefs: [{ index: 1, role: 'first_frame', uri: 'https://assets.example.com/last-frame-1a.png' }],
      }
    );
    assertStatus(valB.status, 200, 'Validate chained shot 1B');
    const lintB = extractLintIssues(valB.data);
    assert.equal(lintB.errors.length, 0, `Shot 1B expected 0 hard errors, got: ${lintB.errors.join('; ')}`);
  }),

  t('T1-B4', 'B', ['F6'], 'Seedance 2.5 Two-Stage Draft Mode (480p -> draft_task_id 1080p) & token cost estimator', async ({ http }) => {
    const { projectId, firstShotId } = await createProjectWithShots(http, {
      title: 'T1-B4 Draft Mode',
      targetModelProfile: 'seedance-2.5',
    });

    const draftRes = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/compile`,
      {
        modelProfile: 'seedance-2.5',
        draft: true,
        durationSec: 10,
        resolution: '480p',
      }
    );
    assertStatus(draftRes.status, 200, 'Compile 2.5 Draft Mode');
    const draftPayload = extractApiPayload(draftRes.data);
    assert.equal(draftPayload.draft, true, 'Draft compile must set apiPayload.draft === true');
    assert.match(String(draftPayload.resolution ?? ''), /480p/i, 'Draft compile must target 480p');

    const est =
      draftRes.data?.costEstimate ??
      draftRes.data?.tokenEstimate ??
      draftRes.data?.estimatedTokens ??
      draftRes.data?.billing;
    assert.ok(est !== undefined && est !== null, 'Draft compile must return a token/cost estimate');
    const tokens = typeof est === 'number' ? est : Number(est.tokens ?? est.estimatedTokens ?? est.totalTokens ?? est.cost ?? 0);
    assert.ok(tokens > 0, `Expected positive token/cost estimate, got ${JSON.stringify(est)}`);

    const upgradeRes = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/compile`,
      {
        modelProfile: 'seedance-2.5',
        draft: false,
        draft_task_id: 'task_draft_123',
        durationSec: 10,
        resolution: '1080p',
      }
    );
    assertStatus(upgradeRes.status, 200, 'Compile 2.5 Draft Upgrade');
    const upPayload = extractApiPayload(upgradeRes.data);
    assert.equal(upPayload.draft_task_id, 'task_draft_123', 'Upgrade compile must emit draft_task_id');
    assert.match(String(upPayload.resolution ?? ''), /1080p/i, 'Upgrade compile must target 1080p');
  }),

  t('T1-B5', 'B', ['F7'], 'Seedance 2.5 Pro task modes: edit_video, extend_forward & seamless_transition', async ({ http }) => {
    const { projectId, firstShotId } = await createProjectWithShots(http, {
      title: 'T1-B5 Pro Task Modes',
      targetModelProfile: 'seedance-2.5',
    });

    // 1. Surgical Edit
    const editRes = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/compile`,
      {
        modelProfile: 'seedance-2.5',
        seedanceTaskMode: 'edit_video',
        ratio: 'adaptive',
        durationSec: -1,
        editTimestampRange: '3-6s',
        prompt: 'Replace the neon sign with blue kanji',
        multimodalRefs: [{ index: 1, role: 'reference_video', uri: 'https://assets.example.com/clip.mp4', durationSec: 10 }],
      }
    );
    assertStatus(editRes.status, 200, 'Compile edit_video');
    const editPayload = extractApiPayload(editRes.data);
    assert.equal(editPayload.ratio, 'adaptive', 'edit_video must enforce ratio: "adaptive"');
    assert.equal(Number(editPayload.duration ?? editPayload.durationSec), -1, 'edit_video must enforce duration: -1');

    // 2. Forward Extension
    const extRes = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/compile`,
      {
        modelProfile: 'seedance-2.5',
        seedanceTaskMode: 'extend_forward',
        ratio: 'adaptive',
        durationSec: 6,
        multimodalRefs: [{ index: 1, role: 'reference_video', uri: 'https://assets.example.com/clip.mp4', durationSec: 8 }],
      }
    );
    assertStatus(extRes.status, 200, 'Compile extend_forward');
    assert.equal(extractApiPayload(extRes.data).ratio, 'adaptive', 'extend_forward must enforce ratio: "adaptive"');

    // 3. Seamless Transition
    const transRes = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/validate`,
      {
        modelProfile: 'seedance-2.5',
        seedanceTaskMode: 'seamless_transition',
        ratio: 'adaptive',
        durationSec: 6,
        output_format: 'mov',
        multimodalRefs: [
          { index: 1, role: 'reference_video', uri: 'https://assets.example.com/a.mp4', durationSec: 6 },
          { index: 2, role: 'reference_video', uri: 'https://assets.example.com/b.mp4', durationSec: 6 },
        ],
      }
    );
    assertStatus(transRes.status, 200, 'Validate seamless_transition');
    const transLint = extractLintIssues(transRes.data);
    assert.equal(transLint.errors.length, 0, `seamless_transition expected 0 hard errors: ${transLint.errors.join('; ')}`);
  }),

  t('T1-B6', 'B', ['F8', 'F9'], 'Seedance 2.5 3D White-Model, Green-Screen & verified asset:// human face compliance', async ({ http }) => {
    const { projectId, firstShotId } = await createProjectWithShots(http, {
      title: 'T1-B6 3D & Face Policy',
      targetModelProfile: 'seedance-2.5',
    });

    const wmRes = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/compile`,
      {
        modelProfile: 'seedance-2.5',
        seedanceTaskMode: 'white_model_render',
        durationSec: 8,
        multimodalRefs: [
          { index: 1, role: 'white_model', uri: 'https://assets.example.com/greybox.mp4', durationSec: 8 },
          { index: 1, role: 'reference_image', uri: 'asset://portrait_actor_001', realHumanFacePolicy: 'asset_library_verified' },
        ],
      }
    );
    assertStatus(wmRes.status, 200, 'Compile white_model_render');
    const wmPrompt = extractCompiledPrompt(wmRes.data);
    assert.match(wmPrompt, /@WhiteModel|@白模|white[- ]?model|greybox/i, 'white_model_render prompt must reference white-model');
    assert.match(wmPrompt, /@Image\s*1\b/i, 'white_model_render prompt must reference @Image 1 material/actor');

    const gsRes = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/compile`,
      {
        modelProfile: 'seedance-2.5',
        seedanceTaskMode: 'green_screen_render',
        durationSec: 8,
        multimodalRefs: [
          { index: 1, role: 'reference_video', uri: 'https://assets.example.com/greenscreen.mp4', durationSec: 8 },
          { index: 1, role: 'reference_image', uri: 'https://assets.example.com/neon-city.png' },
        ],
      }
    );
    assertStatus(gsRes.status, 200, 'Compile green_screen_render');
    assert.match(extractCompiledPrompt(gsRes.data), /green[- ]?screen|relight|composite|key/i, 'green_screen_render must emit green-screen physics directives');

    const faceVal = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/validate`,
      {
        modelProfile: 'seedance-2.5',
        durationSec: 8,
        multimodalRefs: [
          { index: 1, role: 'reference_image', uri: 'asset://portrait_actor_001', isRealHumanFace: true, realHumanFacePolicy: 'asset_library_verified' },
        ],
      }
    );
    assertStatus(faceVal.status, 200, 'Validate verified asset:// face');
    const faceLint = extractLintIssues(faceVal.data);
    assert.ok(!/face|portrait|asset:\/\//i.test(faceLint.allText), `Verified asset:// URI must emit 0 raw-face warnings, got: ${faceLint.allText}`);
  }),

  t('T1-B7', 'B', ['F13'], 'Generate 24fps SMPTE 5-stem spotting sheet & DAW audioMode routing', async ({ http }) => {
    const { projectId, firstShotId } = await createProjectWithShots(http, {
      title: 'T1-B7 Spotting & Audio Routing',
      targetModelProfile: 'seedance-2.5',
      globalStyle: { fps: 24, audioMode: 'silent_for_daw' },
    });

    const projRes = await http.getJson(`/api/projects/${encodeURIComponent(projectId)}`);
    assertStatus(projRes.status, 200, 'GET project spottingSheet');
    const cues = extractSpottingSheet(projRes.data);
    assert.ok(cues.length > 0, 'Project must generate non-empty 24fps spottingSheet cues');
    const validStems = new Set(['DX', 'BG', 'FOLEY', 'SFX', 'MX']);
    for (const cue of cues) {
      const tcIn = cue.tcIn ?? cue.timecodeIn ?? cue.startTimecode;
      const tcOut = cue.tcOut ?? cue.timecodeOut ?? cue.endTimecode;
      validateSmpte24fps(tcIn);
      if (tcOut) validateSmpte24fps(tcOut);
      const stem = String(cue.stem ?? cue.category ?? '').toUpperCase();
      assert.ok(validStems.has(stem), `Spotting cue stem "${stem}" must be in {DX,BG,FOLEY,SFX,MX}`);
      if (cue.syncToleranceFrames !== undefined) {
        assert.ok(Number(cue.syncToleranceFrames) <= 2, `syncToleranceFrames must be <= 2, got ${cue.syncToleranceFrames}`);
      }
    }

    const silentRes = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/compile`,
      { modelProfile: 'seedance-2.5', audioMode: 'silent_for_daw' }
    );
    assertStatus(silentRes.status, 200, 'Compile silent_for_daw');
    assert.equal(extractApiPayload(silentRes.data).generate_audio, false, 'silent_for_daw must set generate_audio: false');

    const noBgmRes = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/compile`,
      { modelProfile: 'seedance-2.5', audioMode: 'native_dialogue_sfx_no_bgm' }
    );
    assertStatus(noBgmRes.status, 200, 'Compile native_dialogue_sfx_no_bgm');
    assert.equal(extractApiPayload(noBgmRes.data).generate_audio, true, 'native_dialogue_sfx_no_bgm must keep generate_audio: true');
    assert.match(extractCompiledPrompt(noBgmRes.data), /no\s*music|no\s*bgm/i, 'native_dialogue_sfx_no_bgm must inject BGM suppression');
  }),

  // ==========================================================================
  // AREA C: Media Generation Providers & Deterministic Local Engine (6 tests)
  // ==========================================================================
  t('T1-C1', 'C', ['F15', 'F16', 'F17', 'F18'], 'List all 10 registered media providers with local-deterministic ready offline', async ({ http }) => {
    const res = await http.getJson('/api/media/providers');
    assertStatus(res.status, 200, 'GET /api/media/providers');
    const providers = extractProviders(res.data);
    const ids = new Set(providers.map((p) => p.id ?? p.providerId));
    const expected = [
      'antigravity-native',
      'seedance-ark',
      'fal-media',
      'runway',
      'kling',
      'google-genai',
      'openai-compatible-media',
      'elevenlabs',
      'generic-http',
      'local-deterministic',
    ];
    for (const id of expected) {
      assert.ok(ids.has(id), `GET /api/media/providers missing provider "${id}"`);
    }
    const local = providers.find((p) => (p.id ?? p.providerId) === 'local-deterministic');
    assert.equal(local.ready ?? local.configured ?? local.available, true, 'local-deterministic must be ready without API keys');
    assert.ok(Array.isArray(local.supportedKinds) && local.supportedKinds.length >= 3, 'local-deterministic must advertise image/video/audio');
  }),

  t('T1-C2', 'C', ['F18'], 'Generate local-deterministic storyboard image and verify valid PNG/SVG binary', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T1-C2 Local Image' });
    const { assetId } = await generateLocalMedia(http, projectId, {
      kind: 'image',
      prompt: 'Wide establishing shot of neon rain alley, 21:9',
      aspectRatio: '16:9',
    });
    const dl = await http.getBuffer(`/api/assets/${encodeURIComponent(assetId)}/content`);
    assertStatus(dl.status, 200, 'GET generated image content');
    assert.ok(dl.buffer.length > 100, `Generated image too small: ${dl.buffer.length} bytes`);
    if (dl.contentType.includes('svg') || dl.buffer.subarray(0, 64).toString('utf8').includes('<svg')) {
      assert.match(dl.buffer.toString('utf8'), /<svg[\s>]/i, 'SVG image missing <svg root');
    } else {
      validatePng(dl.buffer);
    }
  }),

  t('T1-C3', 'C', ['F18'], 'Generate local-deterministic dialogue audio and verify valid PCM WAV header', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T1-C3 Local Audio' });
    const { assetId } = await generateLocalMedia(http, projectId, {
      kind: 'audio',
      audioSubtype: 'dialogue_tts',
      prompt: 'We leave now.',
      durationSec: 4,
    });
    const dl = await http.getBuffer(`/api/assets/${encodeURIComponent(assetId)}/content`);
    assertStatus(dl.status, 200, 'GET generated WAV content');
    const wav = validateWav(dl.buffer, { minDurationSec: 3.5, maxDurationSec: 4.5 });
    assert.ok(wav.sampleRate === 48000 || wav.sampleRate === 44100, `Unexpected sampleRate: ${wav.sampleRate}`);
    assert.equal(wav.bitsPerSample, 16, 'Expected 16-bit PCM WAV');
  }),

  t('T1-C4', 'C', ['F18', 'F21'], 'Generate local-deterministic video MP4, verify via ffprobe & HTTP Range 206', async ({ http }) => {
    const health = await http.getJson('/api/health');
    assertStatus(health.status, 200, 'GET /api/health');
    assert.equal(health.data?.ffmpegAvailable, true, 'Health check must report ffmpegAvailable: true');
    assert.equal(health.data?.ffprobeAvailable, true, 'Health check must report ffprobeAvailable: true');

    const { projectId } = await createProject(http, { title: 'T1-C4 Local Video + Range' });
    const { assetId } = await generateLocalMedia(http, projectId, {
      kind: 'video',
      prompt: 'Slow push-in down rain-slick alley',
      durationSec: 4,
      resolution: '480p',
      generateAudio: true,
    });

    const dl = await http.getBuffer(`/api/assets/${encodeURIComponent(assetId)}/content`);
    assertStatus(dl.status, 200, 'GET full MP4');
    await withTempDir('seedance-t1c4-', async (dir) => {
      const mp4Path = path.join(dir, 'clip.mp4');
      await fsp.writeFile(mp4Path, dl.buffer);
      validateMp4(mp4Path, {
        expectedVideoCodec: 'h264',
        requireAudio: true,
        minDurationSec: 3.0,
        maxDurationSec: 5.5,
      });
    });

    const rangeRes = await http.getRange(`/api/assets/${encodeURIComponent(assetId)}/content`, 0, 1023);
    assertStatus(rangeRes.status, 206, 'HTTP Range 206 on MP4');
    assert.equal(rangeRes.buffer.length, 1024, `Expected 1024 bytes for bytes=0-1023, got ${rangeRes.buffer.length}`);
    assert.match(String(rangeRes.contentRange ?? ''), /^bytes\s+0-1023\/\d+/i, `Invalid Content-Range: ${rangeRes.contentRange}`);
    assert.match(String(rangeRes.acceptRanges ?? ''), /bytes/i, `Missing Accept-Ranges: bytes`);
  }),

  t('T1-C5', 'C', ['F15', 'F21'], 'Antigravity native bridge handoff + POST /api/assets/ingest byte-exact round-trip', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T1-C5 Antigravity Native Bridge' });
    const genRes = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/media/generate`, {
      kind: 'image',
      providerId: 'antigravity-native',
      prompt: 'Character turnaround sheet for Mara',
    });
    assertStatus(genRes.status, [200, 201, 202], 'Antigravity native media generate');
    const handoff = genRes.data?.handoff ?? genRes.data?.job?.handoff;
    assert.ok(
      handoff || extractAssetId(genRes.data),
      `Antigravity native generate must return structured handoff or completed assetId, got: ${JSON.stringify(genRes.data)}`
    );
    if (handoff) {
      assert.match(String(handoff.action ?? ''), /invoke_native_tool|handoff/i, 'Handoff must specify invoke_native_tool');
      assert.match(String(handoff.toolName ?? ''), /generate_image|image/i, 'Handoff toolName should target generate_image');
      assert.match(String(handoff.ingestEndpoint ?? ''), /\/api\/assets\/ingest/i, 'Handoff must reference /api/assets/ingest');
    }

    const pngBuf = makeSyntheticPng(320, 180);
    const expectedHash = sha256Hex(pngBuf);
    const fd = new FormData();
    fd.append('projectId', projectId);
    fd.append('kind', 'image');
    fd.append('filename', 'mara-turnaround.png');
    fd.append('file', new Blob([pngBuf], { type: 'image/png' }), 'mara-turnaround.png');

    let ingestRes = await http.postMultipart('/api/assets/ingest', fd);
    if (ingestRes.status === 415 || ingestRes.status === 400) {
      // Fallback to documented JSON base64 ingest if server prefers JSON body
      ingestRes = await http.postJson('/api/assets/ingest', {
        projectId,
        kind: 'image',
        filename: 'mara-turnaround.png',
        mimeType: 'image/png',
        contentBase64: pngBuf.toString('base64'),
      });
    }
    assertStatus(ingestRes.status, [200, 201], 'POST /api/assets/ingest');
    const assetId = extractAssetId(ingestRes.data);
    assert.ok(assetId, 'Ingest must return assetId');

    const dl = await http.getBuffer(`/api/assets/${encodeURIComponent(assetId)}/content`);
    assertStatus(dl.status, 200, 'GET ingested PNG');
    assert.equal(sha256Hex(dl.buffer), expectedHash, 'Ingested PNG bytes must match uploaded SHA-256 exactly');
  }),

  t('T1-C6', 'C', ['F16', 'F17'], 'Verify external media provider capability metadata (Seedance Ark, Runway, Kling, ElevenLabs)', async ({ http }) => {
    const res = await http.getJson('/api/media/providers');
    assertStatus(res.status, 200, 'GET /api/media/providers');
    const providers = extractProviders(res.data);
    const byId = new Map(providers.map((p) => [p.id ?? p.providerId, p]));

    const ark = byId.get('seedance-ark');
    assert.ok(ark, 'Missing seedance-ark provider');
    assert.ok((ark.supportedKinds ?? []).includes('video'), 'seedance-ark must support video');
    const caps = ark.capabilities ?? ark;
    assert.equal(caps.supportsNativeAudio, true, 'seedance-ark must advertise supportsNativeAudio: true');
    assert.ok(Number(caps.maxReferenceImages ?? 0) >= 30, 'seedance-ark maxReferenceImages must be >= 30');
    assert.ok(Number(caps.maxReferenceVideos ?? 0) >= 10, 'seedance-ark maxReferenceVideos must be >= 10');
    assert.ok(Number(caps.maxReferenceAudios ?? 0) >= 10, 'seedance-ark maxReferenceAudios must be >= 10');
    assert.ok(Number(caps.supportedDurationsSec?.max ?? caps.maxDurationSec ?? 0) >= 30, 'seedance-ark max duration must be >= 30s');

    const eleven = byId.get('elevenlabs');
    assert.ok(eleven && (eleven.supportedKinds ?? []).includes('audio'), 'elevenlabs must support audio');
    for (const extId of ['seedance-ark', 'runway', 'kling', 'fal-media', 'google-genai', 'openai-compatible-media', 'elevenlabs']) {
      const p = byId.get(extId);
      assert.ok(p, `Missing external provider ${extId}`);
      assert.equal(p.requiresApiKey ?? p.capabilities?.requiresApiKey, true, `${extId} must explicitly report requiresApiKey: true`);
    }
  }),

  // ==========================================================================
  // AREA D: Non-Linear Video Editor (NLE), FFmpeg Render & Interchange (5 tests)
  // ==========================================================================
  t('T1-D1', 'D', ['F19'], 'Multi-track NLE timeline clip placement & reorder across Video/Dialogue/SFX/Music', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T1-D1 Multi-Track NLE' });
    const v1 = await generateLocalMedia(http, projectId, { kind: 'video', prompt: 'Shot 1', durationSec: 4, resolution: '480p' });
    const v2 = await generateLocalMedia(http, projectId, { kind: 'video', prompt: 'Shot 2', durationSec: 4, resolution: '480p' });
    const dx = await generateLocalMedia(http, projectId, { kind: 'audio', audioSubtype: 'dialogue_tts', prompt: 'Line 1', durationSec: 3 });
    const sfx = await generateLocalMedia(http, projectId, { kind: 'audio', audioSubtype: 'sfx', prompt: 'Thunder', durationSec: 3 });
    const mx = await generateLocalMedia(http, projectId, { kind: 'audio', audioSubtype: 'music', prompt: 'Cello', durationSec: 4 });

    for (const op of [
      { op: 'add_clip', trackKind: 'video', assetId: v1.assetId, startSec: 0, durationSec: 4, label: 'Shot 1' },
      { op: 'add_clip', trackKind: 'video', assetId: v2.assetId, startSec: 4, durationSec: 4, label: 'Shot 2' },
      { op: 'add_clip', trackKind: 'dialogue', assetId: dx.assetId, startSec: 0, durationSec: 3, label: 'Dialogue 1' },
      { op: 'add_clip', trackKind: 'sfx', assetId: sfx.assetId, startSec: 0.5, durationSec: 3, label: 'Thunder SFX' },
      { op: 'add_clip', trackKind: 'music', assetId: mx.assetId, startSec: 0, durationSec: 4, label: 'Cello Score' },
    ]) {
      const r = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, op);
      assertStatus(r.status, [200, 201], `Timeline add_clip ${op.label}`);
    }

    const tl1 = extractTimeline((await http.getJson(`/api/projects/${encodeURIComponent(projectId)}/timeline`)).data);
    const tracks = tl1.tracks ?? [];
    const kinds = new Set(tracks.map((tr) => String(tr.kind ?? tr.type ?? '').toLowerCase()));
    for (const k of ['video', 'dialogue', 'sfx', 'music']) {
      assert.ok(kinds.has(k), `Timeline missing track kind "${k}"`);
    }
    const vidTrack = tracks.find((tr) => String(tr.kind ?? tr.type ?? '').toLowerCase() === 'video');
    assert.ok(vidTrack.clips.length >= 2, 'Video track should have >= 2 clips');
    const secondClipId = vidTrack.clips[1].clipId ?? vidTrack.clips[1].id;

    const reorderRes = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'reorder',
      clipId: secondClipId,
      toIndex: 0,
      startSec: 0,
    });
    assertStatus(reorderRes.status, 200, 'Timeline reorder');

    const tlAfterReorder = extractTimeline((await http.getJson(`/api/projects/${encodeURIComponent(projectId)}/timeline`)).data);
    const reorderedVidTrack = (tlAfterReorder.tracks ?? []).find(
      (tr) => String(tr.kind ?? tr.type ?? '').toLowerCase() === 'video'
    );
    const reorderedClips = reorderedVidTrack?.clips ?? [];
    assert.ok(reorderedClips.length >= 2, 'Video track lost clips after reorder');
    const firstAfterIdx = reorderedClips[0].clipId ?? reorderedClips[0].id;
    const earliestByStart = [...reorderedClips].sort(
      (a, b) => Number(a.startSec ?? 0) - Number(b.startSec ?? 0)
    )[0];
    const earliestId = earliestByStart.clipId ?? earliestByStart.id;
    assert.ok(
      firstAfterIdx === secondClipId || earliestId === secondClipId,
      `Expected reordered clip "${secondClipId}" at index 0 or earliest startSec, got index0="${firstAfterIdx}", earliest="${earliestId}"`
    );
  }),

  t('T1-D2', 'D', ['F19'], 'NLE clip split, trim, slip, undo & redo state integrity', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T1-D2 Split Trim Slip Undo Redo' });
    const v1 = await generateLocalMedia(http, projectId, { kind: 'video', prompt: 'Alley walk', durationSec: 4, resolution: '480p' });

    const addRes = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'add_clip',
      trackKind: 'video',
      assetId: v1.assetId,
      startSec: 0,
      durationSec: 4,
    });
    assertStatus(addRes.status, [200, 201], 'Add clip');

    const getVidClips = async () => {
      const tl = extractTimeline((await http.getJson(`/api/projects/${encodeURIComponent(projectId)}/timeline`)).data);
      const vt = (tl.tracks ?? []).find((tr) => String(tr.kind ?? tr.type ?? '').toLowerCase() === 'video');
      return vt?.clips ?? [];
    };

    const initialClips = await getVidClips();
    const clipId = initialClips[0].clipId ?? initialClips[0].id;

    // 1. Split at 2.0s
    const splitRes = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'split',
      clipId,
      splitTimeSec: 2.0,
    });
    assertStatus(splitRes.status, 200, 'Split clip at 2.0s');
    const afterSplit = await getVidClips();
    assert.equal(afterSplit.length, 2, `Expected 2 clips after split, got ${afterSplit.length}`);
    const clipB = afterSplit[1];
    const clipBId = clipB.clipId ?? clipB.id;

    // 2. Trim clip B
    const trimRes = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'trim',
      clipId: clipBId,
      sourceInSec: 2.2,
      sourceOutSec: 3.8,
    });
    assertStatus(trimRes.status, 200, 'Trim clip B');
    const afterTrim = (await getVidClips()).find((c) => (c.clipId ?? c.id) === clipBId);
    const trimmedDur = Number(afterTrim.durationSec ?? (afterTrim.sourceOutSec - afterTrim.sourceInSec));
    assert.ok(Math.abs(trimmedDur - 1.6) < 0.15, `Expected trimmed duration ~1.6s, got ${trimmedDur}`);
    const preSlipIn = Number(afterTrim.sourceInSec ?? 2.2);

    // 3. Slip clip B by +0.1s
    const slipRes = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'slip',
      clipId: clipBId,
      deltaSec: 0.1,
    });
    assertStatus(slipRes.status, 200, 'Slip clip B');
    const afterSlip = (await getVidClips()).find((c) => (c.clipId ?? c.id) === clipBId);
    assert.ok(Math.abs(Number(afterSlip.sourceInSec) - (preSlipIn + 0.1)) < 0.05, 'Slip did not shift sourceInSec by +0.1s');

    // 4. Undo
    const undoRes = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, { op: 'undo' });
    assertStatus(undoRes.status, 200, 'Undo slip');
    const afterUndo = (await getVidClips()).find((c) => (c.clipId ?? c.id) === clipBId);
    assert.ok(Math.abs(Number(afterUndo.sourceInSec) - preSlipIn) < 0.05, 'Undo did not revert slip');

    // 5. Redo
    const redoRes = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, { op: 'redo' });
    assertStatus(redoRes.status, 200, 'Redo slip');
    const afterRedo = (await getVidClips()).find((c) => (c.clipId ?? c.id) === clipBId);
    assert.ok(Math.abs(Number(afterRedo.sourceInSec) - (preSlipIn + 0.1)) < 0.05, 'Redo did not re-apply slip');
  }),

  t('T1-D3', 'D', ['F19'], 'NLE speed scaling (2.0x), crossfade transition & lower-third/subtitle overlay', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T1-D3 Speed Transition Overlay' });
    const v1 = await generateLocalMedia(http, projectId, { kind: 'video', prompt: 'Clip A', durationSec: 4, resolution: '480p' });
    const v2 = await generateLocalMedia(http, projectId, { kind: 'video', prompt: 'Clip B', durationSec: 4, resolution: '480p' });

    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'add_clip', trackKind: 'video', assetId: v1.assetId, startSec: 0, durationSec: 4,
    });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'add_clip', trackKind: 'video', assetId: v2.assetId, startSec: 4, durationSec: 4,
    });

    const tl0 = extractTimeline((await http.getJson(`/api/projects/${encodeURIComponent(projectId)}/timeline`)).data);
    const vidClips = (tl0.tracks ?? []).find((tr) => String(tr.kind ?? tr.type ?? '').toLowerCase() === 'video')?.clips ?? [];
    const clipAId = vidClips[0].clipId ?? vidClips[0].id;
    const clipBId = vidClips[1].clipId ?? vidClips[1].id;

    assertStatus((await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'set_speed', clipId: clipAId, speed: 2.0,
    })).status, 200, 'set_speed 2.0x');

    assertStatus((await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'set_transition', clipId: clipBId, transitionIn: { type: 'crossfade', durationSec: 0.5 },
    })).status, 200, 'set_transition crossfade');

    assertStatus((await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'add_overlay',
      trackKind: 'subtitles',
      style: 'lower_third',
      text: 'RAIN-SLICK ALLEY — 02:14 AM',
      startSec: 0.5,
      durationSec: 3.0,
    })).status, [200, 201], 'add_overlay lower_third');

    const tlFinal = extractTimeline((await http.getJson(`/api/projects/${encodeURIComponent(projectId)}/timeline`)).data);
    const clipAFinal = (tlFinal.tracks ?? [])
      .find((tr) => String(tr.kind ?? tr.type ?? '').toLowerCase() === 'video')
      ?.clips.find((c) => (c.clipId ?? c.id) === clipAId);
    assert.equal(Number(clipAFinal.speed), 2, 'Clip A speed must be 2');
    assert.ok(Math.abs(Number(clipAFinal.durationSec) - 2.0) < 0.2, `Clip A 2.0x duration should be ~2s, got ${clipAFinal.durationSec}`);
    assert.match(JSON.stringify(tlFinal), /RAIN-SLICK ALLEY — 02:14 AM/, 'Overlay text missing from timeline');
  }),

  t('T1-D4', 'D', ['F19'], 'FFmpeg real H.264/AAC MP4 render from edited multi-track timeline (ffprobe verified)', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T1-D4 FFmpeg Render' });
    const v1 = await generateLocalMedia(http, projectId, { kind: 'video', prompt: 'Alley A', durationSec: 3, resolution: '480p', generateAudio: true });
    const v2 = await generateLocalMedia(http, projectId, { kind: 'video', prompt: 'Alley B', durationSec: 3, resolution: '480p', generateAudio: true });
    const dx = await generateLocalMedia(http, projectId, { kind: 'audio', audioSubtype: 'dialogue_tts', prompt: 'Move now', durationSec: 3 });

    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'add_clip', trackKind: 'video', assetId: v1.assetId, startSec: 0, durationSec: 3,
    });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'add_clip', trackKind: 'video', assetId: v2.assetId, startSec: 3, durationSec: 3,
      transitionIn: { type: 'crossfade', durationSec: 0.5 },
    });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'add_clip', trackKind: 'dialogue', assetId: dx.assetId, startSec: 0, durationSec: 3,
    });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'add_overlay', trackKind: 'subtitles', style: 'subtitle', text: 'Move now.', startSec: 0.5, durationSec: 2.0,
    });

    const renderRes = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/timeline/render`,
      { format: 'mp4' },
      { timeoutMs: 60_000 }
    );
    assertStatus(renderRes.status, [200, 201, 202], 'POST /timeline/render mp4');
    const artifact = await fetchArtifactBuffer(http, renderRes, { timeoutMs: 60_000 });
    assert.ok(artifact.buffer.length > 5000, `Rendered MP4 too small: ${artifact.buffer.length} bytes`);

    await withTempDir('seedance-t1d4-', async (dir) => {
      const mp4Path = path.join(dir, 'render.mp4');
      await fsp.writeFile(mp4Path, artifact.buffer);
      const probe = validateMp4(mp4Path, {
        expectedVideoCodec: 'h264',
        expectedAudioCodec: 'aac',
        requireAudio: true,
        minDurationSec: 4.5,
        maxDurationSec: 6.6,
      });
      assert.equal(probe.videoStream.pix_fmt, 'yuv420p', `Expected yuv420p pix_fmt, got ${probe.videoStream.pix_fmt}`);
    });
  }),

  t('T1-D5', 'D', ['F19'], 'NLE interchange exports: OTIO v0.18.1, FCPXML v1.11, CMX 3600 EDL & SRT', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T1-D5 NLE Interchange' });
    const v1 = await generateLocalMedia(http, projectId, { kind: 'video', prompt: 'Scene 1', durationSec: 4, resolution: '480p' });
    const v2 = await generateLocalMedia(http, projectId, { kind: 'video', prompt: 'Scene 2', durationSec: 4, resolution: '480p' });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'add_clip', trackKind: 'video', assetId: v1.assetId, startSec: 0, durationSec: 4, label: 'Scene 1 Master',
    });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'add_clip', trackKind: 'video', assetId: v2.assetId, startSec: 4, durationSec: 4, label: 'Scene 2 Close',
      transitionIn: { type: 'crossfade', durationSec: 0.5 },
    });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'add_overlay', trackKind: 'subtitles', style: 'subtitle', text: 'RAIN-SLICK ALLEY', startSec: 0.5, durationSec: 3.0,
    });

    for (const [fmt, validator] of [
      ['otio', (txt) => validateOtio(txt)],
      ['fcpxml', (txt) => validateFcpxml(txt)],
      ['edl', (txt) => validateEdl(txt)],
      ['srt', (txt) => {
        const res = validateSrt(txt);
        assert.match(txt, /RAIN-SLICK ALLEY/, 'SRT missing subtitle text');
        return res;
      }],
    ]) {
      const r = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/render`, { format: fmt });
      assertStatus(r.status, [200, 201, 202], `Export timeline ${fmt}`);
      const { text } = await fetchArtifactText(http, r);
      validator(text);
    }
  }),

  // ==========================================================================
  // AREA E: Pluggable DAW Interchange, Live Connectors & Mixer (6 tests)
  // ==========================================================================
  t('T1-E1', 'E', ['F20'], 'Export valid .dawproject v1.0 ZIP with project.xml, metadata.xml & WAV stems', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T1-E1 DAWproject' });
    const dx = await generateLocalMedia(http, projectId, { kind: 'audio', audioSubtype: 'dialogue_tts', prompt: 'Hello', durationSec: 3 });
    const sfx = await generateLocalMedia(http, projectId, { kind: 'audio', audioSubtype: 'sfx', prompt: 'Rain', durationSec: 3 });
    const mx = await generateLocalMedia(http, projectId, { kind: 'audio', audioSubtype: 'music', prompt: 'Pad', durationSec: 3 });

    for (const [trackKind, assetId] of [['dialogue', dx.assetId], ['sfx', sfx.assetId], ['music', mx.assetId]]) {
      await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
        op: 'add_clip', trackKind, assetId, startSec: 0, durationSec: 3,
      });
    }

    const expRes = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/export`, { format: 'dawproject' });
    assertStatus(expRes.status, [200, 201, 202], 'Export dawproject');
    const { buffer } = await fetchArtifactBuffer(http, expRes);
    const check = validateDawProject(buffer);
    assert.ok(check.wavCount >= 1, `Expected >= 1 embedded WAV in .dawproject, got ${check.wavCount}`);
  }),

  t('T1-E2', 'E', ['F20'], 'Export time-aligned 48kHz WAV Stems Bundle ZIP with spotting-sheet.json & .csv', async ({ http }) => {
    const { projectId } = await createProjectWithShots(http, { title: 'T1-E2 Stems ZIP' });
    const dx = await generateLocalMedia(http, projectId, { kind: 'audio', audioSubtype: 'dialogue_tts', prompt: 'Cue 1', durationSec: 3 });
    const sfx = await generateLocalMedia(http, projectId, { kind: 'audio', audioSubtype: 'sfx', prompt: 'Door', durationSec: 2 });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'add_clip', trackKind: 'dialogue', assetId: dx.assetId, startSec: 0, durationSec: 3,
    });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'add_clip', trackKind: 'sfx', assetId: sfx.assetId, startSec: 1, durationSec: 2,
    });

    const expRes = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/export`, { format: 'stems-zip' });
    assertStatus(expRes.status, [200, 201, 202], 'Export stems-zip');
    const { buffer } = await fetchArtifactBuffer(http, expRes);
    validateStemsZip(buffer, { requireAlignedDurations: true });
  }),

  t('T1-E3', 'E', ['F20'], 'Export REAPER .rpp project and Standard MIDI .mid marker file', async ({ http }) => {
    const { projectId } = await createProjectWithShots(http, { title: 'T1-E3 RPP & MIDI' });
    const dx = await generateLocalMedia(http, projectId, { kind: 'audio', audioSubtype: 'dialogue_tts', prompt: 'Check', durationSec: 3 });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'add_clip', trackKind: 'dialogue', assetId: dx.assetId, startSec: 0, durationSec: 3,
    });

    const rppRes = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/export`, { format: 'rpp' });
    assertStatus(rppRes.status, [200, 201, 202], 'Export rpp');
    const { text: rppText } = await fetchArtifactText(http, rppRes);
    validateRpp(rppText);

    const midRes = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/export`, { format: 'midi' });
    assertStatus(midRes.status, [200, 201, 202], 'Export midi');
    const { buffer: midBuf } = await fetchArtifactBuffer(http, midRes);
    validateMidi(midBuf, { requireMarkers: true });
  }),

  t('T1-E4', 'E', ['F20'], 'Register REAPER & AbletonOSC connectors and verify live UDP OSC 1.0 loopback packets', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T1-E4 OSC Loopback' });
    const osc = await createOscLoopbackListener();
    try {
      const regReaper = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/connectors`, {
        name: 'REAPER Test',
        dawPreset: 'reaper',
        transport: 'osc',
        host: '127.0.0.1',
        sendPort: osc.port,
      });
      assertStatus(regReaper.status, [200, 201], 'Register REAPER OSC connector');
      const reaperId = extractId(regReaper.data) ?? regReaper.data?.connector?.id;

      const listRes = await http.getJson(`/api/projects/${encodeURIComponent(projectId)}/daw/connectors`);
      assertStatus(listRes.status, 200, 'GET daw connectors');
      assert.match(JSON.stringify(listRes.data), /REAPER Test/, 'Registered connector missing from list');

      assertStatus((await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/sync`, {
        connectorId: reaperId, command: 'play',
      })).status, 200, 'OSC play');
      await osc.waitForMessage('/play', 3000);

      assertStatus((await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/sync`, {
        connectorId: reaperId, command: 'seek', timeSec: 4.5,
      })).status, 200, 'OSC seek');
      const seekMsg = await osc.waitForMessage('/time', 3000);
      assert.ok(seekMsg.args.length >= 1 && Math.abs(Number(seekMsg.args[0]) - 4.5) < 0.1, `Expected /time ~4.5, got ${JSON.stringify(seekMsg)}`);

      assertStatus((await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/sync`, {
        connectorId: reaperId, command: 'trackParam', trackIndex: 1, param: 'volume', value: 0.75,
      })).status, 200, 'OSC trackParam');
      const volMsg = await osc.waitForMessage('/track/1/volume', 3000);
      assert.ok(volMsg.args.length >= 1 && Math.abs(Number(volMsg.args[0]) - 0.75) < 0.05, `Expected /track/1/volume ~0.75, got ${JSON.stringify(volMsg)}`);

      // AbletonOSC preset
      const regAbleton = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/connectors`, {
        name: 'Ableton Test',
        dawPreset: 'ableton',
        transport: 'osc',
        host: '127.0.0.1',
        sendPort: osc.port,
      });
      assertStatus(regAbleton.status, [200, 201], 'Register AbletonOSC connector');
      const abletonId = extractId(regAbleton.data) ?? regAbleton.data?.connector?.id;
      assertStatus((await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/sync`, {
        connectorId: abletonId, command: 'play',
      })).status, 200, 'AbletonOSC play');
      await osc.waitForMessage('/live/song/start_playing', 3000);
    } finally {
      await osc.close();
    }
  }),

  t('T1-E5', 'E', ['F20', 'F27'], 'Persist mix bus parameters and round-trip import bounced 48kHz WAV mixdown', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T1-E5 Mix & Mixdown Import' });
    const mixRes = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/mix`, {
      buses: {
        dialogue: { volumeDb: -2, pan: 0, eq: { lowDb: -3, midDb: 2, highDb: 1 } },
        music: { volumeDb: -12, muted: false },
      },
    });
    assertStatus(mixRes.status, [200, 201], 'POST /daw/mix');

    const findBuses = (obj) =>
      obj?.buses ?? obj?.mixBuses ?? obj?.mix?.buses ?? obj?.dawMix?.buses ?? obj?.timeline?.buses ?? obj?.timeline?.mix?.buses ?? obj?.project?.mix?.buses ?? obj?.project?.buses;

    let persistedBuses = findBuses(mixRes.data);
    if (!persistedBuses) {
      const tlCheck = await http.getJson(`/api/projects/${encodeURIComponent(projectId)}/timeline`);
      assertStatus(tlCheck.status, 200, 'GET timeline to verify persisted mix buses');
      persistedBuses = findBuses(tlCheck.data);
    }
    if (!persistedBuses) {
      const projCheck = await http.getJson(`/api/projects/${encodeURIComponent(projectId)}`);
      assertStatus(projCheck.status, 200, 'GET project to verify persisted mix buses');
      persistedBuses = findBuses(projCheck.data);
    }
    assert.ok(persistedBuses && typeof persistedBuses === 'object', 'Mix bus state was not returned or persisted');
    const dlgBus = Array.isArray(persistedBuses)
      ? persistedBuses.find((b) => String(b.id ?? b.name ?? b.bus ?? '').toLowerCase() === 'dialogue')
      : persistedBuses.dialogue;
    const musBus = Array.isArray(persistedBuses)
      ? persistedBuses.find((b) => String(b.id ?? b.name ?? b.bus ?? '').toLowerCase() === 'music')
      : persistedBuses.music;
    assert.ok(dlgBus && Number(dlgBus.volumeDb) === -2, `Expected persisted dialogue.volumeDb === -2, got ${JSON.stringify(dlgBus)}`);
    assert.ok(musBus && Number(musBus.volumeDb) === -12, `Expected persisted music.volumeDb === -12, got ${JSON.stringify(musBus)}`);

    const wavBuf = makeSyntheticWav(2, 48000);
    const fd = new FormData();
    fd.append('file', new Blob([wavBuf], { type: 'audio/wav' }), 'master-mixdown.wav');
    fd.append('label', 'Master Mixdown v1');

    let impRes = await http.postMultipart(`/api/projects/${encodeURIComponent(projectId)}/daw/import-mixdown`, fd);
    if (impRes.status === 415 || impRes.status === 400) {
      impRes = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/import-mixdown`, {
        filename: 'master-mixdown.wav',
        mimeType: 'audio/wav',
        contentBase64: wavBuf.toString('base64'),
        label: 'Master Mixdown v1',
      });
    }
    assertStatus(impRes.status, [200, 201], 'POST /daw/import-mixdown');
    const assetId = extractAssetId(impRes.data);
    assert.ok(assetId, 'import-mixdown must return assetId');

    const rawDur = impRes.data?.durationSec ?? impRes.data?.asset?.durationSec;
    if (rawDur !== undefined && rawDur !== null) {
      const dur = Number(rawDur);
      assert.ok(Number.isFinite(dur) && dur >= 1.5 && dur <= 2.5, `Expected mixdown durationSec ~2.0s, got ${rawDur}`);
    }

    const dl = await http.getBuffer(`/api/assets/${encodeURIComponent(assetId)}/content`);
    assertStatus(dl.status, 200, 'GET imported mixdown WAV content');
    validateWav(dl.buffer, { expectedSampleRate: 48000, minDurationSec: 1.5, maxDurationSec: 2.5 });

    const tlRes = await http.getJson(`/api/projects/${encodeURIComponent(projectId)}/timeline`);
    assertStatus(tlRes.status, 200, 'GET timeline after mixdown import');
    const timeline = extractTimeline(tlRes.data);
    const tracks = Array.isArray(timeline.tracks) ? timeline.tracks : [];
    const hasClip = tracks.some(
      (tr) => Array.isArray(tr.clips) && tr.clips.some((c) => (c.assetId ?? c.mediaAssetId) === assetId)
    );
    assert.ok(hasClip, `Imported mixdown assetId "${assetId}" not found in any timeline track clip: ${JSON.stringify(tracks).slice(0, 400)}`);
  }),

  t('T1-E6', 'E', ['F27'], 'Playwright Desktop (1440x900) Audio / DAW Mixer view renders all 5 channel strips', async ({ baseUrl, http, getBrowser }) => {
    const { projectId } = await createProjectWithShots(http, { title: 'T1-E6 Mixer UI' });
    const dx = await generateLocalMedia(http, projectId, { kind: 'audio', audioSubtype: 'dialogue_tts', prompt: 'Test', durationSec: 2 });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'add_clip', trackKind: 'dialogue', assetId: dx.assetId, startSec: 0, durationSec: 2,
    });

    const browser = await getBrowser();
    await browser.openDesktop();
    try {
      await browser.goto(`${baseUrl}/?projectId=${encodeURIComponent(projectId)}`);
      await clickMatchingControl(browser, [/audio|daw|mixer/i], { label: 'Audio/DAW Mixer nav tab' });
      await browser.waitForText('Dialogue', { timeoutMs: 10_000 });
      const bodyText = await browser.evaluate(() => document.body.innerText);
      for (const bus of ['Dialogue', 'SFX', 'Ambience', 'Music', 'Master']) {
        assert.match(bodyText, new RegExp(bus, 'i'), `Audio/DAW Mixer missing "${bus}" channel strip`);
      }
      const diag = await browser.getDiagnostics();
      assert.equal(diag.pageErrors.length, 0, `Mixer UI pageErrors: ${diag.pageErrors.join('; ')}`);
      assert.equal(diag.consoleErrors.length, 0, `Mixer UI consoleErrors: ${diag.consoleErrors.join('; ')}`);
    } finally {
      await browser.closeContext();
    }
  }),

  // ==========================================================================
  // AREA F: Backend API, Persistence, Chat Composer & Dual MCP (6 tests)
  // ==========================================================================
  t('T1-F1', 'F', ['F21'], 'Health check + full Project CRUD lifecycle (create, list, get, patch, delete)', async ({ http }) => {
    const health = await http.getJson('/api/health');
    assertStatus(health.status, 200, 'GET /api/health');
    assert.equal(health.data?.status, 'ok');
    assert.equal(health.data?.ffmpegAvailable, true, 'ffmpegAvailable must be true');
    assert.equal(health.data?.ffprobeAvailable, true, 'ffprobeAvailable must be true');
    assert.ok(typeof health.data?.version === 'string' && health.data.version.length > 0, 'version missing');
    assert.ok(Array.isArray(health.data?.providersReady) && health.data.providersReady.includes('local-deterministic'));

    const { projectId } = await createProject(http, { title: 'Neon Rain QA', targetModelProfile: 'seedance-2.5' });
    const listRes = await http.getJson('/api/projects');
    assertStatus(listRes.status, 200, 'GET /api/projects');
    assert.ok(JSON.stringify(listRes.data).includes(projectId), 'Created project missing from list');

    const patchRes = await http.patchJson(`/api/projects/${encodeURIComponent(projectId)}`, {
      title: 'Neon Rain Director Cut',
    });
    assertStatus(patchRes.status, 200, 'PATCH /api/projects/:id');
    const getRes = await http.getJson(`/api/projects/${encodeURIComponent(projectId)}`);
    assertStatus(getRes.status, 200, 'GET /api/projects/:id after patch');
    assert.equal(extractProject(getRes.data).title, 'Neon Rain Director Cut', 'Patched title did not persist');

    const delRes = await http.deleteJson(`/api/projects/${encodeURIComponent(projectId)}`);
    assertStatus(delRes.status, [200, 204], 'DELETE /api/projects/:id');
    const afterDel = await http.getJson(`/api/projects/${encodeURIComponent(projectId)}`);
    assertStatus(afterDel.status, 404, 'GET deleted project must return 404');
  }),

  t('T1-F2', 'F', ['F21'], 'OpenAPI 3.1 JSON & YAML schema compliance (<=30 ops, unique operationId, consequential)', async ({ http }) => {
    const jsonRes = await http.getJson('/api/openapi.json');
    assertStatus(jsonRes.status, 200, 'GET /api/openapi.json');
    validateOpenApi31(jsonRes.data);

    const yamlRes = await http.request('GET', '/api/openapi.yaml');
    assertStatus(yamlRes.status, 200, 'GET /api/openapi.yaml');
    const yamlText = yamlRes.text();
    assert.match(yamlText, /openapi:\s*["']?3\.1\./, 'openapi.yaml must declare OpenAPI 3.1.x');
    assert.match(yamlText, /x-openai-isConsequential:/, 'openapi.yaml missing x-openai-isConsequential');
  }),

  t('T1-F3', 'F', ['F23'], 'LLM Director Chat Composer (deterministic fallback) JSON & SSE modes mutate project state', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T1-F3 Chat Composer' });
    const promptMsg =
      'Parse this screenplay and generate a Seedance 2.5 shot list with sound spotting:\n\nINT. ALLEY - NIGHT\n\nMARA\nLet\'s move.';

    const chatRes = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/chat`, {
      message: promptMsg,
      provider: 'deterministic',
    });
    assertStatus(chatRes.status, 200, 'POST /chat (JSON)');
    const reply = extractChatReply(chatRes.data);
    assert.ok(reply.length > 10, 'Chat reply must be non-empty');
    const toolCalls = extractToolCalls(chatRes.data);
    assert.ok(toolCalls.length >= 1, `Expected >= 1 executed toolCalls in Chat response, got ${JSON.stringify(chatRes.data)}`);

    const projAfter = await http.getJson(`/api/projects/${encodeURIComponent(projectId)}`);
    assertStatus(projAfter.status, 200, 'GET project after chat');
    assert.ok(extractScenes(projAfter.data).length >= 1, 'Chat Composer must persist parsed scenes');
    assert.ok(extractShots(projAfter.data).length >= 1, 'Chat Composer must persist generated shots');

    // SSE mode
    const sseRes = await http.postSse(`/api/projects/${encodeURIComponent(projectId)}/chat`, {
      message: 'Compile Shot 1A for Seedance 2.5',
      provider: 'deterministic',
      stream: true,
    });
    assertStatus(sseRes.status, 200, 'POST /chat (SSE)');
    assert.ok(
      sseRes.events.length >= 1 || sseRes.rawText.trim().length > 0,
      'SSE chat response returned empty body/events'
    );
  }),

  t('T1-F4', 'F', ['F22'], 'MCP Stdio binary exposes exact 18 canonical tools, resources, prompts & executes calls', async ({ baseUrl, repoRoot }) => {
    const client = new McpStdioClient({ baseUrl, repoRoot });
    try {
      await client.initialize();
      const tools = await client.listTools();
      assertExactSet(
        tools.map((x) => x.name),
        CANONICAL_18_TOOL_NAMES,
        'MCP stdio tools/list'
      );

      const resourcesRes = await client.listResources();
      assert.ok(!resourcesRes.error, `resources/list returned JSON-RPC error: ${JSON.stringify(resourcesRes.error)}`);
      assert.ok(Array.isArray(resourcesRes.resources), 'resources/list must return array');
      const promptsRes = await client.listPrompts();
      assert.ok(!promptsRes.error, `prompts/list returned JSON-RPC error: ${JSON.stringify(promptsRes.error)}`);
      assert.ok(Array.isArray(promptsRes.prompts), 'prompts/list must return array');

      const wfCall = await client.callTool('list_workflows', {});
      const wfPayload = extractMcpToolPayload(wfCall);
      assert.equal(wfPayload.isError, false, `list_workflows returned error: ${wfPayload.text}`);
      assert.match(wfPayload.text, /screenplay-breakdown/i, 'MCP list_workflows missing built-in workflow');

      const provCall = await client.callTool('list_media_providers', {});
      const provPayload = extractMcpToolPayload(provCall);
      assert.equal(provPayload.isError, false, `list_media_providers returned error: ${provPayload.text}`);
      assert.match(provPayload.text, /local-deterministic/i, 'MCP list_media_providers missing local-deterministic');
    } finally {
      await client.close();
    }
  }),

  t('T1-F5', 'F', ['F22'], 'Stateless Streamable HTTP POST /mcp initialize, tools/list (18 tools) & live tools/call', async ({ http, mcpHttp }) => {
    const { projectId, firstShotId } = await createProjectWithShots(http, { title: 'T1-F5 HTTP MCP' });

    const init = await mcpHttp.initialize({ withAcceptHeader: true });
    assertStatus(init.status, 200, 'POST /mcp initialize');
    assert.ok(!init.error, `POST /mcp initialize error: ${JSON.stringify(init.error)}`);

    const list = await mcpHttp.listTools({ withAcceptHeader: true });
    assertStatus(list.status, 200, 'POST /mcp tools/list');
    assertExactSet(
      (list.result?.tools ?? []).map((x) => x.name),
      CANONICAL_18_TOOL_NAMES,
      'HTTP /mcp tools/list'
    );

    const stateCall = await mcpHttp.callTool('get_project_state', { projectId }, { withAcceptHeader: true });
    assertStatus(stateCall.status, 200, 'POST /mcp get_project_state');
    const statePayload = extractMcpToolPayload(stateCall);
    assert.equal(statePayload.isError, false, `get_project_state failed: ${statePayload.text}`);
    assert.ok(statePayload.text.includes(projectId) || statePayload.text.includes('T1-F5 HTTP MCP'));

    const compileCall = await mcpHttp.callTool(
      'compile_seedance_prompt',
      { projectId, shotId: firstShotId },
      { withAcceptHeader: true }
    );
    assertStatus(compileCall.status, 200, 'POST /mcp compile_seedance_prompt');
    assert.equal(extractMcpToolPayload(compileCall).isError, false, 'compile_seedance_prompt via /mcp failed');
  }),

  t('T1-F6', 'F', ['F21', 'F24'], 'Kimi K Mobile bridge: 6-digit pairing, /share-intake & authenticated webhook', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T1-F6 Mobile Bridge' });

    const pairRes = await http.postJson('/api/mobile/bridge/pair', {
      projectId,
      deviceLabel: 'Kimi K Phone QA',
    });
    assertStatus(pairRes.status, [200, 201], 'POST /api/mobile/bridge/pair');
    const code = String(pairRes.data?.pairingCode ?? pairRes.data?.code ?? '');
    const token = pairRes.data?.token ?? pairRes.data?.authToken ?? pairRes.data?.bearerToken;
    assert.match(code, /^\d{6}$/, `Expected 6-digit pairing code, got "${code}"`);
    assert.ok(typeof token === 'string' && token.length >= 8, 'Pairing must issue auth token');

    const fd = new FormData();
    fd.append('title', 'Kimi Draft');
    fd.append('text', 'EXT. BRIDGE - DAWN\n\nKAI\nTime to go.');
    const intakeRes = await http.postMultipart('/share-intake', fd);
    assertStatus(intakeRes.status, [200, 201, 302, 303], 'POST /share-intake');

    const hookRes = await http.postJson(
      '/api/mobile/bridge/webhook',
      { projectId, action: 'parse_screenplay', format: 'fountain', content: 'EXT. BRIDGE - DAWN\n\nKAI\nTime to go.' },
      { headers: { Authorization: `Bearer ${token}` } }
    );
    assertStatus(hookRes.status, [200, 201], 'Authenticated mobile bridge webhook');

    const projAfter = await http.getJson(`/api/projects/${encodeURIComponent(projectId)}`);
    assertStatus(projAfter.status, 200, 'GET project after authenticated mobile bridge webhook');
    const scenesAfter = extractScenes(projAfter.data);
    assert.ok(scenesAfter.length >= 1, 'Authenticated parse_screenplay webhook did not persist scenes');
    const projRaw = JSON.stringify(projAfter.data);
    assert.match(projRaw, /BRIDGE/i, 'Persisted project missing BRIDGE scene from mobile webhook');
    assert.match(projRaw, /KAI/i, 'Persisted project missing KAI character from mobile webhook');
  }),

  // ==========================================================================
  // AREA G: Pluggable Workflow DAG Engine & Built-In Workflows (5 tests)
  // ==========================================================================
  t('T1-G1', 'G', ['F14', 'F25'], 'List all 10 built-in Seedance filmmaking workflows', async ({ http }) => {
    const res = await http.getJson('/api/workflows');
    assertStatus(res.status, 200, 'GET /api/workflows');
    const workflows = extractWorkflows(res.data);
    const byId = new Map(workflows.map((w) => [w.id ?? w.metadata?.id, w]));
    for (const id of BUILTIN_10_WORKFLOW_IDS) {
      const wf = byId.get(id);
      assert.ok(wf, `Missing built-in workflow "${id}"`);
      assert.ok(wf.name || wf.metadata?.name, `Workflow "${id}" missing name`);
      assert.ok(Array.isArray(wf.steps) && wf.steps.length > 0, `Workflow "${id}" missing steps`);
    }
  }),

  t('T1-G2', 'G', ['F14', 'F25'], 'Run built-in workflows screenplay-breakdown -> coverage-shot-planner -> seedance-2-5-director', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T1-G2 Built-in Workflow Chain' });

    for (const [wfId, inputs] of [
      ['screenplay-breakdown', { projectId, format: 'fountain', content: FIX_FOUNTAIN_FULL }],
      ['coverage-shot-planner', { projectId, targetModelProfile: 'seedance-2.5' }],
      ['seedance-2-5-director', { projectId }],
    ]) {
      const runRes = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/workflows/${encodeURIComponent(wfId)}/run`, {
        inputs,
      });
      assertStatus(runRes.status, [200, 201, 202], `Run built-in workflow ${wfId}`);
      const trace = runRes.data?.trace ?? runRes.data;
      assert.equal(trace.status, 'completed', `Workflow ${wfId} status must be "completed", got "${trace.status}"`);
      assert.ok(Array.isArray(trace.steps) && trace.steps.length > 0, `Workflow ${wfId} trace missing steps`);
    }

    const proj = await http.getJson(`/api/projects/${encodeURIComponent(projectId)}`);
    assert.ok(extractShots(proj.data).length >= 1, 'Built-in workflow chain must populate shots');
  }),

  t('T1-G3', 'G', ['F14', 'F25'], 'Register and execute custom pluggable workflow DAG (REST + MCP visibility)', async ({ http, mcpHttp }) => {
    const { projectId } = await createProject(http, { title: 'T1-G3 Custom Workflow' });
    await parseProjectScript(http, projectId, { format: 'fountain', content: FIX_FOUNTAIN_FULL });

    const regRes = await http.postJson('/api/workflows', FIX_WORKFLOW_CUSTOM);
    assertStatus(regRes.status, [200, 201], 'Register custom workflow com.qa.commercial-30s');

    const listRes = await http.getJson('/api/workflows');
    const ids = extractWorkflows(listRes.data).map((w) => w.id ?? w.metadata?.id);
    assert.ok(ids.includes('com.qa.commercial-30s'), 'Custom workflow missing from GET /api/workflows');

    const mcpList = await mcpHttp.callTool('list_workflows', {}, { withAcceptHeader: true });
    assert.ok(extractMcpToolPayload(mcpList).text.includes('com.qa.commercial-30s'), 'Custom workflow missing from MCP list_workflows');

    const runRes = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/workflows/com.qa.commercial-30s/run`,
      { inputs: { projectId, productImageUrl: 'https://assets.example.com/watch.png', targetModel: 'seedance-2.5' } }
    );
    assertStatus(runRes.status, [200, 201, 202], 'Run custom workflow com.qa.commercial-30s');
    const trace = runRes.data?.trace ?? runRes.data;
    assert.equal(trace.status, 'completed', `Expected custom workflow completed, got ${JSON.stringify(trace)}`);
  }),

  t('T1-G4', 'G', ['F14', 'F25'], 'Auto-discovered custom sample workflow + branch condition + human_gate checkpoint', async ({ http }) => {
    const listRes = await http.getJson('/api/workflows');
    assertStatus(listRes.status, 200, 'GET /api/workflows');
    const workflows = extractWorkflows(listRes.data);
    assert.ok(workflows.length >= 11, `Expected >= 11 workflows (10 built-ins + shipped sample custom workflow), got ${workflows.length}`);

    const { projectId } = await createProject(http, { title: 'T1-G4 Branch & Human Gate' });
    const branchGateWf = {
      apiVersion: 'seedance-studio/v1',
      kind: 'WorkflowPlugin',
      metadata: { id: 'com.qa.branch-gate-test', name: 'Branch & Gate QA', version: '1.0.0' },
      permissions: ['project:read'],
      inputs: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          duration: { type: 'number', default: 10 },
          needs4K: { type: 'boolean', default: true },
        },
      },
      steps: [
        {
          id: 'route_4k',
          type: 'branch',
          condition: '{{inputs.duration <= 15 && inputs.needs4K}}',
          thenBranch: { selectedModel: 'seedance-2.0' },
          elseBranch: { selectedModel: 'seedance-2.5' },
        },
        {
          id: 'director_approval',
          type: 'human_gate',
          dependsOn: ['route_4k'],
          prompt: 'Approve 4K model selection before render',
        },
      ],
    };
    const reg = await http.postJson('/api/workflows', branchGateWf);
    assertStatus(reg.status, [200, 201], 'Register branch+human_gate workflow');

    const run = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/workflows/com.qa.branch-gate-test/run`, {
      inputs: { projectId, duration: 10, needs4K: true },
    });
    assertStatus(run.status, [200, 201, 202], 'Run branch+human_gate workflow');
    const trace = run.data?.trace ?? run.data;
    assert.match(String(trace.status ?? ''), /completed|paused|awaiting_approval|waiting_human/i, `Unexpected branch/gate status: ${trace.status}`);
    assert.match(JSON.stringify(trace), /seedance-2\.0/, 'Branch condition should select seedance-2.0 for <=15s + needs4K');
  }),

  t('T1-G5', 'G', ['F14', 'F22'], '18-tool schema parity across live MCP, OpenAPI 3.1 & all 4 platform tool specs', async ({ http, mcpHttp, repoRoot }) => {
    const mcpList = await mcpHttp.listTools({ withAcceptHeader: true });
    assertStatus(mcpList.status, 200, 'MCP tools/list');
    assertExactSet((mcpList.result?.tools ?? []).map((x) => x.name), CANONICAL_18_TOOL_NAMES, 'MCP tools');

    const openapi = (await http.getJson('/api/openapi.json')).data;
    const oaiCheck = validateOpenApi31(openapi);
    for (const tool of CANONICAL_18_TOOLS) {
      assert.ok(oaiCheck.opMeta.has(tool.name), `OpenAPI missing canonical operationId "${tool.name}"`);
      assert.equal(
        oaiCheck.opMeta.get(tool.name)['x-openai-isConsequential'],
        tool.consequential,
        `OpenAPI consequential flag mismatch for ${tool.name}`
      );
    }

    const platformToolFiles = [
      ['Claude anthropic-tools.json', path.join(resolvePluginDir('claude', repoRoot), 'anthropic-tools.json')],
      ['ChatGPT openai-tools.json', path.join(resolvePluginDir('chatgpt', repoRoot), 'openai-tools.json')],
      ['Gemini gemini-tools.json', path.join(resolvePluginDir('gemini', repoRoot), 'gemini-tools.json')],
      ['Kimi kimi-tools.json', path.join(resolvePluginDir('kimi-mobile', repoRoot), 'kimi-tools.json')],
    ];
    for (const [label, filePath] of platformToolFiles) {
      assert.ok(fs.existsSync(filePath), `Missing platform tool manifest: ${filePath}`);
      const doc = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      assertExactSet(extractManifestToolNames(doc), CANONICAL_18_TOOL_NAMES, label);
    }
  }),

  // ==========================================================================
  // AREA H: 5-Platform Plugin Packs & Responsive Visual AI Studio UI (5 tests)
  // ==========================================================================
  t('T1-H1', 'H', ['F24'], 'Run scripts/validate-plugins.mjs & verify all 5 platform packs + API endpoints', async ({ http, repoRoot }) => {
    const validatorPath = path.join(repoRoot, 'scripts', 'validate-plugins.mjs');
    assert.ok(fs.existsSync(validatorPath), `Missing validator script: ${validatorPath}`);
    execFileSync(process.execPath, [validatorPath], { cwd: repoRoot, stdio: 'pipe', timeout: 20_000 });

    for (const platform of ['antigravity', 'claude', 'chatgpt', 'gemini', 'kimi-mobile']) {
      const res = await http.getJson(`/api/plugins/${platform}`);
      assertStatus(res.status, 200, `GET /api/plugins/${platform}`);
      assert.ok(res.data && Object.keys(res.data).length > 0, `/api/plugins/${platform} returned empty metadata`);
    }

    const requiredDiskFiles = [
      path.join(repoRoot, '.agents', 'skills', 'seedance-director', 'SKILL.md'),
      path.join(repoRoot, '.agents', 'mcp_config.json'),
      path.join(resolvePluginDir('antigravity', repoRoot), '.antigravity-plugin', 'plugin.json'),
      path.join(resolvePluginDir('claude', repoRoot), '.claude-plugin', 'plugin.json'),
      path.join(resolvePluginDir('claude', repoRoot), '.mcp.json'),
      path.join(resolvePluginDir('claude', repoRoot), 'claude_desktop_config.json'),
      path.join(resolvePluginDir('claude', repoRoot), 'anthropic-tools.json'),
      path.join(resolvePluginDir('chatgpt', repoRoot), 'gpt-instructions.md'),
      path.join(resolvePluginDir('chatgpt', repoRoot), 'mcp.json'),
      path.join(resolvePluginDir('chatgpt', repoRoot), 'openai-tools.json'),
      path.join(resolvePluginDir('gemini', repoRoot), 'gemini-extension.json'),
      path.join(resolvePluginDir('gemini', repoRoot), 'GEMINI.md'),
      path.join(resolvePluginDir('gemini', repoRoot), 'gemini-tools.json'),
      path.join(resolvePluginDir('kimi-mobile', repoRoot), 'kimi-tools.json'),
      path.join(resolvePluginDir('kimi-mobile', repoRoot), 'kimi-mcp.json'),
      path.join(resolvePluginDir('kimi-mobile', repoRoot), 'kimi-plus-prompt.md'),
    ];
    for (const fp of requiredDiskFiles) {
      assert.ok(fs.existsSync(fp), `Required plugin file missing on disk: ${fp}`);
    }
    const chatgptDir = resolvePluginDir('chatgpt', repoRoot);
    assert.ok(
      fs.existsSync(path.join(chatgptDir, 'openapi.json')) || fs.existsSync(path.join(chatgptDir, 'openapi.yaml')),
      'Missing plugins/chatgpt/openapi.json or openapi.yaml'
    );
    const geminiCmdDir = path.join(resolvePluginDir('gemini', repoRoot), 'commands');
    assert.ok(
      fs.existsSync(geminiCmdDir) && fs.readdirSync(geminiCmdDir).some((f) => f.endsWith('.toml')),
      'Missing plugins/gemini/commands/*.toml'
    );
  }),

  t('T1-H2', 'H', ['F26'], 'Playwright Desktop (1440x900) 3-pane AI Studio renders all 7 workspace views cleanly', async ({ baseUrl, getBrowser }) => {
    const browser = await getBrowser();
    await browser.openDesktop();
    try {
      await browser.goto(`${baseUrl}/`);
      await browser.waitForSelector('main', { timeoutMs: 12_000 });
      const layout0 = await browser.checkLayout();
      assert.equal(layout0.hasHorizontalOverflow, false, `Desktop initial overflow: ${layout0.scrollWidth} > ${layout0.innerWidth}`);
      assert.ok(layout0.landmarks.nav >= 1, 'Desktop Studio missing <nav> rail');

      const views = [
        [/screenplay|script/i, 'Screenplay'],
        [/shot\s*list|shots|seedance/i, 'Shot List'],
        [/media\s*lab|media/i, 'Media Lab'],
        [/video\s*editor|editor|timeline/i, 'Video Editor'],
        [/audio|daw|mixer/i, 'Audio/DAW Mixer'],
        [/workflows/i, 'Workflows'],
        [/plugins|platforms/i, 'Platform Plugins'],
      ];
      for (const [rx, label] of views) {
        await clickMatchingControl(browser, [rx], { label: `${label} view tab` });
        const layout = await browser.checkLayout();
        assert.equal(layout.hasHorizontalOverflow, false, `Desktop overflow on ${label}: ${layout.scrollWidth} > ${layout.innerWidth}`);
      }
      const diag = await browser.getDiagnostics();
      assert.equal(diag.pageErrors.length, 0, `Desktop pageErrors: ${diag.pageErrors.join('; ')}`);
      assert.equal(diag.consoleErrors.length, 0, `Desktop consoleErrors: ${diag.consoleErrors.join('; ')}`);
    } finally {
      await browser.closeContext();
    }
  }),

  t('T1-H3', 'H', ['F26', 'F23'], 'Playwright Desktop interactive screenplay parse, shot compile & Chat Composer flow', async ({ baseUrl, getBrowser }) => {
    const browser = await getBrowser();
    await browser.openDesktop();
    try {
      await browser.goto(`${baseUrl}/`);
      await browser.waitForSelector('textarea', { timeoutMs: 12_000 });
      await browser.fill('textarea', FIX_FOUNTAIN_FULL);
      await clickMatchingControl(browser, [/parse|breakdown/i], { label: 'Parse Screenplay button' });
      await browser.waitForText('MARA', { timeoutMs: 12_000 });

      await clickMatchingControl(browser, [/shot\s*list|shots/i], { label: 'Shot List tab' });
      await clickMatchingControl(browser, [/generate\s*shots|generate/i], { label: 'Generate Shots button' });
      await browser.waitForText('1A', { timeoutMs: 12_000 });

      // Send prompt in Right Chat Composer
      const chatInputSelector = await browser.evaluate(() => {
        const inputs = [...document.querySelectorAll('textarea, input[type="text"], input:not([type])')];
        for (const el of inputs) {
          const ph = `${el.getAttribute('placeholder') || ''} ${el.getAttribute('aria-label') || ''}`;
          if (/chat|director|ask|compose|message/i.test(ph)) {
            el.setAttribute('data-e2e-chat', 'input');
            return '[data-e2e-chat="input"]';
          }
        }
        return null;
      });
      assert.ok(chatInputSelector, 'Could not locate Director Chat Composer input on desktop');
      await submitChatAndAwaitReply(
        browser,
        chatInputSelector,
        'Audit Shot 1A for Seedance 2.5 best practices',
        { timeoutMs: 12_000 }
      );

      const diag = await browser.getDiagnostics();
      assert.equal(diag.pageErrors.length, 0, `Interactive UI pageErrors: ${diag.pageErrors.join('; ')}`);
      assert.equal(diag.consoleErrors.length, 0, `Interactive UI consoleErrors: ${diag.consoleErrors.join('; ')}`);
    } finally {
      await browser.closeContext();
    }
  }),

  t('T1-H4', 'H', ['F26'], 'Playwright Mobile (390x844 hasTouch) single-pane layout, bottom nav & slide-over drawers', async ({ baseUrl, getBrowser }) => {
    const browser = await getBrowser();
    await browser.openMobile();
    try {
      await browser.goto(`${baseUrl}/`);
      await browser.waitForSelector('nav', { timeoutMs: 12_000 });
      const layout0 = await browser.checkLayout();
      assert.equal(layout0.hasHorizontalOverflow, false, `Mobile initial overflow: ${layout0.scrollWidth} > ${layout0.innerWidth}`);
      assert.ok(layout0.maxTouchPoints >= 1, 'Mobile context should have touch enabled');

      for (const [rx, label] of [
        [/script|screenplay/i, 'Script'],
        [/shots/i, 'Shots'],
        [/editor|video/i, 'Editor'],
        [/mixer|audio|daw/i, 'Mixer'],
        [/more|plugins|menu/i, 'More/Plugins'],
      ]) {
        await clickMatchingControl(browser, [rx], { tap: true, label: `Mobile tab ${label}` });
        const layout = await browser.checkLayout();
        assert.equal(layout.hasHorizontalOverflow, false, `Mobile overflow on ${label}: ${layout.scrollWidth} > ${layout.innerWidth}`);
      }

      // Open Chat drawer on mobile
      await clickMatchingControl(browser, [/chat|director|assistant/i], { tap: true, label: 'Mobile Chat Drawer trigger' });
      const chatLayout = await browser.checkLayout();
      assert.equal(chatLayout.hasHorizontalOverflow, false, 'Mobile overflow with Chat drawer open');

      const diag = await browser.getDiagnostics();
      assert.equal(diag.pageErrors.length, 0, `Mobile pageErrors: ${diag.pageErrors.join('; ')}`);
      assert.equal(diag.consoleErrors.length, 0, `Mobile consoleErrors: ${diag.consoleErrors.join('; ')}`);
    } finally {
      await browser.closeContext();
    }
  }),

  t('T1-H5', 'H', ['F24', 'F26'], 'PWA manifest.webmanifest, Service Worker /sw.js & Mobile /?import=<base64url> deep link', async ({ baseUrl, http, getBrowser }) => {
    const manRes = await http.request('GET', '/manifest.webmanifest');
    assertStatus(manRes.status, 200, 'GET /manifest.webmanifest');
    assert.match(manRes.contentType, /application\/manifest\+json/i, `Expected application/manifest+json, got "${manRes.contentType}"`);
    validatePwaManifest(manRes.json());

    const swRes = await http.request('GET', '/sw.js');
    assertStatus(swRes.status, 200, 'GET /sw.js');
    assert.ok(swRes.text().length > 20, '/sw.js must return non-empty service worker JavaScript');

    const sampleScene = 'INT. DEEP LINK STUDIO - NIGHT\n\nKAI\nImported straight from Kimi mobile.';
    const encoded = Buffer.from(sampleScene, 'utf8').toString('base64url');
    const browser = await getBrowser();
    await browser.openMobile();
    try {
      await browser.goto(`${baseUrl}/?import=${encoded}`);
      await browser.waitForFunction(
        "() => (document.body.innerText + ' ' + [...document.querySelectorAll('textarea')].map(t => t.value).join(' ')).includes('DEEP LINK STUDIO')",
        undefined,
        { timeoutMs: 12_000 }
      );
      const diag = await browser.getDiagnostics();
      assert.equal(diag.pageErrors.length, 0, `Deep-link pageErrors: ${diag.pageErrors.join('; ')}`);
      assert.equal(diag.consoleErrors.length, 0, `Deep-link consoleErrors: ${diag.consoleErrors.join('; ')}`);
    } finally {
      await browser.closeContext();
    }
  }),
];
