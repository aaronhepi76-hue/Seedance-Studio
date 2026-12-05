import {
  AudioModeSchema,
  GlobalStyleSchema,
  SceneSchema,
  ScreenplayFormatSourceSchema,
  ShotSchema,
  VisualBibleSchema,
} from '@seedance/core';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { StudioService } from '../services/studio-service.js';
import { parseOptionalQueryString } from './query-utils.js';

const CreateProjectBodySchema = z.object({
  title: z.string().optional(),
  targetModelProfile: z.string().optional(),
  formatSource: ScreenplayFormatSourceSchema.optional(),
  rawScreenplay: z.string().optional(),
  globalStyle: GlobalStyleSchema.partial().optional(),
});

const PatchProjectBodySchema = z.object({
  title: z.string().optional(),
  targetModelProfile: z.string().optional(),
  rawScreenplay: z.string().optional(),
  globalStyle: GlobalStyleSchema.partial().optional(),
  visualBible: VisualBibleSchema.optional(),
  scenes: z.array(SceneSchema).optional(),
  shots: z.array(ShotSchema).optional(),
  activeWorkflowIds: z.array(z.string()).optional(),
});

const ParseScreenplayBodySchema = z.object({
  content: z.string().min(1),
  format: z.enum(['auto', 'fountain', 'fdx', 'markdown', 'plaintext']).optional(),
  filename: z.string().optional(),
});

const GenerateShotsBodySchema = z.object({
  targetModel: z.string().optional(),
  targetModelProfile: z.string().optional(),
  providerId: z.string().optional(),
  sceneIds: z.array(z.string()).optional(),
  pacing: z.string().optional(),
  audioMode: AudioModeSchema.optional(),
});

const CompileShotBodySchema = z
  .object({
    modelProfileId: z.string().optional(),
    providerId: z.string().optional(),
    audioMode: AudioModeSchema.optional(),
    autoWorkaround: z.boolean().optional(),
    autoFix: z.boolean().optional(),
    whiteModelTagStyle: z.enum(['en', 'zh']).optional(),
  })
  .passthrough();

const ValidateShotBodySchema = z
  .object({
    modelProfileId: z.string().optional(),
    providerId: z.string().optional(),
    audioMode: AudioModeSchema.optional(),
    autoFix: z.boolean().optional(),
    framingStrategy: z.enum(['omni_workaround', 'two_pass']).optional(),
  })
  .passthrough();

function parseOptionalBoolQuery(val: unknown, fieldName: string): boolean | undefined {
  if (val === undefined) return undefined;
  if (typeof val === 'boolean') return val;
  const str = parseOptionalQueryString(val, fieldName);
  if (str === 'false' || str === '0') return false;
  if (str === 'true' || str === '1') return true;
  return undefined;
}

export function registerProjectRoutes(app: FastifyInstance, service: StudioService): void {
  app.post('/api/projects', async (request, reply) => {
    const body = CreateProjectBodySchema.parse(request.body ?? {});
    const project = service.createProject(body);
    return reply.code(201).send({ project });
  });

  app.get('/api/projects', async () => {
    return { projects: service.listProjects() };
  });

  app.get<{
    Params: { id: string };
    Querystring: { includeAst?: unknown; includeShots?: unknown; includeTimeline?: unknown };
  }>('/api/projects/:id', async (request) => {
    const project = service.getProjectState(request.params.id, {
      includeAst: parseOptionalBoolQuery(request.query.includeAst, 'includeAst'),
      includeShots: parseOptionalBoolQuery(request.query.includeShots, 'includeShots'),
      includeTimeline: parseOptionalBoolQuery(request.query.includeTimeline, 'includeTimeline'),
    });
    return { project };
  });

  app.patch<{ Params: { id: string } }>('/api/projects/:id', async (request) => {
    const body = PatchProjectBodySchema.parse(request.body ?? {});
    const project = await service.updateProject(request.params.id, body);
    return { project };
  });

  app.delete<{ Params: { id: string } }>('/api/projects/:id', async (request) => {
    return service.deleteProject(request.params.id);
  });

  app.post<{ Params: { id: string } }>(
    '/api/projects/:id/screenplay/parse',
    async (request) => {
      const body = ParseScreenplayBodySchema.parse(request.body ?? {});
      return service.parseProjectScreenplay(request.params.id, body);
    }
  );

  app.post<{ Params: { id: string } }>(
    '/api/projects/:id/shots/generate',
    async (request) => {
      const body = GenerateShotsBodySchema.parse(request.body ?? {});
      return service.generateProjectShots(request.params.id, body);
    }
  );

  app.post<{ Params: { id: string; shotId: string } }>(
    '/api/projects/:id/shots/:shotId/compile',
    async (request) => {
      const body = CompileShotBodySchema.parse(request.body ?? {});
      return service.compileProjectShot(request.params.id, request.params.shotId, body);
    }
  );

  app.post<{ Params: { id: string; shotId: string } }>(
    '/api/projects/:id/shots/:shotId/validate',
    async (request) => {
      const body = ValidateShotBodySchema.parse(request.body ?? {});
      return service.validateProjectShot(request.params.id, request.params.shotId, body);
    }
  );
}
