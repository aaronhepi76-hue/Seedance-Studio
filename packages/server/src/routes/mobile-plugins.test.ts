import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createStudioServer, type StudioServerInstance } from '../server.js';
import { SUPPORTED_PLUGIN_PLATFORMS } from './plugins.js';

function buildMultipartBody(
  boundary: string,
  parts: Array<
    | { name: string; value: string }
    | { name: string; filename: string; contentType: string; data: Buffer | string }
  >
): Buffer {
  const chunks: Buffer[] = [];
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`, 'utf8'));
    if ('filename' in part) {
      chunks.push(
        Buffer.from(
          `Content-Disposition: form-data; name="${part.name}"; filename="${part.filename}"\r\nContent-Type: ${part.contentType}\r\n\r\n`,
          'utf8'
        )
      );
      chunks.push(Buffer.isBuffer(part.data) ? part.data : Buffer.from(part.data, 'utf8'));
      chunks.push(Buffer.from('\r\n', 'utf8'));
    } else {
      chunks.push(
        Buffer.from(`Content-Disposition: form-data; name="${part.name}"\r\n\r\n${part.value}\r\n`, 'utf8')
      );
    }
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return Buffer.concat(chunks);
}

describe('Platform Plugins API & Mobile Bridge Routes', () => {
  let tempDir: string;
  let server: StudioServerInstance;

  beforeAll(async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), 'seedance-mobile-plugins-'));
    server = await createStudioServer({ dataDir: tempDir, env: {} });
  });

  afterAll(async () => {
    await server.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('GET /api/plugins/:platform returns valid bundles for all 5 platforms and 404 for unknown/traversal', async () => {
    for (const platform of SUPPORTED_PLUGIN_PLATFORMS) {
      const res = await server.app.inject({
        method: 'GET',
        url: `/api/plugins/${platform}`,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as Record<string, unknown>;
      expect(body['platform']).toBe(platform);
      expect(body['manifests']).toBeDefined();
      expect(body['tools']).toBeDefined();

      const serialized = JSON.stringify(body);
      expect(serialized).not.toContain('clientSecret');
      expect(serialized).not.toContain('client_secret');

      const installSteps = body['installSteps'];
      expect(Array.isArray(installSteps)).toBe(true);
      for (const step of installSteps as string[]) {
        expect(step).not.toContain('${origin}');
      }

      if (platform === 'chatgpt') {
        expect(Number(body['operationCount'])).toBeLessThanOrEqual(30);
      }
      if (platform === 'gemini' || platform === 'antigravity') {
        const toolsStr = JSON.stringify(body['tools']);
        expect(toolsStr).not.toContain('"$schema"');
        expect(toolsStr).not.toContain('"additionalProperties"');
      }
    }

    const unknown = await server.app.inject({ method: 'GET', url: '/api/plugins/slack' });
    expect(unknown.statusCode).toBe(404);

    const traversal = await server.app.inject({
      method: 'GET',
      url: '/api/plugins/..%2Fetc%2Fpasswd',
    });
    expect(traversal.statusCode).toBe(404);
  });

  it('POST /share-intake supports JSON, form-urlencoded, multipart .fountain upload, HTML 303 redirect, and rejects empty/unsafe URLs', async () => {
    // Reject empty payload
    const emptyRes = await server.app.inject({
      method: 'POST',
      url: '/share-intake',
      payload: {},
    });
    expect(emptyRes.statusCode).toBe(400);

    // Reject javascript: URL
    const unsafeRes = await server.app.inject({
      method: 'POST',
      url: '/share-intake',
      payload: { url: 'javascript:alert(1)' },
    });
    expect(unsafeRes.statusCode).toBe(400);

    // JSON share intake
    const jsonRes = await server.app.inject({
      method: 'POST',
      url: '/share-intake',
      headers: { accept: 'application/json' },
      payload: {
        title: 'Phone Pitch',
        text: 'INT. SUBWAY CAR - NIGHT\n\nLIN checks her phone.\n\nLIN\nWe are here.\n',
        url: 'https://example.com/reference',
      },
    });
    expect(jsonRes.statusCode).toBe(201);
    const jsonBody = jsonRes.json() as { ok: boolean; projectId: string; parsed: boolean; sceneCount: number };
    expect(jsonBody.ok).toBe(true);
    expect(jsonBody.parsed).toBe(true);
    expect(jsonBody.sceneCount).toBeGreaterThanOrEqual(1);

    // HTML PWA Web Share Target -> 303 See Other
    const htmlRes = await server.app.inject({
      method: 'POST',
      url: '/share-intake',
      headers: {
        accept: 'text/html,application/xhtml+xml',
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: 'title=PWA+Share&text=EXT.+BRIDGE+-+DAWN%0A%0AFog+rolls+in.',
    });
    expect(htmlRes.statusCode).toBe(303);
    expect(htmlRes.headers['location']).toContain('/?project=');

    // Multipart .fountain upload
    const boundary = '----SeedanceShareBoundary77';
    const mpBody = buildMultipartBody(boundary, [
      { name: 'title', value: 'Multipart Fountain Script' },
      {
        name: 'files',
        filename: 'scene1.fountain',
        contentType: 'text/plain',
        data: 'INT. LAB - DAY\n\nDR. CHEN adjusts the lens.\n',
      },
    ]);
    const mpRes = await server.app.inject({
      method: 'POST',
      url: '/share-intake',
      headers: {
        accept: 'application/json',
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      payload: mpBody,
    });
    expect(mpRes.statusCode).toBe(201);
    const mpJson = mpRes.json() as { parsed: boolean; sceneCount: number };
    expect(mpJson.parsed).toBe(true);
    expect(mpJson.sceneCount).toBeGreaterThanOrEqual(1);
  });

  it('POST /api/mobile/bridge/pair & /webhook enforce 6-digit pairing, hashed Bearer auth, 401/400 guards, and full mobile actions', async () => {
    // 1. Create pairing
    const pairCreate = await server.app.inject({
      method: 'POST',
      url: '/api/mobile/bridge/pair',
      payload: { deviceLabel: 'Kimi K Phone', ttlSeconds: 300 },
    });
    expect(pairCreate.statusCode).toBe(201);
    const pairData = pairCreate.json() as {
      code: string;
      token: string;
      deepLinkUrl: string;
      webhookUrl: string;
    };
    expect(pairData.code).toMatch(/^\d{6}$/);
    expect(pairData.token).toMatch(/^sdm_/);
    expect(pairData.deepLinkUrl).toContain(`pair=${pairData.code}`);

    // 2. Verify/exchange pairing code -> fresh token
    const pairVerify = await server.app.inject({
      method: 'POST',
      url: '/api/mobile/bridge/pair',
      payload: { action: 'exchange', code: pairData.code },
    });
    expect(pairVerify.statusCode).toBe(200);
    const verified = pairVerify.json() as { paired: boolean; token: string };
    expect(verified.paired).toBe(true);
    expect(verified.token).toMatch(/^sdm_/);
    expect(verified.token).not.toBe(pairData.token);

    // 3. Invalid pairing code -> 401
    const badCode = await server.app.inject({
      method: 'POST',
      url: '/api/mobile/bridge/pair',
      payload: { action: 'verify', code: '000000' },
    });
    expect(badCode.statusCode).toBe(401);

    // 4. Webhook without auth -> 401
    const noAuth = await server.app.inject({
      method: 'POST',
      url: '/api/mobile/bridge/webhook',
      payload: { action: 'create_project', title: 'Blocked' },
    });
    expect(noAuth.statusCode).toBe(401);

    // 5. Webhook with old rotated token -> 401
    const oldTokenRes = await server.app.inject({
      method: 'POST',
      url: '/api/mobile/bridge/webhook',
      headers: { authorization: `Bearer ${pairData.token}` },
      payload: { action: 'create_project', title: 'Old Token' },
    });
    expect(oldTokenRes.statusCode).toBe(401);

    // 6. Webhook with invalid action -> 400
    const badAction = await server.app.inject({
      method: 'POST',
      url: '/api/mobile/bridge/webhook',
      headers: { authorization: `Bearer ${verified.token}` },
      payload: { action: 'drop_database' },
    });
    expect(badAction.statusCode).toBe(400);

    // 7. Full mobile workflow via Bearer token: import_screenplay -> generate_shots -> append_note -> chat -> get_state
    const importRes = await server.app.inject({
      method: 'POST',
      url: '/api/mobile/bridge/webhook',
      headers: { authorization: `Bearer ${verified.token}` },
      payload: {
        action: 'import_screenplay',
        title: 'Kimi Mobile Noir',
        content: 'INT. RAINY ALLEY - NIGHT\n\nREN pauses beneath a neon sign.\n\nREN\nToo late.\n',
      },
    });
    expect(importRes.statusCode).toBe(200);
    const imported = importRes.json() as { ok: boolean; projectId: string; sceneCount: number };
    expect(imported.ok).toBe(true);
    expect(imported.sceneCount).toBeGreaterThanOrEqual(1);

    const shotsRes = await server.app.inject({
      method: 'POST',
      url: '/api/mobile/bridge/webhook',
      headers: { authorization: `Bearer ${verified.token}` },
      payload: {
        action: 'generate_shots',
        projectId: imported.projectId,
        targetModel: 'seedance-2.5',
      },
    });
    expect(shotsRes.statusCode).toBe(200);
    expect((shotsRes.json() as { shotCount: number }).shotCount).toBeGreaterThanOrEqual(1);

    const genCompileRes = await server.app.inject({
      method: 'POST',
      url: '/api/mobile/bridge/webhook',
      headers: { authorization: `Bearer ${verified.token}` },
      payload: {
        action: 'generate_and_compile',
        projectId: imported.projectId,
        targetModelProfile: 'seedance-2.5',
      },
    });
    expect(genCompileRes.statusCode).toBe(200);
    const genCompileJson = genCompileRes.json() as {
      ok: boolean;
      action: string;
      modelProfileId: string;
      shotCount: number;
      compiledCount: number;
      compiledPrompt?: string;
    };
    expect(genCompileJson.ok).toBe(true);
    expect(genCompileJson.action).toBe('generate_and_compile');
    expect(genCompileJson.modelProfileId).toBe('dreamina-seedance-2-5-260628');
    expect(genCompileJson.shotCount).toBeGreaterThanOrEqual(1);
    expect(genCompileJson.compiledCount).toBe(genCompileJson.shotCount);
    expect(genCompileJson.compiledPrompt && genCompileJson.compiledPrompt.length).toBeGreaterThan(20);

    // Verify compiledPrompt persisted onto shots in SQLite
    const persistedProjRes = await server.app.inject({
      method: 'GET',
      url: `/api/projects/${imported.projectId}`,
    });
    expect(persistedProjRes.statusCode).toBe(200);
    const persistedProj = (persistedProjRes.json() as {
      project: { shots: Array<{ compiledPrompt?: string }> };
    }).project;
    expect(persistedProj.shots.every((s) => typeof s.compiledPrompt === 'string' && s.compiledPrompt.length > 0)).toBe(true);

    const noteRes = await server.app.inject({
      method: 'POST',
      url: '/api/mobile/bridge/webhook',
      headers: { authorization: `Bearer ${verified.token}` },
      payload: {
        action: 'append_note',
        projectId: imported.projectId,
        note: 'Add anamorphic lens flare on shot 1A',
      },
    });
    expect(noteRes.statusCode).toBe(200);
    expect((noteRes.json() as { noteCount: number }).noteCount).toBeGreaterThanOrEqual(1);

    const chatRes = await server.app.inject({
      method: 'POST',
      url: '/api/mobile/bridge/webhook',
      headers: { authorization: `Bearer ${verified.token}` },
      payload: {
        action: 'chat',
        projectId: imported.projectId,
        message: 'Summarize current project state',
      },
    });
    expect(chatRes.statusCode).toBe(200);
    expect((chatRes.json() as { ok: boolean; reply: string }).reply.length).toBeGreaterThan(10);
  });

  it('enforces 429 brute-force rate limiting on POST /api/mobile/bridge/webhook and POST /api/mobile/bridge/pair revoke', async () => {
    // 1. Webhook brute-force throttling
    const webhookDir = mkdtempSync(path.join(tmpdir(), 'seedance-rl-webhook-'));
    const webhookServer = await createStudioServer({ dataDir: webhookDir, env: {} });
    try {
      for (let i = 0; i < 10; i++) {
        const res = await webhookServer.app.inject({
          method: 'POST',
          url: '/api/mobile/bridge/webhook',
          headers: { 'x-pairing-code': String(100000 + i) },
          payload: { action: 'create_project', title: 'Guess' },
        });
        expect(res.statusCode).toBe(401);
      }
      const throttled = await webhookServer.app.inject({
        method: 'POST',
        url: '/api/mobile/bridge/webhook',
        headers: { 'x-pairing-code': '100099' },
        payload: { action: 'create_project', title: 'Guess' },
      });
      expect(throttled.statusCode).toBe(429);
      expect(throttled.json<{ error: { code: string } }>().error.code).toBe('RATE_LIMITED');
    } finally {
      await webhookServer.close();
      rmSync(webhookDir, { recursive: true, force: true });
    }

    // 2. Pair revoke brute-force throttling
    const revokeDir = mkdtempSync(path.join(tmpdir(), 'seedance-rl-revoke-'));
    const revokeServer = await createStudioServer({ dataDir: revokeDir, env: {} });
    try {
      for (let i = 0; i < 10; i++) {
        const res = await revokeServer.app.inject({
          method: 'POST',
          url: '/api/mobile/bridge/pair',
          payload: { action: 'revoke', code: String(200000 + i) },
        });
        expect(res.statusCode).toBe(404);
      }
      const throttledRevoke = await revokeServer.app.inject({
        method: 'POST',
        url: '/api/mobile/bridge/pair',
        payload: { action: 'revoke', code: '200099' },
      });
      expect(throttledRevoke.statusCode).toBe(429);
      expect(throttledRevoke.json<{ error: { code: string } }>().error.code).toBe('RATE_LIMITED');
    } finally {
      await revokeServer.close();
      rmSync(revokeDir, { recursive: true, force: true });
    }
  });

  it('M6-T3 Wave 3 regression (DEFECT-W3-C): project-bound mobile pairing token enforces strict project scope while unbound pairings remain multi-project', async () => {
    const createA = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { title: 'Mobile Scope Bound A' },
    });
    expect(createA.statusCode).toBe(201);
    const projA = (createA.json() as { project: { id: string } }).project.id;

    const createB = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { title: 'Mobile Scope Victim B' },
    });
    expect(createB.statusCode).toBe(201);
    const projB = (createB.json() as { project: { id: string } }).project.id;

    // Pair explicitly bound to projA
    const pairBound = await server.app.inject({
      method: 'POST',
      url: '/api/mobile/bridge/pair',
      payload: { projectId: projA, deviceLabel: 'Bound Phone' },
    });
    expect(pairBound.statusCode).toBe(201);
    const boundToken = (pairBound.json() as { token: string }).token;

    // 1. Bound token can read/write projA with omitted projectId and explicit projectId === projA
    const readOwnOmitted = await server.app.inject({
      method: 'POST',
      url: '/api/mobile/bridge/webhook',
      headers: { authorization: `Bearer ${boundToken}` },
      payload: { action: 'get_state' },
    });
    expect(readOwnOmitted.statusCode).toBe(200);
    expect((readOwnOmitted.json() as { projectId: string }).projectId).toBe(projA);

    const writeOwnExplicit = await server.app.inject({
      method: 'POST',
      url: '/api/mobile/bridge/webhook',
      headers: { authorization: `Bearer ${boundToken}` },
      payload: { action: 'append_note', projectId: projA, note: 'LEGIT_OWN_NOTE' },
    });
    expect(writeOwnExplicit.statusCode).toBe(200);
    expect((writeOwnExplicit.json() as { projectId: string }).projectId).toBe(projA);

    // 2. Bound token attempting cross-project get_state on projB -> 403 PROJECT_SCOPE_MISMATCH
    const crossRead = await server.app.inject({
      method: 'POST',
      url: '/api/mobile/bridge/webhook',
      headers: { authorization: `Bearer ${boundToken}` },
      payload: { action: 'get_state', projectId: projB },
    });
    expect(crossRead.statusCode).toBe(403);
    expect((crossRead.json() as { error: { code: string } }).error.code).toBe(
      'PROJECT_SCOPE_MISMATCH'
    );

    // 3. Bound token attempting cross-project append_note on projB (top-level & nested payload) -> 403
    const crossWrite = await server.app.inject({
      method: 'POST',
      url: '/api/mobile/bridge/webhook',
      headers: { authorization: `Bearer ${boundToken}` },
      payload: { action: 'append_note', projectId: projB, note: 'CROSS_PROJECT_INJECTION' },
    });
    expect(crossWrite.statusCode).toBe(403);

    const crossNestedWrite = await server.app.inject({
      method: 'POST',
      url: '/api/mobile/bridge/webhook',
      headers: { authorization: `Bearer ${boundToken}` },
      payload: {
        action: 'append_note',
        payload: { projectId: projB, note: 'NESTED_CROSS_INJECTION' },
      },
    });
    expect(crossNestedWrite.statusCode).toBe(403);

    // 4. Empty/whitespace projectId rejected cleanly with 400
    const blankPid = await server.app.inject({
      method: 'POST',
      url: '/api/mobile/bridge/webhook',
      headers: { authorization: `Bearer ${boundToken}` },
      payload: { action: 'get_state', projectId: '   ' },
    });
    expect(blankPid.statusCode).toBe(400);

    // Verify Victim Project B was completely untouched
    const victimState = await server.app.inject({
      method: 'GET',
      url: `/api/projects/${projB}`,
    });
    expect(victimState.statusCode).toBe(200);
    const victimProject = (
      victimState.json() as { project: { rawScreenplay?: string; scenes: unknown[] } }
    ).project;
    expect(victimProject.rawScreenplay ?? '').not.toContain('CROSS_PROJECT_INJECTION');
    expect(victimProject.rawScreenplay ?? '').not.toContain('NESTED_CROSS_INJECTION');

    // 5. Unbound pairing (projectId omitted) continues to work with explicit projectId across projects
    const pairUnbound = await server.app.inject({
      method: 'POST',
      url: '/api/mobile/bridge/pair',
      payload: { deviceLabel: 'Unbound Device' },
    });
    expect(pairUnbound.statusCode).toBe(201);
    const unboundToken = (pairUnbound.json() as { token: string }).token;

    const unboundReadB = await server.app.inject({
      method: 'POST',
      url: '/api/mobile/bridge/webhook',
      headers: { authorization: `Bearer ${unboundToken}` },
      payload: { action: 'get_state', projectId: projB },
    });
    expect(unboundReadB.statusCode).toBe(200);
    expect((unboundReadB.json() as { projectId: string }).projectId).toBe(projB);
  });

  it('M6-T5 regression [F-B05]: blocks pairing code replay hijack, project-scoped create_project bypass, and non-http(s) X-Forwarded-Proto injection', async () => {
    const createRes = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { title: 'Bound Mobile Project' },
    });
    expect(createRes.statusCode).toBe(201);
    const boundProjectId = (createRes.json() as { project: { id: string } }).project.id;

    // 1. X-Forwarded-Proto: javascript must fall back to http in both pairing deepLinkUrl and /api/openapi.json
    const pairRes = await server.app.inject({
      method: 'POST',
      url: '/api/mobile/bridge/pair',
      headers: { 'x-forwarded-proto': 'javascript' },
      payload: { projectId: boundProjectId, deviceLabel: 'Kimi Phone' },
    });
    expect(pairRes.statusCode).toBe(201);
    const pairBody = pairRes.json() as { code: string; deepLinkUrl: string };
    expect(pairBody.deepLinkUrl.startsWith('http://')).toBe(true);
    expect(pairBody.deepLinkUrl).not.toContain('javascript:');

    const openApiRes = await server.app.inject({
      method: 'GET',
      url: '/api/openapi.json',
      headers: { 'x-forwarded-proto': 'javascript' },
    });
    expect(openApiRes.statusCode).toBe(200);
    const openApiBody = openApiRes.json() as { servers: Array<{ url: string }> };
    expect(openApiBody.servers[0]?.url.startsWith('http://')).toBe(true);

    // 2. First exchange succeeds and mints token1; second exchange (replay) MUST return 401 and NOT invalidate token1
    const ex1 = await server.app.inject({
      method: 'POST',
      url: '/api/mobile/bridge/pair',
      payload: { action: 'exchange', code: pairBody.code },
    });
    expect(ex1.statusCode).toBe(200);
    const token1 = (ex1.json() as { token: string }).token;

    const ex2 = await server.app.inject({
      method: 'POST',
      url: '/api/mobile/bridge/pair',
      payload: { action: 'exchange', code: pairBody.code },
    });
    expect(ex2.statusCode).toBe(401);
    expect((ex2.json() as { error: { code: string } }).error.code).toBe(
      'INVALID_OR_EXPIRED_PAIRING_CODE'
    );

    // Raw 6-digit code cannot authenticate to webhook after pairing is exchanged
    const rawCodeHook = await server.app.inject({
      method: 'POST',
      url: '/api/mobile/bridge/webhook',
      headers: { 'x-pairing-code': pairBody.code },
      payload: { action: 'get_state' },
    });
    expect(rawCodeHook.statusCode).toBe(401);

    // Legitimate token1 still works for its bound project
    const token1State = await server.app.inject({
      method: 'POST',
      url: '/api/mobile/bridge/webhook',
      headers: { authorization: `Bearer ${token1}` },
      payload: { action: 'get_state' },
    });
    expect(token1State.statusCode).toBe(200);

    // 3. Project-bound token calling create_project MUST fail with 403 PROJECT_SCOPE_MISMATCH
    const escapedCreate = await server.app.inject({
      method: 'POST',
      url: '/api/mobile/bridge/webhook',
      headers: { authorization: `Bearer ${token1}` },
      payload: { action: 'create_project', title: 'Escaped Scope Project' },
    });
    expect(escapedCreate.statusCode).toBe(403);
    expect((escapedCreate.json() as { error: { code: string } }).error.code).toBe(
      'PROJECT_SCOPE_MISMATCH'
    );
  });
});

