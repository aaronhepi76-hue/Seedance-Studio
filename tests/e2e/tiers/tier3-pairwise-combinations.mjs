import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  assertStatus,
  extractApiPayload,
  extractAssetId,
  extractChatReply,
  extractCompiledPrompt,
  extractId,
  extractLintIssues,
  extractProviders,
  extractScenes,
  extractShotId,
  extractShots,
  extractSpottingSheet,
  extractTimeline,
  extractToolCalls,
  extractVisualBible,
  fetchArtifactBuffer,
  fetchArtifactText,
  sha256Hex,
} from '../lib/extractors.mjs';
import { loadFixture, makeSyntheticPng, makeSyntheticWav } from '../lib/fixtures.mjs';
import { HttpClient } from '../lib/http-client.mjs';
import { extractMcpToolPayload, McpStdioClient } from '../lib/mcp-client.mjs';
import { spawnIsolatedServer } from '../lib/server-lifecycle.mjs';
import {
  assertExactSet,
  createProject,
  createProjectWithShots,
  extractManifestToolNames,
  generateLocalMedia,
  generateProjectShots,
  parseProjectScript,
  resolvePluginDir,
  withTempDir,
} from '../lib/test-helpers.mjs';
import {
  CANONICAL_18_TOOL_NAMES,
  CANONICAL_18_TOOLS,
  createOscLoopbackListener,
  validateDawProject,
  validateEdl,
  validateFcpxml,
  validateGeminiTools,
  validateMidi,
  validateMp4,
  validateOpenApi31,
  validateOtio,
  validatePng,
  validateRpp,
  validateSmpte24fps,
  validateSrt,
  validateStemsZip,
  validateWav,
} from '../lib/validators.mjs';

function t(id, area, features, name, run) {
  return { tier: 3, id, area, features, name, run };
}

export const TIER3_TESTS = [
  // T3-01
  t('T3-01', 'A+B+C+D', ['F2', 'F3', 'F10', 'F11', 'F18', 'F19', 'F21'], 'Fountain -> Visual Bible -> Seedance 2.5 Compile -> Local Media -> NLE Split/Crossfade/Title -> FFmpeg MP4', async ({ http }) => {
    const health = await http.getJson('/api/health');
    assertStatus(health.status, 200, 'GET /api/health');
    assert.equal(health.data?.ffmpegAvailable, true);
    assert.equal(health.data?.ffprobeAvailable, true);

    const { projectId } = await createProject(http, {
      title: 'T3-01 Fountain Pipeline',
      targetModelProfile: 'seedance-2.5',
      globalStyle: { aspectRatio: '16:9', fps: 24, resolution: '720p' },
    });
    await parseProjectScript(http, projectId, {
      format: 'fountain',
      content: loadFixture('sci-fi-short.fountain'),
    });

    const proj = (await http.getJson(`/api/projects/${encodeURIComponent(projectId)}`)).data;
    const vb = extractVisualBible(proj);
    const vbStr = JSON.stringify(vb);
    assert.match(vbStr, /MARA/i, 'VisualBible missing MARA');
    assert.match(vbStr, /THEO/i, 'VisualBible missing THEO');
    assert.ok((vb.locations ?? []).length >= 2, 'VisualBible expected >= 2 locations');
    assert.ok(extractScenes(proj).length >= 2, 'Expected >= 2 parsed scenes');

    const { shots } = await generateProjectShots(http, projectId, { targetModelProfile: 'seedance-2.5' });
    const shotA = extractShotId(shots[0]);

    const compA = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(shotA)}/compile`,
      {
        modelProfile: 'seedance-2.5',
        durationSec: 12,
        timedBeats: [
          { startSec: 0, endSec: 6, description: 'Mara grips the steel console under amber emergency strobes.' },
          { startSec: 6, endSec: 12, description: 'Theo steps out of the shadowed corridor.' },
        ],
        endState: 'Mara turns toward Theo holding the cobalt datacore.',
        multimodalRefs: [{ index: 1, role: 'reference_image', uri: 'https://assets.example.com/mara.png' }],
      }
    );
    assertStatus(compA.status, 200, 'Compile shotA');
    const promptA = extractCompiledPrompt(compA.data);
    assert.match(promptA, /\[0\s*[-–]\s*\d+s?\]/i, 'Compiled 2.5 prompt missing [0-Ns] beat');
    assert.match(promptA, /end\s*state/i, 'Compiled 2.5 prompt missing End state');
    assert.match(String(extractApiPayload(compA.data).model ?? ''), /^dreamina-seedance-2-5/i);

    const img = await generateLocalMedia(http, projectId, { kind: 'image', prompt: 'Orbital Relay 9 frame' });
    validatePng((await http.getBuffer(`/api/assets/${encodeURIComponent(img.assetId)}/content`)).buffer);

    const aud = await generateLocalMedia(http, projectId, { kind: 'audio', audioSubtype: 'dialogue_tts', prompt: 'That transponder burned up over Europa.', durationSec: 4 });
    validateWav((await http.getBuffer(`/api/assets/${encodeURIComponent(aud.assetId)}/content`)).buffer);

    const vidA = await generateLocalMedia(http, projectId, { kind: 'video', prompt: 'Shot A', durationSec: 4, resolution: '480p', generateAudio: true });
    const vidB = await generateLocalMedia(http, projectId, { kind: 'video', prompt: 'Shot B', durationSec: 4, resolution: '480p', generateAudio: true });
    const srcHashBefore = sha256Hex((await http.getBuffer(`/api/assets/${encodeURIComponent(vidA.assetId)}/content`)).buffer);

    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'add_clip', trackKind: 'video', assetId: vidA.assetId, startSec: 0, durationSec: 4, label: 'Shot A',
    });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'add_clip', trackKind: 'video', assetId: vidB.assetId, startSec: 4, durationSec: 4, label: 'Shot B',
    });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'add_clip', trackKind: 'dialogue', assetId: aud.assetId, startSec: 0, durationSec: 4, label: 'Dialogue A',
    });

    const tl1 = extractTimeline((await http.getJson(`/api/projects/${encodeURIComponent(projectId)}/timeline`)).data);
    const vidTrack1 = tl1.tracks.find((tr) => String(tr.kind ?? tr.type).toLowerCase() === 'video');
    const clipAId = vidTrack1.clips[0].clipId ?? vidTrack1.clips[0].id;
    const clipBId = vidTrack1.clips[1].clipId ?? vidTrack1.clips[1].id;

    assertStatus((await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'split', clipId: clipAId, splitTimeSec: 2.0,
    })).status, 200, 'Split clip A');

    const tl2 = extractTimeline((await http.getJson(`/api/projects/${encodeURIComponent(projectId)}/timeline`)).data);
    assert.equal(
      tl2.tracks.find((tr) => String(tr.kind ?? tr.type).toLowerCase() === 'video').clips.length,
      3,
      'Video track must have 3 clips after splitting clip A'
    );

    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'set_transition', clipId: clipBId, transitionIn: { type: 'crossfade', durationSec: 0.5 },
    });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'add_overlay', trackKind: 'subtitles', style: 'title', text: 'ORBITAL RELAY 9', position: 'bottom', startSec: 0.5, durationSec: 3,
    });

    const renderRes = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/render`, { format: 'mp4' }, { timeoutMs: 60_000 });
    assertStatus(renderRes.status, [200, 201, 202], 'Render MP4');
    const art = await fetchArtifactBuffer(http, renderRes, { timeoutMs: 60_000 });
    assert.ok(art.buffer.length > 1024);

    await withTempDir('seedance-t301-', async (dir) => {
      const mp4Path = path.join(dir, 't301.mp4');
      await fsp.writeFile(mp4Path, art.buffer);
      const probe = validateMp4(mp4Path, {
        expectedVideoCodec: 'h264',
        expectedAudioCodec: 'aac',
        requireAudio: true,
        minDurationSec: 3.0,
      });
      assert.equal(probe.videoStream.pix_fmt, 'yuv420p');
    });

    const srcHashAfter = sha256Hex((await http.getBuffer(`/api/assets/${encodeURIComponent(vidA.assetId)}/content`)).buffer);
    assert.equal(srcHashAfter, srcHashBefore, 'Source video asset mutated by FFmpeg render');
  }),

  // T3-02
  t('T3-02', 'B+E', ['F13', 'F20'], 'native_dialogue_sfx_no_bgm -> 24fps SMPTE Spotting -> .dawproject -> Round-Trip Mixdown WAV', async ({ http }) => {
    const { projectId, firstShotId } = await createProjectWithShots(http, {
      title: 'T3-02 DAW Round-Trip',
      targetModelProfile: 'seedance-2.5',
      content: loadFixture('sci-fi-short.fountain'),
      globalStyle: { fps: 24, audioMode: 'native_dialogue_sfx_no_bgm' },
    });

    const comp = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/compile`,
      { modelProfile: 'seedance-2.5', audioMode: 'native_dialogue_sfx_no_bgm' }
    );
    assertStatus(comp.status, 200, 'Compile native_dialogue_sfx_no_bgm');
    assert.match(extractCompiledPrompt(comp.data), /no\s*music|no\s*bgm/i);
    assert.equal(extractApiPayload(comp.data).generate_audio, true);

    const dx = await generateLocalMedia(http, projectId, { kind: 'audio', audioSubtype: 'dialogue_tts', prompt: 'Mara line', durationSec: 4 });
    const sfx = await generateLocalMedia(http, projectId, { kind: 'audio', audioSubtype: 'sfx', prompt: 'Hull creak', durationSec: 4 });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, { op: 'add_clip', trackKind: 'dialogue', assetId: dx.assetId, startSec: 0, durationSec: 4 });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, { op: 'add_clip', trackKind: 'sfx', assetId: sfx.assetId, startSec: 0, durationSec: 4 });

    const proj = (await http.getJson(`/api/projects/${encodeURIComponent(projectId)}`)).data;
    const cues = extractSpottingSheet(proj);
    assert.ok(cues.length > 0, 'Spotting sheet empty');
    const validStems = new Set(['DX', 'BG', 'FOLEY', 'SFX', 'MX']);
    for (const cue of cues) {
      validateSmpte24fps(cue.tcIn ?? cue.timecodeIn ?? cue.startTimecode);
      assert.ok(validStems.has(String(cue.stem ?? cue.category).toUpperCase()));
      if (cue.syncToleranceFrames !== undefined) assert.ok(Number(cue.syncToleranceFrames) <= 2);
    }

    const dpRes = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/export`, { format: 'dawproject' });
    assertStatus(dpRes.status, [200, 201, 202], 'Export .dawproject');
    validateDawProject((await fetchArtifactBuffer(http, dpRes)).buffer);

    const mixWav = makeSyntheticWav(6, 48000);
    const fd = new FormData();
    fd.append('file', new Blob([mixWav], { type: 'audio/wav' }), 'bounced-mix-6s.wav');
    let imp = await http.postMultipart(`/api/projects/${encodeURIComponent(projectId)}/daw/import-mixdown`, fd);
    if (imp.status === 415 || imp.status === 400) {
      imp = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/import-mixdown`, {
        filename: 'bounced-mix-6s.wav', mimeType: 'audio/wav', contentBase64: mixWav.toString('base64'),
      });
    }
    assertStatus(imp.status, [200, 201], 'Import 6s mixdown WAV');
    const assetId = extractAssetId(imp.data);
    assert.ok(assetId, 'Missing imported mixdown assetId');
    const rawDur = imp.data?.durationSec ?? imp.data?.asset?.durationSec;
    if (rawDur !== undefined && rawDur !== null) {
      const dur = Number(rawDur);
      assert.ok(Number.isFinite(dur) && dur >= 5.5 && dur <= 6.5, `Expected 6s mixdown duration, got ${rawDur}`);
    }
    const dl = await http.getBuffer(`/api/assets/${encodeURIComponent(assetId)}/content`);
    assertStatus(dl.status, 200, 'Download imported 6s mixdown WAV');
    validateWav(dl.buffer, { expectedSampleRate: 48000, minDurationSec: 5.5, maxDurationSec: 6.5 });

    const tlData = extractTimeline((await http.getJson(`/api/projects/${encodeURIComponent(projectId)}/timeline`)).data);
    const tracks = Array.isArray(tlData.tracks) ? tlData.tracks : [];
    const hasClip = tracks.some(
      (tr) => Array.isArray(tr.clips) && tr.clips.some((c) => (c.assetId ?? c.mediaAssetId) === assetId)
    );
    assert.ok(hasClip, `Imported 6s mixdown assetId "${assetId}" not found in any timeline track clip`);
  }),

  // T3-03
  t('T3-03', 'C+D+F', ['F15', 'F19', 'F21'], 'Antigravity Native Bridge Handoff -> Asset Ingest -> HTTP Range 206 -> NLE -> OTIO & FCPXML', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T3-03 Antigravity Bridge' });
    const providers = extractProviders((await http.getJson('/api/media/providers')).data);
    assert.ok(providers.some((p) => (p.id ?? p.providerId) === 'antigravity-native'), 'antigravity-native not registered');

    const gen = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/media/generate`, {
      kind: 'image', providerId: 'antigravity-native', prompt: 'Neon orbital dock establishing frame',
    });
    assertStatus(gen.status, [200, 201, 202], 'Antigravity handoff generate');
    const handoff = gen.data?.handoff ?? gen.data?.job?.handoff;
    assert.ok(handoff || extractAssetId(gen.data), 'Antigravity generate must return handoff or completed assetId');
    if (handoff) {
      assert.match(String(handoff.ingestEndpoint ?? ''), /\/api\/assets\/ingest/i);
    }

    const ingestAsset = async (buf, filename, mimeType, kind) => {
      const fd = new FormData();
      fd.append('projectId', projectId);
      fd.append('kind', kind);
      fd.append('filename', filename);
      fd.append('file', new Blob([buf], { type: mimeType }), filename);
      let r = await http.postMultipart('/api/assets/ingest', fd);
      if (r.status === 415 || r.status === 400) {
        r = await http.postJson('/api/assets/ingest', {
          projectId, kind, filename, mimeType, contentBase64: buf.toString('base64'),
        });
      }
      assertStatus(r.status, [200, 201], `Ingest ${filename}`);
      return extractAssetId(r.data);
    };

    const pngId = await ingestAsset(makeSyntheticPng(640, 360), 'dock.png', 'image/png', 'image');
    const wavId = await ingestAsset(makeSyntheticWav(4, 48000), 'dock.wav', 'audio/wav', 'audio');

    const rPng = await http.getRange(`/api/assets/${encodeURIComponent(pngId)}/content`, 0, 63);
    assertStatus(rPng.status, 206, 'Range 206 PNG');
    assert.equal(rPng.buffer.length, 64);
    assert.equal(rPng.buffer.subarray(1, 4).toString('ascii'), 'PNG');

    const rWav = await http.getRange(`/api/assets/${encodeURIComponent(wavId)}/content`, 0, 43);
    assertStatus(rWav.status, 206, 'Range 206 WAV');
    assert.equal(rWav.buffer.length, 44);
    assert.equal(rWav.buffer.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(rWav.buffer.subarray(8, 12).toString('ascii'), 'WAVE');

    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'add_clip', trackKind: 'video', assetId: pngId, startSec: 0, durationSec: 4, label: 'Orbital Dock Still',
    });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'add_clip', trackKind: 'dialogue', assetId: wavId, startSec: 0, durationSec: 4, label: 'Dock Audio',
    });

    const otioRes = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/render`, { format: 'otio' });
    assertStatus(otioRes.status, [200, 201, 202], 'Export OTIO');
    validateOtio((await fetchArtifactText(http, otioRes)).text);

    const fcpRes = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/render`, { format: 'fcpxml' });
    assertStatus(fcpRes.status, [200, 201, 202], 'Export FCPXML');
    validateFcpxml((await fetchArtifactText(http, fcpRes)).text);
  }),

  // T3-04
  t('T3-04', 'F+G', ['F14', 'F22', 'F23'], 'Director Chat Composer Tool Loop -> Custom YAML Workflow Register & Run -> MCP get_project_state', async ({ http, mcpHttp }) => {
    const { projectId } = await createProject(http, { title: 'T3-04 Chat + Workflow + MCP' });
    await parseProjectScript(http, projectId, { format: 'fountain', content: loadFixture('sci-fi-short.fountain') });

    const chat = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/chat`, {
      provider: 'deterministic',
      message: 'Generate a Seedance 2.5 shot list with best practices, compile Shot 1A, and validate it.',
    });
    assertStatus(chat.status, 200, 'Chat Composer');
    assert.ok(extractChatReply(chat.data).length > 10);
    const toolCalls = extractToolCalls(chat.data);
    assert.ok(toolCalls.length >= 1 && toolCalls.length <= 8, `Expected 1..8 toolCalls, got ${toolCalls.length}`);

    const yamlText = loadFixture('custom-workflow-valid.sdworkflow.yaml');
    let reg = await http.postRaw('/api/workflows', yamlText, 'application/yaml');
    if (reg.status === 415 || reg.status === 400) {
      reg = await http.postJson('/api/workflows', { yaml: yamlText, content: yamlText });
    }
    assertStatus(reg.status, [200, 201], 'Register custom-workflow-valid.sdworkflow.yaml');

    const run = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/workflows/com.e2e.music-video-lipsync/run`,
      { inputs: { projectId, targetModel: 'seedance-2.5', generateAudioFirst: true } },
      { timeoutMs: 45_000 }
    );
    assertStatus(run.status, [200, 201, 202], 'Run com.e2e.music-video-lipsync');
    const trace = run.data?.trace ?? run.data;
    assert.equal(trace.status, 'completed', `Custom workflow did not complete: ${JSON.stringify(trace)}`);

    const mcpState = await mcpHttp.callTool('get_project_state', { projectId }, { withAcceptHeader: true });
    assertStatus(mcpState.status, 200, 'MCP get_project_state');
    const payload = extractMcpToolPayload(mcpState);
    assert.equal(payload.isError, false, `MCP get_project_state error: ${payload.text}`);
    assert.match(payload.text, /MARA|ORBITAL RELAY|shots/i);
  }),

  // T3-05
  t('T3-05', 'H+B', ['F2', 'F3', 'F24', 'F26'], 'Kimi K Mobile Share Intake & Pairing/Webhook -> Shot Compile -> Mobile 390x844 Render', async ({ baseUrl, http, getBrowser }) => {
    const fd = new FormData();
    fd.append('title', 'Kimi Phone Scene');
    fd.append('text', 'INT. ORBITAL RELAY - NIGHT\n\nMARA\nOpen the airlock.');
    fd.append('url', 'https://kimi.moonshot.cn/share/demo');
    const intake = await http.postMultipart('/share-intake', fd);
    assertStatus(intake.status, [200, 201, 302, 303], 'POST /share-intake');

    let projectId = extractId(intake.data);
    if (!projectId && intake.headers.get('location')) {
      const loc = new URL(intake.headers.get('location'), baseUrl);
      projectId = loc.searchParams.get('projectId') ?? loc.searchParams.get('id');
    }
    if (!projectId) {
      projectId = (await createProject(http, { title: 'Kimi Phone Scene' })).projectId;
      await parseProjectScript(http, projectId, {
        format: 'fountain',
        content: 'INT. ORBITAL RELAY - NIGHT\n\nMARA\nOpen the airlock.',
      });
    }

    const pair = await http.postJson('/api/mobile/bridge/pair', { projectId, deviceLabel: 'Kimi K Phone E2E' });
    assertStatus(pair.status, [200, 201], 'Pair Kimi phone');
    const code = String(pair.data?.pairingCode ?? pair.data?.code ?? '');
    const token = pair.data?.token ?? pair.data?.authToken ?? pair.data?.bearerToken;
    assert.match(code, /^\d{6}$/);
    assert.ok(token);

    assertStatus((await http.postJson('/api/mobile/bridge/webhook', { projectId, action: 'generate_and_compile' })).status, [401, 403], 'Unauth webhook');
    const hook = await http.postJson(
      '/api/mobile/bridge/webhook',
      { projectId, action: 'generate_and_compile', targetModelProfile: 'seedance-2.5' },
      { headers: { Authorization: `Bearer ${token}` } }
    );
    assertStatus(hook.status, [200, 201], 'Auth webhook');

    const browser = await getBrowser();
    await browser.openMobile();
    try {
      await browser.goto(`${baseUrl}/?projectId=${encodeURIComponent(projectId)}`);
      await browser.waitForSelector('main', { timeoutMs: 12_000 });
      const lay = await browser.checkLayout();
      assert.equal(lay.hasHorizontalOverflow, false, `Mobile overflow: ${lay.scrollWidth} > ${lay.innerWidth}`);
      const diag = await browser.getDiagnostics();
      assert.equal(diag.pageErrors.length, 0, `Mobile pageErrors: ${diag.pageErrors.join('; ')}`);
      assert.equal(diag.consoleErrors.length, 0, `Mobile consoleErrors: ${diag.consoleErrors.join('; ')}`);
    } finally {
      await browser.closeContext();
    }
  }),

  // T3-06
  t('T3-06', 'B+D', ['F1', 'F4', 'F5', 'F19'], 'Seedance 2.0 return_last_frame + E1 Auto-Workaround -> CMX 3600 EDL (<=8-char reel) & SRT', async ({ http }) => {
    const { projectId, shots } = await createProjectWithShots(http, {
      title: 'T3-06 Seedance 2.0 Chain',
      targetModelProfile: 'seedance-2.0',
      format: 'markdown',
      content: loadFixture('commercial-4k.md'),
      globalStyle: { aspectRatio: '16:9', fps: 24, resolution: '4k' },
    });
    assert.ok(shots.length >= 2, 'Need >= 2 shots for chaining');
    const shot1 = extractShotId(shots[0]);
    const shot2 = extractShotId(shots[1]);

    const comp1 = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(shot1)}/compile`,
      { modelProfile: 'seedance-2.0', durationSec: 8, resolution: '4k', return_last_frame: true }
    );
    assertStatus(comp1.status, 200, 'Compile shot1 2.0');
    assert.equal(extractApiPayload(comp1.data).return_last_frame, true);
    assert.match(extractCompiledPrompt(comp1.data), /Shot\s*1/i);

    const collidingRefs = [
      { index: 1, role: 'first_frame', uri: 'https://assets.example.com/last-frame-1.png' },
      { index: 2, role: 'reference_image', uri: 'https://assets.example.com/watch.png' },
    ];
    const val2 = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(shot2)}/validate`,
      { modelProfile: 'seedance-2.0', durationSec: 8, chainFromPreviousShotId: shot1, multimodalRefs: collidingRefs }
    );
    assert.ok(extractLintIssues(val2.data).errors.length > 0 || !extractLintIssues(val2.data).valid, 'E1 collision must be flagged');

    const comp2 = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(shot2)}/compile`,
      { modelProfile: 'seedance-2.0', durationSec: 8, resolution: '4k', autoFix: true, chainFromPreviousShotId: shot1, multimodalRefs: collidingRefs }
    );
    assertStatus(comp2.status, 200, 'Compile shot2 E1 auto-workaround');
    assert.match(extractCompiledPrompt(comp2.data), /@Image\s*1\s+as\s+(the\s+)?first\s+frame/i);

    const v1 = await generateLocalMedia(http, projectId, { kind: 'video', prompt: 'Watch macro', durationSec: 4, resolution: '480p' });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'add_clip', trackKind: 'video', assetId: v1.assetId, startSec: 0, durationSec: 4, label: 'Luxury Watch Macro Hero Shot 01.mp4',
    });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, {
      op: 'add_overlay', trackKind: 'subtitles', style: 'subtitle', text: 'AURELIA — PRECISION IN MOTION', startSec: 0, durationSec: 3.5,
    });

    const edl = await fetchArtifactText(http, await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/render`, { format: 'edl' }));
    validateEdl(edl.text);
    assert.match(edl.text, /Luxury Watch Macro Hero Shot 01/);

    const srt = await fetchArtifactText(http, await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/render`, { format: 'srt' }));
    validateSrt(srt.text);
    assert.match(srt.text, /AURELIA — PRECISION IN MOTION/);
  }),

  // T3-07
  t('T3-07', 'B', ['F1', 'F4', 'F6', 'F7'], 'Seedance 2.5 Draft Mode + Cost Scaling -> Surgical Edit (-1, adaptive) & Extension (mov)', async ({ http }) => {
    const { projectId, shots } = await createProjectWithShots(http, {
      title: 'T3-07 Draft & Surgical Edit',
      targetModelProfile: 'seedance-2.5',
      content: loadFixture('sci-fi-short.fountain'),
    });
    const shotA = extractShotId(shots[0]);
    const shotB = extractShotId(shots[Math.min(1, shots.length - 1)]);
    const shotC = extractShotId(shots[Math.min(2, shots.length - 1)]);

    const getTokens = (body) => {
      const est = body?.costEstimate ?? body?.tokenEstimate ?? body?.estimatedTokens ?? body?.billing;
      return typeof est === 'number' ? est : Number(est?.tokens ?? est?.estimatedTokens ?? est?.totalTokens ?? est?.cost ?? 0);
    };

    const draft = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(shotA)}/compile`, {
      modelProfile: 'seedance-2.5', draft: true, resolution: '480p', durationSec: 10,
    });
    assertStatus(draft.status, 200, 'Compile 480p draft');

    const master = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(shotA)}/compile`, {
      modelProfile: 'seedance-2.5', draft: false, draft_task_id: 'task_draft_e2e_001', resolution: '1080p', durationSec: 10,
    });
    assertStatus(master.status, 200, 'Compile 1080p draft upgrade');
    assert.equal(extractApiPayload(master.data).draft_task_id, 'task_draft_e2e_001');

    const draftCost = getTokens(draft.data);
    const masterCost = getTokens(master.data);
    assert.ok(draftCost > 0 && masterCost > 0 && draftCost < masterCost, `Expected 0 < draftCost (${draftCost}) < masterCost (${masterCost})`);

    for (const unsupported of ['seedance-2.5-flash', 'seedance-2.0']) {
      const vr = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(shotA)}/validate`, {
        modelProfile: unsupported, draft: true, durationSec: 8,
      });
      assert.ok(extractLintIssues(vr.data).errors.length > 0 || !extractLintIssues(vr.data).valid, `Draft must be blocked on ${unsupported}`);
    }

    const badEdit = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(shotB)}/validate`, {
      modelProfile: 'seedance-2.5', seedanceTaskMode: 'edit_video', ratio: '16:9', durationSec: 10,
      multimodalRefs: [{ index: 1, role: 'reference_video', uri: 'https://a.test/v.mp4', durationSec: 10 }],
    });
    assert.ok(extractLintIssues(badEdit.data).errors.length > 0 || !extractLintIssues(badEdit.data).valid);

    const fixedEdit = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(shotB)}/compile`, {
      modelProfile: 'seedance-2.5', seedanceTaskMode: 'edit_video', autoFix: true,
      multimodalRefs: [{ index: 1, role: 'reference_video', uri: 'https://a.test/v.mp4', durationSec: 10 }],
    });
    assertStatus(fixedEdit.status, 200, 'Compile auto-fixed edit_video');
    assert.equal(extractApiPayload(fixedEdit.data).ratio, 'adaptive');
    assert.equal(Number(extractApiPayload(fixedEdit.data).duration ?? extractApiPayload(fixedEdit.data).durationSec), -1);

    const ext = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(shotC)}/compile`, {
      modelProfile: 'seedance-2.5', seedanceTaskMode: 'extend_forward', output_format: 'mov',
      multimodalRefs: [{ index: 1, role: 'reference_video', uri: 'https://a.test/v.mp4', durationSec: 8 }],
    });
    assertStatus(ext.status, 200, 'Compile extend_forward mov');
    assert.equal(extractApiPayload(ext.data).ratio, 'adaptive');
    assert.equal(extractApiPayload(ext.data).output_format, 'mov');
  }),

  // T3-08
  t('T3-08', 'A+E', ['F10', 'F11', 'F13', 'F20'], 'FDX TagData -> Visual Bible -> Stems ZIP + REAPER .rpp + MIDI Markers + UDP OSC Loopback', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'T3-08 FDX to REAPER' });
    const parseRes = await parseProjectScript(http, projectId, { format: 'fdx', content: loadFixture('production-sample.fdx') });
    assert.equal(Number(extractScenes(parseRes.data)[0]?.pageEighths), 4);

    const proj = (await http.getJson(`/api/projects/${encodeURIComponent(projectId)}`)).data;
    const vbStr = JSON.stringify(extractVisualBible(proj));
    assert.match(vbStr, /ELENA/i);
    assert.match(vbStr, /MARCUS/i);
    assert.match(vbStr, /SILVER BRIEFCASE/i);

    await generateProjectShots(http, projectId, { targetModelProfile: 'seedance-2.5' });
    const dx = await generateLocalMedia(http, projectId, { kind: 'audio', audioSubtype: 'dialogue_tts', prompt: 'Check the seal', durationSec: 3 });
    const sfx = await generateLocalMedia(http, projectId, { kind: 'audio', audioSubtype: 'sfx', prompt: 'Helicopter rotors', durationSec: 3 });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, { op: 'add_clip', trackKind: 'dialogue', assetId: dx.assetId, startSec: 0, durationSec: 3 });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, { op: 'add_clip', trackKind: 'sfx', assetId: sfx.assetId, startSec: 0, durationSec: 3 });

    validateStemsZip((await fetchArtifactBuffer(http, await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/export`, { format: 'stems-zip' }))).buffer);
    validateRpp((await fetchArtifactText(http, await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/export`, { format: 'rpp' }))).text);
    validateMidi(
      (await fetchArtifactBuffer(http, await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/export`, { format: 'midi' }))).buffer,
      { requireMarkers: true }
    );

    const osc = await createOscLoopbackListener();
    try {
      const reg = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/connectors`, {
        name: 'E2E REAPER Loopback', dawPreset: 'reaper', transport: 'osc', host: '127.0.0.1', sendPort: osc.port,
      });
      assertStatus(reg.status, [200, 201], 'Register REAPER loopback');
      const cid = extractId(reg.data) ?? reg.data?.connector?.id;

      await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/sync`, { connectorId: cid, command: 'play' });
      await osc.waitForMessage('/play', 3000);
      await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/sync`, { connectorId: cid, command: 'seek', timeSec: 4.5 });
      const tMsg = await osc.waitForMessage('/time', 3000);
      assert.ok(Math.abs(Number(tMsg.args[0]) - 4.5) < 0.1);
      await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/sync`, { connectorId: cid, command: 'trackParam', trackIndex: 1, param: 'volume', value: 0.75 });
      const vMsg = await osc.waitForMessage('/track/1/volume', 3000);
      assert.ok(Math.abs(Number(vMsg.args[0]) - 0.75) < 0.05);
    } finally {
      await osc.close();
    }
  }),

  // T3-09
  t('T3-09', 'A+D+F', ['F21', 'F22'], 'MCP Stdio Mutating Tool Calls -> Immediate REST Visibility & SQLite Survival Across Restart', async ({ repoRoot, verbose }) => {
    await withTempDir('seedance-t309-', async (dataDir) => {
      const srv1 = await spawnIsolatedServer({ dataDir, keepDataDirOnStop: true, repoRoot, verbose });
      let projectId;
      let preSceneCount = 0;
      let preShotCount = 0;
      try {
        const c1 = new HttpClient(srv1.baseUrl);
        projectId = (await createProject(c1, { title: 'T3-09 MCP Restart Persist' })).projectId;

        const stdio = new McpStdioClient({ baseUrl: srv1.baseUrl, repoRoot });
        try {
          await stdio.initialize();
          const p1 = extractMcpToolPayload(await stdio.callTool('parse_screenplay', {
            projectId, format: 'fountain', content: loadFixture('sci-fi-short.fountain'),
          }));
          assert.equal(p1.isError, false, `MCP parse_screenplay failed: ${p1.text}`);

          const p2 = extractMcpToolPayload(await stdio.callTool('generate_shot_list', {
            projectId, targetModelProfile: 'seedance-2.5',
          }));
          assert.equal(p2.isError, false, `MCP generate_shot_list failed: ${p2.text}`);

          const p3 = extractMcpToolPayload(await stdio.callTool('edit_timeline', {
            projectId, op: 'add_marker', timeSec: 2.0, label: 'MCP_MARKER_PERSIST',
          }));
          assert.equal(p3.isError, false, `MCP edit_timeline failed: ${p3.text}`);
        } finally {
          await stdio.close();
        }

        const proj1 = (await c1.getJson(`/api/projects/${encodeURIComponent(projectId)}`)).data;
        const tl1 = (await c1.getJson(`/api/projects/${encodeURIComponent(projectId)}/timeline`)).data;
        preSceneCount = extractScenes(proj1).length;
        preShotCount = extractShots(proj1).length;
        assert.ok(preSceneCount >= 2 && preShotCount >= 2);
        assert.ok(JSON.stringify(tl1).includes('MCP_MARKER_PERSIST'), 'Pre-restart timeline missing MCP_MARKER_PERSIST');
      } finally {
        await srv1.stop({ removeDataDir: false });
      }

      const srv2 = await spawnIsolatedServer({ dataDir, keepDataDirOnStop: false, repoRoot, verbose });
      try {
        const c2 = new HttpClient(srv2.baseUrl);
        const proj2 = (await c2.getJson(`/api/projects/${encodeURIComponent(projectId)}`)).data;
        const tl2 = (await c2.getJson(`/api/projects/${encodeURIComponent(projectId)}/timeline`)).data;
        assert.equal(extractScenes(proj2).length, preSceneCount, 'Scene count drifted after SQLite restart');
        assert.equal(extractShots(proj2).length, preShotCount, 'Shot count drifted after SQLite restart');
        assert.ok(JSON.stringify(tl2).includes('MCP_MARKER_PERSIST'), 'Post-restart timeline lost MCP_MARKER_PERSIST');
      } finally {
        await srv2.stop({ removeDataDir: true });
      }
    });
  }),

  // T3-10
  t('T3-10', 'F+G+H', ['F14', 'F21', 'F22', 'F24'], 'Multi-Platform 18-Tool Schema Parity Across Live OpenAPI, MCP & All 4 Static Tool Specs', async ({ http, mcpHttp, repoRoot }) => {
    const liveOai = (await http.getJson('/api/openapi.json')).data;
    const liveCheck = validateOpenApi31(liveOai);
    for (const tool of CANONICAL_18_TOOLS) {
      assert.ok(liveCheck.opMeta.has(tool.name), `Live OpenAPI missing ${tool.name}`);
      assert.equal(liveCheck.opMeta.get(tool.name)['x-openai-isConsequential'], tool.consequential);
    }

    const cgOaiPath = path.join(resolvePluginDir('chatgpt', repoRoot), 'openapi.json');
    if (fs.existsSync(cgOaiPath)) {
      const diskCheck = validateOpenApi31(JSON.parse(fs.readFileSync(cgOaiPath, 'utf8')));
      for (const name of CANONICAL_18_TOOL_NAMES) {
        assert.ok(diskCheck.opMeta.has(name), `Disk plugins/chatgpt/openapi.json missing ${name}`);
      }
    }

    const mcpTools = (await mcpHttp.listTools({ withAcceptHeader: true })).result?.tools ?? [];
    assertExactSet(mcpTools.map((x) => x.name), CANONICAL_18_TOOL_NAMES, 'Live MCP tools/list');

    const gemDoc = JSON.parse(fs.readFileSync(path.join(resolvePluginDir('gemini', repoRoot), 'gemini-tools.json'), 'utf8'));
    validateGeminiTools(gemDoc);
    assertExactSet(extractManifestToolNames(gemDoc), CANONICAL_18_TOOL_NAMES, 'Gemini tools');

    for (const [label, fp] of [
      ['Claude anthropic-tools.json', path.join(resolvePluginDir('claude', repoRoot), 'anthropic-tools.json')],
      ['ChatGPT openai-tools.json', path.join(resolvePluginDir('chatgpt', repoRoot), 'openai-tools.json')],
      ['Kimi kimi-tools.json', path.join(resolvePluginDir('kimi-mobile', repoRoot), 'kimi-tools.json')],
    ]) {
      const doc = JSON.parse(fs.readFileSync(fp, 'utf8'));
      assertExactSet(extractManifestToolNames(doc), CANONICAL_18_TOOL_NAMES, label);
    }

    for (const plat of ['antigravity', 'claude', 'chatgpt', 'gemini', 'kimi-mobile']) {
      assertStatus((await http.getJson(`/api/plugins/${plat}`)).status, 200, `GET /api/plugins/${plat}`);
    }
  }),

  // T3-11
  t('T3-11', 'B', ['F4', 'F8', 'F9'], 'Seedance 2.5 Accidental Edit Verbs + Real-Face asset:// Toggle + White-Model & Green-Screen Modes', async ({ http }) => {
    const { projectId, firstShotId } = await createProjectWithShots(http, {
      title: 'T3-11 Linter & 3D Modes',
      targetModelProfile: 'seedance-2.5',
    });
    const valUrl = `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/validate`;
    const compUrl = `/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(firstShotId)}/compile`;

    // Case A: E2 + E11 combined
    const caseA = extractLintIssues((await http.postJson(valUrl, {
      modelProfile: 'seedance-2.5',
      seedanceTaskMode: 'omni_r2v',
      durationSec: 8,
      prompt: "Replace the sunset with storm clouds, change jacket to red, no blur, don't show hands",
      multimodalRefs: [{ index: 1, role: 'reference_video', uri: 'https://a.test/cam.mp4', durationSec: 8 }],
    })).data);
    assert.match(caseA.allText, /replace|change|edit|trigger/i, 'Case A missing E2 accidental edit trigger diagnostic');
    assert.match(caseA.allText, /negative|boomerang|blur|hands/i, 'Case A missing E11 visual negative boomerang diagnostic');

    // Case B: E8 before vs after asset://
    const rawFace = extractLintIssues((await http.postJson(valUrl, {
      modelProfile: 'seedance-2.5',
      durationSec: 8,
      multimodalRefs: [{ index: 1, role: 'reference_image', uri: 'https://example.com/actor-face.jpg', isRealHumanFace: true, realHumanFacePolicy: 'asset_library_verified' }],
    })).data);
    assert.match(rawFace.allText, /asset:\/\/|face|human|moderation/i, 'Case B raw face URL must emit compliance warning');

    const verifiedFace = extractLintIssues((await http.postJson(valUrl, {
      modelProfile: 'seedance-2.5',
      durationSec: 8,
      multimodalRefs: [{ index: 1, role: 'reference_image', uri: 'asset://portrait_verified_001', isRealHumanFace: true, realHumanFacePolicy: 'asset_library_verified' }],
    })).data);
    assert.ok(!/face|moderation|asset:\/\//i.test(verifiedFace.allText), `Case B verified asset:// should clear face warning: ${verifiedFace.allText}`);

    // Case C: White-Model & Green-Screen
    const wm = await http.postJson(compUrl, {
      modelProfile: 'seedance-2.5', seedanceTaskMode: 'white_model_render', durationSec: 8,
      multimodalRefs: [
        { index: 1, role: 'white_model', uri: 'https://a.test/greybox.mp4', durationSec: 8 },
        { index: 1, role: 'reference_image', uri: 'https://a.test/material.png' },
      ],
    });
    assertStatus(wm.status, 200, 'Compile white_model_render');
    assert.match(extractCompiledPrompt(wm.data), /@WhiteModel|@白模|white[- ]?model|greybox/i);

    const gs = await http.postJson(compUrl, {
      modelProfile: 'seedance-2.5', seedanceTaskMode: 'green_screen_render', durationSec: 8,
      multimodalRefs: [
        { index: 1, role: 'reference_video', uri: 'https://a.test/greenscreen.mp4', durationSec: 8 },
        { index: 1, role: 'reference_image', uri: 'https://a.test/bg.png' },
      ],
    });
    assertStatus(gs.status, 200, 'Compile green_screen_render');
    assert.match(extractCompiledPrompt(gs.data), /green[- ]?screen|relight|composite|key/i);
  }),

  // T3-12
  t('T3-12', 'E+F', ['F20', 'F22', 'F27'], '5x Concurrent Stateless HTTP MCP Requests (Varied Accept Headers) + update_mix_bus Persistence', async ({ http, mcpHttp }) => {
    const { projectId } = await createProjectWithShots(http, {
      title: 'T3-12 Concurrent MCP + Mix Bus',
      content: loadFixture('sci-fi-short.fountain'),
    });

    const results = await mcpHttp.runConcurrentBatch([
      { method: 'tools/list', params: {}, withAcceptHeader: false },
      { method: 'tools/call', params: { name: 'get_project_state', arguments: { projectId } }, withAcceptHeader: 'wildcard' },
      { method: 'tools/call', params: { name: 'list_media_providers', arguments: {} }, withAcceptHeader: 'json-only' },
      {
        method: 'tools/call',
        params: { name: 'update_mix_bus', arguments: { projectId, track: 'dialogue', bus: 'dialogue', volumeDb: -3.5, pan: -0.15, muted: false } },
        withAcceptHeader: true,
      },
      { method: 'tools/call', params: { name: 'list_workflows', arguments: {} }, withAcceptHeader: 'wildcard' },
    ]);

    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      assertStatus(r.status, 200, `T3-12 concurrent call #${i + 1}`);
      assert.ok(!/already connected/i.test(r.text), 'Hit Already connected error under concurrency');
      assert.ok(!r.error, `Concurrent call #${i + 1} error: ${JSON.stringify(r.error)}`);
    }

    const tl = (await http.getJson(`/api/projects/${encodeURIComponent(projectId)}/timeline`)).data;
    const proj = (await http.getJson(`/api/projects/${encodeURIComponent(projectId)}`)).data;
    const combined = JSON.stringify({ tl, proj });
    assert.ok(combined.includes('-3.5'), 'update_mix_bus volumeDb: -3.5 did not persist to REST state');
  }),
];
