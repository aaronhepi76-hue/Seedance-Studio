import type {
  CanonicalToolDefinition,
  CanonicalToolName,
  ChatMessage,
  ChatProposedAction,
  ChatProviderId,
  JsonPatchOp,
  ScreenplayProject,
  ToolCall,
  ToolResult,
} from '@seedance/core';
import type { FetchLike } from '@seedance/media';
import { z } from 'zod';

export const MAX_CHAT_TOOL_TURNS = 8;

export const CHAT_PROVIDER_ALIAS_MAP: Record<string, ChatProviderId> = {
  deterministic: 'deterministic-director',
  'deterministic-director': 'deterministic-director',
  gemini: 'gemini',
  claude: 'claude',
  anthropic: 'claude',
  openai: 'chatgpt',
  chatgpt: 'chatgpt',
  kimi: 'kimi',
  moonshot: 'kimi',
  antigravity: 'antigravity-local',
  'antigravity-local': 'antigravity-local',
  local: 'antigravity-local',
  'openai-compatible': 'openai-compatible',
};

export function normalizeChatProviderId(raw?: string): ChatProviderId | undefined {
  if (!raw || !raw.trim()) return undefined;
  return CHAT_PROVIDER_ALIAS_MAP[raw.trim().toLowerCase()];
}

export const ChatComposerRequestSchema = z.object({
  message: z.string().trim().min(1).max(100_000),
  provider: z.string().optional(),
  modelId: z.string().min(1).max(128).optional(),
  baseUrl: z.string().optional(),
  region: z.enum(['intl', 'cn']).optional(),
  apiKey: z.string().optional(),
  stream: z.boolean().optional(),
  applyPatches: z.boolean().optional(),
  proposeOnly: z.boolean().optional(),
  confirmConsequential: z.boolean().optional(),
  strictProvider: z.boolean().optional(),
  maxTurns: z.number().int().min(1).max(MAX_CHAT_TOOL_TURNS).optional(),
  temperature: z.number().min(0).max(2).optional(),
});
export type ChatComposerRequest = z.infer<typeof ChatComposerRequestSchema>;

export interface ChatComposerResponse {
  messageId: string;
  projectId: string;
  providerId: ChatProviderId;
  modelId: string;
  reply: string;
  toolCalls: ToolCall[];
  toolResults: ToolResult[];
  proposedActions: ChatProposedAction[];
  proposedPatches: JsonPatchOp[];
  applied: boolean;
  undoSnapshotId?: string;
  turnsUsed: number;
  thoughtSignature?: string;
  metadata?: Record<string, unknown>;
}

export type ChatSseEvent =
  | { type: 'delta'; text: string; turn: number }
  | { type: 'tool_call'; turn: number; toolCall: ToolCall }
  | { type: 'tool_result'; turn: number; toolResult: ToolResult }
  | { type: 'proposal'; action: ChatProposedAction }
  | ({ type: 'done' } & ChatComposerResponse)
  | { type: 'error'; code: string; message: string; retryable: boolean };

export interface RawProviderToolCall {
  id: string;
  name: string;
  arguments?: Record<string, unknown>;
  rawArgumentsJson?: string;
}

export interface ProviderTurnOutput {
  text: string;
  toolCalls: RawProviderToolCall[];
  thoughtSignature?: string;
  /** Provider-specific opaque assistant message payload (e.g. Gemini raw parts[], Claude content blocks, Kimi reasoning_content + tool_calls). */
  providerOpaqueTurn?: unknown;
  finishReason: 'stop' | 'tool_calls' | 'length' | 'error';
  modelId: string;
}

export type ProviderConversationMessage =
  | { role: 'user'; text: string }
  | {
      role: 'assistant';
      text: string;
      toolCalls?: RawProviderToolCall[];
      thoughtSignature?: string;
      providerOpaqueTurn?: unknown;
    }
  | {
      role: 'tool_results';
      results: Array<{
        toolCallId: string;
        name: string;
        ok: boolean;
        result?: unknown;
        error?: { code: string; message: string; validationErrors?: string[] };
      }>;
    };

export interface ProviderTurnInput {
  systemPrompt: string;
  messages: ProviderConversationMessage[];
  tools: readonly CanonicalToolDefinition[];
  modelId: string;
  apiKey?: string;
  baseUrl?: string;
  region?: 'intl' | 'cn';
  temperature?: number;
  stream: boolean;
  onDelta?: (chunk: string) => void;
  signal?: AbortSignal;
  fetchImpl: FetchLike;
  timeoutMs: number;
  /** Live project snapshot for deterministic-director planning. */
  project: ScreenplayProject;
  /** Current turn number (1-indexed). */
  turn: number;
}

export interface LlmProviderAdapter {
  readonly id: ChatProviderId;
  readonly defaultModelId: string;
  completeTurn(input: ProviderTurnInput): Promise<ProviderTurnOutput>;
}

export interface ChatToolRuntime {
  getProject(projectId: string): ScreenplayProject | undefined;
  executeCanonicalTool(
    name: CanonicalToolName,
    args: Record<string, unknown>,
    ctx?: { signal?: AbortSignal }
  ): Promise<unknown>;
  listWorkflowIds(): string[];
  saveUndoSnapshot(projectId: string, project: ScreenplayProject, chatMessageId?: string): string;
  appendMessage(projectId: string, msg: ChatMessage): ChatMessage;
  updateMessage(projectId: string, msg: ChatMessage): ChatMessage;
  listMessages(projectId: string): ChatMessage[];
}
