import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  assertStatus,
  extractApiPayload,
  extractAssetId,
  extractCompiledPrompt,
  extractId,
  extractLintIssues,
  extractScenes,
  extractShotId,
  extractShots,
  extractSpottingSheet,
  extractTimeline,
  extractVisualBible,
  extractWorkflows,
  fetchArtifactBuffer,
  fetchArtifactText,
  sha256Hex,
} from '../lib/extractors.mjs';
import { loadFixture, makeSyntheticPng, makeSyntheticWav } from '../lib/fixtures.mjs';
import { extractMcpToolPayload, McpStdioClient } from '../lib/mcp-client.mjs';
import {
  assertExactSet,
  createProject,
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
  createOscLoopbackListener,
  validateChatGptMcp,
  validateDawProject,
  validateEdl,
  validateFcpxml,
  validateGeminiExtension,
  validateGeminiTools,
  validateMidi,
  validateMp4,
  validateOpenApi31,
  validatePng,
  validatePwaManifest,
  validateRpp,
  validateSkillMd,
  validateSmpte24fps,
  validateSrt,
  validateStemsZip,
} from '../lib/validators.mjs';

function t(id, area, features, name, run) {
  return { tier: 4, id, area, features, name, run };
}

async function clickControl(browser, patterns, { tap = false, label = 'control' } = {}) {
  const sources = patterns.map((r) => (r instanceof RegExp ? r.source : String(r)));
  const found = await browser.evaluate((srcs) => {
    const rxs = srcs.map((s) => new RegExp(s, 'i'));
    for (const el of document.querySelectorAll('button, a, [role="tab"], [role="button"]')) {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const text = `${el.innerText || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''}`.trim();
      if (rxs.some((rx) => rx.test(text))) {
        el.setAttribute('data-e2e-click', '1');
        return { text: text.slice(0, 80) };
      }
    }
    return null;
  }, sources);
  assert.ok(found, `UI ${label} not found matching [${sources.join(', ')}]`);
  if (tap) await browser.tap('[data-e2e-click="1"]');
  else await browser.click('[data-e2e-click="1"]');
  await browser.evaluate(() => {
    for (const el of document.querySelectorAll('[data-e2e-click="1"]')) el.removeAttribute('data-e2e-click');
  });
  return found.text;
}

export const TIER4_TESTS = [
  // T4-01
  t('T4-01', 'A+B+C+D+E', ['F1', 'F2', 'F3', 'F10', 'F11', 'F12', 'F13', 'F18', 'F19', 'F20', 'F21', 'F27'], 'Sci-Fi Short Film in Seedance 2.5 (30s Multi-Beat + NLE Cut + FFmpeg MP4 + DAW Round-Trip Mix)', async ({ http }) => {
    const { projectId } = await createProject(http, {
      title: 'SIGNAL AT LAGRANGE 4',
      targetModelProfile: 'seedance-2.5',
      globalStyle: { aspectRatio: '21:9', fps: 24, resolution: '1080p', audioMode: 'native_dialogue_sfx_no_bgm' },
    });

    await parseProjectScript(http, projectId, { format: 'fountain', content: loadFixture('sci-fi-short.fountain') });
    const proj = (await http.getJson(`/api/projects/${encodeURIComponent(projectId)}`)).data;
    assert.ok(extractScenes(proj).length >= 2);
    const vbStr = JSON.stringify(extractVisualBible(proj));
    for (const entity of ['MARA', 'THEO', 'ARIA', 'DATACORE']) {
      assert.match(vbStr, new RegExp(entity, 'i'), `Visual Bible missing ${entity}`);
    }

    const { shots } = await generateProjectShots(http, projectId, { targetModelProfile: 'seedance-2.5' });
    const heroId = extractShotId(shots[0]);
    const heroConfig = {
      modelProfile: 'seedance-2.5',
      durationSec: 30,
      resolution: '1080p',
      aspectRatio: '21:9',
      audioMode: 'native_dialogue_sfx_no_bgm',
      multimodalRefs: [
        { index: 1, role: 'reference_image', uri: 'https://assets.example.com/mara.png', label: 'Mara character' },
        { index: 2, role: 'reference_image', uri: 'https://assets.example.com/relay9.png', label: 'Orbital Relay 9' },
        { index: 1, role: 'reference_audio', uri: 'https://assets.example.com/mara-voice.wav', label: 'Mara voice' },
      ],
      timedBeats: [
        { startSec: 0, endSec: 5, description: 'Amber strobes sweep observation deck as Mara grips console.' },
        { startSec: 5, endSec: 16, description: 'Mara checks cobalt datacore as ARIA warns over comms.' },
        { startSec: 16, endSec: 25, description: 'Theo steps from shadows gripping magnetic wrench.' },
        { startSec: 25, endSec: 30, description: 'Mara reaches for brass toggle switch.' },
      ],
      dialogue: [{ speaker: 'MARA', text: 'That transponder burned up over Europa seven years ago.' }],
      sfx: ['low metallic bulkhead stress creak', 'soft rhythmic radar ping'],
      endState: 'Mara hand hovers over brass switch, amber strobe reflecting in visor.',
    };

    const valHero = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(heroId)}/validate`, heroConfig);
    assertStatus(valHero.status, 200, 'Validate 30s hero shot');
    assert.equal(extractLintIssues(valHero.data).errors.length, 0, `Hero shot had hard lint errors: ${extractLintIssues(valHero.data).errors.join('; ')}`);

    const compHero = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(heroId)}/compile`, heroConfig);
    assertStatus(compHero.status, 200, 'Compile 30s hero shot');
    const prompt = extractCompiledPrompt(compHero.data);
    assert.match(prompt, /\[0\s*[-–]\s*5s?\]/i);
    assert.match(prompt, /\[25\s*[-–]\s*30s?\]/i);
    assert.match(prompt, /end\s*state/i);
    assert.match(prompt, /\{[^}]*Europa[^}]*\}/i);
    assert.match(prompt, /<[^>]*radar ping[^>]*>/i);
    assert.match(prompt, /no\s*music|no\s*bgm/i);

    // Local media generation
    const sb = await generateLocalMedia(http, projectId, { kind: 'image', prompt: 'Orbital Relay 9 storyboard' });
    validatePng((await http.getBuffer(`/api/assets/${encodeURIComponent(sb.assetId)}/content`)).buffer);
    const dx = await generateLocalMedia(http, projectId, { kind: 'audio', audioSubtype: 'dialogue_tts', prompt: 'Europa line', durationSec: 4 });
    const sfx = await generateLocalMedia(http, projectId, { kind: 'audio', audioSubtype: 'sfx', prompt: 'Bulkhead creak', durationSec: 4 });
    const v1 = await generateLocalMedia(http, projectId, { kind: 'video', prompt: 'Observation Deck', durationSec: 4, resolution: '480p', generateAudio: true });
    const v2 = await generateLocalMedia(http, projectId, { kind: 'video', prompt: 'Airlock Corridor', durationSec: 4, resolution: '480p', generateAudio: true });

    // NLE assembly
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, { op: 'add_clip', trackKind: 'video', assetId: v1.assetId, startSec: 0, durationSec: 4 });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, { op: 'add_clip', trackKind: 'video', assetId: v2.assetId, startSec: 4, durationSec: 4 });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, { op: 'add_clip', trackKind: 'dialogue', assetId: dx.assetId, startSec: 0, durationSec: 4 });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, { op: 'add_clip', trackKind: 'sfx', assetId: sfx.assetId, startSec: 0.5, durationSec: 3.5 });

    const tl = extractTimeline((await http.getJson(`/api/projects/${encodeURIComponent(projectId)}/timeline`)).data);
    const vClips = tl.tracks.find((tr) => String(tr.kind ?? tr.type).toLowerCase() === 'video').clips;
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, { op: 'split', clipId: vClips[0].clipId ?? vClips[0].id, splitTimeSec: 2.0 });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, { op: 'set_transition', clipId: vClips[1].clipId ?? vClips[1].id, transitionIn: { type: 'crossfade', durationSec: 0.5 } });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, { op: 'add_overlay', trackKind: 'subtitles', style: 'title', text: 'SIGNAL AT LAGRANGE 4', startSec: 0, durationSec: 3 });

    // FFmpeg MP4 render
    const mp4Art = await fetchArtifactBuffer(
      http,
      await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/render`, { format: 'mp4' }, { timeoutMs: 60_000 }),
      { timeoutMs: 60_000 }
    );
    await withTempDir('seedance-t401-', async (dir) => {
      const mp4Path = path.join(dir, 'signal-master.mp4');
      await fsp.writeFile(mp4Path, mp4Art.buffer);
      const probe = validateMp4(mp4Path, { expectedVideoCodec: 'h264', expectedAudioCodec: 'aac', requireAudio: true, minDurationSec: 3.0 });
      assert.equal(probe.videoStream.pix_fmt, 'yuv420p');
    });

    // DAW export (.dawproject + stems-zip)
    validateDawProject((await fetchArtifactBuffer(http, await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/export`, { format: 'dawproject' }))).buffer);
    validateStemsZip((await fetchArtifactBuffer(http, await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/export`, { format: 'stems-zip' }))).buffer);

    // Round-trip mixdown import
    const mixWav = makeSyntheticWav(6, 48000);
    const fd = new FormData();
    fd.append('file', new Blob([mixWav], { type: 'audio/wav' }), 'signal-mixdown.wav');
    let imp = await http.postMultipart(`/api/projects/${encodeURIComponent(projectId)}/daw/import-mixdown`, fd);
    if (imp.status === 415 || imp.status === 400) {
      imp = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/import-mixdown`, {
        filename: 'signal-mixdown.wav', mimeType: 'audio/wav', contentBase64: mixWav.toString('base64'),
      });
    }
    assertStatus(imp.status, [200, 201], 'T4-01 import-mixdown');
    assert.ok(JSON.stringify((await http.getJson(`/api/projects/${encodeURIComponent(projectId)}/timeline`)).data).includes(extractAssetId(imp.data)));
  }),

  // T4-02
  t('T4-02', 'B+C+D', ['F1', 'F2', 'F3', 'F4', 'F5', 'F10', 'F18', 'F19'], '4K 10-bit Luxury Commercial in Seedance 2.0 (Sequential Chaining + FCPXML/EDL/SRT)', async ({ http }) => {
    const { projectId } = await createProject(http, {
      title: 'AURELIA CHRONOGRAPH 4K',
      targetModelProfile: 'seedance-2.0',
      globalStyle: { resolution: '4k', aspectRatio: '16:9', fps: 24 },
    });
    await parseProjectScript(http, projectId, { format: 'markdown', content: loadFixture('commercial-4k.md') });
    const { shots } = await generateProjectShots(http, projectId, { targetModelProfile: 'seedance-2.0' });
    assert.ok(shots.length >= 3, `Expected >= 3 commercial shots, got ${shots.length}`);

    for (const s of shots) {
      const d = Number(s.durationSec ?? s.duration ?? 0);
      assert.ok(d >= 4 && d <= 15, `Seedance 2.0 shot duration must be 4-15s, got ${d}`);
      assert.ok((s.multimodalRefs ?? []).length <= 15, 'Seedance 2.0 shot exceeded 15 refs');
    }

    const s0 = extractShotId(shots[0]);
    const s1 = extractShotId(shots[1]);
    const s2 = extractShotId(shots[2]);

    // E6 contrast: 4K on 2.5 flags native 1080p cap; 4K on 2.0 passes cleanly
    const val25 = extractLintIssues((await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(s0)}/validate`, {
      modelProfile: 'seedance-2.5', resolution: '4k', durationSec: 8,
    })).data);
    assert.match(val25.allText, /4k|1080p|resolution/i, 'E6: 4K on 2.5 must flag native 1080p cap');

    const val20 = extractLintIssues((await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(s0)}/validate`, {
      modelProfile: 'seedance-2.0', resolution: '4k', durationSec: 8,
    })).data);
    assert.equal(val20.errors.length, 0, `4K on Seedance 2.0 should pass: ${val20.errors.join('; ')}`);

    // Chain 1A -> 1B -> 1C
    const c0 = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(s0)}/compile`, {
      modelProfile: 'seedance-2.0', resolution: '4k', durationSec: 8, return_last_frame: true,
    });
    assertStatus(c0.status, 200);
    assert.match(extractCompiledPrompt(c0.data), /Shot\s*1/i);
    assert.equal(extractApiPayload(c0.data).return_last_frame, true);

    for (const [sid, prev] of [[s1, s0], [s2, s1]]) {
      const c = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(sid)}/compile`, {
        modelProfile: 'seedance-2.0', resolution: '4k', durationSec: 8, return_last_frame: true, chainFromPreviousShotId: prev,
      });
      assertStatus(c.status, 200);
      assert.match(extractCompiledPrompt(c.data), /Shot\s*1/i);
    }

    const v1 = await generateLocalMedia(http, projectId, { kind: 'video', prompt: 'Atelier macro', durationSec: 4, resolution: '480p', generateAudio: true });
    const v2 = await generateLocalMedia(http, projectId, { kind: 'video', prompt: 'Alpine pass', durationSec: 4, resolution: '480p', generateAudio: true });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, { op: 'add_clip', trackKind: 'video', assetId: v1.assetId, startSec: 0, durationSec: 4, label: 'Aurelia Atelier Macro' });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, { op: 'add_clip', trackKind: 'video', assetId: v2.assetId, startSec: 4, durationSec: 4, label: 'Alpine Coupe Tracking' });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, { op: 'add_overlay', trackKind: 'subtitles', style: 'lower_third', text: 'AURELIA — MASTER OF SECONDS', startSec: 1, durationSec: 4 });

    const mp4Art = await fetchArtifactBuffer(http, await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/render`, { format: 'mp4' }, { timeoutMs: 60_000 }), { timeoutMs: 60_000 });
    await withTempDir('seedance-t402-', async (dir) => {
      const p = path.join(dir, 'aurelia.mp4');
      await fsp.writeFile(p, mp4Art.buffer);
      validateMp4(p, { expectedVideoCodec: 'h264', requireAudio: true, minDurationSec: 5.0 });
    });

    validateFcpxml((await fetchArtifactText(http, await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/render`, { format: 'fcpxml' }))).text);
    validateEdl((await fetchArtifactText(http, await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/render`, { format: 'edl' }))).text);
    const srt = await fetchArtifactText(http, await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/render`, { format: 'srt' }));
    validateSrt(srt.text);
    assert.match(srt.text, /AURELIA — MASTER OF SECONDS/);
  }),

  // T4-03
  t('T4-03', 'A+B', ['F2', 'F4', 'F10', 'F11', 'F12', 'F13'], 'Fountain 19-Element Dialogue Scene + 180° Continuity + Japanese E10 + Axis/Overflow Audit', async ({ http }) => {
    const { projectId } = await createProject(http, {
      title: 'NEON RAINFALL',
      targetModelProfile: 'seedance-2.5',
      globalStyle: { fps: 24 },
    });
    const parseRes = await parseProjectScript(http, projectId, {
      format: 'fountain',
      content: loadFixture('fountain-edge-cases.fountain'),
    });
    const raw = JSON.stringify(parseRes.data);
    const scenes = extractScenes(parseRes.data);
    const headings = scenes.map((s) => String(s.heading ?? s.slugline ?? '')).join('\n');

    assert.match(raw, /NEON RAINFALL/i);
    assert.match(raw, /Kenji Sato/i);
    assert.match(headings, /SHINJUKU ROOFTOP/i);
    assert.match(headings, /SNIPER SCOPE POV/i);
    assert.ok(!/where the rain never stops/i.test(headings), 'E12 violated');
    assert.ok(raw.includes('McCLANE'), 'E14 mixed-case McCLANE missing');
    assert.match(raw, /Neon tears fall down the glass/i, 'Lyrics missing');
    assert.match(raw, /TOKYO — 2049/i, 'Centered text missing');
    assert.match(raw, /Keep lens at 85mm/i, 'Director note missing');
    assert.ok(!raw.includes('DELETED SUBWAY CAR') && !raw.includes('PHANTOM CHARACTER'), 'E16 boneyard leaked');

    const { shots } = await generateProjectShots(http, projectId, { targetModelProfile: 'seedance-2.5' });
    const proj = (await http.getJson(`/api/projects/${encodeURIComponent(projectId)}`)).data;
    assert.ok(extractScenes(proj)[0]?.continuityFloorplan, '180° continuityFloorplan missing');

    // E10 Japanese compile
    const s0 = extractShotId(shots[0]);
    const jaComp = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(s0)}/compile`, {
      modelProfile: 'seedance-2.5',
      durationSec: 8,
      dialogue: [{ speaker: 'KENJI', language: 'ja', text: 'こんにちは、まだ間に合うか？' }],
    });
    assertStatus(jaComp.status, 200);
    assert.match(extractCompiledPrompt(jaComp.data), /Japanese\s*\{こんにちは、まだ間に合うか？\}/i);

    // Inject intentional 180° axis flip + 48-word monologue in 6s shot
    const s1 = extractShotId(shots[Math.min(1, shots.length - 1)]);
    const longSpeech = 'one two three four five six seven eight nine ten '.repeat(5).trim();
    const audit = extractLintIssues((await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(s1)}/validate`, {
      modelProfile: 'seedance-2.5',
      durationSec: 6,
      previousShot: { shotId: s0, framePositions: [{ character: 'McCLANE', side: 'left', eyeline: 'right-level' }] },
      framePositions: [{ character: 'McCLANE', side: 'right', eyeline: 'left-level' }],
      dialogue: [{ speaker: 'McCLANE', text: longSpeech }],
    })).data);
    assert.match(audit.allText, /180|axis|eyeline/i, `Axis violation missed: ${audit.allText}`);
    assert.match(audit.allText, /dialogue|word|duration|overflow|speech/i, `E18 dialogue overflow missed: ${audit.allText}`);

    const cues = extractSpottingSheet(proj);
    assert.ok(cues.length > 0, 'Spotting sheet empty');
    for (const cue of cues) validateSmpte24fps(cue.tcIn ?? cue.timecodeIn ?? cue.startTimecode);
  }),

  // T4-04
  t('T4-04', 'A+E', ['F10', 'F11', 'F13', 'F20'], 'Final Draft .fdx Production Import + REAPER & AbletonOSC Loopback + .rpp/.mid/.dawproject + Mixdown', async ({ http }) => {
    const { projectId } = await createProject(http, { title: 'MIDNIGHT EXCHANGE', targetModelProfile: 'seedance-2.5', globalStyle: { fps: 24 } });
    const parseRes = await parseProjectScript(http, projectId, { format: 'fdx', content: loadFixture('production-sample.fdx') });
    const scenes = extractScenes(parseRes.data);
    assert.equal(Number(scenes[0]?.pageEighths), 4);
    assert.ok(!scenes.filter((s) => !s.omitted).some((s) => /^OMITTED$/i.test(String(s.heading ?? s.slugline ?? '').trim())));

    const proj = (await http.getJson(`/api/projects/${encodeURIComponent(projectId)}`)).data;
    const vbStr = JSON.stringify(extractVisualBible(proj));
    for (const tag of ['ELENA', 'MARCUS', 'SILVER BRIEFCASE', 'CHARCOAL OVERCOAT']) {
      assert.match(vbStr, new RegExp(tag, 'i'), `FDX TagData missing ${tag}`);
    }

    await generateProjectShots(http, projectId, { targetModelProfile: 'seedance-2.5' });
    const dx = await generateLocalMedia(http, projectId, { kind: 'audio', audioSubtype: 'dialogue_tts', prompt: 'Check the seal', durationSec: 4 });
    const sfx = await generateLocalMedia(http, projectId, { kind: 'audio', audioSubtype: 'sfx', prompt: 'Helicopter rotors', durationSec: 4 });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, { op: 'add_clip', trackKind: 'dialogue', assetId: dx.assetId, startSec: 0, durationSec: 4 });
    await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/timeline/edit`, { op: 'add_clip', trackKind: 'sfx', assetId: sfx.assetId, startSec: 0, durationSec: 4 });

    validateRpp((await fetchArtifactText(http, await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/export`, { format: 'rpp' }))).text);
    validateMidi(
      (await fetchArtifactBuffer(http, await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/export`, { format: 'midi' }))).buffer,
      { requireMarkers: true }
    );
    validateDawProject((await fetchArtifactBuffer(http, await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/export`, { format: 'dawproject' }))).buffer);

    const osc = await createOscLoopbackListener();
    try {
      const reaper = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/connectors`, {
        name: 'REAPER Post', dawPreset: 'reaper', transport: 'osc', host: '127.0.0.1', sendPort: osc.port,
      });
      const ableton = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/connectors`, {
        name: 'Ableton Live', dawPreset: 'ableton', transport: 'osc', host: '127.0.0.1', sendPort: osc.port,
      });
      const rId = extractId(reaper.data) ?? reaper.data?.connector?.id;
      const aId = extractId(ableton.data) ?? ableton.data?.connector?.id;

      await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/sync`, { connectorId: rId, command: 'play' });
      await osc.waitForMessage('/play', 3000);
      await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/sync`, { connectorId: rId, command: 'seek', timeSec: 12.0 });
      await osc.waitForMessage('/time', 3000);
      await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/sync`, { connectorId: rId, command: 'trackParam', trackIndex: 1, param: 'volume', value: 0.8 });
      await osc.waitForMessage('/track/1/volume', 3000);
      await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/sync`, { connectorId: rId, command: 'trackParam', trackIndex: 1, param: 'mute', value: 1 });
      await osc.waitForMessage('/track/1/mute', 3000);

      await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/sync`, { connectorId: aId, command: 'play' });
      await osc.waitForMessage('/live/song/start_playing', 3000);
    } finally {
      await osc.close();
    }

    const mixWav = makeSyntheticWav(8, 48000);
    const fd = new FormData();
    fd.append('file', new Blob([mixWav], { type: 'audio/wav' }), 'midnight-exchange-mix.wav');
    let imp = await http.postMultipart(`/api/projects/${encodeURIComponent(projectId)}/daw/import-mixdown`, fd);
    if (imp.status === 415 || imp.status === 400) {
      imp = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/daw/import-mixdown`, {
        filename: 'midnight-exchange-mix.wav', mimeType: 'audio/wav', contentBase64: mixWav.toString('base64'),
      });
    }
    assertStatus(imp.status, [200, 201], 'Import 8s mixdown');
    const mixAssetId = extractAssetId(imp.data);
    assertStatus((await http.getBuffer(`/api/assets/${encodeURIComponent(mixAssetId)}/content`)).status, 200, 'Download imported mixdown');
  }),

  // T4-05
  t('T4-05', 'G+F', ['F14', 'F18', 'F20', 'F22', 'F25'], '10 Built-In Seedance Workflows + Cyclic Rejection + Custom Music Video Lip-Sync DAG Execution', async ({ http, mcpHttp }) => {
    const workflows = extractWorkflows((await http.getJson('/api/workflows')).data);
    const ids = new Set(workflows.map((w) => w.id ?? w.metadata?.id));
    for (const id of BUILTIN_10_WORKFLOW_IDS) {
      assert.ok(ids.has(id), `Missing built-in workflow ${id}`);
    }

    const { projectId } = await createProject(http, { title: 'T4-05 Workflow Pipeline' });
    const runBreak = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/workflows/screenplay-breakdown/run`, {
      inputs: { projectId, format: 'fountain', content: loadFixture('sci-fi-short.fountain') },
    });
    assertStatus(runBreak.status, [200, 201, 202]);
    assert.equal((runBreak.data?.trace ?? runBreak.data)?.status, 'completed');

    const runDir = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/workflows/seedance-2-5-director/run`, {
      inputs: { projectId },
    });
    assertStatus(runDir.status, [200, 201, 202]);
    assert.equal((runDir.data?.trace ?? runDir.data)?.status, 'completed');

    // Reject cyclic YAML
    const cyclicYaml = loadFixture('custom-workflow-cyclic.sdworkflow.yaml');
    let cycRes = await http.postRaw('/api/workflows', cyclicYaml, 'application/yaml');
    if (cycRes.status === 415) {
      cycRes = await http.postJson('/api/workflows', { yaml: cyclicYaml, content: cyclicYaml });
    }
    assertStatus(cycRes.status, [400, 422], 'Cyclic workflow YAML must be rejected');
    assert.match(cycRes.text(), /cycle|circular|dag/i);

    // Register & run custom valid YAML
    const validYaml = loadFixture('custom-workflow-valid.sdworkflow.yaml');
    let regRes = await http.postRaw('/api/workflows', validYaml, 'application/yaml');
    if (regRes.status === 415) {
      regRes = await http.postJson('/api/workflows', { yaml: validYaml, content: validYaml });
    }
    assertStatus(regRes.status, [200, 201], 'Register valid custom workflow YAML');

    const mcpList = await mcpHttp.callTool('list_workflows', {}, { withAcceptHeader: true });
    assert.ok(extractMcpToolPayload(mcpList).text.includes('com.e2e.music-video-lipsync'));

    const runCustom = await http.postJson(
      `/api/projects/${encodeURIComponent(projectId)}/workflows/com.e2e.music-video-lipsync/run`,
      { inputs: { projectId, targetModel: 'seedance-2.5', generateAudioFirst: true } },
      { timeoutMs: 60_000 }
    );
    assertStatus(runCustom.status, [200, 201, 202], 'Run com.e2e.music-video-lipsync');
    const trace = runCustom.data?.trace ?? runCustom.data;
    assert.equal(trace.status, 'completed', `Custom workflow trace not completed: ${JSON.stringify(trace)}`);
    const traceStr = JSON.stringify(trace);
    for (const stepId of ['inspect_project', 'ensure_shots', 'route_model', 'compile_all_shots', 'synth_audio_track', 'export_music_daw']) {
      assert.ok(traceStr.includes(stepId), `Workflow trace missing step "${stepId}"`);
    }
  }),

  // T4-06
  t('T4-06', 'H+F+C', ['F14', 'F15', 'F21', 'F22', 'F24'], 'Multi-Platform Plugin Pack & Live Protocol Verification Across All 5 Platforms', async ({ baseUrl, http, mcpHttp, repoRoot }) => {
    // 1. Validator CLI
    execFileSync(process.execPath, [path.join(repoRoot, 'scripts', 'validate-plugins.mjs')], {
      cwd: repoRoot, stdio: 'pipe', timeout: 20_000,
    });

    // 2. Antigravity
    const agDir = resolvePluginDir('antigravity', repoRoot);
    const agPlugin = JSON.parse(fs.readFileSync(path.join(agDir, '.antigravity-plugin', 'plugin.json'), 'utf8'));
    assert.ok(agPlugin.name && agPlugin.version && agPlugin.description);
    validateSkillMd(fs.readFileSync(path.join(repoRoot, '.agents', 'skills', 'seedance-director', 'SKILL.md'), 'utf8'));
    assert.ok(JSON.parse(fs.readFileSync(path.join(repoRoot, '.agents', 'mcp_config.json'), 'utf8')).mcpServers);
    assertStatus((await http.getJson('/api/plugins/antigravity')).status, 200);

    // Antigravity bridge round-trip
    const { projectId } = await createProject(http, { title: 'T4-06 Platforms' });
    const png = makeSyntheticPng(128, 128);
    const fdPng = new FormData();
    fdPng.append('projectId', projectId);
    fdPng.append('kind', 'image');
    fdPng.append('filename', 'ag-frame.png');
    fdPng.append('file', new Blob([png], { type: 'image/png' }), 'ag-frame.png');
    let ing = await http.postMultipart('/api/assets/ingest', fdPng);
    if (ing.status === 415 || ing.status === 400) {
      ing = await http.postJson('/api/assets/ingest', { projectId, kind: 'image', filename: 'ag-frame.png', mimeType: 'image/png', contentBase64: png.toString('base64') });
    }
    assertStatus(ing.status, [200, 201]);
    assert.equal(sha256Hex((await http.getBuffer(`/api/assets/${encodeURIComponent(extractAssetId(ing.data))}/content`)).buffer), sha256Hex(png));

    // 3. Claude + live stdio & 5x concurrent HTTP MCP
    const clDir = resolvePluginDir('claude', repoRoot);
    const clPlugin = JSON.parse(fs.readFileSync(path.join(clDir, '.claude-plugin', 'plugin.json'), 'utf8'));
    assert.ok(clPlugin.name && clPlugin.version && clPlugin.description);
    assertExactSet(extractManifestToolNames(JSON.parse(fs.readFileSync(path.join(clDir, 'anthropic-tools.json'), 'utf8'))), CANONICAL_18_TOOL_NAMES, 'Claude tools');
    assertStatus((await http.getJson('/api/plugins/claude')).status, 200);

    const stdio = new McpStdioClient({ baseUrl, repoRoot });
    try {
      await stdio.initialize();
      assertExactSet((await stdio.listTools()).map((x) => x.name), CANONICAL_18_TOOL_NAMES, 'Claude MCP stdio');
    } finally {
      await stdio.close();
    }
    const batch = await mcpHttp.runConcurrentBatch([
      { method: 'tools/list', withAcceptHeader: true },
      { method: 'tools/call', params: { name: 'list_workflows', arguments: {} }, withAcceptHeader: 'wildcard' },
      { method: 'tools/call', params: { name: 'list_media_providers', arguments: {} }, withAcceptHeader: false },
      { method: 'tools/call', params: { name: 'get_project_state', arguments: { projectId } }, withAcceptHeader: true },
      { method: 'tools/list', withAcceptHeader: false },
    ]);
    for (const r of batch) assertStatus(r.status, 200, 'T4-06 concurrent /mcp');

    // 4. ChatGPT
    const cgDir = resolvePluginDir('chatgpt', repoRoot);
    validateOpenApi31((await http.getJson('/api/openapi.json')).data);
    validateChatGptMcp(JSON.parse(fs.readFileSync(path.join(cgDir, 'mcp.json'), 'utf8')));
    assert.ok(fs.readFileSync(path.join(cgDir, 'gpt-instructions.md'), 'utf8').trim().length > 50);
    assertStatus((await http.getJson('/api/plugins/chatgpt')).status, 200);

    // 5. Gemini
    const gemDir = resolvePluginDir('gemini', repoRoot);
    validateGeminiExtension(JSON.parse(fs.readFileSync(path.join(gemDir, 'gemini-extension.json'), 'utf8')));
    validateGeminiTools(JSON.parse(fs.readFileSync(path.join(gemDir, 'gemini-tools.json'), 'utf8')));
    assert.ok(fs.readFileSync(path.join(gemDir, 'GEMINI.md'), 'utf8').trim().length > 50);
    assertStatus((await http.getJson('/api/plugins/gemini')).status, 200);

    // 6. Kimi K Mobile
    const kmDir = resolvePluginDir('kimi-mobile', repoRoot);
    assertExactSet(extractManifestToolNames(JSON.parse(fs.readFileSync(path.join(kmDir, 'kimi-tools.json'), 'utf8'))), CANONICAL_18_TOOL_NAMES, 'Kimi tools');
    assert.ok(fs.existsSync(path.join(kmDir, 'kimi-mcp.json')));
    assert.ok(fs.existsSync(path.join(kmDir, 'kimi-plus-prompt.md')));
    assertStatus((await http.getJson('/api/plugins/kimi-mobile')).status, 200);

    const man = await http.request('GET', '/manifest.webmanifest');
    assertStatus(man.status, 200);
    assert.match(man.contentType, /application\/manifest\+json/i);
    validatePwaManifest(man.json());
  }),

  // T4-07
  t('T4-07', 'H+E+F+G', ['F23', 'F26', 'F27'], 'Full Desktop (1440x900) Visual AI Studio Playwright Walkthrough Across All 7 Views', async ({ baseUrl, getBrowser }) => {
    const browser = await getBrowser();
    await browser.openDesktop();
    try {
      await browser.goto(`${baseUrl}/`);
      await browser.waitForSelector('main', { timeoutMs: 12_000 });

      const initLayout = await browser.checkLayout();
      assert.equal(initLayout.hasHorizontalOverflow, false, `Desktop initial overflow: ${initLayout.scrollWidth}`);
      assert.ok(initLayout.landmarks.nav >= 1 && initLayout.landmarks.main >= 1);

      // View 1: Screenplay
      await browser.waitForSelector('textarea', { timeoutMs: 10_000 });
      await browser.fill('textarea', loadFixture('sci-fi-short.fountain'));
      await clickControl(browser, [/parse|breakdown/i], { label: 'Parse screenplay' });
      await browser.waitForText('ORBITAL RELAY', { timeoutMs: 12_000 });

      // View 2: Shot List & Seedance
      await clickControl(browser, [/shot\s*list|shots|seedance/i], { label: 'Shot List nav' });
      await clickControl(browser, [/generate\s*shots|generate/i], { label: 'Generate shots' });
      await browser.waitForText('1A', { timeoutMs: 12_000 });
      await clickControl(browser, [/compile/i], { label: 'Compile prompt' });

      // Right Panel: Director Chat Composer
      const chatSel = await browser.evaluate(() => {
        for (const el of document.querySelectorAll('textarea, input[type="text"], input:not([type])')) {
          const ph = `${el.getAttribute('placeholder') || ''} ${el.getAttribute('aria-label') || ''}`;
          if (/chat|director|ask|compose|message/i.test(ph)) {
            el.setAttribute('data-e2e-chat', '1');
            return '[data-e2e-chat="1"]';
          }
        }
        return null;
      });
      assert.ok(chatSel, 'Desktop Chat Composer input not found');
      await submitChatAndAwaitReply(
        browser,
        chatSel,
        'Audit Shot 1A for Seedance 2.5 best practices and generate storyboard',
        { timeoutMs: 12_000 }
      );

      // Traverse remaining views: Media Lab, Video Editor, Audio/DAW Mixer, Workflows, Platform Plugins
      for (const [rx, label, expectRx] of [
        [/media\s*lab|media/i, 'Media Lab', /local-deterministic|provider|generate|media/i],
        [/video\s*editor|editor|timeline/i, 'Video Editor', /timeline|editor|render|export|00:00/i],
        [/audio|daw|mixer/i, 'Audio / DAW Mixer', /dialogue|sfx|music|master/i],
        [/workflows/i, 'Workflows', /screenplay-breakdown|workflow/i],
        [/plugins|platforms/i, 'Platform Plugins', /antigravity|claude|chatgpt|gemini|kimi/i],
      ]) {
        await clickControl(browser, [rx], { label });
        const lay = await browser.checkLayout();
        assert.equal(lay.hasHorizontalOverflow, false, `Desktop overflow on ${label}`);
        const txt = await browser.evaluate(() => document.body.innerText);
        assert.match(txt, expectRx, `${label} missing expected content`);
      }

      // Take verification screenshot in os.tmpdir() and verify valid PNG (cleaned up immediately)
      await withTempDir('seedance-t407-shot-', async (dir) => {
        const shotPath = path.join(dir, 't4-07-desktop-1440x900.png');
        await browser.screenshot(shotPath);
        validatePng(fs.readFileSync(shotPath));
      });

      const diag = await browser.getDiagnostics();
      assert.equal(diag.pageErrors.length, 0, `T4-07 pageErrors: ${diag.pageErrors.join('; ')}`);
      assert.equal(diag.consoleErrors.length, 0, `T4-07 consoleErrors: ${diag.consoleErrors.join('; ')}`);
    } finally {
      await browser.closeContext();
    }
  }),

  // T4-08
  t('T4-08', 'H+E+F', ['F23', 'F24', 'F26', 'F27'], 'Full Phone (390x844) Mobile Studio & Kimi K Companion Playwright Walkthrough', async ({ baseUrl, getBrowser }) => {
    const browser = await getBrowser();
    await browser.openMobile();
    try {
      // 1. Verify PWA manifest via Playwright context request
      const manReq = await browser.requestGet(`${baseUrl}/manifest.webmanifest`);
      assertStatus(manReq.status, 200, 'Mobile PWA manifest');
      assert.match(String(manReq.headers['content-type'] ?? ''), /application\/manifest\+json/i);
      validatePwaManifest(JSON.parse(manReq.text));

      // 2. Navigate via /?import=<base64url> deep link
      const mobileScene = 'INT. KIMI MOBILE CAFE - NIGHT\n\nSORA\nLet us storyboard this scene right from my phone.';
      const encoded = Buffer.from(mobileScene, 'utf8').toString('base64url');
      await browser.goto(`${baseUrl}/?import=${encoded}`);
      await browser.waitForFunction(
        "() => (document.body.innerText + ' ' + [...document.querySelectorAll('textarea')].map(t => t.value).join(' ')).includes('KIMI MOBILE CAFE')",
        undefined,
        { timeoutMs: 12_000 }
      );

      // 3 & 4. Verify sticky bottom nav position & >= 44x44px touch targets
      const lay0 = await browser.checkLayout();
      assert.equal(lay0.hasHorizontalOverflow, false, `Mobile overflow on load: ${lay0.scrollWidth}`);
      assert.ok(lay0.navBox && lay0.navBox.y >= 650 && lay0.navBox.y + lay0.navBox.height <= 846, `Sticky bottom nav box out of expected bottom region: ${JSON.stringify(lay0.navBox)}`);
      assert.ok(lay0.navTargets.length >= 4, `Expected >= 4 mobile bottom-nav buttons, found ${lay0.navTargets.length}`);
      for (const btn of lay0.navTargets) {
        assert.ok(btn.width >= 44 && btn.height >= 44, `Touch target "${btn.text}" too small: ${btn.width}x${btn.height}px`);
      }

      // 5. Tap across all 5 mobile tabs asserting zero horizontal overflow
      for (const [rx, label] of [
        [/script|screenplay/i, 'Script'],
        [/shots/i, 'Shots'],
        [/editor|video/i, 'Editor'],
        [/mixer|audio|daw/i, 'Mixer'],
        [/more|plugins|menu/i, 'More/Plugins'],
      ]) {
        await clickControl(browser, [rx], { tap: true, label: `Mobile tab ${label}` });
        const lay = await browser.checkLayout();
        assert.equal(lay.hasHorizontalOverflow, false, `Mobile overflow on tab ${label}: ${lay.scrollWidth}`);
      }

      // 6. Open slide-over Chat Composer drawer and submit a prompt
      await clickControl(browser, [/chat|director|assistant/i], { tap: true, label: 'Mobile Chat Drawer' });
      const chatLay = await browser.checkLayout();
      assert.equal(chatLay.hasHorizontalOverflow, false, 'Mobile overflow with Chat drawer open');
      const mobileChatInput = await browser.evaluate(() => {
        for (const el of document.querySelectorAll('textarea, input[type="text"], input:not([type])')) {
          const ph = `${el.getAttribute('placeholder') || ''} ${el.getAttribute('aria-label') || ''}`;
          if (/chat|director|ask|compose|message/i.test(ph)) {
            el.setAttribute('data-e2e-mchat', '1');
            return '[data-e2e-mchat="1"]';
          }
        }
        return null;
      });
      assert.ok(mobileChatInput, 'Mobile Chat drawer input not found');
      await submitChatAndAwaitReply(
        browser,
        mobileChatInput,
        'Break down this scene for Seedance 2.5',
        { timeoutMs: 12_000 }
      );

      // Close Chat drawer if close button visible
      await browser.evaluate(() => {
        for (const el of document.querySelectorAll('button')) {
          if (/close|dismiss|×/i.test(`${el.innerText || ''} ${el.getAttribute('aria-label') || ''}`)) {
            el.click();
            break;
          }
        }
      });

      // 7. Navigate to More/Plugins & trigger Kimi K 6-digit pairing code
      await clickControl(browser, [/more|plugins|menu/i], { tap: true, label: 'More/Plugins tab' });
      await clickControl(browser, [/pair|kimi.*pair|generate.*code/i], { tap: true, label: 'Kimi Pairing trigger' });
      await browser.waitForFunction("() => /\\b\\d{6}\\b/.test(document.body.innerText)", undefined, { timeoutMs: 12_000 });

      // Screenshot in os.tmpdir() + PNG validation + cleanup
      await withTempDir('seedance-t408-shot-', async (dir) => {
        const shotPath = path.join(dir, 't4-08-mobile-390x844.png');
        await browser.screenshot(shotPath);
        validatePng(fs.readFileSync(shotPath));
      });

      const diag = await browser.getDiagnostics();
      assert.equal(diag.pageErrors.length, 0, `T4-08 mobile pageErrors: ${diag.pageErrors.join('; ')}`);
      assert.equal(diag.consoleErrors.length, 0, `T4-08 mobile consoleErrors: ${diag.consoleErrors.join('; ')}`);
    } finally {
      await browser.closeContext();
    }
  }),
];
