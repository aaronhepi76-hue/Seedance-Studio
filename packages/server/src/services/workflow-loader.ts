import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import {
  parseWorkflowManifest,
  type WorkflowDefinition,
  type WorkflowRegistry,
} from '@seedance/core';

export interface WorkflowLoadSummary {
  loadedFromDisk: string[];
  loadedFromStore: string[];
  warnings: string[];
}

const WORKFLOW_FILE_RE = /\.(sdworkflow\.(ya?ml|json)|ya?ml|json)$/i;

function isContainedInRoot(candidate: string, rootReal: string): boolean {
  const rel = path.relative(rootReal, candidate);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function walkWorkflowFiles(
  rootDir: string,
  rootReal: string,
  currentDir: string,
  out: string[],
  warnings: string[]
): void {
  let entries;
  try {
    entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
  } catch (err) {
    warnings.push(
      `Unable to read workflows directory "${currentDir}": ${err instanceof Error ? err.message : String(err)}`
    );
    return;
  }

  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const fullPath = path.join(currentDir, entry.name);
    let realTarget: string;
    try {
      realTarget = realpathSync(fullPath);
    } catch {
      continue;
    }
    if (!isContainedInRoot(realTarget, rootReal)) {
      warnings.push(`Skipped workflow path escaping workflowsDir: "${path.relative(rootDir, fullPath)}"`);
      continue;
    }
    if (entry.isDirectory()) {
      walkWorkflowFiles(rootDir, rootReal, fullPath, out, warnings);
    } else if (entry.isFile() && WORKFLOW_FILE_RE.test(entry.name)) {
      out.push(fullPath);
    }
  }
}

/**
 * Auto-discovers workflow manifests recursively in `workflowsDir` (if present on disk)
 * and hydrates custom workflows persisted in SQLite into `WorkflowRegistry`.
 */
export function hydrateWorkflowRegistry(
  registry: WorkflowRegistry,
  workflowsDir: string,
  customWorkflowsFromStore: readonly WorkflowDefinition[]
): WorkflowLoadSummary {
  const loadedFromDisk: string[] = [];
  const loadedFromStore: string[] = [];
  const warnings: string[] = [];

  if (existsSync(workflowsDir)) {
    let rootReal: string | undefined;
    try {
      rootReal = realpathSync(workflowsDir);
    } catch (err) {
      warnings.push(
        `Unable to resolve workflowsDir "${workflowsDir}": ${err instanceof Error ? err.message : String(err)}`
      );
    }

    const files: string[] = [];
    if (rootReal) {
      walkWorkflowFiles(workflowsDir, rootReal, workflowsDir, files, warnings);
    }

    for (const fullPath of files) {
      const relLabel = path.relative(workflowsDir, fullPath);
      try {
        const raw = readFileSync(fullPath, 'utf8');
        const parsed = parseWorkflowManifest(raw);
        if (parsed.valid && parsed.definition) {
          registry.registerDefinition(parsed.definition);
          loadedFromDisk.push(parsed.definition.metadata.id);
        } else {
          warnings.push(
            `Skipped invalid workflow file "${relLabel}": ${[
              ...parsed.schemaErrors.map((e) => `${e.path}: ${e.message}`),
              ...parsed.dagDiagnostics.map((d) => d.message),
            ].join('; ')}`
          );
        }
      } catch (err) {
        warnings.push(
          `Failed reading workflow file "${relLabel}": ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }

  for (const def of customWorkflowsFromStore) {
    try {
      const existing = registry.get(def.metadata.id);
      if (existing?.metadata.builtIn === true) {
        warnings.push(
          `Skipped custom workflow "${def.metadata.id}" from store: cannot override built-in workflow`
        );
        continue;
      }
      const hydratedDef: WorkflowDefinition = {
        ...def,
        metadata: {
          ...def.metadata,
          builtIn: false,
        },
      };
      const res = registry.registerDefinition(hydratedDef);
      if (res.valid) {
        loadedFromStore.push(hydratedDef.metadata.id);
      } else {
        warnings.push(
          `Skipped invalid custom workflow "${def.metadata.id}" from store: ${[
            ...res.schemaErrors.map((e) => `${e.path}: ${e.message}`),
            ...res.dagDiagnostics.map((d) => d.message),
          ].join('; ')}`
        );
      }
    } catch (err) {
      warnings.push(
        `Failed hydrating custom workflow "${def.metadata.id}": ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  return {
    loadedFromDisk,
    loadedFromStore,
    warnings,
  };
}
