import assert from 'node:assert/strict';
import crypto from 'node:crypto';

/**
 * Assert HTTP status matches an expected value or set of values.
 * @param {number} actual
 * @param {number|number[]} expected
 * @param {string} [context]
 */
export function assertStatus(actual, expected, context = 'HTTP request') {
  const allowed = Array.isArray(expected) ? expected : [expected];
  if (!allowed.includes(actual)) {
    assert.fail(`${context}: expected HTTP status in [${allowed.join(', ')}], got ${actual}`);
  }
}

function nonEmptyId(v) {
  if (typeof v === 'string' && v.trim().length > 0) return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return undefined;
}

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function extractId(body) {
  if (!body || typeof body !== 'object') return undefined;
  const candidates = [
    body.id,
    body.projectId,
    body.project?.id,
    body.project?.projectId,
    body.data?.id,
    body.data?.projectId,
    body.result?.id,
  ];
  for (const c of candidates) {
    const val = nonEmptyId(c);
    if (val !== undefined) return val;
  }
  return undefined;
}

export function extractProject(body) {
  if (!body || typeof body !== 'object') return {};
  return body.project ?? body.data?.project ?? (body.data && typeof body.data === 'object' && !Array.isArray(body.data) ? body.data : body);
}

export function extractScenes(body) {
  if (!body) return [];
  if (Array.isArray(body)) return body;
  const proj = extractProject(body);
  return (
    body.scenes ??
    body.ast?.scenes ??
    body.screenplay?.scenes ??
    body.parsed?.scenes ??
    proj?.scenes ??
    proj?.screenplay?.scenes ??
    proj?.ast?.scenes ??
    []
  );
}

export function extractShots(body) {
  if (!body) return [];
  if (Array.isArray(body)) return body;
  const proj = extractProject(body);
  const direct = body.shots ?? body.data?.shots ?? proj?.shots;
  if (Array.isArray(direct)) return direct;
  // Fall back to flattening scene.shots if scenes carry nested shots
  const scenes = extractScenes(body);
  if (Array.isArray(scenes) && scenes.some((s) => Array.isArray(s?.shots))) {
    return scenes.flatMap((s) => (Array.isArray(s?.shots) ? s.shots : []));
  }
  return [];
}

export function extractShotId(shot) {
  if (!shot || typeof shot !== 'object') return undefined;
  return shot.shotId ?? shot.id ?? shot.shot?.shotId ?? shot.shot?.id;
}

export function extractVisualBible(body) {
  const proj = extractProject(body);
  return body?.visualBible ?? body?.data?.visualBible ?? proj?.visualBible ?? {};
}

export function extractSpottingSheet(body) {
  const proj = extractProject(body);
  const raw =
    body?.spottingSheet ??
    body?.spottingCues ??
    body?.data?.spottingSheet ??
    proj?.spottingSheet ??
    proj?.spottingCues ??
    [];
  if (Array.isArray(raw)) return raw;
  if (raw && Array.isArray(raw.cues)) return raw.cues;
  return [];
}

export function extractTimeline(body) {
  if (!body || typeof body !== 'object') return {};
  return body.timeline ?? body.data?.timeline ?? body.project?.timeline ?? body.data ?? body;
}

export function extractJob(body) {
  if (!body || typeof body !== 'object') return {};
  return body.job ?? body.mediaJob ?? body.data?.job ?? body.data ?? body;
}

export function extractJobId(body) {
  const job = extractJob(body);
  return job.jobId ?? job.id ?? body?.jobId ?? body?.id;
}

export function extractAssetId(body) {
  if (!body || typeof body !== 'object') return undefined;
  const job = extractJob(body);
  const candidates = [
    body.asset?.assetId,
    body.asset?.id,
    body.assets?.[0]?.assetId,
    body.assets?.[0]?.id,
    body.outputAssetIds?.[0],
    body.outputAssetId,
    body.assetId,
    job.asset?.assetId,
    job.asset?.id,
    job.assets?.[0]?.assetId,
    job.assets?.[0]?.id,
    job.outputAssetIds?.[0],
    job.outputAssetId,
    job.assetId,
    job.output?.assetId,
    job.result?.assetId,
    body.output?.assetId,
    body.data?.asset?.assetId,
    body.data?.asset?.id,
    body.data?.assets?.[0]?.assetId,
    body.data?.assets?.[0]?.id,
    body.data?.outputAssetIds?.[0],
    body.data?.assetId,
  ];
  for (const c of candidates) {
    const val = nonEmptyId(c);
    if (val !== undefined) return val;
  }
  // Only fall back to body.id when body does NOT look like a MediaJob
  const looksLikeMediaJob = Boolean(body.status || body.jobId || body.providerId);
  if (!looksLikeMediaJob) {
    return nonEmptyId(body.id);
  }
  return undefined;
}

export function extractAssetUrl(body) {
  if (!body || typeof body !== 'object') return undefined;
  const job = extractJob(body);
  const directUrl =
    body.downloadUrl ??
    body.url ??
    body.asset?.url ??
    body.asset?.contentUrl ??
    job.downloadUrl ??
    job.url ??
    job.asset?.url ??
    job.asset?.contentUrl ??
    job.output?.url ??
    body.output?.url;
  if (typeof directUrl === 'string' && directUrl.length > 0) return directUrl;
  const assetId = extractAssetId(body);
  if (assetId) return `/api/assets/${encodeURIComponent(assetId)}/content`;
  return undefined;
}

export function extractWorkflows(body) {
  if (!body) return [];
  if (Array.isArray(body)) return body;
  return body.workflows ?? body.data?.workflows ?? (Array.isArray(body.data) ? body.data : []);
}

export function extractProviders(body) {
  if (!body) return [];
  if (Array.isArray(body)) return body;
  return body.providers ?? body.data?.providers ?? (Array.isArray(body.data) ? body.data : []);
}

const LINT_TOP_LEVEL_KEYS = [
  'errors',
  'lintErrors',
  'hardErrors',
  'warnings',
  'lintWarnings',
  'issues',
  'diagnostics',
  'findings',
  'valid',
];

export function extractLintIssues(body) {
  let root = {};
  if (isPlainObject(body)) {
    const hasTopLevelLint = LINT_TOP_LEVEL_KEYS.some((k) => k in body);
    if (hasTopLevelLint) {
      root = body;
    } else if (isPlainObject(body.result)) {
      root = body.result;
    } else if (isPlainObject(body.validation)) {
      root = body.validation;
    } else if (isPlainObject(body.data)) {
      root = body.data;
    } else {
      root = body;
    }
  }
  const errors = [];
  const warnings = [];
  const infos = [];

  const pushMsg = (arr, item) => {
    if (!item) return;
    if (typeof item === 'string') {
      arr.push(item);
    } else if (typeof item === 'object') {
      const parts = [item.code, item.rule, item.message, item.suggestion, item.autoFix, item.detail].filter(
        (x) => typeof x === 'string' && x.length > 0
      );
      arr.push(parts.join(' | ') || JSON.stringify(item));
    }
  };

  for (const key of ['errors', 'lintErrors', 'hardErrors']) {
    if (Array.isArray(root[key])) {
      for (const e of root[key]) pushMsg(errors, e);
    }
  }
  for (const key of ['warnings', 'lintWarnings']) {
    if (Array.isArray(root[key])) {
      for (const w of root[key]) pushMsg(warnings, w);
    }
  }
  const issuesList = root.issues ?? root.diagnostics ?? root.findings ?? root.messages ?? [];
  if (Array.isArray(issuesList)) {
    for (const issue of issuesList) {
      const sev = String(issue?.severity ?? issue?.level ?? 'warning').toLowerCase();
      if (sev === 'error' || sev === 'fatal' || sev === 'hard') {
        pushMsg(errors, issue);
      } else if (sev === 'info') {
        pushMsg(infos, issue);
      } else {
        pushMsg(warnings, issue);
      }
    }
  }

  // Also capture top-level error message if HTTP 400/422 validation failure
  if (errors.length === 0 && typeof root.error === 'string') errors.push(root.error);
  if (errors.length === 0 && typeof root.error?.message === 'string') errors.push(root.error.message);
  if (errors.length === 0 && typeof root.message === 'string' && root.valid === false) errors.push(root.message);

  const valid = typeof root.valid === 'boolean' ? root.valid && errors.length === 0 : errors.length === 0;
  const all = [...errors, ...warnings, ...infos];
  return {
    valid,
    errors,
    warnings,
    infos,
    all,
    allText: all.join('\n'),
    raw: root,
  };
}

export function extractCompiledPrompt(body) {
  if (!body) return '';
  if (typeof body === 'string') return body;
  const candidates = [
    body.compiledPrompt,
    body.prompt,
    body.text,
    body.shot?.compiledPrompt,
    body.shot?.prompt,
    body.compiled?.prompt,
    body.compiled?.compiledPrompt,
    body.data?.compiledPrompt,
    body.data?.prompt,
    body.result?.compiledPrompt,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim().length > 0) return c;
  }
  return '';
}

export function extractApiPayload(body) {
  if (!body || typeof body !== 'object') return {};
  return (
    body.apiPayload ??
    body.payload ??
    body.requestPayload ??
    body.shot?.apiPayload ??
    body.compiled?.apiPayload ??
    body.data?.apiPayload ??
    body.result?.apiPayload ??
    {}
  );
}

export function extractChatReply(body) {
  if (!body) return '';
  if (typeof body === 'string') return body;
  return (
    body.reply ??
    body.message?.content ??
    (typeof body.message === 'string' ? body.message : undefined) ??
    body.assistantMessage?.content ??
    body.content ??
    body.text ??
    body.data?.reply ??
    body.data?.content ??
    ''
  );
}

export function extractToolCalls(body) {
  if (!body || typeof body !== 'object') return [];
  const raw =
    body.toolCalls ??
    body.executedTools ??
    body.actions ??
    body.message?.toolCalls ??
    body.data?.toolCalls ??
    body.trace?.toolCalls ??
    [];
  return Array.isArray(raw) ? raw : [];
}

/**
 * Resolves either a direct binary HTTP response OR a JSON artifact/job descriptor
 * (including async 202 polling) into a raw Buffer + metadata.
 * @param {import('./http-client.mjs').HttpClient} http
 * @param {object} res Result from http.request / http.postJson / http.getBuffer
 * @param {{ timeoutMs?: number }} [opts]
 * @returns {Promise<{ buffer: Buffer, contentType: string, descriptor?: object, assetId?: string }>}
 */
export async function fetchArtifactBuffer(http, res, opts = {}) {
  const ct = String(res.headers?.get?.('content-type') ?? res.contentType ?? '').toLowerCase();
  const isJson = ct.includes('application/json');

  if (!isJson && res.buffer) {
    const buf = typeof res.buffer === 'function' ? await res.buffer() : res.buffer;
    if (Buffer.isBuffer(buf) && buf.length > 0) {
      return { buffer: buf, contentType: ct };
    }
  }

  let data = res.data;
  if (data === undefined) {
    if (typeof res.json === 'function') {
      data = await res.json();
    } else if (typeof res.text === 'function') {
      const txt = await res.text();
      if (!isJson) {
        return { buffer: Buffer.from(txt, 'utf8'), contentType: ct };
      }
      data = JSON.parse(txt);
    } else if (Buffer.isBuffer(res.buffer)) {
      if (!isJson) return { buffer: res.buffer, contentType: ct };
      data = JSON.parse(res.buffer.toString('utf8'));
    }
  }

  // If this is an async job descriptor, poll until completed
  const job = extractJob(data);
  if (
    job &&
    (job.status === 'queued' || job.status === 'pending' || job.status === 'running' || job.status === 'processing') &&
    extractJobId(data)
  ) {
    const completed = await http.pollMediaJob(data, opts);
    data = completed;
  }

  // Inline content / base64 support
  const inlineContent = data?.content ?? data?.data?.content ?? data?.output?.content;
  if (typeof inlineContent === 'string' && inlineContent.length > 0) {
    if (data?.encoding === 'base64') {
      return {
        buffer: Buffer.from(inlineContent, 'base64'),
        contentType: data?.contentType ?? data?.mimeType ?? ct,
        descriptor: data,
        assetId: extractAssetId(data),
      };
    }
    return {
      buffer: Buffer.from(inlineContent, 'utf8'),
      contentType: data?.contentType ?? data?.mimeType ?? 'text/plain',
      descriptor: data,
      assetId: extractAssetId(data),
    };
  }
  if (inlineContent && typeof inlineContent === 'object') {
    return {
      buffer: Buffer.from(JSON.stringify(inlineContent), 'utf8'),
      contentType: 'application/json',
      descriptor: data,
      assetId: extractAssetId(data),
    };
  }

  // If the response itself is an OTIO Timeline JSON document
  if (data?.OTIO_SCHEMA === 'Timeline.1') {
    return {
      buffer: Buffer.from(JSON.stringify(data), 'utf8'),
      contentType: 'application/json',
      descriptor: data,
    };
  }

  const assetUrl = extractAssetUrl(data);
  const assetId = extractAssetId(data);
  assert.ok(assetUrl, `Artifact response returned JSON without inline content, url, or assetId: ${JSON.stringify(data).slice(0, 400)}`);
  const dl = await http.getBuffer(assetUrl, opts);
  assertStatus(dl.status, 200, `Download artifact ${assetUrl}`);
  return {
    buffer: dl.buffer,
    contentType: dl.contentType,
    descriptor: data,
    assetId,
  };
}

export async function fetchArtifactText(http, res, opts = {}) {
  const artifact = await fetchArtifactBuffer(http, res, opts);
  return { ...artifact, text: artifact.buffer.toString('utf8') };
}

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
