import { exportAnthropicTools, generateId } from '@seedance/core';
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

const DEFAULT_CLAUDE_BASE_URL = 'https://api.anthropic.com';
const ANTHROPIC_VERSION = '2023-06-01';

interface AnthropicContentBlock {
  type: 'text' | 'tool_use' | 'tool_result';
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: string;
  is_error?: boolean;
}

interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: string | AnthropicContentBlock[];
}

function buildAnthropicMessages(
  messages: readonly ProviderConversationMessage[]
): AnthropicMessage[] {
  const out: AnthropicMessage[] = [];

  for (const msg of messages) {
    if (msg.role === 'user') {
      out.push({ role: 'user', content: msg.text });
      continue;
    }

    if (msg.role === 'assistant') {
      if (Array.isArray(msg.providerOpaqueTurn) && msg.providerOpaqueTurn.length > 0) {
        out.push({
          role: 'assistant',
          content: msg.providerOpaqueTurn as AnthropicContentBlock[],
        });
        continue;
      }

      const blocks: AnthropicContentBlock[] = [];
      if (msg.text) {
        blocks.push({ type: 'text', text: msg.text });
      }
      if (msg.toolCalls) {
        for (const call of msg.toolCalls) {
          blocks.push({
            type: 'tool_use',
            id: call.id,
            name: call.name,
            input: call.arguments ?? {},
          });
        }
      }
      if (blocks.length > 0) {
        out.push({ role: 'assistant', content: blocks });
      }
      continue;
    }

    if (msg.role === 'tool_results') {
      // Anthropic requires ALL tool_result blocks at the start of the next user message
      const blocks: AnthropicContentBlock[] = msg.results.map((r) => ({
        type: 'tool_result',
        tool_use_id: r.toolCallId,
        content: JSON.stringify(r.ok ? { ok: true, result: r.result } : { ok: false, error: r.error }),
        is_error: !r.ok,
      }));
      out.push({ role: 'user', content: blocks });
    }
  }

  return out;
}

export class ClaudeChatAdapter implements LlmProviderAdapter {
  public readonly id = 'claude' as const;
  public readonly defaultModelId: string;

  constructor(defaultModelId?: string) {
    this.defaultModelId =
      defaultModelId || process.env['ANTHROPIC_MODEL'] || 'claude-sonnet-4-20250514';
  }

  public async completeTurn(input: ProviderTurnInput): Promise<ProviderTurnOutput> {
    if (!input.apiKey) {
      throw new MediaProviderError('PROVIDER_UNCONFIGURED', 'Missing ANTHROPIC_API_KEY for Claude chat provider', {
        providerId: 'claude',
      });
    }

    const rawBase = (input.baseUrl?.trim() || DEFAULT_CLAUDE_BASE_URL).replace(/\/+$/, '');
    assertSafeOutboundUrl(rawBase, { allowHttpLocalhost: false, allowPrivateNetwork: false });

    const modelId = input.modelId || this.defaultModelId;
    const url = `${rawBase}/v1/messages`;

    const body = {
      model: modelId,
      max_tokens: 4096,
      system: input.systemPrompt,
      messages: buildAnthropicMessages(input.messages),
      tools: exportAnthropicTools(input.tools),
      stream: input.stream,
      ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
    };

    const res = await fetchWithTimeout(
      input.fetchImpl,
      url,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': input.apiKey,
          'anthropic-version': ANTHROPIC_VERSION,
        },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: input.signal,
      },
      input.timeoutMs,
      'claude',
      {
        urlGuard: { allowHttpLocalhost: false, allowPrivateNetwork: false },
        maxRedirects: 0,
        extraSecrets: [input.apiKey],
      }
    );

    if (!res.ok) {
      const errText = redactSecrets(
        await res.text().catch(() => ''),
        input.apiKey ? [input.apiKey] : undefined
      );
      throw normalizeHttpError(res.status, errText, 'claude');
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
        `Upstream claude returned invalid JSON response: ${err instanceof Error ? err.message : String(err)}`,
        { providerId: 'claude', retryable: true }
      );
    }
    if (!rawData || typeof rawData !== 'object' || Array.isArray(rawData)) {
      throw new MediaProviderError(
        'UPSTREAM_ERROR',
        'Upstream claude returned unexpected non-object JSON payload',
        { providerId: 'claude', retryable: true }
      );
    }

    const data = rawData as {
      content?: AnthropicContentBlock[];
      stop_reason?: string;
    };
    const blocks = Array.isArray(data.content) ? data.content : [];
    let text = '';
    const toolCalls: RawProviderToolCall[] = [];

    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text' && typeof block.text === 'string') {
        text += block.text;
      } else if (block.type === 'tool_use' && typeof block.name === 'string') {
        toolCalls.push({
          id: block.id || generateId('toolu'),
          name: block.name,
          arguments: block.input && typeof block.input === 'object' ? block.input : {},
        });
      }
    }

    if (text && input.onDelta) {
      input.onDelta(text);
    }

    return {
      text,
      toolCalls,
      providerOpaqueTurn: blocks,
      finishReason:
        data.stop_reason === 'tool_use' || toolCalls.length > 0 ? 'tool_calls' : 'stop',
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
    const toolCalls: RawProviderToolCall[] = [];
    const blocksByIndex = new Map<
      number,
      { type: 'text'; text: string } | { type: 'tool_use'; id: string; name: string; partialJson: string }
    >();
    let currentEvent = '';

    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith('event:')) {
        currentEvent = trimmed.slice(6).trim();
        continue;
      }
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
      const evt = parsed as Record<string, unknown>;

      const evtType = String(evt['type'] ?? currentEvent);
      if (evtType === 'content_block_start') {
        const rawIndex = Number(evt['index'] ?? 0);
        const index = Number.isFinite(rawIndex) ? rawIndex : 0;
        const rawBlock = evt['content_block'];
        const block =
          rawBlock && typeof rawBlock === 'object' && !Array.isArray(rawBlock)
            ? (rawBlock as Record<string, unknown>)
            : undefined;
        if (block?.['type'] === 'tool_use') {
          blocksByIndex.set(index, {
            type: 'tool_use',
            id:
              typeof block['id'] === 'string' && block['id'].length > 0
                ? block['id']
                : generateId('toolu'),
            name: typeof block['name'] === 'string' ? block['name'] : '',
            partialJson: '',
          });
        } else {
          blocksByIndex.set(index, {
            type: 'text',
            text: typeof block?.['text'] === 'string' ? block['text'] : '',
          });
        }
      } else if (evtType === 'content_block_delta') {
        const rawIndex = Number(evt['index'] ?? 0);
        const index = Number.isFinite(rawIndex) ? rawIndex : 0;
        const rawDelta = evt['delta'];
        const delta =
          rawDelta && typeof rawDelta === 'object' && !Array.isArray(rawDelta)
            ? (rawDelta as Record<string, unknown>)
            : undefined;
        const block = blocksByIndex.get(index);
        if (delta?.['type'] === 'text_delta' && typeof delta['text'] === 'string') {
          text += delta['text'];
          onDelta?.(delta['text']);
          if (block && block.type === 'text') {
            block.text += delta['text'];
          }
        } else if (
          delta?.['type'] === 'input_json_delta' &&
          typeof delta['partial_json'] === 'string' &&
          block &&
          block.type === 'tool_use'
        ) {
          block.partialJson += delta['partial_json'];
        }
      }
    }

    const opaqueBlocks: AnthropicContentBlock[] = [];
    for (const [, block] of Array.from(blocksByIndex.entries()).sort((a, b) => a[0] - b[0])) {
      if (block.type === 'text') {
        if (block.text) opaqueBlocks.push({ type: 'text', text: block.text });
      } else {
        toolCalls.push({
          id: block.id,
          name: block.name,
          rawArgumentsJson: block.partialJson || '{}',
        });
        let parsedInput: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(block.partialJson || '{}');
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            parsedInput = parsed as Record<string, unknown>;
          }
        } catch {
          // leave empty in opaque block; rawArgumentsJson handles parse error reporting
        }
        opaqueBlocks.push({
          type: 'tool_use',
          id: block.id,
          name: block.name,
          input: parsedInput,
        });
      }
    }

    return {
      text,
      toolCalls,
      providerOpaqueTurn: opaqueBlocks,
      finishReason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
      modelId,
    };
  }
}
