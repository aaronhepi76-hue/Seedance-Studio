import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import {
  CANONICAL_TOOL_NAMES,
  WorkflowDefinitionSchema,
  WorkflowStepTypeSchema,
  type WorkflowDefinition,
  type WorkflowStep,
} from '../schemas/index.js';
import { validateWorkflowDag, type WorkflowDagDiagnostic } from './dag.js';
import { validateWorkflowHooks } from './sandbox.js';

export interface WorkflowManifestValidationResult {
  valid: boolean;
  definition?: WorkflowDefinition;
  executionOrder: string[];
  schemaErrors: Array<{ path: string; message: string }>;
  dagDiagnostics: WorkflowDagDiagnostic[];
}

const VALID_WORKFLOW_STEP_TYPES = new Set<string>(WorkflowStepTypeSchema.options);
const CANONICAL_TOOL_NAME_SET = new Set<string>(CANONICAL_TOOL_NAMES);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isWorkflowStepLike(value: unknown): value is Record<string, unknown> {
  return (
    isPlainObject(value) &&
    typeof value.type === 'string' &&
    VALID_WORKFLOW_STEP_TYPES.has(value.type)
  );
}

/**
 * Recursively validates all builtin_tool steps (including nested parallel_map & branch sub-steps)
 * against the canonical 18-tool allowlist.
 */
function validateStepBuiltinTools(
  step: WorkflowStep,
  stepPath: string,
  errors: Array<{ path: string; message: string }>
): void {
  if (step.type === 'builtin_tool') {
    const toolName = typeof step.tool === 'string' ? step.tool.trim() : '';
    if (!toolName || !CANONICAL_TOOL_NAME_SET.has(toolName)) {
      errors.push({
        path: `${stepPath}.tool`,
        message: toolName
          ? `Unknown builtin tool "${toolName}" in step "${step.id}". Must be one of the 18 canonical Seedance tools.`
          : `Step "${step.id}" (builtin_tool) must specify a valid canonical "tool" name.`,
      });
    }
  }

  if (step.step) {
    validateStepBuiltinTools(step.step, `${stepPath}.step`, errors);
  }
  if (Array.isArray(step.cases)) {
    step.cases.forEach((branchCase, idx) => {
      if (branchCase?.step) {
        validateStepBuiltinTools(branchCase.step, `${stepPath}.cases[${idx}].step`, errors);
      }
    });
  }
  if (step.default) {
    validateStepBuiltinTools(step.default, `${stepPath}.default`, errors);
  }
  if (isWorkflowStepLike(step.thenBranch)) {
    validateStepBuiltinTools(
      step.thenBranch as unknown as WorkflowStep,
      `${stepPath}.thenBranch`,
      errors
    );
  }
  if (isWorkflowStepLike(step.elseBranch)) {
    validateStepBuiltinTools(
      step.elseBranch as unknown as WorkflowStep,
      `${stepPath}.elseBranch`,
      errors
    );
  }
}

/**
 * Recursively assigns deterministic synthetic IDs to nested sub-steps (parallel_map.step,
 * branch.cases[i].step, branch.default, branch.thenBranch/elseBranch when shaped like a WorkflowStep)
 * while keeping top-level step.id strictly required.
 */
function normalizeStepNode(stepRaw: unknown, syntheticId?: string): unknown {
  if (!isPlainObject(stepRaw)) {
    return stepRaw;
  }
  const rec: Record<string, unknown> = { ...stepRaw };
  if (syntheticId && (typeof rec.id !== 'string' || rec.id.trim().length === 0)) {
    rec.id = syntheticId;
  }
  const parentId =
    typeof rec.id === 'string' && rec.id.trim().length > 0 ? rec.id.trim() : 'step';

  if (isPlainObject(rec.step)) {
    rec.step = normalizeStepNode(rec.step, `${parentId}_item`);
  }
  if (Array.isArray(rec.cases)) {
    rec.cases = rec.cases.map((branchCase, idx) => {
      if (!isPlainObject(branchCase)) return branchCase;
      return isPlainObject(branchCase.step)
        ? { ...branchCase, step: normalizeStepNode(branchCase.step, `${parentId}_case_${idx}`) }
        : branchCase;
    });
  }
  if (isPlainObject(rec.default)) {
    rec.default = normalizeStepNode(rec.default, `${parentId}_default`);
  }
  if (isWorkflowStepLike(rec.thenBranch)) {
    rec.thenBranch = normalizeStepNode(rec.thenBranch, `${parentId}_then`);
  }
  if (isWorkflowStepLike(rec.elseBranch)) {
    rec.elseBranch = normalizeStepNode(rec.elseBranch, `${parentId}_else`);
  }
  return rec;
}

/**
 * Normalizes either canonical seedance-studio/v1 manifests (with metadata: {...})
 * or compact flat JSON workflow objects ({ id, name, description, steps }) into canonical form.
 */
function normalizeRawWorkflowObject(raw: unknown): unknown {
  if (!isPlainObject(raw)) {
    return raw;
  }
  const obj: Record<string, unknown> = { ...raw };

  if (!obj.metadata && typeof obj.id === 'string' && typeof obj.name === 'string') {
    const {
      id,
      name,
      version,
      author,
      description,
      tags,
      builtIn,
      compatibleModels,
      compatibleHosts,
      inputSchema,
      ...rest
    } = obj;
    const normalizedSteps = Array.isArray(rest.steps)
      ? rest.steps.map((s) => normalizeStepNode(s))
      : rest.steps;
    return {
      ...rest,
      steps: normalizedSteps,
      apiVersion: rest.apiVersion ?? 'seedance-studio/v1',
      kind: rest.kind ?? 'WorkflowPlugin',
      metadata: {
        id,
        name,
        version: version ?? '1.0.0',
        author,
        description:
          typeof description === 'string' && description.trim().length > 0 ? description : name,
        tags: Array.isArray(tags) ? tags : [],
        builtIn,
        compatibleModels,
        compatibleHosts,
      },
      inputs: rest.inputs ?? inputSchema ?? { type: 'object', properties: {} },
    };
  }

  if (isPlainObject(obj.metadata)) {
    const meta = { ...obj.metadata };
    if (
      (typeof meta.description !== 'string' || meta.description.trim().length === 0) &&
      typeof meta.name === 'string' &&
      meta.name.trim().length > 0
    ) {
      meta.description = meta.name;
    }
    obj.metadata = meta;
  }

  if (Array.isArray(obj.steps)) {
    obj.steps = obj.steps.map((s) => normalizeStepNode(s));
  }

  return obj;
}

/**
 * Validates an already-parsed object as a seedance-studio/v1 WorkflowDefinition + acyclic DAG.
 */
export function validateWorkflowManifest(raw: unknown): WorkflowManifestValidationResult {
  const normalized = normalizeRawWorkflowObject(raw);
  const parsed = WorkflowDefinitionSchema.safeParse(normalized);

  if (!parsed.success) {
    return {
      valid: false,
      executionOrder: [],
      schemaErrors: parsed.error.issues.map((issue) => ({
        path: issue.path.join('.') || '$root',
        message: issue.message,
      })),
      dagDiagnostics: [],
    };
  }

  const semanticErrors: Array<{ path: string; message: string }> = [];
  parsed.data.steps.forEach((step, idx) => {
    validateStepBuiltinTools(step, `steps[${idx}]`, semanticErrors);
  });
  semanticErrors.push(...validateWorkflowHooks(parsed.data));

  const dag = validateWorkflowDag(parsed.data);
  if (semanticErrors.length > 0 || !dag.valid) {
    return {
      valid: false,
      definition: parsed.data,
      executionOrder: [],
      schemaErrors: semanticErrors,
      dagDiagnostics: dag.valid ? [] : dag.diagnostics,
    };
  }

  return {
    valid: true,
    definition: parsed.data,
    executionOrder: dag.executionOrder,
    schemaErrors: [],
    dagDiagnostics: [],
  };
}

/**
 * Parses a YAML or JSON seedance-studio/v1 workflow manifest and runs full Zod + DAG validation.
 */
export function parseWorkflowManifest(source: string): WorkflowManifestValidationResult {
  let raw: unknown;
  try {
    raw = parseYaml(source);
  } catch (err) {
    return {
      valid: false,
      executionOrder: [],
      schemaErrors: [
        {
          path: '$parse',
          message: err instanceof Error ? err.message : 'Invalid YAML/JSON workflow manifest',
        },
      ],
      dagDiagnostics: [],
    };
  }
  return validateWorkflowManifest(raw);
}

/**
 * Serializes a validated WorkflowDefinition to canonical YAML.
 */
export function serializeWorkflowYaml(definition: WorkflowDefinition): string {
  const validated = WorkflowDefinitionSchema.parse(definition);
  return stringifyYaml(validated, { lineWidth: 100 });
}
