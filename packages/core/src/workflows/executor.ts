import {
  WorkflowStepTypeSchema,
  type WorkflowDefinition,
  type WorkflowExecutionTrace,
  type WorkflowStep,
  type WorkflowStepTrace,
} from '../schemas/index.js';
import { deepClone, generateId } from '../utils/id.js';
import { validateWorkflowDag, WorkflowDagError } from './dag.js';
import { checkStepPermission, invokeSandboxedHook } from './sandbox.js';
import { evaluateExpression, resolveTemplateValue } from './template.js';

export interface ApprovalDecision {
  stepId: string;
  approved: boolean;
  payload?: unknown;
  note?: string;
  reason?: string;
}

function matchesGateDecision(
  stepId: string,
  ancestorStepIds: string[],
  gateDecision?: ApprovalDecision
): gateDecision is ApprovalDecision {
  if (!gateDecision) return false;
  return gateDecision.stepId === stepId || ancestorStepIds.includes(gateDecision.stepId);
}

export interface CostConfirmationRequest {
  stepId: string;
  estimatedCostUsd: number;
  thresholdUsd: number;
}

export interface WorkflowExecutionHandlers {
  invokeBuiltinTool?: (
    toolName: string,
    args: Record<string, unknown>,
    ctx: { projectId: string; stepId: string }
  ) => Promise<unknown>;
  invokeLlmStep?: (
    step: WorkflowStep,
    resolvedInput: Record<string, unknown>,
    ctx: { projectId: string; skill?: { id: string; systemPrompt?: string } }
  ) => Promise<unknown>;
  invokeMediaGenerate?: (
    provider: string,
    params: Record<string, unknown>,
    ctx: { projectId: string; stepId: string; mediaKind?: 'image' | 'video' | 'audio' }
  ) => Promise<unknown>;
  invokeDawExport?: (
    format: string,
    params: Record<string, unknown>,
    ctx: { projectId: string; stepId: string }
  ) => Promise<unknown>;
  invokeNleExport?: (
    format: string,
    params: Record<string, unknown>,
    ctx: { projectId: string; stepId: string }
  ) => Promise<unknown>;
  invokeHook?: <T extends Record<string, unknown>>(
    hookId: string,
    payload: T
  ) => Promise<T>;
  estimateStepCost?: (
    step: WorkflowStep,
    resolvedParams: Record<string, unknown>,
    ctx: { projectId: string }
  ) => Promise<number> | number;
  confirmCost?: (
    req: CostConfirmationRequest
  ) => Promise<{ approved: boolean; reason?: string }>;
}

export interface ExecuteWorkflowOptions {
  projectId: string;
  inputs?: Record<string, unknown>;
  dryRun?: boolean;
  resumeTrace?: WorkflowExecutionTrace;
  gateDecision?: ApprovalDecision;
}

export class WorkflowInputError extends Error {
  public readonly missingInputs: string[];

  constructor(missingInputs: string[], message?: string) {
    super(
      message ?? `Missing required workflow input(s): ${missingInputs.join(', ')}`
    );
    this.name = 'WorkflowInputError';
    this.missingInputs = missingInputs;
  }
}

export interface WorkflowInputValidationResult {
  valid: boolean;
  missingInputs: string[];
  resolvedInputs: Record<string, unknown>;
}

/**
 * Applies declared input property defaults (plus optional route-level projectId) and validates
 * all keys listed in `definition.inputs.required`.
 */
export function validateWorkflowInputs(
  definition: Pick<WorkflowDefinition, 'inputs'>,
  rawInputs: Record<string, unknown> | undefined,
  options?: { projectId?: string }
): WorkflowInputValidationResult {
  const resolvedInputs = deepClone(rawInputs ?? {});
  const inputSchema =
    definition.inputs && typeof definition.inputs === 'object'
      ? (definition.inputs as Record<string, unknown>)
      : undefined;
  const inputProps =
    inputSchema &&
    'properties' in inputSchema &&
    inputSchema.properties &&
    typeof inputSchema.properties === 'object' &&
    !Array.isArray(inputSchema.properties)
      ? (inputSchema.properties as Record<string, unknown>)
      : undefined;
  const requiredKeys =
    inputSchema && Array.isArray(inputSchema.required)
      ? inputSchema.required.filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
      : [];

  if (inputProps) {
    for (const [key, propSchema] of Object.entries(inputProps)) {
      if (
        resolvedInputs[key] === undefined &&
        propSchema &&
        typeof propSchema === 'object' &&
        'default' in propSchema &&
        (propSchema as Record<string, unknown>).default !== undefined
      ) {
        resolvedInputs[key] = deepClone((propSchema as Record<string, unknown>).default);
      }
    }
  }

  if (
    options?.projectId &&
    resolvedInputs['projectId'] === undefined &&
    (requiredKeys.includes('projectId') || (inputProps && 'projectId' in inputProps))
  ) {
    resolvedInputs['projectId'] = options.projectId;
  }

  const missingInputs: string[] = [];
  for (const key of requiredKeys) {
    const val = resolvedInputs[key];
    if (
      val === undefined ||
      val === null ||
      (typeof val === 'string' && val.trim().length === 0)
    ) {
      missingInputs.push(key);
    }
  }

  return {
    valid: missingInputs.length === 0,
    missingInputs,
    resolvedInputs,
  };
}

/**
 * Deterministic DAG workflow executor supporting all 8 step types
 * (builtin_tool, llm_step, media_generate, parallel_map, branch, human_gate, daw_export, nle_export),
 * fail-closed permissions, cost guards, sandboxed hooks, and checkpoint resume/single-step retry.
 */
export async function executeWorkflow(
  definition: WorkflowDefinition,
  handlers: WorkflowExecutionHandlers,
  options: ExecuteWorkflowOptions
): Promise<WorkflowExecutionTrace> {
  const dag = validateWorkflowDag(definition);
  if (!dag.valid) {
    const firstDiag = dag.diagnostics[0]!;
    throw new WorkflowDagError(firstDiag.code, firstDiag.message, firstDiag.cyclePath);
  }

  const nowIso = () => new Date().toISOString();
  if (options.resumeTrace) {
    if (options.resumeTrace.projectId !== options.projectId) {
      throw new Error(
        `Resume trace projectId mismatch: expected "${options.projectId}", got "${options.resumeTrace.projectId}"`
      );
    }
    if (options.resumeTrace.workflowId !== definition.metadata.id) {
      throw new Error(
        `Resume trace workflowId mismatch: expected "${definition.metadata.id}", got "${options.resumeTrace.workflowId}"`
      );
    }
  }

  // On resume, preserve resumeTrace.inputs as authoritative for every recorded key so
  // omitted inputs or tampered caller inputs cannot wipe/alter the paused run's original inputs.
  const effectiveRawInputs: Record<string, unknown> | undefined = options.resumeTrace
    ? (() => {
        const merged: Record<string, unknown> = deepClone(options.inputs ?? {});
        const priorInputs = options.resumeTrace.inputs;
        if (priorInputs && typeof priorInputs === 'object' && !Array.isArray(priorInputs)) {
          for (const [key, value] of Object.entries(priorInputs)) {
            if (value !== undefined) {
              merged[key] = deepClone(value);
            }
          }
        }
        return merged;
      })()
    : options.inputs;

  const inputCheck = validateWorkflowInputs(definition, effectiveRawInputs, {
    projectId: options.projectId,
  });

  if (!options.resumeTrace && !inputCheck.valid) {
    throw new WorkflowInputError(inputCheck.missingInputs);
  }
  const inputs = inputCheck.resolvedInputs;
  const stepById = new Map<string, WorkflowStep>();
  for (const s of definition.steps) {
    stepById.set(s.id, s);
  }

  // Restore checkpoint state if resuming
  const priorTraces = new Map<string, WorkflowStepTrace>();
  const scopeSteps: Record<string, { output?: unknown; status: string }> = {};
  const outputs: Record<string, unknown> = {};
  let totalEstimatedCostUsd = 0;

  if (options.resumeTrace) {
    let resumedCost = 0;
    for (const st of options.resumeTrace.stepTraces) {
      if (st.status === 'completed' || st.status === 'skipped') {
        priorTraces.set(st.stepId, deepClone(st));
        scopeSteps[st.stepId] = { output: st.output, status: st.status };
        if (st.output !== undefined) outputs[st.stepId] = st.output;
        if (st.status === 'completed') {
          resumedCost = Number((resumedCost + (st.estimatedCostUsd ?? 0)).toFixed(4));
        }
      }
    }
    totalEstimatedCostUsd =
      options.resumeTrace.stepTraces.length > 0
        ? resumedCost
        : options.resumeTrace.totalEstimatedCostUsd;
  }

  const trace: WorkflowExecutionTrace = {
    executionId: options.resumeTrace?.executionId ?? generateId('wf_run'),
    workflowId: definition.metadata.id,
    workflowVersion: definition.metadata.version,
    projectId: options.projectId,
    status: 'running',
    startedAt: options.resumeTrace?.startedAt ?? nowIso(),
    inputs,
    executionOrder: dag.executionOrder,
    totalEstimatedCostUsd,
    stepTraces: [],
    outputs,
  };

  const makeScope = (extra?: Record<string, unknown>): Record<string, unknown> => ({
    ...(extra ?? {}),
    inputs,
    projectId: options.projectId,
    steps: scopeSteps,
  });

  let runningEstimatedCostUsd = totalEstimatedCostUsd;

  const executeSingleStep = async (
    step: WorkflowStep,
    extraScope?: Record<string, unknown>,
    ancestorStepIds: string[] = [],
    inheritedMaxBudgetUsd?: number
  ): Promise<{
    status: WorkflowStepTrace['status'];
    output?: unknown;
    input?: unknown;
    estimatedCostUsd?: number;
    error?: string;
    errorCode?: string;
    warnings: string[];
  }> => {
    const scope = makeScope(extraScope);
    const warnings: string[] = [];

    const isPausedHumanGate =
      step.type === 'human_gate' &&
      Boolean(options.resumeTrace?.pausedAtStepId) &&
      (options.resumeTrace!.pausedAtStepId === step.id ||
        ancestorStepIds.includes(options.resumeTrace!.pausedAtStepId!));

    // 1. Evaluate `when` guard (defense-in-depth: never skip a paused human_gate on resume)
    if (step.when && !isPausedHumanGate) {
      const shouldRun = Boolean(evaluateExpression(step.when, scope));
      if (!shouldRun) {
        return { status: 'skipped', warnings };
      }
    }

    // 2. Resolve inputs/params via safe template interpolator
    const rawParams = step.with ?? step.params ?? {};
    let resolvedParams = resolveTemplateValue(rawParams, scope) as Record<string, unknown>;

    // 3. Enforce fail-closed step permissions (E19)
    const permCheck = checkStepPermission(definition, step, resolvedParams);
    if (!permCheck.allowed) {
      return {
        status: 'failed',
        input: resolvedParams,
        error: permCheck.reason,
        errorCode: 'PERMISSION_DENIED',
        warnings,
      };
    }

    // 4. Cost Guard Enforcement
    const effectiveMaxBudgetUsd =
      step.costGuard?.maxBudgetUsd !== undefined && inheritedMaxBudgetUsd !== undefined
        ? Math.min(step.costGuard.maxBudgetUsd, inheritedMaxBudgetUsd)
        : (step.costGuard?.maxBudgetUsd ?? inheritedMaxBudgetUsd);

    let stepCost = 0;
    const isContainerStep = step.type === 'parallel_map' || step.type === 'branch';
    if (!isContainerStep && (step.costGuard || effectiveMaxBudgetUsd !== undefined)) {
      if (handlers.estimateStepCost) {
        stepCost = await handlers.estimateStepCost(step, resolvedParams, {
          projectId: options.projectId,
        });
      } else if (typeof resolvedParams.estimatedCostUsd === 'number') {
        stepCost = resolvedParams.estimatedCostUsd;
      }

      if (
        effectiveMaxBudgetUsd !== undefined &&
        runningEstimatedCostUsd + stepCost > effectiveMaxBudgetUsd
      ) {
        return {
          status: 'failed',
          input: resolvedParams,
          estimatedCostUsd: stepCost,
          error: `Step "${step.id}" estimated cost ($${stepCost.toFixed(2)}) exceeds maxBudgetUsd ($${effectiveMaxBudgetUsd.toFixed(2)}).`,
          errorCode: 'COST_BUDGET_EXCEEDED',
          warnings,
        };
      }

      if (
        step.costGuard?.requireConfirmationAboveUsd !== undefined &&
        stepCost > step.costGuard.requireConfirmationAboveUsd
      ) {
        if (!handlers.confirmCost) {
          if (matchesGateDecision(step.id, ancestorStepIds, options.gateDecision)) {
            if (!options.gateDecision.approved) {
              return {
                status: 'failed',
                input: resolvedParams,
                estimatedCostUsd: stepCost,
                error:
                  options.gateDecision.reason ??
                  `Cost confirmation rejected at step "${step.id}".`,
                errorCode: 'COST_CONFIRMATION_REJECTED',
                warnings,
              };
            }
          } else {
            return {
              status: 'awaiting_approval',
              input: resolvedParams,
              estimatedCostUsd: stepCost,
              error: `Step "${step.id}" estimated cost ($${stepCost.toFixed(2)}) exceeds confirmation threshold ($${step.costGuard.requireConfirmationAboveUsd.toFixed(2)}).`,
              errorCode: 'COST_CONFIRMATION_REQUIRED',
              warnings,
            };
          }
        } else {
          const decision = await handlers.confirmCost({
            stepId: step.id,
            estimatedCostUsd: stepCost,
            thresholdUsd: step.costGuard.requireConfirmationAboveUsd,
          });
          if (!decision.approved) {
            return {
              status: 'failed',
              input: resolvedParams,
              estimatedCostUsd: stepCost,
              error: decision.reason ?? 'Cost confirmation declined by user.',
              errorCode: 'COST_CONFIRMATION_REQUIRED',
              warnings,
            };
          }
        }
      }
    }

    // 5. Step-level approvalGate check
    if (step.approvalGate?.required) {
      const dec = matchesGateDecision(step.id, ancestorStepIds, options.gateDecision)
        ? options.gateDecision
        : undefined;
      if (!dec) {
        return {
          status: 'awaiting_approval',
          input: resolvedParams,
          estimatedCostUsd: stepCost,
          warnings,
        };
      }
      if (!dec.approved) {
        return {
          status: 'failed',
          input: resolvedParams,
          error: dec.reason ?? `Approval gate rejected at step "${step.id}".`,
          errorCode: 'APPROVAL_REJECTED',
          warnings,
        };
      }
    }

    // Synchronously verify and reserve budget right before executing leaf steps
    // (guards concurrent parallel_map items after async estimateStepCost/confirmCost)
    if (!isContainerStep && step.type !== 'human_gate' && stepCost > 0) {
      if (
        effectiveMaxBudgetUsd !== undefined &&
        runningEstimatedCostUsd + stepCost > effectiveMaxBudgetUsd
      ) {
        return {
          status: 'failed',
          input: resolvedParams,
          estimatedCostUsd: stepCost,
          error: `Step "${step.id}" estimated cost ($${stepCost.toFixed(2)}) exceeds maxBudgetUsd ($${effectiveMaxBudgetUsd.toFixed(2)}).`,
          errorCode: 'COST_BUDGET_EXCEEDED',
          warnings,
        };
      }
      runningEstimatedCostUsd = Number((runningEstimatedCostUsd + stepCost).toFixed(4));
    }

    // 6. Execute by step type
    if (options.dryRun && step.type !== 'human_gate' && step.type !== 'branch' && step.type !== 'parallel_map') {
      return {
        status: 'completed',
        input: resolvedParams,
        estimatedCostUsd: stepCost,
        output: { dryRun: true, stepId: step.id, type: step.type, params: resolvedParams },
        warnings,
      };
    }

    try {
      switch (step.type) {
        case 'human_gate': {
          const dec = matchesGateDecision(step.id, ancestorStepIds, options.gateDecision)
            ? options.gateDecision
            : undefined;
          if (!dec) {
            if (step.required === false && !isPausedHumanGate) {
              return {
                status: 'completed',
                output: { approved: true, autoSkippedOptionalGate: true },
                warnings,
              };
            }
            const resolvedPrompt =
              step.prompt !== undefined
                ? String(resolveTemplateValue(step.prompt, scope) ?? '')
                : undefined;
            return {
              status: 'awaiting_approval',
              input: { prompt: resolvedPrompt, uiView: step.uiView },
              warnings,
            };
          }
          if (!dec.approved) {
            return {
              status: 'failed',
              error: dec.reason ?? `Human gate "${step.id}" rejected.`,
              errorCode: 'HUMAN_GATE_REJECTED',
              warnings,
            };
          }
          return {
            status: 'completed',
            output: {
              approved: true,
              payload: dec.payload,
              ...(dec.note !== undefined ? { note: dec.note } : {}),
            },
            warnings,
          };
        }

        case 'builtin_tool': {
          if (!step.tool) {
            throw new Error(`builtin_tool step "${step.id}" is missing "tool" name.`);
          }
          if (step.tool === 'compile_seedance_prompt' && definition.hooks?.beforeShotCompile) {
            resolvedParams = await invokeSandboxedHook(
              definition,
              'beforeShotCompile',
              definition.hooks.beforeShotCompile,
              resolvedParams,
              handlers.invokeHook
            );
          }
          let out = handlers.invokeBuiltinTool
            ? await handlers.invokeBuiltinTool(step.tool, resolvedParams, {
                projectId: options.projectId,
                stepId: step.id,
              })
            : { tool: step.tool, args: resolvedParams };

          if (
            step.tool === 'compile_seedance_prompt' &&
            definition.hooks?.afterPromptCompile &&
            out !== null &&
            typeof out === 'object'
          ) {
            out = await invokeSandboxedHook(
              definition,
              'afterPromptCompile',
              definition.hooks.afterPromptCompile,
              out as Record<string, unknown>,
              handlers.invokeHook
            );
          }
          return { status: 'completed', input: resolvedParams, output: out, estimatedCostUsd: stepCost, warnings };
        }

        case 'llm_step': {
          const skillRef = definition.skills.find((s) => s.id === step.skill);
          const resolvedPrompt = step.promptTemplate
            ? String(resolveTemplateValue(step.promptTemplate, scope))
            : undefined;
          const llmInput = {
            ...resolvedParams,
            ...(resolvedPrompt ? { prompt: resolvedPrompt } : {}),
          };
          const out = handlers.invokeLlmStep
            ? await handlers.invokeLlmStep(step, llmInput, {
                projectId: options.projectId,
                skill: skillRef
                  ? {
                      id: skillRef.id,
                      systemPrompt:
                        skillRef.inlineSystemPrompt ?? skillRef.systemPromptTemplate,
                    }
                  : undefined,
              })
            : { skill: step.skill, input: llmInput };
          return { status: 'completed', input: llmInput, output: out, estimatedCostUsd: stepCost, warnings };
        }

        case 'media_generate': {
          const resolvedProvider =
            step.provider !== undefined
              ? resolveTemplateValue(step.provider, scope)
              : undefined;
          const provider =
            typeof resolvedProvider === 'string' && resolvedProvider.trim().length > 0
              ? resolvedProvider.trim()
              : resolvedProvider !== undefined && resolvedProvider !== null && String(resolvedProvider).trim().length > 0
                ? String(resolvedProvider).trim()
                : 'local-deterministic';
          if (definition.hooks?.beforeRender) {
            resolvedParams = await invokeSandboxedHook(
              definition,
              'beforeRender',
              definition.hooks.beforeRender,
              resolvedParams,
              handlers.invokeHook
            );
          }
          let out = handlers.invokeMediaGenerate
            ? await handlers.invokeMediaGenerate(provider, resolvedParams, {
                projectId: options.projectId,
                stepId: step.id,
                mediaKind: step.mediaKind,
              })
            : { provider, params: resolvedParams, status: 'queued' };
          if (definition.hooks?.afterRender && out !== null && typeof out === 'object') {
            out = await invokeSandboxedHook(
              definition,
              'afterRender',
              definition.hooks.afterRender,
              out as Record<string, unknown>,
              handlers.invokeHook
            );
          }
          return { status: 'completed', input: resolvedParams, output: out, estimatedCostUsd: stepCost, warnings };
        }

        case 'daw_export': {
          const resolvedFormat =
            step.format !== undefined
              ? resolveTemplateValue(step.format, scope)
              : resolvedParams['format'];
          const format =
            typeof resolvedFormat === 'string' && resolvedFormat.trim().length > 0
              ? resolvedFormat.trim()
              : resolvedFormat !== undefined && resolvedFormat !== null && String(resolvedFormat).trim().length > 0
                ? String(resolvedFormat).trim()
                : 'dawproject';
          if (definition.hooks?.beforeExport) {
            resolvedParams = await invokeSandboxedHook(
              definition,
              'beforeExport',
              definition.hooks.beforeExport,
              resolvedParams,
              handlers.invokeHook
            );
          }
          const out = handlers.invokeDawExport
            ? await handlers.invokeDawExport(format, resolvedParams, {
                projectId: options.projectId,
                stepId: step.id,
              })
            : { format, params: resolvedParams };
          return { status: 'completed', input: resolvedParams, output: out, estimatedCostUsd: stepCost, warnings };
        }

        case 'nle_export': {
          const resolvedFormat =
            step.format !== undefined
              ? resolveTemplateValue(step.format, scope)
              : resolvedParams['format'];
          const format =
            typeof resolvedFormat === 'string' && resolvedFormat.trim().length > 0
              ? resolvedFormat.trim()
              : resolvedFormat !== undefined && resolvedFormat !== null && String(resolvedFormat).trim().length > 0
                ? String(resolvedFormat).trim()
                : 'mp4';
          if (definition.hooks?.beforeExport) {
            resolvedParams = await invokeSandboxedHook(
              definition,
              'beforeExport',
              definition.hooks.beforeExport,
              resolvedParams,
              handlers.invokeHook
            );
          }
          const out = handlers.invokeNleExport
            ? await handlers.invokeNleExport(format, resolvedParams, {
                projectId: options.projectId,
                stepId: step.id,
              })
            : { format, params: resolvedParams };
          return { status: 'completed', input: resolvedParams, output: out, estimatedCostUsd: stepCost, warnings };
        }

        case 'branch': {
          const cases = step.cases ?? [];
          if (cases.length > 0 || step.default) {
            let matchedStep: WorkflowStep | undefined;
            for (const branchCase of cases) {
              if (Boolean(evaluateExpression(branchCase.when, scope))) {
                matchedStep = branchCase.step;
                break;
              }
            }
            if (!matchedStep && step.default) {
              matchedStep = step.default;
            }
            if (!matchedStep) {
              return { status: 'skipped', warnings };
            }
            return executeSingleStep(
              matchedStep,
              extraScope,
              [...ancestorStepIds, step.id],
              effectiveMaxBudgetUsd
            );
          }

          if (step.condition !== undefined) {
            const matched = Boolean(evaluateExpression(step.condition, scope));
            const branchTarget = matched ? step.thenBranch : step.elseBranch;
            if (branchTarget === undefined) {
              return { status: 'skipped', warnings };
            }
            if (
              branchTarget !== null &&
              typeof branchTarget === 'object' &&
              !Array.isArray(branchTarget) &&
              typeof (branchTarget as Record<string, unknown>).type === 'string' &&
              WorkflowStepTypeSchema.safeParse((branchTarget as Record<string, unknown>).type).success
            ) {
              const targetStep = branchTarget as WorkflowStep;
              const normalizedTarget: WorkflowStep =
                typeof targetStep.id === 'string' && targetStep.id.trim().length > 0
                  ? targetStep
                  : { ...targetStep, id: `${step.id}_${matched ? 'then' : 'else'}` };
              return executeSingleStep(
                normalizedTarget,
                extraScope,
                [...ancestorStepIds, step.id],
                effectiveMaxBudgetUsd
              );
            }
            return {
              status: 'completed',
              input: { condition: step.condition, matched },
              output: resolveTemplateValue(branchTarget, scope),
              estimatedCostUsd: stepCost,
              warnings,
            };
          }

          return { status: 'skipped', warnings };
        }

        case 'parallel_map': {
          if (!step.items || !step.step) {
            throw new Error(`parallel_map step "${step.id}" requires "items" and nested "step".`);
          }
          const resolvedItems = resolveTemplateValue(step.items, scope);
          const list = Array.isArray(resolvedItems) ? resolvedItems : [];
          const concurrency = Math.max(1, step.maxConcurrency ?? 4);
          const results: unknown[] = new Array(list.length);
          let mapCost = stepCost;

          for (let start = 0; start < list.length; start += concurrency) {
            const batch = list.slice(start, start + concurrency);
            const batchRes = await Promise.all(
              batch.map((item, offset) =>
                executeSingleStep(
                  step.step!,
                  {
                    ...(extraScope ?? {}),
                    item,
                    index: start + offset,
                  },
                  [...ancestorStepIds, step.id],
                  effectiveMaxBudgetUsd
                )
              )
            );
            for (let offset = 0; offset < batchRes.length; offset++) {
              const r = batchRes[offset]!;
              if (r.status === 'completed') {
                mapCost = Number((mapCost + (r.estimatedCostUsd ?? 0)).toFixed(4));
              }
              if (r.status === 'failed') {
                return {
                  status: 'failed',
                  error: r.error,
                  errorCode: r.errorCode,
                  estimatedCostUsd: mapCost,
                  warnings: [...warnings, ...r.warnings],
                };
              }
              if (r.status === 'awaiting_approval') {
                return {
                  status: 'awaiting_approval',
                  error: r.error,
                  errorCode: r.errorCode,
                  estimatedCostUsd: mapCost,
                  warnings: [...warnings, ...r.warnings],
                };
              }
              results[start + offset] = r.output;
            }
          }

          return {
            status: 'completed',
            input: { itemCount: list.length },
            output: results,
            estimatedCostUsd: mapCost,
            warnings,
          };
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (step.onError === 'skip') {
        warnings.push(`Step "${step.id}" failed and was skipped via onError=skip: ${msg}`);
        return { status: 'skipped', input: resolvedParams, warnings };
      }
      if (step.onError === 'fallback_local' && step.type === 'media_generate' && handlers.invokeMediaGenerate) {
        warnings.push(`Step "${step.id}" fell back to local-deterministic provider: ${msg}`);
        const fallbackOut = await handlers.invokeMediaGenerate('local-deterministic', resolvedParams, {
          projectId: options.projectId,
          stepId: step.id,
          mediaKind: step.mediaKind,
        });
        return { status: 'completed', input: resolvedParams, output: fallbackOut, warnings };
      }
      const errCode =
        err instanceof Error &&
        typeof (err as Error & { code?: unknown }).code === 'string' &&
        (err as Error & { code: string }).code.trim().length > 0
          ? (err as Error & { code: string }).code
          : err instanceof Error
            ? err.name
            : 'STEP_EXECUTION_ERROR';
      return {
        status: 'failed',
        input: resolvedParams,
        error: msg,
        errorCode: errCode,
        warnings,
      };
    }
  };

  // Run DAG in deterministic topological order
  for (const stepId of dag.executionOrder) {
    const prior = priorTraces.get(stepId);
    if (prior) {
      trace.stepTraces.push(prior);
      continue;
    }

    const step = stepById.get(stepId)!;
    const startedAt = nowIso();
    const startMs = Date.now();

    const res = await executeSingleStep(step);
    const completedAt = nowIso();
    const durationMs = Math.max(0, Date.now() - startMs);

    const stepTrace: WorkflowStepTrace = {
      stepId: step.id,
      name: step.name ?? step.id,
      type: step.type,
      status: res.status,
      startedAt,
      completedAt,
      durationMs,
      estimatedCostUsd: res.estimatedCostUsd,
      input: res.input,
      output: res.output,
      error: res.error,
      errorCode: res.errorCode,
      warnings: res.warnings,
    };

    trace.stepTraces.push(stepTrace);
    if (res.status === 'completed') {
      totalEstimatedCostUsd = Number((totalEstimatedCostUsd + (res.estimatedCostUsd ?? 0)).toFixed(4));
      runningEstimatedCostUsd = totalEstimatedCostUsd;
    } else {
      runningEstimatedCostUsd = totalEstimatedCostUsd;
    }
    trace.totalEstimatedCostUsd = totalEstimatedCostUsd;
    scopeSteps[step.id] = { output: res.output, status: res.status };

    if (res.output !== undefined) {
      trace.outputs[step.id] = res.output;
    }

    if (res.status === 'awaiting_approval') {
      trace.status = 'paused_for_approval';
      trace.pausedAtStepId = step.id;
      trace.error = res.error;
      trace.errorCode = res.errorCode;
      return trace;
    }

    if (res.status === 'failed') {
      trace.status = 'failed';
      trace.completedAt = completedAt;
      trace.error = res.error;
      trace.errorCode = res.errorCode;
      return trace;
    }
  }

  trace.status = 'completed';
  trace.completedAt = nowIso();
  return trace;
}
