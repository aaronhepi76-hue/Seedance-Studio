import type { CanonicalToolName } from '@seedance/core';

export interface ToolExecutionContext {
  signal?: AbortSignal;
  requestId?: string | number;
}

export interface SeedanceToolExecutor {
  /** Execute any of the 18 canonical tools with validated arguments. */
  executeTool(
    name: CanonicalToolName,
    args: Record<string, unknown>,
    ctx?: ToolExecutionContext
  ): Promise<unknown>;

  /** Read MCP resources (`seedance://models`, `seedance://workflows`, `seedance://providers`, `seedance://projects/{projectId}`). */
  readModelsResource?(): Promise<unknown>;
  readWorkflowsResource?(): Promise<unknown>;
  readProvidersResource?(): Promise<unknown>;
  readProjectResource?(projectId: string): Promise<unknown>;
}

export interface CreateMcpServerOptions {
  name?: string;
  version?: string;
}

export interface StatelessMcpHandlerOptions extends CreateMcpServerOptions {
  onError?: (error: unknown) => void;
}

export interface HttpProxyExecutorOptions {
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  headers?: Record<string, string>;
}

export interface EmbeddedExecutorOptions {
  outputDir?: string;
  env?: NodeJS.ProcessEnv;
}
