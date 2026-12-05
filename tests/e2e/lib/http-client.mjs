import assert from 'node:assert/strict';
import { extractJob, extractJobId } from './extractors.mjs';

export class HttpClient {
  /**
   * @param {string} baseUrl
   * @param {{ defaultTimeoutMs?: number, verbose?: boolean }} [opts]
   */
  constructor(baseUrl, opts = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? 30_000;
    this.verbose = Boolean(opts.verbose);
  }

  resolveUrl(urlPath, query) {
    const url = /^https?:\/\//i.test(urlPath)
      ? new URL(urlPath)
      : new URL(urlPath.startsWith('/') ? urlPath : `/${urlPath}`, `${this.baseUrl}/`);
    if (query && typeof query === 'object') {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null) {
          url.searchParams.set(k, String(v));
        }
      }
    }
    return url.toString();
  }

  /**
   * Low-level fetch returning status, headers, and lazy/eager body accessors.
   */
  async request(method, urlPath, opts = {}) {
    const url = this.resolveUrl(urlPath, opts.query);
    const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;
    const headers = new Headers(opts.headers ?? {});
    const init = {
      method,
      headers,
      redirect: opts.redirect ?? 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (opts.body !== undefined) {
      init.body = opts.body;
    }

    const response = await fetch(url, init);
    const rawBuffer = Buffer.from(await response.arrayBuffer());
    const contentType = response.headers.get('content-type') ?? '';

    const result = {
      url,
      status: response.status,
      ok: response.ok,
      headers: response.headers,
      contentType,
      buffer: rawBuffer,
      text() {
        return rawBuffer.toString('utf8');
      },
      json() {
        const txt = rawBuffer.toString('utf8');
        try {
          return JSON.parse(txt);
        } catch (err) {
          throw new Error(
            `Expected JSON from ${method} ${urlPath} (HTTP ${response.status}, Content-Type: ${contentType}), got: ${txt.slice(0, 300)} (${err.message})`
          );
        }
      },
    };
    return result;
  }

  async _jsonCall(method, urlPath, payload, opts = {}) {
    const headers = { ...(opts.headers ?? {}) };
    let body;
    if (payload !== undefined) {
      headers['content-type'] = headers['content-type'] ?? headers['Content-Type'] ?? 'application/json';
      body = JSON.stringify(payload);
    }
    const res = await this.request(method, urlPath, { ...opts, headers, body });
    let data;
    const txt = res.text();
    if (txt.length > 0 && (res.contentType.includes('json') || txt.trim().startsWith('{') || txt.trim().startsWith('['))) {
      try {
        data = JSON.parse(txt);
      } catch {
        data = undefined;
      }
    }
    return { ...res, data };
  }

  getJson(urlPath, opts = {}) {
    return this._jsonCall('GET', urlPath, undefined, opts);
  }

  postJson(urlPath, payload, opts = {}) {
    return this._jsonCall('POST', urlPath, payload, opts);
  }

  patchJson(urlPath, payload, opts = {}) {
    return this._jsonCall('PATCH', urlPath, payload, opts);
  }

  deleteJson(urlPath, opts = {}) {
    return this._jsonCall('DELETE', urlPath, undefined, opts);
  }

  async postRaw(urlPath, rawBody, contentType = 'application/json', opts = {}) {
    const headers = { 'content-type': contentType, ...(opts.headers ?? {}) };
    const res = await this.request('POST', urlPath, { ...opts, headers, body: rawBody });
    let data;
    try {
      data = JSON.parse(res.text());
    } catch {
      data = undefined;
    }
    return { ...res, data };
  }

  async postMultipart(urlPath, formData, opts = {}) {
    const res = await this.request('POST', urlPath, {
      ...opts,
      body: formData,
      redirect: opts.redirect ?? 'manual',
    });
    let data;
    if (res.contentType.includes('json') && res.buffer.length > 0) {
      try {
        data = JSON.parse(res.text());
      } catch {
        data = undefined;
      }
    }
    return { ...res, data };
  }

  async getBuffer(urlPath, opts = {}) {
    const res = await this.request('GET', urlPath, opts);
    return {
      status: res.status,
      ok: res.ok,
      headers: res.headers,
      contentType: res.contentType,
      buffer: res.buffer,
    };
  }

  async getRange(urlPath, startByte, endByte, opts = {}) {
    const rangeVal = endByte === undefined || endByte === null ? `bytes=${startByte}-` : `bytes=${startByte}-${endByte}`;
    const headers = { Range: rangeVal, ...(opts.headers ?? {}) };
    const res = await this.request('GET', urlPath, { ...opts, headers });
    return {
      status: res.status,
      ok: res.ok,
      headers: res.headers,
      contentRange: res.headers.get('content-range'),
      acceptRanges: res.headers.get('accept-ranges'),
      contentLength: Number(res.headers.get('content-length') ?? res.buffer.length),
      contentType: res.contentType,
      buffer: res.buffer,
    };
  }

  /**
   * Sends a POST request with Accept: text/event-stream and parses SSE frames cleanly
   * across chunk boundaries.
   */
  async postSse(urlPath, payload, opts = {}) {
    const url = this.resolveUrl(urlPath, opts.query);
    const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;
    const headers = new Headers({
      'content-type': 'application/json',
      accept: 'text/event-stream',
      ...(opts.headers ?? {}),
    });

    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const contentType = response.headers.get('content-type') ?? '';
    const events = [];
    let rawText = '';

    if (response.body) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        rawText += chunk;
        buffer += chunk;

        // Normalize CRLF/CR across chunk boundaries; preserve a trailing '\r'
        // in case the next chunk begins with '\n'.
        const hasTrailingCr = buffer.endsWith('\r');
        const processable = hasTrailingCr ? buffer.slice(0, -1) : buffer;
        buffer = processable.replace(/\r\n/g, '\n').replace(/\r/g, '\n') + (hasTrailingCr ? '\r' : '');

        let sepIndex;
        while ((sepIndex = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, sepIndex);
          buffer = buffer.slice(sepIndex + 2);
          const parsed = parseSseFrame(frame);
          if (parsed) events.push(parsed);
        }
      }
      const tail = decoder.decode();
      if (tail) {
        rawText += tail;
        buffer += tail;
      }
      buffer = buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      let sepIndex;
      while ((sepIndex = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, sepIndex);
        buffer = buffer.slice(sepIndex + 2);
        const parsed = parseSseFrame(frame);
        if (parsed) events.push(parsed);
      }
      if (buffer.trim().length > 0) {
        const parsed = parseSseFrame(buffer);
        if (parsed) events.push(parsed);
      }
    }

    return {
      status: response.status,
      ok: response.ok,
      headers: response.headers,
      contentType,
      events,
      rawText,
    };
  }

  /**
   * Polls a media/render job until status === "completed" (fails fast on "failed" or timeout).
   * Accepts either an initial HTTP response/body or a raw jobId string.
   */
  async pollMediaJob(initialOrJobId, opts = {}) {
    const timeoutMs = opts.timeoutMs ?? 30_000;
    const intervalMs = opts.intervalMs ?? 200;

    let current;
    let jobId;
    if (typeof initialOrJobId === 'string') {
      jobId = initialOrJobId;
    } else {
      const body = initialOrJobId?.data ?? initialOrJobId;
      current = extractJob(body);
      jobId = extractJobId(body);
      if (current?.status === 'completed' || current?.status === 'succeeded' || current?.status === 'done') {
        return current;
      }
      if (current?.status === 'failed' || current?.status === 'error') {
        throw new Error(`Media job ${jobId ?? ''} failed: ${JSON.stringify(current.error ?? current)}`);
      }
      if (current?.handoff || body?.handoff) {
        return body;
      }
      if (!jobId && (current?.assetId || current?.asset?.assetId || current?.url)) {
        return current;
      }
    }

    assert.ok(jobId, `pollMediaJob requires a jobId; received: ${JSON.stringify(initialOrJobId).slice(0, 300)}`);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const res = await this.getJson(`/api/media/jobs/${encodeURIComponent(jobId)}`, { timeoutMs: 10_000 });
      if (res.status === 200 && res.data) {
        const job = extractJob(res.data);
        const st = String(job.status ?? '').toLowerCase();
        if (st === 'completed' || st === 'succeeded' || st === 'done') {
          return job;
        }
        if (st === 'failed' || st === 'error' || st === 'cancelled') {
          throw new Error(`Media job ${jobId} reached terminal failure status "${st}": ${JSON.stringify(job.error ?? job)}`);
        }
      } else if (res.status >= 400) {
        throw new Error(`GET /api/media/jobs/${jobId} returned HTTP ${res.status}: ${res.text().slice(0, 300)}`);
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for media job ${jobId} to complete`);
  }
}

function parseSseFrame(frame) {
  const lines = frame.split('\n');
  let event = 'message';
  const dataLines = [];
  for (const line of lines) {
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('event:')) {
      event = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (dataLines.length === 0) return null;
  const raw = dataLines.join('\n');
  let data = raw;
  try {
    data = JSON.parse(raw);
  } catch {
    // Keep string payload (e.g. "[DONE]")
  }
  return { event, data, raw };
}
