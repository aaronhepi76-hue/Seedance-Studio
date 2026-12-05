import type {
  ChatMessage,
  ChatProposedAction,
  ChatProviderId,
  JsonPatchOp,
  ScreenplayProject,
  ToolCall,
  ToolResult,
} from '@seedance/core';

export interface ChatUndoSnapshotInfo {
  snapshotId: string;
  chatMessageId?: string;
  revision: number;
  createdAt: string;
}

export interface ChatHistoryResponse {
  projectId: string;
  messages: ChatMessage[];
  undoSnapshots: ChatUndoSnapshotInfo[];
}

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

export interface ChatSendRequest {
  message: string;
  provider?: ChatProviderId | string;
  modelId?: string;
  baseUrl?: string;
  region?: 'intl' | 'cn';
  stream?: boolean;
  proposeOnly?: boolean;
  applyPatches?: boolean;
  confirmConsequential?: boolean;
  strictProvider?: boolean;
  maxTurns?: number;
  temperature?: number;
}

export interface ApplyChatActionResponse {
  ok: true;
  action: ChatProposedAction;
  toolResult: ToolResult;
  undoSnapshotId: string;
  projectRevision: number;
}

export interface UndoChatResponse {
  ok: true;
  restoredSnapshotId: string;
  projectRevision: number;
  project: ScreenplayProject;
}

export class ChatStreamError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly retryable: boolean;

  constructor(message: string, code = 'CHAT_ERROR', status?: number, retryable = false) {
    super(message);
    this.name = 'ChatStreamError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

export interface ParsedSseFrame {
  event?: string;
  data: string;
}

/**
 * Stateful SSE parser that safely handles arbitrary UTF-8/chunk splits,
 * LF and CRLF delimiters, comment lines (: ...), and multi-line data blocks.
 */
export function createSseParser(onFrame: (frame: ParsedSseFrame) => void): {
  feed(chunk: string): void;
  flush(): void;
} {
  let buffer = '';
  let currentEvent: string | undefined;
  let dataLines: string[] = [];

  const dispatch = () => {
    if (dataLines.length === 0) {
      currentEvent = undefined;
      return;
    }
    onFrame({ event: currentEvent, data: dataLines.join('\n') });
    currentEvent = undefined;
    dataLines = [];
  };

  const processLine = (rawLine: string) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      dispatch();
      return;
    }
    if (line.startsWith(':')) {
      return;
    }
    const colonIdx = line.indexOf(':');
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }

    if (field === 'event') {
      currentEvent = value;
    } else if (field === 'data') {
      dataLines.push(value);
    }
  };

  return {
    feed(chunk: string) {
      buffer += chunk;
      let nlIdx: number;
      while ((nlIdx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nlIdx);
        buffer = buffer.slice(nlIdx + 1);
        processLine(line);
      }
    },
    flush() {
      if (buffer.length > 0) {
        processLine(buffer);
        buffer = '';
      }
      dispatch();
    },
  };
}

const MUTATING_TOOLS = new Set<string>([
  'parse_screenplay',
  'generate_shot_list',
  'compile_seedance_prompt',
  'validate_seedance_shot',
  'run_workflow',
  'register_workflow',
  'generate_media',
  'edit_timeline',
  'render_timeline',
  'export_daw_project',
  'sync_daw_connector',
  'update_mix_bus',
]);

export function didChatResponseMutateProject(res: ChatComposerResponse): boolean {
  if (res.applied) {
    return true;
  }
  return res.toolResults.some((result) => {
    if (!result.ok || !MUTATING_TOOLS.has(result.name)) {
      return false;
    }
    if (
      result.result &&
      typeof result.result === 'object' &&
      'proposed' in (result.result as Record<string, unknown>)
    ) {
      return false;
    }
    return true;
  });
}

export function buildChatModeFlags(mode: 'propose' | 'auto-apply'): {
  proposeOnly: boolean;
  applyPatches: boolean;
  confirmConsequential: boolean;
} {
  if (mode === 'propose') {
    return {
      proposeOnly: true,
      applyPatches: false,
      confirmConsequential: true,
    };
  }
  return {
    proposeOnly: false,
    applyPatches: true,
    confirmConsequential: false,
  };
}

export interface StreamDirectorChatOptions {
  apiKey?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  onEvent?: (evt: ChatSseEvent) => void;
  onProjectMutated?: () => void;
}

export async function streamDirectorChat(
  projectId: string,
  req: ChatSendRequest,
  options: StreamDirectorChatOptions = {}
): Promise<{ response?: ChatComposerResponse; aborted: boolean }> {
  const fetchFn = options.fetchImpl ?? fetch;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream, application/json',
  };
  if (options.apiKey && options.apiKey.trim().length > 0) {
    headers['X-LLM-API-Key'] = options.apiKey.trim();
  }

  let res: Response;
  try {
    res = await fetchFn(`/api/projects/${encodeURIComponent(projectId)}/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        ...req,
        stream: req.stream ?? true,
      }),
      signal: options.signal,
    });
  } catch (err) {
    if (options.signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
      return { aborted: true };
    }
    const msg = err instanceof Error ? err.message : 'Network error sending chat message';
    options.onEvent?.({ type: 'error', code: 'NETWORK_ERROR', message: msg, retryable: true });
    throw new ChatStreamError(msg, 'NETWORK_ERROR', undefined, true);
  }

  if (!res.ok) {
    let code = 'HTTP_ERROR';
    let message = `Chat request failed (${res.status} ${res.statusText})`;
    try {
      const payload = (await res.json()) as {
        error?: { code?: string; message?: string };
      };
      if (payload?.error?.code) code = payload.error.code;
      if (payload?.error?.message) message = payload.error.message;
    } catch {
      // ignore non-JSON body
    }
    const retryable = res.status >= 500 || res.status === 429;
    options.onEvent?.({ type: 'error', code, message, retryable });
    throw new ChatStreamError(message, code, res.status, retryable);
  }

  const contentType = res.headers.get('content-type') ?? '';
  if (contentType.includes('application/json') || !res.body) {
    const data = (await res.json()) as ChatComposerResponse;
    options.onEvent?.({ type: 'done', ...data });
    if (didChatResponseMutateProject(data)) {
      options.onProjectMutated?.();
    }
    return { response: data, aborted: false };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let doneResponse: ChatComposerResponse | undefined;
  let streamErr: ChatStreamError | undefined;

  const parser = createSseParser((frame) => {
    if (!frame.data.trim()) return;
    try {
      const parsed = JSON.parse(frame.data) as Record<string, unknown>;
      const eventType =
        typeof parsed['type'] === 'string' ? parsed['type'] : frame.event ?? 'delta';
      const evt = { ...parsed, type: eventType } as ChatSseEvent;
      options.onEvent?.(evt);
      if (evt.type === 'done') {
        const { type: _omit, ...rest } = evt;
        doneResponse = rest;
      } else if (evt.type === 'error') {
        streamErr = new ChatStreamError(evt.message, evt.code, undefined, evt.retryable);
      }
    } catch {
      // Ignore malformed non-JSON frame
    }
  });

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        parser.feed(decoder.decode(value, { stream: true }));
      }
    }
    const trailing = decoder.decode();
    if (trailing) {
      parser.feed(trailing);
    }
    parser.flush();
  } catch (err) {
    if (options.signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
      try {
        await reader.cancel();
      } catch {
        // ignore cancel error
      }
      return { aborted: true };
    }
    throw err;
  }

  if (streamErr) {
    throw streamErr;
  }

  if (doneResponse && didChatResponseMutateProject(doneResponse)) {
    options.onProjectMutated?.();
  }

  return { response: doneResponse, aborted: false };
}

export async function fetchChatHistory(
  projectId: string,
  fetchImpl: typeof fetch = fetch
): Promise<ChatHistoryResponse> {
  const res = await fetchImpl(`/api/projects/${encodeURIComponent(projectId)}/chat`);
  if (!res.ok) {
    throw new ChatStreamError(`Failed to load chat history (${res.status})`, 'HTTP_ERROR', res.status);
  }
  const data = (await res.json()) as Partial<ChatHistoryResponse> | ChatMessage[];
  if (Array.isArray(data)) {
    return { projectId, messages: data, undoSnapshots: [] };
  }
  return {
    projectId: data.projectId ?? projectId,
    messages: data.messages ?? [],
    undoSnapshots: data.undoSnapshots ?? [],
  };
}

export async function applyProposedAction(
  projectId: string,
  actionId: string,
  fetchImpl: typeof fetch = fetch
): Promise<ApplyChatActionResponse> {
  const res = await fetchImpl(
    `/api/projects/${encodeURIComponent(projectId)}/chat/actions/${encodeURIComponent(actionId)}/apply`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }
  );
  if (!res.ok) {
    let msg = `Failed to apply action (${res.status})`;
    try {
      const body = (await res.json()) as { error?: { message?: string } };
      if (body?.error?.message) msg = body.error.message;
    } catch {
      // ignore
    }
    throw new ChatStreamError(msg, 'APPLY_FAILED', res.status);
  }
  return (await res.json()) as ApplyChatActionResponse;
}

export async function undoChatMutation(
  projectId: string,
  snapshotId?: string,
  fetchImpl: typeof fetch = fetch
): Promise<UndoChatResponse> {
  const res = await fetchImpl(`/api/projects/${encodeURIComponent(projectId)}/chat/undo`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(snapshotId ? { snapshotId } : {}),
  });
  if (!res.ok) {
    let msg = `Failed to undo chat mutation (${res.status})`;
    try {
      const body = (await res.json()) as { error?: { message?: string } };
      if (body?.error?.message) msg = body.error.message;
    } catch {
      // ignore
    }
    throw new ChatStreamError(msg, 'UNDO_FAILED', res.status);
  }
  return (await res.json()) as UndoChatResponse;
}
