import type { WorkflowDefinition } from '../schemas/index.js';
import { deepClone } from '../utils/id.js';
import { BUILTIN_WORKFLOWS } from './builtins.js';
import {
  parseWorkflowManifest,
  validateWorkflowManifest,
  type WorkflowManifestValidationResult,
} from './parser.js';

export interface WorkflowListFilter {
  tag?: string;
  model?: string;
  builtInOnly?: boolean;
}

/**
 * Registry preloaded with all 10 built-in Seedance workflows plus dynamic registration
 * of custom YAML/JSON workflow plugins.
 */
export class WorkflowRegistry {
  private readonly store = new Map<string, WorkflowDefinition>();

  constructor(preloadBuiltins = true) {
    if (preloadBuiltins) {
      for (const wf of BUILTIN_WORKFLOWS) {
        const res = validateWorkflowManifest(wf);
        if (!res.valid || !res.definition) {
          throw new Error(
            `Built-in workflow "${wf.metadata.id}" failed validation: ${JSON.stringify(res)}`
          );
        }
        this.store.set(res.definition.metadata.id, deepClone(res.definition));
      }
    }
  }

  public list(filter?: WorkflowListFilter): WorkflowDefinition[] {
    let items = Array.from(this.store.values());
    if (filter?.tag) {
      const t = filter.tag.toLowerCase();
      items = items.filter((w) => w.metadata.tags.some((wt) => wt.toLowerCase() === t));
    }
    if (filter?.model) {
      const m = filter.model.toLowerCase();
      items = items.filter(
        (w) =>
          !w.metadata.compatibleModels ||
          w.metadata.compatibleModels.some((cm) => cm.toLowerCase().includes(m))
      );
    }
    if (filter?.builtInOnly) {
      items = items.filter((w) => w.metadata.builtIn === true);
    }
    return items.map((w) => deepClone(w));
  }

  public get(workflowId: string): WorkflowDefinition | undefined {
    const hit = this.store.get(workflowId);
    return hit ? deepClone(hit) : undefined;
  }

  public has(workflowId: string): boolean {
    return this.store.has(workflowId);
  }

  public registerFromManifest(manifestYamlOrJson: string): WorkflowManifestValidationResult {
    const res = parseWorkflowManifest(manifestYamlOrJson);
    if (res.valid && res.definition) {
      this.store.set(res.definition.metadata.id, deepClone(res.definition));
    }
    return res;
  }

  public registerDefinition(rawDefinition: unknown): WorkflowManifestValidationResult {
    const res = validateWorkflowManifest(rawDefinition);
    if (res.valid && res.definition) {
      this.store.set(res.definition.metadata.id, deepClone(res.definition));
    }
    return res;
  }

  public unregister(workflowId: string): boolean {
    return this.store.delete(workflowId);
  }
}

export function createDefaultWorkflowRegistry(): WorkflowRegistry {
  return new WorkflowRegistry(true);
}
