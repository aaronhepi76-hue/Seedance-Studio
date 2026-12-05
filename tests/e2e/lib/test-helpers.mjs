import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  assertStatus,
  extractAssetId,
  extractId,
  extractShotId,
  extractShots,
} from './extractors.mjs';
import { FIX_FOUNTAIN_FULL } from './fixtures.mjs';
import { REPO_ROOT } from './server-lifecycle.mjs';

/**
 * Create a project via POST /api/projects and return { projectId, response }.
 */
export async function createProject(http, opts = {}) {
  const payload = {
    title: opts.title ?? `E2E Project ${Date.now()}`,
    targetModelProfile: opts.targetModelProfile ?? 'seedance-2.5',
    ...(opts.globalStyle ? { globalStyle: opts.globalStyle } : {}),
    ...(opts.extra ?? {}),
  };
  const res = await http.postJson('/api/projects', payload);
  assertStatus(res.status, [200, 201], `POST /api/projects (${payload.title})`);
  const projectId = extractId(res.data);
  assert.ok(projectId, `POST /api/projects returned no project id: ${JSON.stringify(res.data)}`);
  return { projectId, response: res };
}

/**
 * Parse a screenplay into an existing project.
 */
export async function parseProjectScript(http, projectId, { format = 'fountain', content = FIX_FOUNTAIN_FULL } = {}) {
  const res = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/screenplay/parse`, {
    format,
    content,
  });
  assertStatus(res.status, [200, 201], `POST /api/projects/${projectId}/screenplay/parse`);
  return res;
}

/**
 * Generate shots for a project and return { shots, response }.
 */
export async function generateProjectShots(http, projectId, opts = {}) {
  const res = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/shots/generate`, {
    targetModelProfile: opts.targetModelProfile ?? 'seedance-2.5',
    ...(opts.pacing ? { pacing: opts.pacing } : {}),
    ...(opts.extra ?? {}),
  });
  assertStatus(res.status, [200, 201], `POST /api/projects/${projectId}/shots/generate`);
  let shots = extractShots(res.data);
  if (shots.length === 0) {
    const getRes = await http.getJson(`/api/projects/${encodeURIComponent(projectId)}`);
    assertStatus(getRes.status, 200, `GET /api/projects/${projectId}`);
    shots = extractShots(getRes.data);
  }
  assert.ok(shots.length > 0, `Expected >= 1 generated shot for project ${projectId}`);
  return { shots, response: res };
}

/**
 * Create a project, parse script, and generate shots in one DRY call.
 */
export async function createProjectWithShots(http, opts = {}) {
  const { projectId } = await createProject(http, opts);
  const parseRes = await parseProjectScript(http, projectId, {
    format: opts.format ?? 'fountain',
    content: opts.content ?? FIX_FOUNTAIN_FULL,
  });
  const { shots, response: shotsRes } = await generateProjectShots(http, projectId, {
    targetModelProfile: opts.targetModelProfile ?? 'seedance-2.5',
    pacing: opts.pacing,
  });
  const firstShotId = extractShotId(shots[0]);
  assert.ok(firstShotId, `First shot missing shotId: ${JSON.stringify(shots[0])}`);
  return { projectId, shots, firstShotId, parseRes, shotsRes };
}

/**
 * Generate a local-deterministic media asset and poll until completed.
 */
export async function generateLocalMedia(http, projectId, req) {
  const payload = {
    providerId: 'local-deterministic',
    ...req,
  };
  const res = await http.postJson(`/api/projects/${encodeURIComponent(projectId)}/media/generate`, payload);
  assertStatus(res.status, [200, 201, 202], `POST /api/projects/${projectId}/media/generate (${payload.kind})`);
  const completed = await http.pollMediaJob(res, { timeoutMs: 30_000 });
  const assetId = extractAssetId(completed) ?? extractAssetId(res.data);
  assert.ok(assetId, `Completed local-deterministic media job missing assetId: ${JSON.stringify(completed)}`);
  return { job: completed, assetId, initialResponse: res };
}

/**
 * Execute an async callback with an isolated temporary directory in os.tmpdir(),
 * guaranteed to be deleted in finally.
 */
export async function withTempDir(prefix, fn) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Resolve on-disk plugin directory (handles plugins/kimi-mobile with fallback to plugins/kimi).
 */
export function resolvePluginDir(platform, repoRoot = REPO_ROOT) {
  const direct = path.join(repoRoot, 'plugins', platform);
  if (fs.existsSync(direct)) return direct;
  if (platform === 'kimi-mobile') {
    const fallback = path.join(repoRoot, 'plugins', 'kimi');
    if (fs.existsSync(fallback)) return fallback;
  }
  return direct;
}

/**
 * Extract tool names from any platform tool manifest (Anthropic, OpenAI, Gemini, Kimi).
 */
export function extractManifestToolNames(doc) {
  if (!doc) return [];
  if (Array.isArray(doc)) {
    return doc
      .map((item) => item?.function?.name ?? item?.name)
      .filter((n) => typeof n === 'string');
  }
  if (Array.isArray(doc.tools)) {
    if (doc.tools.some((t) => Array.isArray(t?.functionDeclarations))) {
      return doc.tools
        .flatMap((t) => (Array.isArray(t?.functionDeclarations) ? t.functionDeclarations : []))
        .map((f) => f?.name)
        .filter((n) => typeof n === 'string' && n.length > 0);
    }
    return doc.tools
      .map((t) => t?.function?.name ?? t?.name)
      .filter((n) => typeof n === 'string' && n.length > 0);
  }
  if (Array.isArray(doc.functionDeclarations)) {
    return doc.functionDeclarations.map((f) => f?.name).filter(Boolean);
  }
  return [];
}

/**
 * Assert strict set equality between actual and expected string arrays.
 */
export function assertExactSet(actualArr, expectedArr, label) {
  const actual = new Set(actualArr);
  const expected = new Set(expectedArr);
  const missing = [...expected].filter((x) => !actual.has(x));
  const extra = [...actual].filter((x) => !expected.has(x));
  assert.ok(
    missing.length === 0 && extra.length === 0,
    `${label} mismatch — missing: [${missing.join(', ')}], unexpected: [${extra.join(', ')}]`
  );
}

/**
 * Assert that a rejected HTTP response includes a non-empty structured error diagnostic
 * matching expected domain semantics (rejecting empty `{}` or blank bodies).
 */
export function assertErrorDiagnostic(res, pattern, label) {
  const txt = (typeof res?.text === 'function' ? res.text() : String(res?.text ?? '')).trim();
  assert.ok(
    txt.length > 2 && txt !== '{}' && txt !== '[]',
    `${label}: expected non-empty structured error diagnostic body, got "${txt}"`
  );
  if (pattern) {
    assert.match(
      txt,
      pattern,
      `${label}: error diagnostic "${txt.slice(0, 300)}" did not match ${pattern}`
    );
  }
}

/**
 * Submit a prompt in the Studio Chat Composer and wait for genuine new assistant reply content
 * (never passes vacuously on pre-existing page text or prompt echo alone).
 */
export async function submitChatAndAwaitReply(browser, inputSelector, promptText, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 12_000;
  const baseline = await browser.evaluate((sel) => {
    const input = document.querySelector(sel);
    const container =
      input?.closest('aside, [role="dialog"]') ||
      input?.closest('section') ||
      document.body;
    const msgSel = '[data-role], [data-message], [class*="message" i], [class*="bubble" i], [class*="turn" i], article, li';
    const msgs = [...container.querySelectorAll(msgSel)];
    const assistantMsgs = msgs.filter((el) =>
      /assistant|bot|director|reply|tool/i.test(
        `${el.getAttribute('data-role') || ''} ${el.className || ''}`
      )
    );
    return {
      bodyLen: (document.body?.innerText || '').length,
      containerLen: (container?.innerText || '').length,
      msgCount: msgs.length,
      assistantCount: assistantMsgs.length,
    };
  }, inputSelector);

  await browser.fill(inputSelector, promptText);

  const clickedSend = await browser.evaluate((sel) => {
    const input = document.querySelector(sel);
    if (!input) return false;
    const isVisible = (el) => {
      const s = window.getComputedStyle(el);
      if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    let scope = input.closest('form') || input.parentElement;
    for (let depth = 0; depth < 3 && scope; depth++) {
      const buttons = [...scope.querySelectorAll('button')].filter(
        (b) => isVisible(b) && !b.disabled
      );
      const submitBtn =
        buttons.find((b) => b.type === 'submit') ||
        buttons.find((b) =>
          /send|submit|ask|compose|run|go/i.test(
            `${b.innerText || ''} ${b.getAttribute('aria-label') || ''} ${b.getAttribute('title') || ''}`
          )
        );
      if (submitBtn) {
        submitBtn.click();
        return true;
      }
      scope = scope.parentElement;
    }
    return false;
  }, inputSelector);

  if (!clickedSend) {
    await browser.press('Enter', inputSelector);
  }

  await browser.waitForFunction(
    ({ sel, prompt, base }) => {
      const input = document.querySelector(sel);
      const container =
        input?.closest('aside, [role="dialog"]') ||
        input?.closest('section') ||
        document.body;
      const bodyLen = (document.body?.innerText || '').length;
      const containerLen = (container?.innerText || '').length;
      const msgSel = '[data-role], [data-message], [class*="message" i], [class*="bubble" i], [class*="turn" i], article, li';
      const msgs = [...container.querySelectorAll(msgSel)];
      const assistantMsgs = msgs.filter((el) =>
        /assistant|bot|director|reply|tool/i.test(
          `${el.getAttribute('data-role') || ''} ${el.className || ''}`
        )
      );
      const grewBeyondEcho =
        bodyLen > base.bodyLen + prompt.length + 12 ||
        containerLen > base.containerLen + prompt.length + 12;
      const newAssistantNode = assistantMsgs.length > base.assistantCount;
      const twoNewTurns = msgs.length >= base.msgCount + 2;
      return grewBeyondEcho || newAssistantNode || twoNewTurns;
    },
    { sel: inputSelector, prompt: promptText, base: baseline },
    { timeoutMs }
  );
}

