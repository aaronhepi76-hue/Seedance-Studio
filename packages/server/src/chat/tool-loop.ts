import {
  CANONICAL_TOOLS,
  CANONICAL_TOOL_NAMES,
  ChatMessageSchema,
  deepClone,
  generateId,
  getCanonicalTool,
  type CanonicalToolName,
  type ChatMessage,
  type ChatProposedAction,
  type JsonPatchOp,
  type ToolCall,
  type ToolResult,
} from '@seedance/core';
import { MediaProviderError, type FetchLike } from '@seedance/media';
import { StudioError, redactSecrets, redactSecretsDeep } from '../errors.js';
import { buildProposedAction } from './patch-utils.js';
import { buildDirectorSystemPrompt } from './system-prompt.js';
import {
  MAX_CHAT_TOOL_TURNS,
  type ChatComposerResponse,
  type ChatSseEvent,
  type ChatToolRuntime,
  type LlmProviderAdapter,
  type ProviderConversationMessage,
} from './types.js';

const CHAT_EXPOSED_TOOLS = CANONICAL_TOOLS.filter((t) => t.name !== 'compose_chat_action');
const VALID_TOOL_SET = new Set<string>(CANONICAL_TOOL_NAMES);

/** Non-consequential tools that still mutate project state (intercepted when proposeOnly=true). */
const PROJECT_MUTATING_TOOLS = new Set<CanonicalToolName>([
  'parse_screenplay',
  'generate_shot_list',
  'compile_seedance_prompt',
]);

function toolSchemaHasProjectId(toolName: CanonicalToolName): boolean {
  const spec = getCanonicalTool(toolName);
  const props = spec.inputJsonSchema['properties'];
  return Boolean(props && typeof props === 'object' && 'projectId' in props);
}

export interface RunChatToolLoopParams {
  projectId: string;
  userMessage: string;
  adapter: LlmProviderAdapter;
  modelId: string;
  apiKey?: string;
  baseUrl?: string;
  region?: 'intl' | 'cn';
  temperature?: number;
  stream: boolean;
  proposeOnly: boolean;
  confirmConsequential: boolean;
  maxTurns?: number;
  signal?: AbortSignal;
  fetchImpl: FetchLike;
  timeoutMs?: number;
  runtime: ChatToolRuntime;
  onEvent?: (event: ChatSseEvent) => void;
  extraSecrets?: readonly string[];
  metadata?: Record<string, unknown>;
}

export async function runChatToolLoop(
  params: RunChatToolLoopParams
): Promise<ChatComposerResponse> {
  const initialProject = params.runtime.getProject(params.projectId);
  if (!initialProject) {
    throw new Error(`Project not found: ${params.projectId}`);
  }

  const maxTurns = Math.max(1, Math.min(params.maxTurns ?? MAX_CHAT_TOOL_TURNS, MAX_CHAT_TOOL_TURNS));
  const secretsToRedact = [
    ...(params.extraSecrets ?? []),
    ...(params.apiKey ? [params.apiKey] : []),
  ];

  // Build initial conversation history from last 20 persisted messages
  const priorMessages = params.runtime.listMessages(params.projectId).slice(-20);
  const conversation: ProviderConversationMessage[] = [];
  for (const msg of priorMessages) {
    if (msg.role === 'user') {
      conversation.push({ role: 'user', text: msg.content });
    } else if (msg.role === 'assistant') {
      conversation.push({
        role: 'assistant',
        text: msg.content,
        thoughtSignature: msg.thoughtSignature,
      });
    }
  }
  conversation.push({ role: 'user', text: params.userMessage });

  // Persist user message immediately (with secrets scrubbed)
  const userChatMsg: ChatMessage = ChatMessageSchema.parse({
    id: generateId('msg'),
    projectId: params.projectId,
    role: 'user',
    content: redactSecrets(params.userMessage, secretsToRedact),
    createdAt: new Date().toISOString(),
  });
  params.runtime.appendMessage(params.projectId, userChatMsg);

  const assistantMsgId = generateId('msg');
  const allToolCalls: ToolCall[] = [];
  const allToolResults: ToolResult[] = [];
  const allProposedActions: ChatProposedAction[] = [];
  let undoSnapshotId: string | undefined;
  let capturedThoughtSignature: string | undefined;
  let finalReply = '';
  let turnsUsed = 0;
  let appliedAnyMutation = false;
  let turnLimitReached = false;

  const systemPrompt = buildDirectorSystemPrompt(
    initialProject,
    params.runtime.listWorkflowIds()
  );

  for (let turn = 1; turn <= maxTurns; turn++) {
    if (params.signal?.aborted) {
      break;
    }
    turnsUsed = turn;
    const liveProject = params.runtime.getProject(params.projectId) ?? initialProject;

    let output;
    try {
      output = await params.adapter.completeTurn({
        systemPrompt,
        messages: conversation,
        tools: CHAT_EXPOSED_TOOLS,
        modelId: params.modelId,
        apiKey: params.apiKey,
        baseUrl: params.baseUrl,
        region: params.region,
        temperature: params.temperature,
        stream: params.stream,
        onDelta: (chunk) => {
          if (!chunk) return;
          params.onEvent?.({
            type: 'delta',
            text: redactSecrets(chunk, secretsToRedact),
            turn,
          });
        },
        signal: params.signal,
        fetchImpl: params.fetchImpl,
        timeoutMs: params.timeoutMs ?? 30_000,
        project: liveProject,
        turn,
      });
    } catch (err) {
      if (err instanceof MediaProviderError) {
        throw new MediaProviderError(
          err.code,
          redactSecrets(err.message, secretsToRedact),
          {
            providerId: err.providerId,
            httpStatus: err.httpStatus,
            retryable: err.retryable,
            details:
              err.details !== undefined
                ? redactSecretsDeep(err.details, secretsToRedact)
                : undefined,
          }
        );
      }
      if (err instanceof StudioError) {
        throw new StudioError(
          err.statusCode,
          err.code,
          redactSecrets(err.message, secretsToRedact),
          err.details !== undefined
            ? redactSecretsDeep(err.details, secretsToRedact)
            : undefined
        );
      }
      if (err instanceof Error) {
        const scrubbed = new Error(redactSecrets(err.message, secretsToRedact));
        scrubbed.name = err.name;
        throw scrubbed;
      }
      throw new Error(redactSecrets(String(err), secretsToRedact));
    }

    if (output.thoughtSignature && !capturedThoughtSignature) {
      capturedThoughtSignature = output.thoughtSignature;
    }

    if (!output.toolCalls || output.toolCalls.length === 0) {
      finalReply = output.text;
      break;
    }

    // Record assistant turn (preserving providerOpaqueTurn & thoughtSignature verbatim for next turn!)
    conversation.push({
      role: 'assistant',
      text: output.text,
      toolCalls: output.toolCalls,
      thoughtSignature: output.thoughtSignature,
      providerOpaqueTurn: output.providerOpaqueTurn,
    });

    const turnResultsForProvider: Extract<
      ProviderConversationMessage,
      { role: 'tool_results' }
    >['results'] = [];

    for (const rawCall of output.toolCalls) {
      // Step A: Separate JSON.parse stage for OpenAI/Kimi/Compat string arguments
      let parsedArgs: Record<string, unknown>;
      if (rawCall.rawArgumentsJson !== undefined) {
        let jsonVal: unknown;
        try {
          jsonVal = JSON.parse(rawCall.rawArgumentsJson.trim() || '{}');
        } catch (err) {
          const errMsg = `Malformed JSON in tool arguments: ${err instanceof Error ? err.message : String(err)}. Return valid JSON matching the tool schema.`;
          const failRes: ToolResult = {
            toolCallId: rawCall.id,
            name: (VALID_TOOL_SET.has(rawCall.name)
              ? rawCall.name
              : 'get_project_state') as CanonicalToolName,
            ok: false,
            error: { code: 'INVALID_TOOL_ARGUMENTS_JSON', message: errMsg },
          };
          allToolResults.push(failRes);
          turnResultsForProvider.push({
            toolCallId: rawCall.id,
            name: rawCall.name,
            ok: false,
            error: { code: 'INVALID_TOOL_ARGUMENTS_JSON', message: errMsg },
          });
          params.onEvent?.({ type: 'tool_result', turn, toolResult: failRes });
          continue;
        }
        if (typeof jsonVal !== 'object' || jsonVal === null || Array.isArray(jsonVal)) {
          const errMsg = 'Tool arguments must be a JSON object.';
          const failRes: ToolResult = {
            toolCallId: rawCall.id,
            name: (VALID_TOOL_SET.has(rawCall.name)
              ? rawCall.name
              : 'get_project_state') as CanonicalToolName,
            ok: false,
            error: { code: 'INVALID_TOOL_ARGUMENTS_TYPE', message: errMsg },
          };
          allToolResults.push(failRes);
          turnResultsForProvider.push({
            toolCallId: rawCall.id,
            name: rawCall.name,
            ok: false,
            error: { code: 'INVALID_TOOL_ARGUMENTS_TYPE', message: errMsg },
          });
          params.onEvent?.({ type: 'tool_result', turn, toolResult: failRes });
          continue;
        }
        parsedArgs = jsonVal as Record<string, unknown>;
      } else {
        parsedArgs = rawCall.arguments ? { ...rawCall.arguments } : {};
      }

      // Step B: Recursion guard & tool lookup
      if (rawCall.name === 'compose_chat_action') {
        const errMsg = 'compose_chat_action cannot be invoked recursively inside the chat loop.';
        const failRes: ToolResult = {
          toolCallId: rawCall.id,
          name: 'compose_chat_action',
          ok: false,
          error: { code: 'RECURSIVE_TOOL_BLOCKED', message: errMsg },
        };
        allToolResults.push(failRes);
        turnResultsForProvider.push({
          toolCallId: rawCall.id,
          name: rawCall.name,
          ok: false,
          error: { code: 'RECURSIVE_TOOL_BLOCKED', message: errMsg },
        });
        params.onEvent?.({ type: 'tool_result', turn, toolResult: failRes });
        continue;
      }

      if (!VALID_TOOL_SET.has(rawCall.name)) {
        const errMsg = `Unknown tool "${rawCall.name}". Valid tools: ${CHAT_EXPOSED_TOOLS.map((t) => t.name).join(', ')}`;
        const failRes: ToolResult = {
          toolCallId: rawCall.id,
          name: 'get_project_state',
          ok: false,
          error: { code: 'UNKNOWN_TOOL', message: errMsg },
        };
        allToolResults.push(failRes);
        turnResultsForProvider.push({
          toolCallId: rawCall.id,
          name: rawCall.name,
          ok: false,
          error: { code: 'UNKNOWN_TOOL', message: errMsg },
        });
        params.onEvent?.({ type: 'tool_result', turn, toolResult: failRes });
        continue;
      }

      const toolName = rawCall.name as CanonicalToolName;
      const toolSpec = getCanonicalTool(toolName);

      // Step C: Always pin projectId for project-scoped tools so prompt injection cannot target another project
      if (toolSchemaHasProjectId(toolName)) {
        parsedArgs['projectId'] = params.projectId;
      }

      // Step D: Zod schema validation
      const validated = toolSpec.inputSchema.safeParse(parsedArgs);
      if (!validated.success) {
        const validationErrors = validated.error.issues.map(
          (i) => `${i.path.join('.') || '(root)'}: ${i.message}`
        );
        const errMsg = `Tool arguments failed schema validation. Fix the listed fields and retry: ${validationErrors.join('; ')}`;
        const failRes: ToolResult = {
          toolCallId: rawCall.id,
          name: toolName,
          ok: false,
          error: { code: 'TOOL_VALIDATION_ERROR', message: errMsg },
        };
        allToolResults.push(failRes);
        turnResultsForProvider.push({
          toolCallId: rawCall.id,
          name: toolName,
          ok: false,
          error: {
            code: 'TOOL_VALIDATION_ERROR',
            message: errMsg,
            validationErrors,
          },
        });
        params.onEvent?.({ type: 'tool_result', turn, toolResult: failRes });
        continue;
      }

      const normalizedArgs = validated.data as Record<string, unknown>;
      const toolCall: ToolCall = {
        id: rawCall.id,
        name: toolName,
        arguments: normalizedArgs,
      };
      allToolCalls.push(toolCall);
      params.onEvent?.({ type: 'tool_call', turn, toolCall });

      // Step E: Propose-Diff / Dry-Run Interception
      const isMutating = toolSpec.consequential || PROJECT_MUTATING_TOOLS.has(toolName);
      const shouldPropose =
        (params.proposeOnly && isMutating) ||
        (params.confirmConsequential && toolSpec.consequential);

      if (shouldPropose) {
        const currentProj = params.runtime.getProject(params.projectId) ?? liveProject;
        const proposedAction = buildProposedAction(currentProj, toolCall);
        allProposedActions.push(proposedAction);
        params.onEvent?.({ type: 'proposal', action: proposedAction });

        const syntheticPayload = {
          proposed: true,
          actionId: proposedAction.actionId,
          message: 'Action proposed for user confirmation (not yet applied).',
        };
        const proposedRes: ToolResult = {
          toolCallId: rawCall.id,
          name: toolName,
          ok: true,
          result: syntheticPayload,
        };
        allToolResults.push(proposedRes);
        turnResultsForProvider.push({
          toolCallId: rawCall.id,
          name: toolName,
          ok: true,
          result: syntheticPayload,
        });
        params.onEvent?.({ type: 'tool_result', turn, toolResult: proposedRes });
        continue;
      }

      // Step F: Capture SQLite Undo Snapshot before first mutating tool executes
      if (isMutating && !undoSnapshotId) {
        const snapProj = params.runtime.getProject(params.projectId);
        if (snapProj) {
          undoSnapshotId = params.runtime.saveUndoSnapshot(
            params.projectId,
            deepClone(snapProj),
            assistantMsgId
          );
        }
      }

      // Execute canonical tool via shared runtime
      try {
        const result = await params.runtime.executeCanonicalTool(toolName, normalizedArgs, {
          signal: params.signal,
        });
        if (isMutating) {
          appliedAnyMutation = true;
        }
        const okRes: ToolResult = {
          toolCallId: rawCall.id,
          name: toolName,
          ok: true,
          result,
        };
        allToolResults.push(okRes);
        turnResultsForProvider.push({
          toolCallId: rawCall.id,
          name: toolName,
          ok: true,
          result,
        });
        params.onEvent?.({ type: 'tool_result', turn, toolResult: okRes });
      } catch (err) {
        const errCode =
          err && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
            ? err.code
            : 'TOOL_EXECUTION_ERROR';
        const errMessage = redactSecrets(
          err instanceof Error ? err.message : String(err),
          secretsToRedact
        );
        const failRes: ToolResult = {
          toolCallId: rawCall.id,
          name: toolName,
          ok: false,
          error: { code: errCode, message: errMessage },
        };
        allToolResults.push(failRes);
        turnResultsForProvider.push({
          toolCallId: rawCall.id,
          name: toolName,
          ok: false,
          error: { code: errCode, message: errMessage },
        });
        params.onEvent?.({ type: 'tool_result', turn, toolResult: failRes });
      }
    }

    conversation.push({
      role: 'tool_results',
      results: turnResultsForProvider,
    });

    if (turn === maxTurns) {
      turnLimitReached = true;
      finalReply =
        output.text ||
        `Reached maximum tool turn limit (${maxTurns}) after executing ${allToolCalls.length} tool call(s).`;
    }
  }

  const scrubbedReply = redactSecrets(finalReply || 'Done.', secretsToRedact);
  const proposedPatches: JsonPatchOp[] = allProposedActions.flatMap((a) => a.patches ?? []);

  const assistantMetadata: Record<string, unknown> = {
    ...(params.metadata ?? {}),
    turnsUsed,
    ...(undoSnapshotId ? { undoSnapshotId } : {}),
    ...(turnLimitReached ? { turnLimitReached: true } : {}),
  };

  const assistantChatMsg: ChatMessage = ChatMessageSchema.parse({
    id: assistantMsgId,
    projectId: params.projectId,
    role: 'assistant',
    content: scrubbedReply,
    providerId: params.adapter.id,
    modelId: params.modelId,
    createdAt: new Date().toISOString(),
    ...(allToolCalls.length > 0 ? { toolCalls: allToolCalls } : {}),
    ...(allToolResults.length > 0 ? { toolResults: allToolResults } : {}),
    ...(allProposedActions.length > 0 ? { proposedActions: allProposedActions } : {}),
    ...(capturedThoughtSignature ? { thoughtSignature: capturedThoughtSignature } : {}),
    metadata: assistantMetadata,
  });

  params.runtime.appendMessage(params.projectId, assistantChatMsg);

  const response: ChatComposerResponse = {
    messageId: assistantMsgId,
    projectId: params.projectId,
    providerId: params.adapter.id,
    modelId: params.modelId,
    reply: scrubbedReply,
    toolCalls: allToolCalls,
    toolResults: allToolResults,
    proposedActions: allProposedActions,
    proposedPatches,
    applied: appliedAnyMutation,
    ...(undoSnapshotId ? { undoSnapshotId } : {}),
    turnsUsed,
    ...(capturedThoughtSignature ? { thoughtSignature: capturedThoughtSignature } : {}),
    metadata: assistantMetadata,
  };

  params.onEvent?.({ type: 'done', ...response });
  return response;
}
