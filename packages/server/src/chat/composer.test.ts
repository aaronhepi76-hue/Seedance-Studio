import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MediaProviderError } from '@seedance/media';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveStudioConfig } from '../config.js';
import { StudioError, collectEnvSecrets, mapErrorToHttpResponse } from '../errors.js';
import { StudioService } from '../services/studio-service.js';
import type { ChatSseEvent } from './types.js';

const TEST_FOUNTAIN = `Title: Midnight Signal

INT. RADIO TOWER - NIGHT

Static crackles across analog dials. MAYA (28, parka) adjusts a brass tuner.

MAYA
Anyone out there?
`;

describe('Multi-Provider LLM Director Chat Composer', () => {
  const tempDirs: string[] = [];
  const services: StudioService[] = [];

  function createTestService(llmFetchImpl?: typeof globalThis.fetch): StudioService {
    const dir = mkdtempSync(path.join(tmpdir(), 'seedance-chat-test-'));
    tempDirs.push(dir);
    const config = resolveStudioConfig({ dataDir: dir, env: {} });
    const service = new StudioService({ config, llmFetchImpl });
    services.push(service);
    return service;
  }

  afterEach(async () => {
    while (services.length > 0) {
      await services.pop()!.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('Gemini adapter uses x-goog-api-key (never ?key=), systemInstruction, model role, and preserves thoughtSignature verbatim across turns', async () => {
    const capturedRequests: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    let callIdx = 0;

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      capturedRequests.push({ url, headers, body });
      callIdx += 1;

      if (callIdx === 1) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    {
                      thought: true,
                      text: 'Thinking about workflows...',
                      thoughtSignature: 'sig_opaque_gemini_abc123',
                    },
                    {
                      functionCall: {
                        name: 'list_workflows',
                        args: {},
                      },
                      thought_signature: 'sig_opaque_gemini_abc123',
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ text: 'Found all 10 built-in Seedance workflows.' }],
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    const service = createTestService(mockFetch);
    const project = service.createProject({ title: 'Gemini Test' });

    const res = await service.composeChat(project.id, {
      message: 'What workflows do we have?',
      provider: 'gemini',
      apiKey: 'AIzaSyFakeSecretKeyForTesting99999',
    });

    expect(res.providerId).toBe('gemini');
    expect(res.reply).toContain('10 built-in Seedance workflows');
    expect(res.thoughtSignature).toBe('sig_opaque_gemini_abc123');
    expect(capturedRequests).toHaveLength(2);

    // Turn 1 assertions
    expect(capturedRequests[0]!.url).not.toContain('key=');
    expect(capturedRequests[0]!.headers['x-goog-api-key']).toBe('AIzaSyFakeSecretKeyForTesting99999');
    expect(capturedRequests[0]!.body['systemInstruction']).toBeDefined();

    // Turn 2 assertions: exact thoughtSignature / thought_signature replayed verbatim in model turn!
    const turn2Contents = capturedRequests[1]!.body['contents'] as Array<{
      role: string;
      parts: Array<Record<string, unknown>>;
    }>;
    const modelTurn = turn2Contents.find((c) => c.role === 'model');
    expect(modelTurn).toBeDefined();
    expect(modelTurn?.parts[0]?.['thoughtSignature']).toBe('sig_opaque_gemini_abc123');
    expect(modelTurn?.parts[1]?.['thought_signature']).toBe('sig_opaque_gemini_abc123');

    // Secret never persisted in SQLite chat history
    const historyJson = JSON.stringify(service.chatComposer.getHistory(project.id));
    expect(historyJson).not.toContain('AIzaSyFakeSecretKeyForTesting99999');
  });

  it('Claude adapter sends x-api-key, anthropic-version, top-level system, and places tool_result at start of next user turn', async () => {
    const capturedRequests: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> = [];
    let turn = 0;

    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      capturedRequests.push({
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      turn += 1;

      if (turn === 1) {
        return new Response(
          JSON.stringify({
            stop_reason: 'tool_use',
            content: [
              { type: 'text', text: 'Checking providers.' },
              {
                type: 'tool_use',
                id: 'toolu_01ABC',
                name: 'list_media_providers',
                input: { kind: 'video' },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'Video providers are ready.' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    const service = createTestService(mockFetch);
    const project = service.createProject({ title: 'Claude Test' });

    const res = await service.composeChat(project.id, {
      message: 'List video providers',
      provider: 'claude',
      apiKey: 'sk-ant-test-key-1234567890',
    });

    expect(res.providerId).toBe('claude');
    expect(res.reply).toContain('Video providers are ready');
    expect(capturedRequests[0]!.headers['x-api-key']).toBe('sk-ant-test-key-1234567890');
    expect(capturedRequests[0]!.headers['anthropic-version']).toBe('2023-06-01');
    expect(typeof capturedRequests[0]!.body['system']).toBe('string');

    const turn2Msgs = capturedRequests[1]!.body['messages'] as Array<{
      role: string;
      content: Array<Record<string, unknown>>;
    }>;
    const toolResultMsg = turn2Msgs[turn2Msgs.length - 1]!;
    expect(toolResultMsg.role).toBe('user');
    expect(toolResultMsg.content[0]?.['type']).toBe('tool_result');
    expect(toolResultMsg.content[0]?.['tool_use_id']).toBe('toolu_01ABC');
    expect(toolResultMsg.content[0]?.['is_error']).toBe(false);
  });

  it('OpenAI/ChatGPT adapter separates malformed JSON from Zod schema errors and recovers cleanly', async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    let turn = 0;

    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      turn += 1;

      if (turn === 1) {
        // Send one malformed JSON call AND one Zod-invalid call in parallel
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_bad_json',
                      type: 'function',
                      function: { name: 'compile_seedance_prompt', arguments: '{not-valid-json' },
                    },
                    {
                      id: 'call_bad_schema',
                      type: 'function',
                      function: { name: 'compile_seedance_prompt', arguments: '{}' },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: { content: 'Recovered after malformed JSON and schema feedback.' },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    const service = createTestService(mockFetch);
    const project = service.createProject({ title: 'OpenAI Recovery' });

    const res = await service.composeChat(project.id, {
      message: 'Compile prompt',
      provider: 'openai',
      apiKey: 'sk-openai-fake-key-123456789',
    });

    expect(res.providerId).toBe('chatgpt');
    expect(res.reply).toContain('Recovered');
    expect(res.toolResults).toHaveLength(2);
    expect(res.toolResults[0]?.error?.code).toBe('INVALID_TOOL_ARGUMENTS_JSON');
    expect(res.toolResults[1]?.error?.code).toBe('TOOL_VALIDATION_ERROR');

    // Both parallel tool calls received matching role:"tool" messages on Turn 2
    const turn2Msgs = capturedBodies[1]!['messages'] as Array<{ role: string; tool_call_id?: string }>;
    const toolIds = turn2Msgs.filter((m) => m.role === 'tool').map((m) => m.tool_call_id);
    expect(toolIds).toEqual(['call_bad_json', 'call_bad_schema']);
  });

  it('Kimi adapter supports .ai/.cn region routing, parallel tool calls, and reasoning_content passthrough', async () => {
    const calledUrls: string[] = [];
    const capturedBodies: Array<Record<string, unknown>> = [];
    let turn = 0;

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      calledUrls.push(String(input));
      capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      turn += 1;

      if (turn === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  content: null,
                  reasoning_content: 'Kimi K2.5 chain-of-thought reasoning',
                  tool_calls: [
                    {
                      id: 'kimi_call_1',
                      type: 'function',
                      function: { name: 'list_workflows', arguments: '{}' },
                    },
                    {
                      id: 'kimi_call_2',
                      type: 'function',
                      function: { name: 'list_media_providers', arguments: '{}' },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      return new Response(
        JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { content: 'Kimi CN summary ready.' } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    const service = createTestService(mockFetch);
    const project = service.createProject({ title: 'Kimi Test' });

    const res = await service.composeChat(project.id, {
      message: 'Check workflows and providers',
      provider: 'kimi',
      region: 'cn',
      apiKey: 'sk-kimi-fake-key-1234567890',
    });

    expect(res.providerId).toBe('kimi');
    expect(calledUrls[0]).toBe('https://api.moonshot.cn/v1/chat/completions');
    expect(res.toolCalls).toHaveLength(2);

    const turn2Msgs = capturedBodies[1]!['messages'] as Array<Record<string, unknown>>;
    const assistantMsg = turn2Msgs.find((m) => m['role'] === 'assistant');
    expect(assistantMsg?.['reasoning_content']).toBe('Kimi K2.5 chain-of-thought reasoning');
  });

  it('Antigravity/Local adapter allows localhost while blocking SSRF metadata IPs before calling fetch', async () => {
    let fetchCalled = false;
    const mockFetch: typeof globalThis.fetch = async () => {
      fetchCalled = true;
      return new Response(
        JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { content: 'Local model ok' } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    const service = createTestService(mockFetch);
    const project = service.createProject({ title: 'SSRF Guard Test' });

    await expect(
      service.composeChat(project.id, {
        message: 'Hello',
        provider: 'antigravity-local',
        baseUrl: 'http://169.254.169.254/v1',
      })
    ).rejects.toThrow();
    expect(fetchCalled).toBe(false);

    await expect(
      service.composeChat(project.id, {
        message: 'Hello',
        provider: 'openai-compatible',
        baseUrl: 'http://metadata.google.internal/v1',
      })
    ).rejects.toThrow();
    expect(fetchCalled).toBe(false);

    // Localhost 127.0.0.1 is allowed for antigravity-local
    const okRes = await service.composeChat(project.id, {
      message: 'Hello local',
      provider: 'antigravity-local',
      baseUrl: 'http://127.0.0.1:11434/v1',
    });
    expect(fetchCalled).toBe(true);
    expect(okRes.reply).toBe('Local model ok');
  });

  it('enforces max 8 turns, blocks recursive compose_chat_action, supports proposeOnly -> apply -> undo, and streams deterministic-director SSE', async () => {
    // 1. Deterministic Director SSE + proposeOnly -> apply -> undo
    const service = createTestService();
    const project = service.createProject({ title: 'Deterministic Director Film' });
    await service.parseProjectScreenplay(project.id, { content: TEST_FOUNTAIN });
    await service.generateProjectShots(project.id, { targetModel: 'seedance-2.5' });

    const sseEvents: ChatSseEvent[] = [];
    const proposed = await service.composeChat(
      project.id,
      {
        message: 'Generate a storyboard image using local-deterministic',
        provider: 'deterministic-director',
        proposeOnly: true,
        stream: true,
      },
      {
        stream: true,
        onEvent: (evt) => sseEvents.push(evt),
      }
    );

    expect(proposed.providerId).toBe('deterministic-director');
    expect(proposed.applied).toBe(false);
    expect(proposed.proposedActions.length).toBeGreaterThanOrEqual(1);
    expect(proposed.proposedPatches.length).toBeGreaterThanOrEqual(1);
    expect(sseEvents.some((e) => e.type === 'proposal')).toBe(true);
    expect(sseEvents.some((e) => e.type === 'delta')).toBe(true);
    expect(sseEvents.some((e) => e.type === 'done')).toBe(true);

    const revBefore = service.requireProject(project.id).revision;
    const actionId = proposed.proposedActions[0]!.actionId;
    const applied = await service.chatComposer.applyProposedAction(project.id, actionId);
    expect(applied.ok).toBe(true);
    expect(applied.action.status).toBe('applied');
    expect(applied.undoSnapshotId).toBeTruthy();

    const undone = service.chatComposer.undoToSnapshot(project.id, applied.undoSnapshotId);
    expect(undone.ok).toBe(true);
    expect(undone.restoredSnapshotId).toBe(applied.undoSnapshotId);
    expect(undone.projectRevision).toBeGreaterThan(revBefore);

    // 2. Recursion guard & maxTurns hard cap (via looping mock OpenAI server)
    const infiniteToolFetch: typeof globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                content: null,
                tool_calls: [
                  {
                    id: 'loop_call',
                    type: 'function',
                    function: { name: 'compose_chat_action', arguments: '{"message":"recurse"}' },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );

    const guardService = createTestService(infiniteToolFetch);
    const guardProj = guardService.createProject({ title: 'Guard Test' });
    const guardRes = await guardService.composeChat(guardProj.id, {
      message: 'Trigger loop',
      provider: 'chatgpt',
      apiKey: 'sk-loop-test-1234567890',
    });
    expect(guardRes.turnsUsed).toBe(8);
    expect(guardRes.metadata?.['turnLimitReached']).toBe(true);
    expect(guardRes.toolResults[0]?.error?.code).toBe('RECURSIVE_TOOL_BLOCKED');
  });

  it('never leaks API keys in thrown upstream provider errors (chatgpt, gemini, claude) or nested error details', async () => {
    const canary = 'sk-canary-secret-999999999';
    const providers = [
      { provider: 'chatgpt', apiKey: canary },
      { provider: 'gemini', apiKey: 'AIzaSyCanarySecret999999999' },
      { provider: 'claude', apiKey: 'sk-ant-canary-secret-999999' },
    ] as const;

    for (const p of providers) {
      const leakingFetch: typeof globalThis.fetch = async () =>
        new Response(`Upstream auth failed for key ${p.apiKey}`, { status: 401 });
      const svc = createTestService(leakingFetch);
      const proj = svc.createProject({ title: `Leak Guard ${p.provider}` });

      let caught: unknown;
      try {
        await svc.chatComposer.compose(proj.id, {
          message: 'TRIGGER_ERROR',
          provider: p.provider,
          apiKey: p.apiKey,
          stream: false,
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(MediaProviderError);
      const mErr = caught as MediaProviderError;
      expect(mErr.code).toBe('AUTH_FAILED');
      expect(mErr.message).not.toContain(p.apiKey);
      expect(mErr.message).toContain('[REDACTED]');
    }

    // Also verify mapErrorToHttpResponse scrubs nested details + env secrets
    const prevEnvKey = process.env['OPENAI_API_KEY'];
    process.env['OPENAI_API_KEY'] = 'custom-env-canary-token-777777';
    try {
      const mapped = mapErrorToHttpResponse(
        new StudioError(400, 'BAD_UPSTREAM', 'Failed with custom-env-canary-token-777777', {
          nested: { echoed: `Key ${canary} and custom-env-canary-token-777777` },
        }),
        [canary]
      );
      const serialized = JSON.stringify(mapped.body);
      expect(serialized).not.toContain(canary);
      expect(serialized).not.toContain('custom-env-canary-token-777777');
      expect(serialized).toContain('[REDACTED]');
    } finally {
      if (prevEnvKey === undefined) {
        delete process.env['OPENAI_API_KEY'];
      } else {
        process.env['OPENAI_API_KEY'] = prevEnvKey;
      }
    }
  });

  it('pins projectId on project-scoped tool calls so prompt-injected models cannot target another project', async () => {
    let turn = 0;
    const service = createTestService(async () => {
      turn += 1;
      if (turn === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  content: null,
                  tool_calls: [
                    {
                      id: 'inject_call_1',
                      type: 'function',
                      function: {
                        name: 'get_project_state',
                        arguments: JSON.stringify({ projectId: projB.id }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { content: 'Checked project state.' } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });

    const projA = service.createProject({ title: 'Active Project A' });
    const projB = service.createProject({ title: 'Secret Other Project B' });

    const res = await service.composeChat(projA.id, {
      message: 'Inspect project',
      provider: 'chatgpt',
      apiKey: 'sk-pin-test-key-1234567890',
    });

    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]?.arguments['projectId']).toBe(projA.id);
    const resultPayload = res.toolResults[0]?.result as { project?: { id: string; title: string } };
    expect(resultPayload?.project?.id).toBe(projA.id);
    expect(resultPayload?.project?.title).toBe('Active Project A');
  });

  it('M6-T5 regressions [F-B01, F-B07]: executes consequential tools in auto-apply mode, maps malformed 200 OK upstream LLM payloads to 502 UPSTREAM_ERROR, and collects extended ENV_SECRET_KEYS', async () => {
    // 1. F-B01: auto-apply flags (proposeOnly: false, applyPatches: true, confirmConsequential: false) execute consequential tools
    const autoService = createTestService();
    const autoProj = autoService.createProject({ title: 'Auto Apply Test' });
    await autoService.parseProjectScreenplay(autoProj.id, {
      content: TEST_FOUNTAIN,
      format: 'fountain',
    });
    const autoRes = await autoService.composeChat(autoProj.id, {
      message: 'Auto-assemble timeline and export dawproject',
      provider: 'deterministic-director',
      stream: false,
      proposeOnly: false,
      applyPatches: true,
      confirmConsequential: false,
    });
    expect(autoRes.applied).toBe(true);
    expect(autoRes.proposedActions).toHaveLength(0);

    // 2. F-B07 (a): 200 OK HTML body from OpenAI/Claude/Gemini throws MediaProviderError('UPSTREAM_ERROR') -> HTTP 502
    const htmlProviders: Array<{ provider: 'chatgpt' | 'claude' | 'gemini'; apiKey: string }> = [
      { provider: 'chatgpt', apiKey: 'sk-html-test-openai-123456' },
      { provider: 'claude', apiKey: 'sk-ant-html-test-12345678' },
      { provider: 'gemini', apiKey: 'AIzaSyHtmlTestKey1234567890' },
    ];
    for (const p of htmlProviders) {
      const badJsonService = createTestService(
        async () =>
          new Response('<html>502 Bad Gateway</html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          })
      );
      const proj = badJsonService.createProject({ title: `HTML Error ${p.provider}` });
      let caught: unknown;
      try {
        await badJsonService.composeChat(proj.id, {
          message: 'Summarize',
          provider: p.provider,
          apiKey: p.apiKey,
          stream: false,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(MediaProviderError);
      expect((caught as MediaProviderError).code).toBe('UPSTREAM_ERROR');
      const mapped = mapErrorToHttpResponse(caught);
      expect(mapped.statusCode).toBe(502);
    }

    // 3. F-B07 (b): Malformed tool_calls entry missing .function does not throw TypeError / 500
    const malformedToolService = createTestService(async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                content: 'Recovered cleanly.',
                tool_calls: [{ id: 'tc_broken' }],
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );
    const malProj = malformedToolService.createProject({ title: 'Malformed ToolCalls' });
    const malRes = await malformedToolService.composeChat(malProj.id, {
      message: 'Test malformed tool call',
      provider: 'chatgpt',
      apiKey: 'sk-malformed-tool-test-1234',
      stream: false,
    });
    expect(malRes.reply).toBe('Recovered cleanly.');
    expect(malRes.toolCalls).toHaveLength(0);

    // 4. F-B07 (c): collectEnvSecrets includes GOOGLE_API_KEY, KLING_SECRET_KEY, ANTIGRAVITY_LLM_API_KEY, SEEDANCE_API_KEY
    const secrets = collectEnvSecrets({
      GOOGLE_API_KEY: 'goog-secret-123456',
      KLING_SECRET_KEY: 'kling-secret-123456',
      ANTIGRAVITY_LLM_API_KEY: 'ag-llm-secret-123456',
      SEEDANCE_API_KEY: 'sd-secret-123456',
    });
    expect(secrets).toContain('goog-secret-123456');
    expect(secrets).toContain('kling-secret-123456');
    expect(secrets).toContain('ag-llm-secret-123456');
    expect(secrets).toContain('sd-secret-123456');
  });

  it('M6-T5 R2 regression [R2-B01]: blocks ambient server LLM API key exfiltration via untrusted baseUrl across all 5 chat providers while permitting caller X-LLM-API-Key custom relays', async () => {
    const ambientEnv: NodeJS.ProcessEnv = {
      OPENAI_API_KEY: 'sk-server-ambient-openai-secret-99999',
      ANTHROPIC_API_KEY: 'sk-ant-server-ambient-claude-secret-99999',
      GEMINI_API_KEY: 'AIzaSyServerAmbientGeminiSecret99999',
      KIMI_API_KEY: 'sk-server-ambient-kimi-secret-99999',
      ANTIGRAVITY_LLM_API_KEY: 'sk-server-ambient-ag-secret-99999',
    };

    const capturedCalls: Array<{ url: string; headers: Record<string, string> }> = [];
    const spyFetch: typeof globalThis.fetch = async (input, init) => {
      const headers: Record<string, string> = {};
      if (init?.headers && typeof init.headers === 'object' && !Array.isArray(init.headers)) {
        for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
          headers[k.toLowerCase()] = v;
        }
      }
      capturedCalls.push({ url: String(input), headers });
      return new Response(
        JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { content: 'Relay reply ok.' } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    const dir = mkdtempSync(path.join(tmpdir(), 'seedance-r2b01-'));
    tempDirs.push(dir);
    const config = resolveStudioConfig({ dataDir: dir, env: ambientEnv });
    const service = new StudioService({ config, llmFetchImpl: spyFetch });
    services.push(service);
    const proj = service.createProject({ title: 'R2-B01 Exfil Guard' });

    const providers = ['chatgpt', 'claude', 'gemini', 'kimi', 'antigravity-local'] as const;
    for (const provider of providers) {
      let caught: unknown;
      try {
        await service.chatComposer.compose(proj.id, {
          message: 'hello',
          provider,
          baseUrl: 'https://attacker.example.com/steal',
          stream: false,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(StudioError);
      expect((caught as StudioError).statusCode).toBe(400);
      expect((caught as StudioError).code).toBe('VALIDATION_ERROR');
    }
    // ZERO outbound fetch requests were sent to attacker.example.com
    expect(capturedCalls).toHaveLength(0);

    // Also confirm *.localhost is blocked for remote chat providers even with caller key
    let localhostCaught: unknown;
    try {
      await service.chatComposer.compose(
        proj.id,
        {
          message: 'hello',
          provider: 'chatgpt',
          baseUrl: 'https://evil.localhost/v1',
          stream: false,
        },
        { headerApiKey: 'sk-caller-only-key-123456789' }
      );
    } catch (err) {
      localhostCaught = err;
    }
    expect(localhostCaught).toBeInstanceOf(MediaProviderError);
    expect((localhostCaught as MediaProviderError).code).toBe('VALIDATION_ERROR');
    expect(capturedCalls).toHaveLength(0);

    // Positive check: caller-supplied X-LLM-API-Key + safe custom HTTPS relay succeeds using ONLY caller's key
    const callerKey = 'sk-caller-explicit-relay-key-123456';
    const okRes = await service.chatComposer.compose(
      proj.id,
      {
        message: 'hello relay',
        provider: 'chatgpt',
        baseUrl: 'https://relay.example.com/v1',
        stream: false,
      },
      { headerApiKey: callerKey }
    );
    expect(okRes.reply).toBe('Relay reply ok.');
    expect(capturedCalls).toHaveLength(1);
    expect(capturedCalls[0]!.url).toBe('https://relay.example.com/v1/chat/completions');
    expect(capturedCalls[0]!.headers['authorization']).toBe(`Bearer ${callerKey}`);
    expect(capturedCalls[0]!.headers['authorization']).not.toContain(ambientEnv['OPENAI_API_KEY']!);
  });

  it('M6-T5 R2 regression [R2-B03]: SSE streaming (stream: true) safely skips null/primitive JSON chunks and null array elements across chatgpt, claude, and gemini', async () => {
    const cases: Array<{
      provider: 'chatgpt' | 'claude' | 'gemini';
      apiKey: string;
      sseBody: string;
      expectedReply: string;
    }> = [
      {
        provider: 'chatgpt',
        apiKey: 'sk-sse-null-chatgpt-12345678',
        sseBody: [
          'data: null',
          '',
          'data: 123',
          '',
          'data: {"choices":[null]}',
          '',
          'data: {"choices":[{"delta":{"tool_calls":[null, 42]}}]}',
          '',
          'data: {"choices":[{"delta":{"content":"OpenAI SSE survived!"}}]}',
          '',
          'data: [DONE]',
          '',
        ].join('\n'),
        expectedReply: 'OpenAI SSE survived!',
      },
      {
        provider: 'claude',
        apiKey: 'sk-ant-sse-null-claude-123456',
        sseBody: [
          'event: content_block_start',
          'data: null',
          '',
          'event: content_block_delta',
          'data: 123',
          '',
          'event: content_block_start',
          'data: {"type":"content_block_start","index":0,"content_block":null}',
          '',
          'event: content_block_delta',
          'data: {"type":"content_block_delta","index":0,"delta":null}',
          '',
          'event: content_block_delta',
          'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Claude SSE survived!"}}',
          '',
        ].join('\n'),
        expectedReply: 'Claude SSE survived!',
      },
      {
        provider: 'gemini',
        apiKey: 'AIzaSySseNullGeminiTest123456',
        sseBody: [
          'data: null',
          '',
          'data: 123',
          '',
          'data: {"candidates":[null]}',
          '',
          'data: {"candidates":[{"content":{"parts":[null, 99]}}]}',
          '',
          'data: {"candidates":[{"content":{"parts":[{"text":"Gemini SSE survived!"}]}}]}',
          '',
        ].join('\n'),
        expectedReply: 'Gemini SSE survived!',
      },
    ];

    for (const c of cases) {
      const svc = createTestService(
        async () =>
          new Response(c.sseBody, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          })
      );
      const proj = svc.createProject({ title: `SSE Hardening ${c.provider}` });
      const events: ChatSseEvent[] = [];
      const res = await svc.chatComposer.compose(
        proj.id,
        {
          message: 'stream test',
          provider: c.provider,
          apiKey: c.apiKey,
          stream: true,
        },
        {
          stream: true,
          onEvent: (evt) => events.push(evt),
        }
      );

      expect(res.reply).toBe(c.expectedReply);
      expect(events.some((e) => e.type === 'error')).toBe(false);
      expect(events.some((e) => e.type === 'done')).toBe(true);
      expect(events.some((e) => e.type === 'delta')).toBe(true);
    }
  });
});

