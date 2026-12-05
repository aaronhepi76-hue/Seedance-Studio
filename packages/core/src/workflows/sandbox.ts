import type {
  HookBinding,
  HookTransformSpec,
  WorkflowDefinition,
  WorkflowPermission,
  WorkflowStep,
} from '../schemas/index.js';
import { deepClone } from '../utils/id.js';

const FORBIDDEN_PATH_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface PermissionCheckResult {
  allowed: boolean;
  missingPermission?: WorkflowPermission;
  reason?: string;
}

export class WorkflowPermissionError extends Error {
  public readonly missingPermission: WorkflowPermission;
  public readonly stepId?: string;

  constructor(missingPermission: WorkflowPermission, message: string, stepId?: string) {
    super(message);
    this.name = 'WorkflowPermissionError';
    this.missingPermission = missingPermission;
    this.stepId = stepId;
  }
}

export class WorkflowHookTimeoutError extends Error {
  public readonly hookName: string;
  public readonly timeoutMs: number;

  constructor(hookName: string, timeoutMs: number) {
    super(`Workflow hook "${hookName}" exceeded timeout of ${timeoutMs}ms.`);
    this.name = 'WorkflowHookTimeoutError';
    this.hookName = hookName;
    this.timeoutMs = timeoutMs;
  }
}

const READONLY_BUILTIN_TOOLS = new Set([
  'parse_screenplay',
  'generate_shot_list',
  'compile_seedance_prompt',
  'validate_seedance_shot',
  'list_workflows',
  'get_media_job',
  'list_media_providers',
  'get_timeline',
  'get_project_state',
]);

/**
 * Determines the required permission for a workflow step (fail-closed — E19).
 */
export function getRequiredStepPermission(
  step: WorkflowStep,
  resolvedParams?: Record<string, unknown>
): WorkflowPermission | null {
  switch (step.type) {
    case 'builtin_tool': {
      const toolName = step.tool ?? '';
      return READONLY_BUILTIN_TOOLS.has(toolName) ? 'project:read' : 'project:write';
    }
    case 'llm_step':
      return 'llm:invoke';
    case 'media_generate': {
      const kind =
        step.mediaKind ??
        (typeof resolvedParams?.kind === 'string' ? resolvedParams.kind : 'video');
      if (kind === 'image') return 'media:generate_image';
      if (kind === 'audio') return 'media:generate_audio';
      return 'media:generate_video';
    }
    case 'daw_export':
      return 'daw:export';
    case 'nle_export':
      return 'nle:export';
    case 'parallel_map':
    case 'branch':
    case 'human_gate':
    default:
      return null;
  }
}

export function checkStepPermission(
  definition: Pick<WorkflowDefinition, 'permissions'>,
  step: WorkflowStep,
  resolvedParams?: Record<string, unknown>
): PermissionCheckResult {
  const required = getRequiredStepPermission(step, resolvedParams);
  if (!required) return { allowed: true };

  const granted = new Set<WorkflowPermission>(definition.permissions);
  // Allow project:write as fallback for llm_step if explicitly granted
  if (required === 'llm:invoke' && (granted.has('llm:invoke') || granted.has('project:write'))) {
    return { allowed: true };
  }
  if (granted.has(required)) {
    return { allowed: true };
  }
  return {
    allowed: false,
    missingPermission: required,
    reason: `Step "${step.id}" (${step.type}) requires permission "${required}", which is not declared in workflow manifest permissions.`,
  };
}

export function checkHookPermission(
  definition: Pick<WorkflowDefinition, 'permissions'>,
  hookName: string
): PermissionCheckResult {
  if (definition.permissions.includes('hooks:prompt_transform')) {
    return { allowed: true };
  }
  return {
    allowed: false,
    missingPermission: 'hooks:prompt_transform',
    reason: `Hook "${hookName}" requires permission "hooks:prompt_transform", which is not declared in workflow manifest permissions (E19 fail-closed).`,
  };
}

/**
 * Checks whether a string hook binding attempts path traversal or sandbox escape.
 */
export function isUnsafeHookPath(binding: string): boolean {
  const trimmed = binding.trim();
  if (trimmed.length === 0) return true;
  if (
    trimmed.includes('\0') ||
    trimmed.includes('\\') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('~') ||
    /^[A-Za-z]:/.test(trimmed) ||
    trimmed.includes('://') ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
  ) {
    return true;
  }

  let depth = 0;
  for (const segment of trimmed.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      return true;
    }
    depth += 1;
    if (depth < 0) return true;
  }
  return false;
}

/**
 * Validates all declared workflow hooks fail-closed at manifest registration time:
 * 1. Every declared hook requires the "hooks:prompt_transform" permission.
 * 2. Every string hook binding must remain strictly contained inside the workflow sandbox.
 */
export function validateWorkflowHooks(
  definition: Pick<WorkflowDefinition, 'hooks' | 'permissions'>
): Array<{ path: string; message: string }> {
  const errors: Array<{ path: string; message: string }> = [];
  if (!definition.hooks) return errors;

  for (const [hookName, binding] of Object.entries(definition.hooks)) {
    if (binding === undefined) continue;

    if (typeof binding === 'string' && isUnsafeHookPath(binding)) {
      errors.push({
        path: `hooks.${hookName}`,
        message: `Hook "${hookName}" path "${binding}" is forbidden: path traversal / sandbox escape is not allowed.`,
      });
    }

    const perm = checkHookPermission(definition, hookName);
    if (!perm.allowed) {
      errors.push({
        path: `hooks.${hookName}`,
        message: `Hook "${hookName}" is unauthorized (permission denied): ${perm.reason}`,
      });
    }
  }

  return errors;
}

function setByPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split('.').filter(Boolean);
  if (parts.length === 0) return;
  let curr: Record<string, unknown> = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i]!;
    if (FORBIDDEN_PATH_KEYS.has(key)) return;
    if (curr[key] === null || typeof curr[key] !== 'object' || Array.isArray(curr[key])) {
      curr[key] = {};
    }
    curr = curr[key] as Record<string, unknown>;
  }
  const last = parts[parts.length - 1]!;
  if (FORBIDDEN_PATH_KEYS.has(last)) return;
  curr[last] = value;
}

function getByPath(target: Record<string, unknown>, path: string): unknown {
  const parts = path.split('.').filter(Boolean);
  let curr: unknown = target;
  for (const key of parts) {
    if (FORBIDDEN_PATH_KEYS.has(key)) return undefined;
    if (curr === null || typeof curr !== 'object') return undefined;
    curr = (curr as Record<string, unknown>)[key];
  }
  return curr;
}

/**
 * Executes a pure declarative JSON-path transform hook on a deep-cloned payload (zero side effects).
 */
export function applyDeclarativeHookTransform<T extends Record<string, unknown>>(
  payload: T,
  spec: HookTransformSpec
): T {
  const cloned = deepClone(payload);
  for (const op of spec.operations) {
    if (op.op === 'set') {
      setByPath(cloned, op.path, op.value);
    } else if (op.op === 'append') {
      const existing = getByPath(cloned, op.path);
      if (typeof existing === 'string') {
        setByPath(cloned, op.path, `${existing}${String(op.value ?? '')}`);
      } else if (Array.isArray(existing)) {
        setByPath(cloned, op.path, [...existing, op.value]);
      } else {
        setByPath(cloned, op.path, String(op.value ?? ''));
      }
    } else if (op.op === 'prepend') {
      const existing = getByPath(cloned, op.path);
      if (typeof existing === 'string') {
        setByPath(cloned, op.path, `${String(op.value ?? '')}${existing}`);
      } else if (Array.isArray(existing)) {
        setByPath(cloned, op.path, [op.value, ...existing]);
      } else {
        setByPath(cloned, op.path, String(op.value ?? ''));
      }
    } else if (op.op === 'replace') {
      const existing = getByPath(cloned, op.path);
      if (typeof existing === 'string' && op.pattern) {
        setByPath(cloned, op.path, existing.replaceAll(op.pattern, String(op.value ?? '')));
      }
    }
  }
  return cloned;
}

/**
 * Invokes a sandboxed workflow hook (enforcing hooks:prompt_transform permission and timeout).
 */
export async function invokeSandboxedHook<T extends Record<string, unknown>>(
  definition: Pick<WorkflowDefinition, 'permissions'>,
  hookName: string,
  binding: HookBinding,
  payload: T,
  hostHookCallback?: (hookId: string, payload: T) => Promise<T>
): Promise<T> {
  const perm = checkHookPermission(definition, hookName);
  if (!perm.allowed) {
    throw new WorkflowPermissionError(perm.missingPermission!, perm.reason!);
  }

  if (typeof binding !== 'string') {
    return applyDeclarativeHookTransform(payload, binding);
  }

  if (isUnsafeHookPath(binding)) {
    throw new WorkflowPermissionError(
      'hooks:prompt_transform',
      `Hook "${hookName}" path "${binding}" is forbidden: path traversal / sandbox escape is not allowed.`
    );
  }

  if (!hostHookCallback) {
    return deepClone(payload);
  }

  const timeoutMs = 5000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      hostHookCallback(binding, deepClone(payload)),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new WorkflowHookTimeoutError(hookName, timeoutMs));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
