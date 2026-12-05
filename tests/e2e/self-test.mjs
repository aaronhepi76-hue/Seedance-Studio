#!/usr/bin/env node
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import httpNode from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BrowserDriver } from './lib/browser-driver.mjs';
import { extractAssetId, extractId, extractLintIssues } from './lib/extractors.mjs';
import {
  DISK_FIXTURE_NAMES,
  loadFixture,
  makeSyntheticMidi,
  makeSyntheticPng,
  makeSyntheticWav,
} from './lib/fixtures.mjs';
import { HttpClient } from './lib/http-client.mjs';
import { extractMcpToolPayload, McpHttpClient, McpStdioClient } from './lib/mcp-client.mjs';
import { submitChatAndAwaitReply } from './lib/test-helpers.mjs';
import {
  checkChatGptMcp,
  checkDawProject,
  checkEdl,
  checkFcpxml,
  checkGeminiExtension,
  checkGeminiTools,
  checkMidi,
  checkMp4,
  checkOpenApi31,
  checkOtio,
  checkPng,
  checkPwaManifest,
  checkRpp,
  checkSkillMd,
  checkSrt,
  checkStemsZip,
  checkWav,
  checkXml,
  createOscLoopbackListener,
  encodeOscPacket,
  parseOscPacket,
  validatePng,
} from './lib/validators.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUN_MJS = path.join(__dirname, 'run.mjs');

function makeZipViaPython(zipPath, entries) {
  const py = `
import base64, json, sys, zipfile
zip_path = sys.argv[1]
items = json.loads(sys.stdin.read())
with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
    for name, b64 in items.items():
        zf.writestr(name, base64.b64decode(b64))
`;
  const encoded = {};
  for (const [k, v] of Object.entries(entries)) {
    const buf = Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'utf8');
    encoded[k] = buf.toString('base64');
  }
  execFileSync('python3', ['-c', py, zipPath], { input: JSON.stringify(encoded) });
}

export async function runSelfTest({ verbose = false, json = false } = {}) {
  const startedAt = Date.now();
  const checks = [];
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'seedance-e2e-selftest-'));

  const runCheck = async (name, fn) => {
    const t0 = Date.now();
    try {
      await fn();
      const durationMs = Date.now() - t0;
      checks.push({ name, status: 'passed', durationMs });
      if (!json) console.log(`  PASS [self-test] ${name} (${durationMs}ms)`);
    } catch (err) {
      const durationMs = Date.now() - t0;
      checks.push({ name, status: 'failed', durationMs, error: err?.message || String(err) });
      if (!json) {
        console.error(`  FAIL [self-test] ${name} (${durationMs}ms)\n       ${err?.message || String(err)}`);
        if (verbose && err?.stack) console.error(err.stack);
      }
    }
  };

  let mockServer = null;
  let browser = null;

  try {
    // 1. CLI flags & exact 117-test discovery
    await runCheck('CLI flags (--list discovers 117 tests = 45+52+12+8; invalid --tier=99 exits 2)', async () => {
      const listRes = spawnSync(process.execPath, [RUN_MJS, '--list', '--json'], { encoding: 'utf8' });
      assert.equal(listRes.status, 0, `--list exited ${listRes.status}: ${listRes.stderr}`);
      const parsed = JSON.parse(listRes.stdout);
      assert.equal(parsed.total, 117, `Expected 117 total tests, got ${parsed.total}`);
      const counts = Object.fromEntries(parsed.tiers.map((t) => [t.tier, t.count]));
      assert.deepEqual(counts, { 1: 45, 2: 52, 3: 12, 4: 8 }, `Unexpected tier counts: ${JSON.stringify(counts)}`);

      const badRes = spawnSync(process.execPath, [RUN_MJS, '--tier=99'], { encoding: 'utf8' });
      assert.equal(badRes.status, 2, `Expected exit code 2 for --tier=99, got ${badRes.status}`);

      // --filter with 0 matches + --json must emit structured JSON and exit 1
      const zeroRes = spawnSync(process.execPath, [RUN_MJS, '--filter=NO_SUCH_TEST_XYZ', '--json'], { encoding: 'utf8' });
      assert.equal(zeroRes.status, 1, `Expected exit code 1 for 0-match filter, got ${zeroRes.status}`);
      const zeroJson = JSON.parse(zeroRes.stdout);
      assert.equal(zeroJson.ok, false);
      assert.match(String(zeroJson.error ?? ''), /No tests matched/i);
      assert.deepEqual(zeroJson.totals, { passed: 0, failed: 0, skipped: 0 });
      assert.deepEqual(zeroJson.results, []);
    });

    // 2. All 6 disk fixtures & E15 two-space blank line preservation
    await runCheck('Fixtures integrity (all 6 files exist + E15 two-space dialogue line preserved)', async () => {
      for (const name of DISK_FIXTURE_NAMES) {
        const content = loadFixture(name);
        assert.ok(content.length > 50, `Fixture ${name} is empty or too short`);
      }
      const edgeFountain = loadFixture('fountain-edge-cases.fountain');
      assert.ok(
        edgeFountain.includes("Drop the drive, Kenji.\n  \nWe don't walk off this roof"),
        'E15 two-space blank line inside @McCLANE dialogue was not preserved!'
      );
    });

    // 3. PNG & WAV validators (positive + negative)
    await runCheck('PNG & WAV binary validators (positive + negative)', async () => {
      const png = makeSyntheticPng(32, 24);
      const pngOk = checkPng(png);
      assert.equal(pngOk.valid, true);
      assert.equal(pngOk.width, 32);
      assert.equal(pngOk.height, 24);
      assert.equal(checkPng(Buffer.from('not a png')).valid, false);
      const zeroIhdr = Buffer.from(png);
      zeroIhdr.writeUInt32BE(0, 16);
      assert.equal(checkPng(zeroIhdr).valid, false);
      // 0-IDAT PNG (magic + 64x64 IHDR + IEND, no IDAT) must be rejected
      const noIdatPng = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.from([0, 0, 0, 13]),
        Buffer.from('IHDR', 'ascii'),
        Buffer.from([0, 0, 0, 64, 0, 0, 0, 64, 8, 2, 0, 0, 0]),
        Buffer.alloc(4),
        Buffer.from([0, 0, 0, 0]),
        Buffer.from('IEND', 'ascii'),
        Buffer.alloc(4),
      ]);
      assert.equal(checkPng(noIdatPng).valid, false, '0-IDAT PNG must be rejected');

      const wav = makeSyntheticWav(1.5, 48000);
      const wavOk = checkWav(wav, { expectedSampleRate: 48000, minDurationSec: 1.4, maxDurationSec: 1.6 });
      assert.equal(wavOk.valid, true);
      assert.equal(checkWav(Buffer.from('NOPE_NOT_RIFF_WAV_DATA_AT_ALL_0000000000000000')).valid, false);
      const zeroDataWav = makeSyntheticWav(1.0, 48000).subarray(0, 44);
      zeroDataWav.writeUInt32LE(0, 40);
      assert.equal(checkWav(zeroDataWav).valid, false);
      // Truncated WAV data chunk (header claims 1.0s = 192000B, only 4B present) must be rejected
      const truncWav = Buffer.from(makeSyntheticWav(1.0, 48000).subarray(0, 48));
      assert.equal(checkWav(truncWav).valid, false, 'Truncated WAV data chunk must be rejected');
    });

    // 4. MP4 validator (missing ffprobe diagnostic + mock ffprobe pos/neg + real ffmpeg if present)
    await runCheck('MP4 validator (missing ffprobe, mock ffprobe pos+neg, and real ffmpeg if available)', async () => {
      const dummyMp4 = path.join(tmpDir, 'dummy.mp4');
      await fsp.writeFile(dummyMp4, Buffer.from('00000018667479706d703432', 'hex'));

      // Missing ffprobe diagnostic
      const missingRes = checkMp4(dummyMp4, { ffprobeBin: 'ffprobe_definitely_missing_xyz' });
      assert.equal(missingRes.valid, false);
      assert.match(missingRes.errors.join(' '), /ENOENT|not found/i);

      // Mock ffprobe positive & negative (missing audio / 0 duration)
      const mockBinDir = path.join(tmpDir, 'mock-bin');
      await fsp.mkdir(mockBinDir, { recursive: true });
      const mockFfprobe = path.join(mockBinDir, 'ffprobe');
      await fsp.writeFile(
        mockFfprobe,
        `#!/usr/bin/env node
const target = process.argv[process.argv.length - 1];
if (target.endsWith('bad.mp4')) {
  console.log(JSON.stringify({ format: { duration: "0" }, streams: [{ codec_type: "video", codec_name: "h264", width: 640, height: 360 }] }));
} else {
  console.log(JSON.stringify({ format: { duration: "3.5" }, streams: [{ codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p", width: 640, height: 360 }, { codec_type: "audio", codec_name: "aac", sample_rate: "48000" }] }));
}
`,
        { mode: 0o755 }
      );
      const mockEnv = { ...process.env, PATH: `${mockBinDir}:${process.env.PATH}` };
      const goodMock = checkMp4(dummyMp4, { env: mockEnv, expectedVideoCodec: 'h264', expectedAudioCodec: 'aac', requireAudio: true });
      assert.equal(goodMock.valid, true, `Mock ffprobe valid failed: ${goodMock.errors.join('; ')}`);

      const badMp4 = path.join(tmpDir, 'bad.mp4');
      await fsp.writeFile(badMp4, Buffer.from('bad'));
      const badMock = checkMp4(badMp4, { env: mockEnv, requireAudio: true });
      assert.equal(badMock.valid, false, 'Mock ffprobe must reject missing audio + 0 duration');

      // If real ffmpeg & ffprobe exist on PATH, also test a real 1s H.264/AAC MP4
      const hasFfmpeg = spawnSync('which', ['ffmpeg']).status === 0 && spawnSync('which', ['ffprobe']).status === 0;
      if (hasFfmpeg) {
        const realMp4 = path.join(tmpDir, 'real.mp4');
        execFileSync('ffmpeg', [
          '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:d=1',
          '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
          '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', realMp4,
        ], { stdio: 'ignore' });
        assert.equal(checkMp4(realMp4, { expectedVideoCodec: 'h264', requireAudio: true }).valid, true);
        assert.equal(checkMp4(badMp4, { requireAudio: true }).valid, false);
      }
    });

    // 5. XML, DAWproject ZIP & Stems ZIP validators (positive + negative)
    await runCheck('XML, DAWproject v1.0 ZIP & Stems ZIP validators (positive + negative)', async () => {
      assert.equal(checkXml('<root a="1"><child/></root>').valid, true);
      assert.equal(checkXml('<root><child></root>').valid, false);
      assert.equal(checkXml('').valid, false);

      const wavBuf = makeSyntheticWav(1.0, 48000);
      const goodDawZip = path.join(tmpDir, 'good.dawproject');
      makeZipViaPython(goodDawZip, {
        'project.xml': '<Project version="1.0"><Transport><Tempo value="120"/></Transport><Structure><Track name="Dialogue"/></Structure><Arrangement><Audio path="audio/dialogue.wav"/></Arrangement></Project>',
        'metadata.xml': '<MetaData><Title>SelfTest</Title></MetaData>',
        'audio/dialogue.wav': wavBuf,
      });
      assert.equal(checkDawProject(goodDawZip).valid, true);

      const badDawZip = path.join(tmpDir, 'bad.dawproject');
      makeZipViaPython(badDawZip, {
        'project.xml': '<Project version="1.0"><Transport/><Structure/><Arrangement><Audio path="audio/missing.wav"/></Arrangement></Project>',
        'metadata.xml': '<MetaData/>',
      });
      assert.equal(checkDawProject(badDawZip).valid, false);
      assert.equal(checkDawProject(Buffer.from('not a zip')).valid, false);

      const goodStems = path.join(tmpDir, 'stems.zip');
      makeZipViaPython(goodStems, {
        'DX.wav': wavBuf,
        'SFX.wav': wavBuf,
        'spotting-sheet.json': JSON.stringify([{ cueId: '1D1', stem: 'DX', tcIn: '00:00:00:00' }]),
        'spotting-sheet.csv': 'cueId,stem,tcIn\n1D1,DX,00:00:00:00\n',
      });
      assert.equal(checkStemsZip(goodStems, { requireAlignedDurations: true }).valid, true);

      const badStems = path.join(tmpDir, 'bad-stems.zip');
      makeZipViaPython(badStems, { 'DX.wav': Buffer.from('corrupt wav') });
      assert.equal(checkStemsZip(badStems).valid, false);

      // Empty/whitespace spotting-sheet.csv in Stems ZIP must be rejected
      const emptyCsvStems = path.join(tmpDir, 'empty-csv-stems.zip');
      makeZipViaPython(emptyCsvStems, {
        'DX.wav': wavBuf,
        'spotting-sheet.json': '[]',
        'spotting-sheet.csv': '   \n',
      });
      assert.equal(checkStemsZip(emptyCsvStems).valid, false, 'Empty spotting-sheet.csv in Stems ZIP must be rejected');
    });

    // 6. OTIO, FCPXML, EDL, RPP, MIDI & SRT validators (positive + negative)
    await runCheck('NLE/DAW text & binary validators: OTIO, FCPXML, EDL, RPP, MIDI, SRT (pos + neg)', async () => {
      const goodOtio = {
        OTIO_SCHEMA: 'Timeline.1',
        name: 'Test',
        tracks: {
          OTIO_SCHEMA: 'Stack.1',
          children: [{
            OTIO_SCHEMA: 'Track.1',
            kind: 'Video',
            children: [{
              OTIO_SCHEMA: 'Clip.2',
              name: 'Shot 1A',
              source_range: {
                OTIO_SCHEMA: 'TimeRange.1',
                start_time: { OTIO_SCHEMA: 'RationalTime.1', value: 0, rate: 24 },
                duration: { OTIO_SCHEMA: 'RationalTime.1', value: 96, rate: 24 },
              },
            }],
          }],
        },
      };
      assert.equal(checkOtio(goodOtio).valid, true);
      assert.equal(checkOtio({ OTIO_SCHEMA: 'Wrong.1' }).valid, false);

      const goodFcp = '<fcpxml version="1.11"><resources><format id="r1" frameDuration="1/24s"/><asset id="r2" duration="96/24s"/></resources><library><event name="E"><project name="P"><sequence duration="96/24s"><spine><asset-clip ref="r2" offset="0s" duration="96/24s"/></spine></sequence></project></event></library></fcpxml>';
      assert.equal(checkFcpxml(goodFcp).valid, true);
      assert.equal(checkFcpxml('<fcpxml version="1.11"><resources/><library><event/></library></fcpxml>').valid, false);
      assert.equal(checkFcpxml(goodFcp.replace('96/24s', '2.333s')).valid, false);
      // Regression: empty second <event/>, empty <spine/> (0 clips), and zero denominator 120/0s
      const secondEmptyEventFcp = goodFcp.replace('</library>', '<event name="Empty"/></library>');
      assert.equal(checkFcpxml(secondEmptyEventFcp).valid, false, 'FCPXML with empty second <event/> must be rejected');
      const emptySpineFcp = '<fcpxml version="1.11"><resources/><library><event name="E"><project name="P"><sequence duration="5s"><spine/></sequence></project></event></library></fcpxml>';
      assert.equal(checkFcpxml(emptySpineFcp).valid, false, 'FCPXML with empty <spine/> (0 clips) must be rejected');
      assert.equal(checkFcpxml(goodFcp.replace('96/24s', '120/0s')).valid, false, 'FCPXML zero denominator 120/0s must be rejected');

      const goodEdl = 'TITLE: TEST\nFCM: NON-DROP FRAME\n\n001  REEL_001 V     C        00:00:00:00 00:00:04:00 00:00:00:00 00:00:04:00\n* FROM CLIP NAME: Long_Hero_Shot_01.mp4\n';
      assert.equal(checkEdl(goodEdl).valid, true);
      assert.equal(checkEdl(goodEdl.replace('REEL_001', 'TOOLONGREEL99')).valid, false);
      assert.equal(checkEdl('001 REEL1 V C 00:00:00:00 00:00:04:00 00:00:00:00 00:00:04:00').valid, false);

      const goodRpp = '<REAPER_PROJECT 0.1 "7.0"\n  <TRACK\n    NAME "DX"\n    <ITEM\n      POSITION 0\n    >\n  >\n>\n';
      assert.equal(checkRpp(goodRpp).valid, true);
      assert.equal(checkRpp('<REAPER_PROJECT 0.1\n  <TRACK\n>').valid, false);

      const goodMidi = makeSyntheticMidi(['Shot 1A', 'Shot 1B']);
      assert.equal(checkMidi(goodMidi, { requireMarkers: true }).valid, true);
      assert.equal(checkMidi(Buffer.from('NOPE000000000000')).valid, false);
      // Regression: MIDI numTracks mismatch (header declares 3, only 1 MTrk chunk)
      const mismatchMidi = Buffer.from(goodMidi);
      mismatchMidi.writeUInt16BE(3, 10);
      assert.equal(checkMidi(mismatchMidi).valid, false, 'MIDI numTracks mismatch must be rejected');

      const goodSrt = '1\n00:00:00,500 --> 00:00:03,500\nHello world\n';
      assert.equal(checkSrt(goodSrt).valid, true);
      assert.equal(checkSrt('1\n00:00:03,500 --> 00:00:00,500\nBackwards\n').valid, false);
      assert.equal(checkSrt('1\n00:00:00.500 --> 00:00:03.500\nDot instead of comma\n').valid, false);
    });

    // 7. OpenAPI 3.1 & 5-Platform Manifest Validators (positive + negative)
    await runCheck('OpenAPI 3.1 & 5-Platform manifest validators (positive + negative)', async () => {
      const goodOai = {
        openapi: '3.1.0',
        servers: [{ url: 'http://127.0.0.1:4173' }],
        paths: {
          '/api/workflows': { get: { operationId: 'list_workflows', 'x-openai-isConsequential': false } },
        },
      };
      assert.equal(checkOpenApi31(goodOai).valid, true);
      const oai31Ops = { openapi: '3.1.0', servers: [{ url: 'http://x' }], paths: {} };
      for (let i = 0; i < 31; i++) {
        oai31Ops.paths[`/op${i}`] = { get: { operationId: `op_${i}`, 'x-openai-isConsequential': false } };
      }
      assert.equal(checkOpenApi31(oai31Ops).valid, false);

      assert.equal(checkSkillMd('---\nname: seedance-director\ndescription: Best-practice Seedance director skill.\n---\n\n# Instructions\nDo great filmmaking.\n').valid, true);
      assert.equal(checkSkillMd('---\nname: Bad Name!\ndescription: short\n---\n').valid, false);

      assert.equal(
        checkGeminiExtension({
          name: 'seedance-director',
          contextFileName: 'GEMINI.md',
          settings: [{ envVar: 'STUDIO_API_URL' }],
          mcpServers: { studio: { env: { STUDIO_API_URL: '${STUDIO_API_URL}', EXT: '${extensionPath}' } } },
        }).valid,
        true
      );
      assert.equal(
        checkGeminiExtension({
          name: 'seedance-director',
          settings: [],
          mcpServers: { studio: { env: { SECRET: '${UNDECLARED_VAR}' } } },
        }).valid,
        false
      );
      // Regression: undeclared ${VAR} inside mcpServers.*.args and headers
      assert.equal(
        checkGeminiExtension({
          name: 'seedance-director',
          contextFileName: 'GEMINI.md',
          settings: [],
          mcpServers: {
            studio: {
              command: 'node',
              args: ['${UNDECLARED_PATH}/cli.js'],
              headers: { Authorization: 'Bearer ${UNDECLARED_TOKEN}' },
            },
          },
        }).valid,
        false,
        'Undeclared ${VAR} in mcpServers.args/headers must be rejected'
      );

      assert.equal(checkGeminiTools({ tools: [{ functionDeclarations: [{ name: 'parse_screenplay', parameters: { type: 'OBJECT', properties: { content: { type: 'STRING' } } } }] }] }).valid, true);
      assert.equal(checkGeminiTools({ tools: [{ functionDeclarations: [{ name: 'bad', parameters: { $schema: 'http://x', additionalProperties: false, type: ['string', 'null'] } }] }] }).valid, false);
      // Regression: top-level $schema & tools[1] forbidden keys in gemini-tools.json
      assert.equal(
        checkGeminiTools({
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          tools: [{ functionDeclarations: [{ name: 'ok_fn', parameters: { type: 'OBJECT', properties: {} } }] }],
        }).valid,
        false,
        'Top-level $schema in gemini-tools.json must be rejected'
      );
      assert.equal(
        checkGeminiTools({
          tools: [
            { functionDeclarations: [{ name: 'ok_fn', parameters: { type: 'OBJECT', properties: {} } }] },
            { functionDeclarations: [{ name: 'bad_fn2', parameters: { type: 'OBJECT', additionalProperties: false } }] },
          ],
        }).valid,
        false,
        'Forbidden key in tools[1] must be rejected'
      );

      assert.equal(checkChatGptMcp({ mcpServers: { studio: { url: 'https://example.com/mcp' } } }).valid, true);
      assert.equal(checkChatGptMcp({ mcpServers: { studio: { url: 'https://x/mcp', oauth: { clientSecret: 'leaked' } } } }).valid, false);
      // Regression: snake_case client_secret, kebab-case client-secret, and empty {}
      assert.equal(
        checkChatGptMcp({ mcpServers: { studio: { url: 'https://x/mcp', auth: { client_secret: 's3cr3t' } } } }).valid,
        false,
        'snake_case client_secret must be rejected'
      );
      assert.equal(
        checkChatGptMcp({ mcpServers: { studio: { url: 'https://x/mcp', auth: { 'client-secret': 's3cr3t' } } } }).valid,
        false,
        'kebab-case client-secret must be rejected'
      );
      assert.equal(checkChatGptMcp({}).valid, false, 'Empty {} ChatGPT mcp.json must be rejected');

      assert.equal(checkPwaManifest({ name: 'Seedance Studio', display: 'standalone', icons: [{ src: '/icon.png' }], share_target: { action: '/share-intake' } }).valid, true);
      assert.equal(checkPwaManifest({ name: 'Seedance Studio', display: 'browser' }).valid, false);

      // Extractor regressions: extractLintIssues, extractAssetId, extractId
      const lintWithData = extractLintIssues({ valid: false, errors: ['axis'], data: { shotId: 's1' } });
      assert.equal(lintWithData.valid, false, 'extractLintIssues must NOT invert valid:false when body.data exists');
      assert.deepEqual(lintWithData.errors, ['axis']);
      const lintWithStrResult = extractLintIssues({ result: 'failed', errors: ['dur'] });
      assert.equal(lintWithStrResult.valid, false, 'extractLintIssues must NOT invert valid:false when body.result is a string');
      assert.deepEqual(lintWithStrResult.errors, ['dur']);
      assert.equal(extractAssetId({ id: 'job_123', status: 'queued' }), undefined, 'extractAssetId must not return MediaJob id');
      assert.equal(extractAssetId({ id: 'job_123', status: 'completed', outputAssetIds: ['asset_999'] }), 'asset_999');
      assert.equal(extractId({ id: '' }), undefined, 'extractId must ignore empty string');
      assert.equal(extractId({ id: '   ', projectId: 'proj_1' }), 'proj_1');
    });

    // 8. UDP OSC 1.0 Loopback
    await runCheck('Real UDP OSC 1.0 loopback packet send/receive & malformed rejection', async () => {
      const osc = await createOscLoopbackListener();
      const sender = dgram.createSocket('udp4');
      try {
        const pkt = encodeOscPacket('/track/1/volume', [{ type: 'f', value: 0.75 }]);
        await new Promise((resolve, reject) => sender.send(pkt, osc.port, '127.0.0.1', (e) => (e ? reject(e) : resolve())));
        const msg = await osc.waitForMessage('/track/1/volume', 2000);
        assert.equal(msg.address, '/track/1/volume');
        assert.ok(Math.abs(msg.args[0] - 0.75) < 0.001);
        assert.throws(() => parseOscPacket(Buffer.from('bad!')), /Invalid OSC/);
        // Regression: trailing garbage bytes after final OSC arg must throw
        const trailingPkt = Buffer.concat([pkt, Buffer.from([1, 2, 3, 4])]);
        assert.throws(() => parseOscPacket(trailingPkt), /trailing unconsumed bytes/i);
      } finally {
        sender.close();
        await osc.close();
      }
    });

    // 9. MCP Stdio client against ephemeral mock stdio script
    await runCheck('McpStdioClient initialize -> tools/list -> tools/call -> clean shutdown', async () => {
      const mockStdioScript = path.join(tmpDir, 'mock-mcp-stdio.mjs');
      await fsp.writeFile(
        mockStdioScript,
        `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.id === undefined) return;
  let result = {};
  if (req.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'mock', version: '1.0' } };
  else if (req.method === 'tools/list') result = { tools: [{ name: 'list_workflows' }] };
  else if (req.method === 'tools/call') result = { content: [{ type: 'text', text: JSON.stringify({ ok: true, tool: req.params.name }) }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\\n');
});
`
      );
      const client = new McpStdioClient({ command: process.execPath, args: [mockStdioScript], repoRoot: tmpDir });
      try {
        const init = await client.initialize();
        assert.equal(init.serverInfo.name, 'mock');
        const tools = await client.listTools();
        assert.equal(tools.length, 1);
        const call = extractMcpToolPayload(await client.callTool('list_workflows', {}));
        assert.equal(call.isError, false);
        assert.equal(call.json.ok, true);
      } finally {
        await client.close();
      }

      // Regression: McpStdioClient with nonexistent command must reject Promise cleanly (no uncaught EventEmitter crash)
      const badClient = new McpStdioClient({ command: '/nonexistent_binary_xyz_12345', args: [], timeoutMs: 1500 });
      await assert.rejects(
        () => badClient.request('initialize', {}),
        /MCP stdio process (error|exited)|ENOENT/i
      );
      await badClient.close();
    });

    // 10. Ephemeral HTTP mock server + HttpClient (JSON, Range 206, SSE) + McpHttpClient (5x WITH & 5x WITHOUT Accept) + Playwright Desktop & Mobile
    const rangePayload = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz');
    mockServer = httpNode.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname === '/api/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', version: 'selftest' }));
      } else if (url.pathname === '/range') {
        const m = String(req.headers.range ?? '').match(/bytes=(\d+)-(\d*)/);
        if (m) {
          const start = Number(m[1]);
          const end = m[2] ? Math.min(Number(m[2]), rangePayload.length - 1) : rangePayload.length - 1;
          const slice = rangePayload.subarray(start, end + 1);
          res.writeHead(206, {
            'content-type': 'application/octet-stream',
            'accept-ranges': 'bytes',
            'content-range': `bytes ${start}-${end}/${rangePayload.length}`,
            'content-length': slice.length,
          });
          res.end(slice);
        } else {
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'accept-ranges': 'bytes' });
          res.end(rangePayload);
        }
      } else if (url.pathname === '/sse') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: token\ndata: {"chunk":"hello"}\n\n');
        res.write('event: done\ndata: {"ok":true}\n\n');
        res.end();
      } else if (url.pathname === '/sse-split') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: token\r\ndata: {"n":1}\r\n\r');
        setTimeout(() => {
          res.write('\nevent: token\r\ndata: {"n":2}\r\n\r\n');
          res.end();
        }, 25);
      } else if (url.pathname === '/mcp') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const rpc = JSON.parse(body);
          const accept = String(req.headers.accept ?? '');
          const reply = { jsonrpc: '2.0', id: rpc.id, result: { method: rpc.method, hadAccept: accept.length > 0 } };
          if (accept.includes('text/event-stream')) {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.end(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
          } else {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(reply));
          }
        });
      } else if (url.pathname === '/clean') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>
          body{margin:0;font-family:sans-serif} main{padding:12px}
          nav{position:fixed;bottom:0;left:0;right:0;display:flex;justify-content:space-around;background:#111;height:56px}
          nav button{min-width:48px;min-height:48px;color:#fff;background:#333;border:0}
        </style></head><body><main><h1 id="hdr">Ready</h1><div id="out">idle</div></main>
        <nav aria-label="Mobile Navigation">
          <button id="b1" onclick="document.getElementById('out').textContent='tapped'">Script</button>
          <button id="b2">Shots</button><button id="b3">Editor</button><button id="b4">Mixer</button>
        </nav></body></html>`);
      } else if (url.pathname === '/hidden-desktop-nav') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>
          body{margin:0;font-family:sans-serif} main{padding:12px}
          .desktop-nav{display:none}
          .subtabs{display:flex;gap:8px;margin-bottom:12px}
          .mobile-nav{position:fixed;bottom:0;left:0;right:0;display:flex;justify-content:space-around;background:#111;height:56px}
          .mobile-nav button{min-width:48px;min-height:48px;color:#fff;background:#333;border:0}
        </style></head><body>
        <nav class="desktop-nav"><button>Hidden Desktop</button></nav>
        <main>
          <div class="subtabs" role="tablist" aria-label="Workspace Tabs">
            <button role="tab" aria-selected="true">Fountain</button>
            <button role="tab" aria-selected="false">Bible</button>
          </div>
          <h1>Responsive Studio</h1>
        </main>
        <nav class="mobile-nav">
          <button>Script</button><button>Shots</button><button>Editor</button><button>Mixer</button>
        </nav></body></html>`);
      } else if (url.pathname === '/chat-welcome-replace') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body>
        <aside class="chat-panel">
          <div id="welcome">Welcome to Seedance Director Chat Composer! Paste a Fountain scene or ask the Director LLM to audit continuity, compile shots, and orchestrate media generation.</div>
          <div id="messages"></div>
          <form class="chat-input-bar" id="chat-form">
            <input id="chat-input" type="text" placeholder="Ask Director..." />
            <button type="submit">Send</button>
          </form>
        </aside>
        <script>
          document.getElementById('chat-form').addEventListener('submit', (e) => {
            e.preventDefault();
            const inp = document.getElementById('chat-input');
            const val = inp.value;
            inp.value = '';
            const w = document.getElementById('welcome');
            if (w) w.remove();
            const msgs = document.getElementById('messages');
            const u = document.createElement('div');
            u.setAttribute('data-role', 'user');
            u.className = 'message user';
            u.textContent = val;
            msgs.appendChild(u);
            setTimeout(() => {
              const a = document.createElement('div');
              a.setAttribute('data-role', 'assistant');
              a.className = 'message assistant';
              a.textContent = 'Shot 1A audited: valid.';
              msgs.appendChild(a);
            }, 50);
          });
        </script></body></html>`);
      } else if (url.pathname === '/chat-echo-only') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body>
        <aside class="chat-panel">
          <div id="messages"></div>
          <form class="chat-input-bar" id="chat-form">
            <input id="chat-input" type="text" placeholder="Ask Director..." />
            <button type="submit">Send</button>
          </form>
        </aside>
        <script>
          document.getElementById('chat-form').addEventListener('submit', (e) => {
            e.preventDefault();
            const inp = document.getElementById('chat-input');
            const val = inp.value;
            inp.value = '';
            const msgs = document.getElementById('messages');
            const u = document.createElement('div');
            u.setAttribute('data-role', 'user');
            u.className = 'message user';
            u.textContent = val;
            msgs.appendChild(u);
          });
        </script></body></html>`);
      } else if (url.pathname === '/overflow') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0"><div style="width:900px;height:40px">Wide</div></body></html>');
      } else if (url.pathname === '/tiny-target') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0"><nav><button style="width:20px;height:20px">X</button></nav></body></html>');
      } else if (url.pathname === '/errors') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body><script>console.error("E2E_TEST_CONSOLE_ERR"); setTimeout(() => { throw new Error("E2E_TEST_PAGE_ERR"); }, 10);</script></body></html>');
      } else {
        res.writeHead(404);
        res.end('not found');
      }
    });

    await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const mockUrl = `http://127.0.0.1:${mockServer.address().port}`;

    await runCheck('HttpClient (JSON, Range 206, SSE + CRLF chunk split) & McpHttpClient (5x WITH + 5x WITHOUT Accept wire proof)', async () => {
      const http = new HttpClient(mockUrl);
      const h = await http.getJson('/api/health');
      assert.equal(h.status, 200);
      assert.equal(h.data.status, 'ok');

      const r = await http.getRange('/range', 0, 9);
      assert.equal(r.status, 206);
      assert.equal(r.buffer.toString('ascii'), '0123456789');
      assert.equal(r.acceptRanges, 'bytes');

      const sse = await http.postSse('/sse', { hello: 1 });
      assert.equal(sse.status, 200);
      assert.equal(sse.events.length, 2);
      assert.equal(sse.events[0].data.chunk, 'hello');

      // Regression: SSE split \r\n\r + \n across chunks must yield 2 distinct JSON events
      const sseSplit = await http.postSse('/sse-split', { split: true });
      assert.equal(sseSplit.status, 200);
      assert.equal(sseSplit.events.length, 2, `Expected 2 SSE events across CRLF split, got ${JSON.stringify(sseSplit.events)}`);
      assert.equal(sseSplit.events[0].data?.n, 1);
      assert.equal(sseSplit.events[1].data?.n, 2);

      const mcpHttp = new McpHttpClient(mockUrl);
      const withAcc = await mcpHttp.runConcurrentBatch(
        Array.from({ length: 5 }, (_, i) => ({ method: `m_with_${i}`, withAcceptHeader: true }))
      );
      const withoutAcc = await mcpHttp.runConcurrentBatch(
        Array.from({ length: 5 }, (_, i) => ({ method: `m_without_${i}`, withAcceptHeader: false }))
      );
      const seenIds = new Set();
      for (const item of withAcc) {
        assert.equal(item.status, 200);
        assert.equal(item.message.id, item.id);
        assert.equal(item.message.result.hadAccept, true, 'withAcceptHeader:true must send Accept header');
        seenIds.add(item.id);
      }
      for (const item of withoutAcc) {
        assert.equal(item.status, 200);
        assert.equal(item.message.id, item.id);
        assert.equal(item.message.result.hadAccept, false, 'withAcceptHeader:false must omit Accept header on the wire');
        seenIds.add(item.id);
      }
      assert.equal(seenIds.size, 10, 'runConcurrentBatch must advance nextId monotonically without reusing IDs');
    });

    // 11. Real Headless Chromium Playwright Launch (Desktop 1440x900 + Mobile 390x844 hasTouch)
    await runCheck('BrowserDriver real Chromium Desktop 1440x900 & Mobile 390x844 (tap, overflow, <44px, initScript, errors)', async () => {
      browser = new BrowserDriver();

      // Desktop 1440x900 + initScript deleting requestMIDIAccess
      await browser.openDesktop({
        initScript: 'delete Navigator.prototype.requestMIDIAccess; try { delete navigator.requestMIDIAccess; } catch {}',
      });
      await browser.goto(`${mockUrl}/clean`);
      const deskLay = await browser.checkLayout();
      assert.equal(deskLay.innerWidth, 1440);
      assert.equal(deskLay.hasHorizontalOverflow, false);
      const hasMidi = await browser.evaluate(() => typeof navigator.requestMIDIAccess);
      assert.equal(hasMidi, 'undefined', 'initScript should remove navigator.requestMIDIAccess');

      // Intentional consoleError & pageError capture
      await browser.goto(`${mockUrl}/errors`);
      await browser.waitForFunction('() => true');
      await new Promise((r) => setTimeout(r, 100));
      const errDiag = await browser.getDiagnostics();
      assert.ok(errDiag.consoleErrors.some((e) => e.includes('E2E_TEST_CONSOLE_ERR')), 'Failed to capture console.error');
      assert.ok(errDiag.pageErrors.some((e) => e.includes('E2E_TEST_PAGE_ERR')), 'Failed to capture pageerror');

      // Mobile 390x844 with hasTouch=true & tap()
      await browser.openMobile();
      await browser.goto(`${mockUrl}/clean`);
      const mobLay = await browser.checkLayout();
      assert.equal(mobLay.innerWidth, 390);
      assert.equal(mobLay.hasHorizontalOverflow, false);
      assert.ok(mobLay.maxTouchPoints >= 1);
      assert.ok(mobLay.navTargets.every((b) => b.width >= 44 && b.height >= 44));
      await browser.tap('#b1');
      const outTxt = await browser.evaluate(() => document.getElementById('out').textContent);
      assert.equal(outTxt, 'tapped');

      // Verification screenshot saved strictly in mktemp -d
      const shotPath = path.join(tmpDir, 'selftest-mobile.png');
      await browser.screenshot(shotPath);
      validatePng(fs.readFileSync(shotPath));

      // Regression: CSS-hidden desktop <nav> + in-page ARIA [role="tablist"] inside <main> must STILL pass waitForSelector('nav') & pick sticky bottom <nav>
      await browser.goto(`${mockUrl}/hidden-desktop-nav`);
      await browser.waitForSelector('nav', { timeoutMs: 3000 });
      const hiddenNavLay = await browser.checkLayout();
      assert.ok(hiddenNavLay.navBox && hiddenNavLay.navBox.y >= 650, `Expected visible mobile bottom navBox (y>=650), got ${JSON.stringify(hiddenNavLay.navBox)}`);
      assert.equal(hiddenNavLay.navTargets.length, 4, `Expected 4 visible mobile nav targets, got ${hiddenNavLay.navTargets.length}`);
      assert.ok(
        hiddenNavLay.navTargets.every((t) => t.text !== 'Fountain' && t.text !== 'Bible'),
        `checkLayout picked in-page [role="tablist"] instead of bottom <nav>: ${JSON.stringify(hiddenNavLay.navTargets)}`
      );

      // Regression: submitChatAndAwaitReply() positive (welcome banner replaced + <form class="chat-input-bar">) & negative (echo-only)
      await browser.goto(`${mockUrl}/chat-welcome-replace`);
      await submitChatAndAwaitReply(browser, '#chat-input', 'Audit Shot 1A', { timeoutMs: 3000 });
      const assistantText = await browser.evaluate(
        () => document.querySelector('[data-role="assistant"]')?.textContent || ''
      );
      assert.equal(assistantText, 'Shot 1A audited: valid.');

      await browser.goto(`${mockUrl}/chat-echo-only`);
      await assert.rejects(
        () => submitChatAndAwaitReply(browser, '#chat-input', 'Audit Shot 1A', { timeoutMs: 1200 }),
        /Timeout/i,
        'submitChatAndAwaitReply must reject echo-only chat with no assistant reply'
      );

      // Intentional overflow detection on Mobile
      await browser.goto(`${mockUrl}/overflow`);
      assert.equal((await browser.checkLayout()).hasHorizontalOverflow, true, 'checkLayout failed to detect horizontal overflow');

      // Intentional <44px touch target detection
      await browser.goto(`${mockUrl}/tiny-target`);
      const tinyLay = await browser.checkLayout();
      assert.ok(tinyLay.undersizedTargets.length >= 1, 'checkLayout failed to detect <44px touch target');

      // Regression: shutdown() leaves 0 playwright_driver.py worker processes immediately upon resolution
      const workerPid = browser.child?.pid;
      await browser.shutdown();
      browser = null;
      if (workerPid) {
        let alive = true;
        try {
          process.kill(workerPid, 0);
        } catch (err) {
          if (err?.code === 'ESRCH') alive = false;
        }
        assert.equal(alive, false, `playwright_driver.py worker PID ${workerPid} was still alive after shutdown() resolved`);
      }
    });
  } finally {
    if (browser) await browser.shutdown().catch(() => {});
    if (mockServer) await new Promise((resolve) => mockServer.close(() => resolve()));
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }

  // Verify temp dir cleanup
  assert.equal(fs.existsSync(tmpDir), false, `Self-test temp dir was not cleaned up: ${tmpDir}`);

  const passed = checks.filter((c) => c.status === 'passed').length;
  const failed = checks.filter((c) => c.status === 'failed').length;
  const durationMs = Date.now() - startedAt;
  const summary = { ok: failed === 0 && passed > 0, durationMs, totals: { passed, failed }, checks };

  if (json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`\nSelf-Test Summary: ${passed} passed, ${failed} failed in ${(durationMs / 1000).toFixed(2)}s`);
  }
  return summary;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runSelfTest({ verbose: process.argv.includes('--verbose'), json: process.argv.includes('--json') }).then((s) =>
    process.exit(s.ok ? 0 : 1)
  );
}
