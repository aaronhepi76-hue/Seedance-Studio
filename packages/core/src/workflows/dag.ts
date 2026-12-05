import type { WorkflowDefinition, WorkflowStep } from '../schemas/index.js';

export type WorkflowDagDiagnosticCode =
  | 'DUPLICATE_STEP_ID'
  | 'UNKNOWN_DEPENDENCY'
  | 'SELF_CYCLE'
  | 'CYCLIC_DAG';

export interface WorkflowDagDiagnostic {
  code: WorkflowDagDiagnosticCode;
  stepId?: string;
  cyclePath?: string[];
  message: string;
}

export interface WorkflowDagValidationResult {
  valid: boolean;
  executionOrder: string[];
  diagnostics: WorkflowDagDiagnostic[];
}

export class WorkflowDagError extends Error {
  public readonly code: WorkflowDagDiagnosticCode;
  public readonly cyclePath?: string[];

  constructor(
    code: WorkflowDagDiagnosticCode,
    message: string,
    cyclePath?: string[]
  ) {
    super(message);
    this.name = 'WorkflowDagError';
    this.code = code;
    this.cyclePath = cyclePath;
  }
}

/**
 * Validates step DAG structure, computes deterministic Kahn topological order
 * (breaking ties by original declaration index), and extracts exact cycle path via 3-color DFS (E19).
 */
export function validateWorkflowDag(
  definition: Pick<WorkflowDefinition, 'steps'>
): WorkflowDagValidationResult {
  const steps = definition.steps;
  const diagnostics: WorkflowDagDiagnostic[] = [];
  const indexById = new Map<string, number>();
  const stepById = new Map<string, WorkflowStep>();

  // 1. Duplicate ID check
  steps.forEach((step, idx) => {
    if (indexById.has(step.id)) {
      diagnostics.push({
        code: 'DUPLICATE_STEP_ID',
        stepId: step.id,
        message: `Duplicate workflow step ID "${step.id}".`,
      });
    } else {
      indexById.set(step.id, idx);
      stepById.set(step.id, step);
    }
  });

  if (diagnostics.length > 0) {
    return { valid: false, executionOrder: [], diagnostics };
  }

  // 2. Build adjacency & in-degree maps; check unknown deps and self-cycles
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const step of steps) {
    inDegree.set(step.id, 0);
    dependents.set(step.id, []);
  }

  for (const step of steps) {
    const deps = step.dependsOn ?? [];
    for (const dep of deps) {
      if (dep === step.id) {
        diagnostics.push({
          code: 'SELF_CYCLE',
          stepId: step.id,
          cyclePath: [step.id, step.id],
          message: `Step "${step.id}" cannot depend on itself (${step.id} -> ${step.id}).`,
        });
        continue;
      }
      if (!stepById.has(dep)) {
        diagnostics.push({
          code: 'UNKNOWN_DEPENDENCY',
          stepId: step.id,
          message: `Step "${step.id}" depends on unknown step "${dep}".`,
        });
        continue;
      }
      dependents.get(dep)!.push(step.id);
      inDegree.set(step.id, (inDegree.get(step.id) ?? 0) + 1);
    }
  }

  if (diagnostics.length > 0) {
    return { valid: false, executionOrder: [], diagnostics };
  }

  // 3. Deterministic Kahn topological sort (always pick lowest original declaration index)
  const ready: string[] = [];
  for (const step of steps) {
    if ((inDegree.get(step.id) ?? 0) === 0) {
      ready.push(step.id);
    }
  }

  const executionOrder: string[] = [];
  while (ready.length > 0) {
    ready.sort((a, b) => (indexById.get(a) ?? 0) - (indexById.get(b) ?? 0));
    const current = ready.shift()!;
    executionOrder.push(current);

    for (const nextId of dependents.get(current) ?? []) {
      const nextDeg = (inDegree.get(nextId) ?? 1) - 1;
      inDegree.set(nextId, nextDeg);
      if (nextDeg === 0) {
        ready.push(nextId);
      }
    }
  }

  if (executionOrder.length === steps.length) {
    return { valid: true, executionOrder, diagnostics: [] };
  }

  // 4. Exact cycle path reconstruction via 3-color DFS on dependency edges (step -> dep)
  // Edge direction: u -> dep means u waits on dep; cycle is reversed into execution cycle A -> B -> A
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map<string, number>();
  for (const s of steps) color.set(s.id, WHITE);

  let foundCycle: string[] | null = null;

  const dfs = (u: string, stack: string[]): boolean => {
    color.set(u, GRAY);
    stack.push(u);

    // Traverse outgoing edges (dependents: u must run before v)
    for (const v of dependents.get(u) ?? []) {
      const c = color.get(v) ?? WHITE;
      if (c === GRAY) {
        const startIdx = stack.indexOf(v);
        foundCycle = [...stack.slice(startIdx), v];
        return true;
      }
      if (c === WHITE) {
        if (dfs(v, stack)) return true;
      }
    }

    stack.pop();
    color.set(u, BLACK);
    return false;
  };

  for (const s of steps) {
    if (color.get(s.id) === WHITE) {
      if (dfs(s.id, [])) break;
    }
  }

  const cyclePath = foundCycle ?? steps.map((s) => s.id);
  diagnostics.push({
    code: 'CYCLIC_DAG',
    cyclePath,
    message: `Cyclic workflow dependency detected: ${cyclePath.join(' -> ')}.`,
  });

  return { valid: false, executionOrder: [], diagnostics };
}
