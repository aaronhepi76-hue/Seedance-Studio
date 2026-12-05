import type { ApprovalDecision } from '@seedance/core';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { StudioService } from '../services/studio-service.js';
import { parseOptionalQueryString } from './query-utils.js';

const RunWorkflowBodySchema = z.object({
  inputs: z.record(z.string(), z.unknown()).optional(),
  dryRun: z.boolean().optional(),
  resumeExecutionId: z.string().optional(),
  gateDecision: z
    .object({
      stepId: z.string().min(1),
      approved: z.boolean(),
      payload: z.unknown().optional(),
      note: z.string().optional(),
      reason: z.string().optional(),
    })
    .optional(),
});

export function registerWorkflowRoutes(app: FastifyInstance, service: StudioService): void {
  app.get<{
    Querystring: { tag?: unknown; model?: unknown; builtInOnly?: unknown };
  }>('/api/workflows', async (request) => {
    const tag = parseOptionalQueryString(request.query.tag, 'tag');
    const model = parseOptionalQueryString(request.query.model, 'model');
    const builtInOnlyRaw = parseOptionalQueryString(request.query.builtInOnly, 'builtInOnly');
    return service.listWorkflows({
      tag,
      model,
      builtInOnly: builtInOnlyRaw === 'true',
    });
  });

  app.post('/api/workflows', async (request, reply) => {
    const raw = request.body;
    let result;
    if (typeof raw === 'string') {
      result = service.registerWorkflow({ manifest: raw });
    } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const obj = raw as Record<string, unknown>;
      if (typeof obj['manifest'] === 'string') {
        result = service.registerWorkflow({ manifest: obj['manifest'] });
      } else if (typeof obj['workflowYaml'] === 'string') {
        result = service.registerWorkflow({ manifest: obj['workflowYaml'] });
      } else if (typeof obj['yaml'] === 'string') {
        result = service.registerWorkflow({ manifest: obj['yaml'] });
      } else if (typeof obj['content'] === 'string') {
        result = service.registerWorkflow({ manifest: obj['content'] });
      } else if (obj['definition'] && typeof obj['definition'] === 'object') {
        result = service.registerWorkflow({ definition: obj['definition'] });
      } else {
        // Direct workflow JSON object
        result = service.registerWorkflow({ definition: obj });
      }
    } else {
      result = service.registerWorkflow({});
    }
    return reply.code(201).send(result);
  });

  app.post<{ Params: { id: string; workflowId: string } }>(
    '/api/projects/:id/workflows/:workflowId/run',
    async (request) => {
      const body = RunWorkflowBodySchema.parse(request.body ?? {});
      const trace = await service.runWorkflow(request.params.id, request.params.workflowId, {
        inputs: body.inputs,
        dryRun: body.dryRun,
        resumeExecutionId: body.resumeExecutionId,
        gateDecision: body.gateDecision as ApprovalDecision | undefined,
      });
      return {
        ...trace,
        steps: trace.stepTraces,
      };
    }
  );
}
