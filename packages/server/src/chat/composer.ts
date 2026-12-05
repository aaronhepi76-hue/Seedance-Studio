import {
  deepClone,
  type ChatMessage,
  type ChatProposedAction,
  type ChatProviderId,
  type ScreenplayProject,
  type ToolResult,
} from '@seedance/core';
import {
  MediaProviderError,
  assertSafeOutboundUrl,
  type FetchLike,
} from '@seedance/media';
import { badRequest, notFound } from '../errors.js';
import type { StudioStore } from '../store/studio-store.js';
import {
  ClaudeChatAdapter,
  DeterministicDirectorAdapter,
  GeminiChatAdapter,
  createAntigravityLocalAdapter,
  createChatGptAdapter,
  createKimiAdapter,
} from './providers/index.js';
import { runChatToolLoop } from './tool-loop.js';
import {
  ChatComposerRequestSchema,
  normalizeChatProviderId,
  type ChatComposerRequest,
  type ChatComposerResponse,
  type ChatSseEvent,
  type ChatToolRuntime,
  type LlmProviderAdapter,
} from './types.js';

export interface DirectorChatComposerOptions {
  store: StudioStore;
  runtime: ChatToolRuntime;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  /** Optional custom adapter overrides (e.g., for testing). */
  adapters?: Partial<Record<ChatProviderId, LlmProviderAdapter>>;
}

export class DirectorChatComposer {
  private readonly store: StudioStore;
  private readonly runtime: ChatToolRuntime;
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly adapters: Record<ChatProviderId, LlmProviderAdapter>;

  constructor(options: DirectorChatComposerOptions) {
    this.store = options.store;
    this.runtime = options.runtime;
    this.env = options.env ?? process.env;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;

    this.adapters = {
      'deterministic-director':
        options.adapters?.['deterministic-director'] ?? new DeterministicDirectorAdapter(),
      gemini: options.adapters?.gemini ?? new GeminiChatAdapter(),
      claude: options.adapters?.claude ?? new ClaudeChatAdapter(),
      chatgpt: options.adapters?.chatgpt ?? createChatGptAdapter(),
      kimi: options.adapters?.kimi ?? createKimiAdapter(),
      'antigravity-local':
        options.adapters?.['antigravity-local'] ??
        createAntigravityLocalAdapter('antigravity-local'),
      'openai-compatible':
        options.adapters?.['openai-compatible'] ??
        createAntigravityLocalAdapter('openai-compatible'),
    };
  }

  private resolveEnvApiKey(providerId: ChatProviderId): string | undefined {
    switch (providerId) {
      case 'gemini':
        return this.env['GEMINI_API_KEY'] || this.env['GOOGLE_API_KEY'];
      case 'claude':
        return this.env['ANTHROPIC_API_KEY'];
      case 'chatgpt':
        return this.env['OPENAI_API_KEY'];
      case 'kimi':
        return this.env['KIMI_API_KEY'] || this.env['MOONSHOT_API_KEY'];
      case 'antigravity-local':
      case 'openai-compatible':
        return this.env['ANTIGRAVITY_LLM_API_KEY'] || this.env['OPENAI_COMPAT_API_KEY'];
      case 'deterministic-director':
        return undefined;
    }
  }

  private parseUrlOrigin(rawUrl: string | undefined): string | undefined {
    if (!rawUrl || !rawUrl.trim()) return undefined;
    try {
      return new URL(rawUrl.trim()).origin.toLowerCase();
    } catch {
      return undefined;
    }
  }

  private getTrustedOriginsForProvider(providerId: ChatProviderId): Set<string> {
    const origins = new Set<string>();
    const add = (url: string | undefined) => {
      const origin = this.parseUrlOrigin(url);
      if (origin) origins.add(origin);
    };
    switch (providerId) {
      case 'chatgpt':
        add('https://api.openai.com');
        add(this.env['OPENAI_BASE_URL']);
        break;
      case 'claude':
        add('https://api.anthropic.com');
        add(this.env['ANTHROPIC_BASE_URL']);
        break;
      case 'gemini':
        add('https://generativelanguage.googleapis.com');
        add(this.env['GEMINI_BASE_URL']);
        break;
      case 'kimi':
        add('https://api.moonshot.ai');
        add('https://api.moonshot.cn');
        add(this.env['KIMI_BASE_URL']);
        break;
      case 'antigravity-local':
      case 'openai-compatible':
        add(this.env['ANTIGRAVITY_LLM_BASE_URL']);
        add(this.env['OPENAI_COMPAT_BASE_URL']);
        if (origins.size === 0) {
          add('http://127.0.0.1:11434');
        }
        break;
      case 'deterministic-director':
        break;
    }
    return origins;
  }

  private autoSelectProvider(): ChatProviderId {
    if (this.resolveEnvApiKey('gemini')) return 'gemini';
    if (this.resolveEnvApiKey('claude')) return 'claude';
    if (this.resolveEnvApiKey('chatgpt')) return 'chatgpt';
    if (this.resolveEnvApiKey('kimi')) return 'kimi';
    if (this.env['ANTIGRAVITY_LLM_BASE_URL']) return 'antigravity-local';
    return 'deterministic-director';
  }

  public async compose(
    projectId: string,
    rawRequest: ChatComposerRequest,
    options?: {
      headerApiKey?: string;
      stream?: boolean;
      signal?: AbortSignal;
      onEvent?: (event: ChatSseEvent) => void;
    }
  ): Promise<ChatComposerResponse> {
    const req = ChatComposerRequestSchema.parse(rawRequest);
    const project = this.runtime.getProject(projectId);
    if (!project) {
      throw notFound(`Project not found: ${projectId}`);
    }

    let requestedProvider: ChatProviderId;
    if (req.provider !== undefined) {
      const normalized = normalizeChatProviderId(req.provider);
      if (!normalized) {
        throw badRequest(
          `Unknown chat provider "${req.provider}". Supported: deterministic-director, gemini, claude, chatgpt, kimi, antigravity-local, openai-compatible`
        );
      }
      requestedProvider = normalized;
    } else {
      requestedProvider = this.autoSelectProvider();
    }

    let activeProvider = requestedProvider;
    const explicitApiKey = req.apiKey?.trim() || options?.headerApiKey?.trim() || undefined;
    const envApiKey = this.resolveEnvApiKey(activeProvider)?.trim() || undefined;
    const requestedBaseUrl = req.baseUrl?.trim() || undefined;
    const metadata: Record<string, unknown> = {};

    const needsApiKey =
      activeProvider === 'gemini' ||
      activeProvider === 'claude' ||
      activeProvider === 'chatgpt' ||
      activeProvider === 'kimi';

    let effectiveApiKey: string | undefined = explicitApiKey || envApiKey;

    if (requestedBaseUrl && activeProvider !== 'deterministic-director') {
      const allowHttpLocalhost =
        activeProvider === 'antigravity-local' || activeProvider === 'openai-compatible';
      const parsedBaseUrl = assertSafeOutboundUrl(requestedBaseUrl, {
        allowHttpLocalhost,
        allowPrivateNetwork: false,
      });
      const trustedOrigins = this.getTrustedOriginsForProvider(activeProvider);
      const isTrustedOrigin = trustedOrigins.has(parsedBaseUrl.origin.toLowerCase());

      if (!isTrustedOrigin) {
        // NEVER transmit ambient server env credentials to a caller-supplied cross-origin baseUrl
        effectiveApiKey = explicitApiKey;
        if (!explicitApiKey && (needsApiKey || Boolean(envApiKey))) {
          throw badRequest(
            `Custom baseUrl origin "${parsedBaseUrl.origin}" for chat provider "${activeProvider}" requires an explicit caller API key (X-LLM-API-Key or apiKey); ambient server credentials are never forwarded to untrusted origins.`,
            'VALIDATION_ERROR'
          );
        }
      }
    }

    if (needsApiKey && !effectiveApiKey) {
      if (req.strictProvider) {
        throw new MediaProviderError(
          'PROVIDER_UNCONFIGURED',
          `Missing API key for chat provider "${activeProvider}"`,
          { providerId: activeProvider }
        );
      }
      metadata['fallbackFrom'] = activeProvider;
      metadata['fallbackReason'] = `Missing API key for ${activeProvider}; fell back to deterministic-director.`;
      activeProvider = 'deterministic-director';
    }

    const adapter = this.adapters[activeProvider];
    const modelId = req.modelId || adapter.defaultModelId;
    const proposeOnly = req.proposeOnly ?? (req.applyPatches === false);
    const confirmConsequential = req.confirmConsequential ?? false;
    const stream = options?.stream ?? req.stream ?? false;

    const envSecrets = [
      this.env['GEMINI_API_KEY'],
      this.env['GOOGLE_API_KEY'],
      this.env['ANTHROPIC_API_KEY'],
      this.env['OPENAI_API_KEY'],
      this.env['KIMI_API_KEY'],
      this.env['MOONSHOT_API_KEY'],
      this.env['ANTIGRAVITY_LLM_API_KEY'],
      this.env['OPENAI_COMPAT_API_KEY'],
      explicitApiKey,
    ].filter((s): s is string => typeof s === 'string' && s.length >= 6);

    return runChatToolLoop({
      projectId,
      userMessage: req.message,
      adapter,
      modelId,
      apiKey: effectiveApiKey,
      baseUrl: req.baseUrl,
      region: req.region,
      temperature: req.temperature,
      stream,
      proposeOnly,
      confirmConsequential,
      maxTurns: req.maxTurns,
      signal: options?.signal,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
      runtime: this.runtime,
      onEvent: options?.onEvent,
      extraSecrets: envSecrets,
      metadata,
    });
  }

  public getHistory(projectId: string): {
    projectId: string;
    messages: ChatMessage[];
    undoSnapshots: Array<{
      snapshotId: string;
      chatMessageId?: string;
      revision: number;
      createdAt: string;
    }>;
  } {
    const project = this.store.getProject(projectId);
    if (!project) {
      throw notFound(`Project not found: ${projectId}`);
    }
    return {
      projectId,
      messages: this.store.listChatMessages(projectId),
      undoSnapshots: this.store.listProjectSnapshots(projectId),
    };
  }

  public async applyProposedAction(
    projectId: string,
    actionId: string
  ): Promise<{
    ok: true;
    action: ChatProposedAction;
    toolResult: ToolResult;
    undoSnapshotId: string;
    projectRevision: number;
  }> {
    const project = this.store.getProject(projectId);
    if (!project) {
      throw notFound(`Project not found: ${projectId}`);
    }

    const messages = this.store.listChatMessages(projectId);
    let targetMsg: ChatMessage | undefined;
    let targetActionIdx = -1;

    for (const msg of messages) {
      const idx = msg.proposedActions?.findIndex((a) => a.actionId === actionId) ?? -1;
      if (idx !== -1) {
        targetMsg = msg;
        targetActionIdx = idx;
        break;
      }
    }

    if (!targetMsg || targetActionIdx === -1 || !targetMsg.proposedActions) {
      throw notFound(`Proposed action not found: ${actionId}`);
    }

    const action = deepClone(targetMsg.proposedActions[targetActionIdx]!);
    if (action.status !== 'proposed') {
      throw badRequest(`Action "${actionId}" cannot be applied because its status is "${action.status}"`);
    }
    if (!action.toolCall) {
      throw badRequest(`Action "${actionId}" has no executable toolCall`);
    }

    // Save undo snapshot prior to applying
    const undoSnapshotId = this.runtime.saveUndoSnapshot(
      projectId,
      deepClone(project),
      targetMsg.id
    );

    const execResult = await this.runtime.executeCanonicalTool(
      action.toolCall.name as Parameters<ChatToolRuntime['executeCanonicalTool']>[0],
      action.toolCall.arguments
    );

    action.status = 'applied';
    const updatedMsg = deepClone(targetMsg);
    updatedMsg.proposedActions![targetActionIdx] = action;
    this.store.updateChatMessage(projectId, updatedMsg);

    const updatedProject = this.store.getProject(projectId);
    const toolResult: ToolResult = {
      toolCallId: action.toolCall.id,
      name: action.toolCall.name,
      ok: true,
      result: execResult,
    };

    return {
      ok: true,
      action,
      toolResult,
      undoSnapshotId,
      projectRevision: updatedProject?.revision ?? project.revision,
    };
  }

  public undoToSnapshot(
    projectId: string,
    snapshotId?: string
  ): {
    ok: true;
    restoredSnapshotId: string;
    projectRevision: number;
    project: ScreenplayProject;
  } {
    const current = this.store.getProject(projectId);
    if (!current) {
      throw notFound(`Project not found: ${projectId}`);
    }

    const snapshot = snapshotId
      ? this.store.getProjectSnapshot(projectId, snapshotId)
      : this.store.getLatestProjectSnapshot(projectId);
    if (!snapshot) {
      throw notFound(
        snapshotId
          ? `Undo snapshot not found: ${snapshotId}`
          : `No undo snapshots available for project ${projectId}`
      );
    }

    // Restore project core state (keeping current chatHistory & incrementing revision)
    const restored: ScreenplayProject = {
      ...deepClone(snapshot.project),
      id: projectId,
      revision: Math.max(current.revision, snapshot.project.revision),
      chatHistory: this.store.listChatMessages(projectId),
    };
    const saved = this.store.saveProject(restored, { bumpRevision: true });

    // Mark associated proposed actions as reverted if chatMessageId is present
    if (snapshot.chatMessageId) {
      const msgs = this.store.listChatMessages(projectId);
      const msg = msgs.find((m) => m.id === snapshot.chatMessageId);
      if (msg && msg.proposedActions && msg.proposedActions.length > 0) {
        const updated = deepClone(msg);
        for (const act of updated.proposedActions!) {
          if (act.status === 'applied') {
            act.status = 'reverted';
          }
        }
        this.store.updateChatMessage(projectId, updated);
      }
    }

    return {
      ok: true,
      restoredSnapshotId: snapshot.snapshotId,
      projectRevision: saved.revision,
      project: this.store.getProject(projectId) ?? saved,
    };
  }
}
