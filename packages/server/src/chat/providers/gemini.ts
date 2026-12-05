import { exportGeminiTools, generateId } from '@seedance/core';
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

const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  thought_signature?: string;
  functionCall?: {
    id?: string;
    name: string;
    args?: Record<string, unknown>;
  };
  functionResponse?: {
    name: string;
    response: Record<string, unknown>;
  };
  [key: string]: unknown;
}

interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

function buildGeminiContents(messages: readonly ProviderConversationMessage[]): GeminiContent[] {
  const contents: GeminiContent[] = [];

  for (const msg of messages) {
    if (msg.role === 'user') {
      contents.push({
        role: 'user',
        parts: [{ text: msg.text }],
      });
      continue;
    }

    if (msg.role === 'assistant') {
      // CRITICAL: Replay exact unmodified Gemini parts[] verbatim to preserve thoughtSignature / thought_signature
      if (Array.isArray(msg.providerOpaqueTurn) && msg.providerOpaqueTurn.length > 0) {
        contents.push({
          role: 'model',
          parts: msg.providerOpaqueTurn as GeminiPart[],
        });
        continue;
      }

      const parts: GeminiPart[] = [];
      if (msg.text) {
        parts.push({ text: msg.text });
      }
      if (msg.toolCalls) {
        for (const call of msg.toolCalls) {
          const fcPart: GeminiPart = {
            functionCall: {
              name: call.name,
              args: call.arguments ?? {},
            },
          };
          if (msg.thoughtSignature) {
            fcPart.thoughtSignature = msg.thoughtSignature;
          }
          parts.push(fcPart);
        }
      }
      if (parts.length > 0) {
        contents.push({ role: 'model', parts });
      }
      continue;
    }

    if (msg.role === 'tool_results') {
      const parts: GeminiPart[] = msg.results.map((r) => ({
        functionResponse: {
          name: r.name,
          response: r.ok
            ? { ok: true, result: r.result ?? {} }
            : { ok: false, error: r.error ?? { code: 'TOOL_ERROR', message: 'Tool failed' } },
        },
      }));
      contents.push({ role: 'user', parts });
    }
  }

  return contents;
}

function parseGeminiCandidateParts(
  parts: readonly GeminiPart[]
): {
  text: string;
  toolCalls: RawProviderToolCall[];
  thoughtSignature?: string;
} {
  let text = '';
  const toolCalls: RawProviderToolCall[] = [];
  let thoughtSignature: string | undefined;

  for (const part of parts) {
    const sig = part.thoughtSignature ?? part.thought_signature;
    if (typeof sig === 'string' && sig.length > 0 && !thoughtSignature) {
      thoughtSignature = sig;
    }
    if (typeof part.text === 'string' && !part.thought) {
      text += part.text;
    }
    if (part.functionCall && typeof part.functionCall.name === 'string') {
      toolCalls.push({
        id: part.functionCall.id || generateId('gfc'),
        name: part.functionCall.name,
        arguments:
          part.functionCall.args && typeof part.functionCall.args === 'object'
            ? part.functionCall.args
            : {},
      });
    }
  }

  return { text, toolCalls, thoughtSignature };
}

export class GeminiChatAdapter implements LlmProviderAdapter {
  public readonly id = 'gemini' as const;
  public readonly defaultModelId: string;

  constructor(defaultModelId?: string) {
    this.defaultModelId = defaultModelId || process.env['GEMINI_MODEL'] || 'gemini-2.5-flash';
  }

  public async completeTurn(input: ProviderTurnInput): Promise<ProviderTurnOutput> {
    if (!input.apiKey) {
      throw new MediaProviderError('PROVIDER_UNCONFIGURED', 'Missing GEMINI_API_KEY for Gemini chat provider', {
        providerId: 'gemini',
      });
    }

    const rawBase = (input.baseUrl?.trim() || DEFAULT_GEMINI_BASE_URL).replace(/\/+$/, '');
    assertSafeOutboundUrl(rawBase, { allowHttpLocalhost: false, allowPrivateNetwork: false });

    const modelId = input.modelId || this.defaultModelId;
    const action = input.stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
    const url = `${rawBase}/models/${encodeURIComponent(modelId)}:${action}`;

    const geminiTools = exportGeminiTools(input.tools);
    const body = {
      systemInstruction: {
        parts: [{ text: input.systemPrompt }],
      },
      contents: buildGeminiContents(input.messages),
      tools: geminiTools.tools,
      toolConfig: {
        functionCallingConfig: { mode: 'AUTO' },
      },
      ...(input.temperature !== undefined
        ? { generationConfig: { temperature: input.temperature } }
        : {}),
    };

    const res = await fetchWithTimeout(
      input.fetchImpl,
      url,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': input.apiKey,
        },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: input.signal,
      },
      input.timeoutMs,
      'gemini',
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
      throw normalizeHttpError(res.status, errText, 'gemini');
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
        `Upstream gemini returned invalid JSON response: ${err instanceof Error ? err.message : String(err)}`,
        { providerId: 'gemini', retryable: true }
      );
    }
    if (!rawData || typeof rawData !== 'object' || Array.isArray(rawData)) {
      throw new MediaProviderError(
        'UPSTREAM_ERROR',
        'Upstream gemini returned unexpected non-object JSON payload',
        { providerId: 'gemini', retryable: true }
      );
    }

    const data = rawData as {
      candidates?: Array<{
        content?: { parts?: GeminiPart[] };
        finishReason?: string;
      }>;
    };
    const firstCandidate = Array.isArray(data.candidates) ? data.candidates[0] : undefined;
    const candidateParts = firstCandidate?.content?.parts;
    const rawParts = Array.isArray(candidateParts)
      ? candidateParts.filter((p): p is GeminiPart => Boolean(p && typeof p === 'object'))
      : [];
    const parsed = parseGeminiCandidateParts(rawParts);

    if (parsed.text && input.onDelta) {
      input.onDelta(parsed.text);
    }

    return {
      text: parsed.text,
      toolCalls: parsed.toolCalls,
      thoughtSignature: parsed.thoughtSignature,
      providerOpaqueTurn: rawParts,
      finishReason: parsed.toolCalls.length > 0 ? 'tool_calls' : 'stop',
      modelId,
    };
  }

  private async parseSseResponse(
    res: Response,
    modelId: string,
    onDelta?: (chunk: string) => void
  ): Promise<ProviderTurnOutput> {
    const rawText = await res.text();
    const collectedParts: GeminiPart[] = [];
    let fullText = '';
    const toolCalls: RawProviderToolCall[] = [];
    let thoughtSignature: string | undefined;

    for (const line of rawText.split(/\r?\n/)) {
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

      const chunk = parsed as { candidates?: unknown };
      if (!Array.isArray(chunk.candidates)) continue;
      const firstCandidate = chunk.candidates[0];
      if (!firstCandidate || typeof firstCandidate !== 'object' || Array.isArray(firstCandidate)) {
        continue;
      }
      const content = (firstCandidate as { content?: unknown }).content;
      if (!content || typeof content !== 'object' || Array.isArray(content)) continue;
      const rawParts = (content as { parts?: unknown }).parts;
      if (!Array.isArray(rawParts)) continue;

      for (const rawPart of rawParts) {
        if (!rawPart || typeof rawPart !== 'object' || Array.isArray(rawPart)) continue;
        const part = rawPart as GeminiPart;
        collectedParts.push(part);
        const sig = part.thoughtSignature ?? part.thought_signature;
        if (typeof sig === 'string' && sig.length > 0 && !thoughtSignature) {
          thoughtSignature = sig;
        }
        if (typeof part.text === 'string' && !part.thought) {
          fullText += part.text;
          onDelta?.(part.text);
        }
        if (
          part.functionCall &&
          typeof part.functionCall === 'object' &&
          !Array.isArray(part.functionCall) &&
          typeof part.functionCall.name === 'string'
        ) {
          toolCalls.push({
            id:
              typeof part.functionCall.id === 'string' && part.functionCall.id.length > 0
                ? part.functionCall.id
                : generateId('gfc'),
            name: part.functionCall.name,
            arguments:
              part.functionCall.args &&
              typeof part.functionCall.args === 'object' &&
              !Array.isArray(part.functionCall.args)
                ? part.functionCall.args
                : {},
          });
        }
      }
    }

    return {
      text: fullText,
      toolCalls,
      thoughtSignature,
      providerOpaqueTurn: collectedParts,
      finishReason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
      modelId,
    };
  }
}
