import {
  exportKimiTools,
  exportOpenAiTools,
  generateId,
  type ChatProviderId,
} from '@seedance/core';
import {
  MediaProviderError,
  assertSafeOutboundUrl,
  fetchWithTimeout,
  normalizeHttpError,
} from '@seedance/media';
import { redactSecrets } from '../../errors.js';
import type {
  LlmProviderAdapter,
  ProviderConversationMessage,
  ProviderTurnInput,
  ProviderTurnOutput,
  RawProviderToolCall,
} from '../types.js';

interface OpenAiToolCallPayload {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

interface OpenAiChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  reasoning_content?: string;
  tool_calls?: OpenAiToolCallPayload[];
  tool_call_id?: string;
}

interface OpenAiOpaqueAssistantTurn {
  content: string | null;
  reasoning_content?: string;
  tool_calls?: OpenAiToolCallPayload[];
}

export interface OpenAiCompatAdapterConfig {
  id: Extract<ChatProviderId, 'chatgpt' | 'kimi' | 'antigravity-local' | 'openai-compatible'>;
  defaultBaseUrl: string;
  defaultModelId: string;
  allowHttpLocalhost: boolean;
  requireApiKey: boolean;
  supportParallelToolCalls?: boolean;
}

function buildOpenAiMessages(
  systemPrompt: string,
  messages: readonly ProviderConversationMessage[]
): OpenAiChatMessage[] {
  const out: OpenAiChatMessage[] = [{ role: 'system', content: systemPrompt }];

  for (const msg of messages) {
    if (msg.role === 'user') {
      out.push({ role: 'user', content: msg.text });
      continue;
    }

    if (msg.role === 'assistant') {
      if (msg.providerOpaqueTurn && typeof msg.providerOpaqueTurn === 'object') {
        const opaque = msg.providerOpaqueTurn as OpenAiOpaqueAssistantTurn;
        const assistantMsg: OpenAiChatMessage = {
          role: 'assistant',
          content: opaque.content ?? (msg.text || null),
        };
        if (opaque.reasoning_content !== undefined) {
          assistantMsg.reasoning_content = opaque.reasoning_content;
        }
        if (opaque.tool_calls && opaque.tool_calls.length > 0) {
          assistantMsg.tool_calls = opaque.tool_calls;
        }
        out.push(assistantMsg);
        continue;
      }

      const assistantMsg: OpenAiChatMessage = {
        role: 'assistant',
        content: msg.text || null,
      };
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        assistantMsg.tool_calls = msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: tc.rawArgumentsJson ?? JSON.stringify(tc.arguments ?? {}),
          },
        }));
      }
      out.push(assistantMsg);
      continue;
    }

    if (msg.role === 'tool_results') {
      for (const r of msg.results) {
        out.push({
          role: 'tool',
          tool_call_id: r.toolCallId,
          content: JSON.stringify(r.ok ? { ok: true, result: r.result } : { ok: false, error: r.error }),
        });
      }
    }
  }

  return out;
}

export class OpenAiCompatChatAdapter implements LlmProviderAdapter {
  public readonly id: OpenAiCompatAdapterConfig['id'];
  public readonly defaultModelId: string;
  private readonly cfg: OpenAiCompatAdapterConfig;

  constructor(cfg: OpenAiCompatAdapterConfig) {
    this.cfg = cfg;
    this.id = cfg.id;
    this.defaultModelId = cfg.defaultModelId;
  }

  private resolveBaseUrl(input: ProviderTurnInput): string {
    if (input.baseUrl && input.baseUrl.trim()) {
      return input.baseUrl.trim().replace(/\/+$/, '');
    }
    if (this.id === 'kimi') {
      if (input.region === 'cn') {
        return 'https://api.moonshot.cn/v1';
      }
      return (process.env['KIMI_BASE_URL']?.trim() || 'https://api.moonshot.ai/v1').replace(/\/+$/, '');
    }
    return this.cfg.defaultBaseUrl.replace(/\/+$/, '');
  }

  public async completeTurn(input: ProviderTurnInput): Promise<ProviderTurnOutput> {
    if (this.cfg.requireApiKey && !input.apiKey) {
      throw new MediaProviderError(
        'PROVIDER_UNCONFIGURED',
        `Missing API key for chat provider "${this.id}"`,
        { providerId: this.id }
      );
    }

    const baseUrl = this.resolveBaseUrl(input);
    if (!baseUrl) {
      throw new MediaProviderError(
        'PROVIDER_UNCONFIGURED',
        `Missing baseUrl for chat provider "${this.id}"`,
        { providerId: this.id }
      );
    }

    // Strict SSRF check BEFORE calling fetchImpl (even when allowHttpLocalhost is true, metadata/LAN IPs remain blocked)
    assertSafeOutboundUrl(baseUrl, {
      allowHttpLocalhost: this.cfg.allowHttpLocalhost,
      allowPrivateNetwork: false,
    });

    const modelId = input.modelId || this.defaultModelId;
    const url = `${baseUrl}/chat/completions`;
    const tools =
      this.id === 'kimi' ? exportKimiTools(input.tools) : exportOpenAiTools(input.tools);

    const body: Record<string, unknown> = {
      model: modelId,
      messages: buildOpenAiMessages(input.systemPrompt, input.messages),
      tools,
      stream: input.stream,
      ...(this.cfg.supportParallelToolCalls !== false ? { parallel_tool_calls: true } : {}),
      ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
    };

    const headers: Record<string, string> = {
      'content-type': 'application/json',
    };
    if (input.apiKey && input.apiKey.trim()) {
      headers['authorization'] = `Bearer ${input.apiKey.trim()}`;
    }

    const res = await fetchWithTimeout(
      input.fetchImpl,
      url,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        redirect: 'error',
        signal: input.signal,
      },
      input.timeoutMs,
      this.id,
      {
        urlGuard: {
          allowHttpLocalhost: this.cfg.allowHttpLocalhost,
          allowPrivateNetwork: false,
        },
        maxRedirects: 0,
        extraSecrets: input.apiKey ? [input.apiKey] : undefined,
      }
    );

    if (!res.ok) {
      const errText = redactSecrets(
        await res.text().catch(() => ''),
        input.apiKey ? [input.apiKey] : undefined
      );
      throw normalizeHttpError(res.status, errText, this.id);
    }

    if (input.stream) {
      return this.parseSseResponse(res, modelId, input.onDelta);
    }

    let rawData: unknown;
    try {
      rawData = await res.json();
    } catch (err) {
      throw new MediaProviderError(
        'UPSTREAM_ERROR',
        `Upstream ${this.id} returned invalid JSON response: ${err instanceof Error ? err.message : String(err)}`,
        { providerId: this.id, retryable: true }
      );
    }
    if (!rawData || typeof rawData !== 'object' || Array.isArray(rawData)) {
      throw new MediaProviderError(
        'UPSTREAM_ERROR',
        `Upstream ${this.id} returned unexpected non-object JSON payload`,
        { providerId: this.id, retryable: true }
      );
    }

    const data = rawData as {
      choices?: Array<{
        finish_reason?: string;
        message?: {
          content?: string | null;
          reasoning_content?: string;
          tool_calls?: OpenAiToolCallPayload[];
        };
      }>;
    };

    const choice = Array.isArray(data.choices) ? data.choices[0] : undefined;
    const message = choice && typeof choice === 'object' ? choice.message : undefined;
    const text = typeof message?.content === 'string' ? message.content : '';
    const rawToolCalls = Array.isArray(message?.tool_calls)
      ? message.tool_calls.filter(
          (tc): tc is OpenAiToolCallPayload =>
            Boolean(
              tc &&
                typeof tc === 'object' &&
                tc.function &&
                typeof tc.function === 'object' &&
                typeof tc.function.name === 'string' &&
                tc.function.name.trim().length > 0
            )
        )
      : [];

    // Pass raw function.arguments string via rawArgumentsJson so tool-loop separates JSON.parse vs Zod errors
    const toolCalls: RawProviderToolCall[] = rawToolCalls.map((tc) => ({
      id: tc.id || generateId('call'),
      name: tc.function.name,
      rawArgumentsJson:
        typeof tc.function.arguments === 'string'
          ? tc.function.arguments
          : JSON.stringify(tc.function.arguments ?? {}),
    }));

    const opaque: OpenAiOpaqueAssistantTurn = {
      content: message?.content ?? null,
      ...(message?.reasoning_content !== undefined
        ? { reasoning_content: message.reasoning_content }
        : {}),
      ...(rawToolCalls.length > 0 ? { tool_calls: rawToolCalls } : {}),
    };

    if (text && input.onDelta) {
      input.onDelta(text);
    }

    return {
      text,
      toolCalls,
      providerOpaqueTurn: opaque,
      finishReason:
        choice?.finish_reason === 'tool_calls' || toolCalls.length > 0 ? 'tool_calls' : 'stop',
      modelId,
    };
  }

  private async parseSseResponse(
    res: Response,
    modelId: string,
    onDelta?: (chunk: string) => void
  ): Promise<ProviderTurnOutput> {
    const raw = await res.text();
    let text = '';
    let reasoningContent = '';
    const toolMap = new Map<
      number,
      { id: string; name: string; arguments: string }
    >();

    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const jsonStr = trimmed.slice(5).trim();
      if (!jsonStr || jsonStr === '[DONE]') continue;

      let parsed: unknown;
      try {
        parsed = JSON.parse(jsonStr);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;

      const chunk = parsed as { choices?: unknown };
      if (!Array.isArray(chunk.choices)) continue;
      const firstChoice = chunk.choices[0];
      if (!firstChoice || typeof firstChoice !== 'object' || Array.isArray(firstChoice)) continue;
      const rawDelta = (firstChoice as { delta?: unknown }).delta;
      if (!rawDelta || typeof rawDelta !== 'object' || Array.isArray(rawDelta)) continue;

      const delta = rawDelta as {
        content?: unknown;
        reasoning_content?: unknown;
        tool_calls?: unknown;
      };
      if (typeof delta.content === 'string' && delta.content.length > 0) {
        text += delta.content;
        onDelta?.(delta.content);
      }
      if (typeof delta.reasoning_content === 'string') {
        reasoningContent += delta.reasoning_content;
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const rawTc of delta.tool_calls) {
          if (!rawTc || typeof rawTc !== 'object' || Array.isArray(rawTc)) continue;
          const tc = rawTc as {
            index?: unknown;
            id?: unknown;
            function?: unknown;
          };
          const idx = typeof tc.index === 'number' && Number.isFinite(tc.index) ? tc.index : 0;
          const tcId = typeof tc.id === 'string' && tc.id.length > 0 ? tc.id : undefined;
          const existing = toolMap.get(idx) ?? {
            id: tcId || generateId('call'),
            name: '',
            arguments: '',
          };
          if (tcId) existing.id = tcId;
          const fn =
            tc.function && typeof tc.function === 'object' && !Array.isArray(tc.function)
              ? (tc.function as { name?: unknown; arguments?: unknown })
              : undefined;
          if (typeof fn?.name === 'string') existing.name += fn.name;
          if (typeof fn?.arguments === 'string') existing.arguments += fn.arguments;
          toolMap.set(idx, existing);
        }
      }
    }

    const ordered = Array.from(toolMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, entry]) => entry)
      .filter((entry) => entry.name.trim().length > 0);

    const toolCalls: RawProviderToolCall[] = ordered.map((entry) => ({
      id: entry.id,
      name: entry.name,
      rawArgumentsJson: entry.arguments || '{}',
    }));

    const opaqueToolCalls: OpenAiToolCallPayload[] = ordered.map((entry) => ({
      id: entry.id,
      type: 'function',
      function: { name: entry.name, arguments: entry.arguments || '{}' },
    }));

    const opaque: OpenAiOpaqueAssistantTurn = {
      content: text || null,
      ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
      ...(opaqueToolCalls.length > 0 ? { tool_calls: opaqueToolCalls } : {}),
    };

    return {
      text,
      toolCalls,
      providerOpaqueTurn: opaque,
      finishReason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
      modelId,
    };
  }
}

export function createChatGptAdapter(): OpenAiCompatChatAdapter {
  return new OpenAiCompatChatAdapter({
    id: 'chatgpt',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModelId: process.env['OPENAI_MODEL'] || 'gpt-4.1',
    allowHttpLocalhost: false,
    requireApiKey: true,
    supportParallelToolCalls: true,
  });
}

export function createKimiAdapter(): OpenAiCompatChatAdapter {
  return new OpenAiCompatChatAdapter({
    id: 'kimi',
    defaultBaseUrl: process.env['KIMI_BASE_URL'] || 'https://api.moonshot.ai/v1',
    defaultModelId: process.env['KIMI_MODEL'] || 'kimi-k2.5',
    allowHttpLocalhost: false,
    requireApiKey: true,
    supportParallelToolCalls: true,
  });
}

export function createAntigravityLocalAdapter(
  id: 'antigravity-local' | 'openai-compatible' = 'antigravity-local'
): OpenAiCompatChatAdapter {
  return new OpenAiCompatChatAdapter({
    id,
    defaultBaseUrl:
      process.env['ANTIGRAVITY_LLM_BASE_URL'] ||
      process.env['OPENAI_COMPAT_BASE_URL'] ||
      'http://127.0.0.1:11434/v1',
    defaultModelId:
      process.env['ANTIGRAVITY_LLM_MODEL'] ||
      process.env['OPENAI_COMPAT_MODEL'] ||
      'local-model',
    allowHttpLocalhost: true,
    requireApiKey: false,
    supportParallelToolCalls: true,
  });
}
