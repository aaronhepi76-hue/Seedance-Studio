import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { StudioService } from '../services/studio-service.js';

const RenderTimelineBodySchema = z.object({
  format: z.enum(['mp4', 'otio', 'fcpxml', 'edl', 'srt']).default('mp4'),
  resolution: z.enum(['480p', '720p', '1080p']).optional(),
  fps: z.number().int().min(12).max(60).optional(),
  preset: z.enum(['ultrafast', 'veryfast', 'fast', 'medium']).optional(),
});

export function registerTimelineRoutes(app: FastifyInstance, service: StudioService): void {
  app.get<{ Params: { id: string } }>('/api/projects/:id/timeline', async (request) => {
    return service.getProjectTimeline(request.params.id);
  });

  app.post<{ Params: { id: string } }>('/api/projects/:id/timeline/edit', async (request) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    return service.editProjectTimeline(request.params.id, body);
  });

  app.post<{ Params: { id: string } }>('/api/projects/:id/timeline/render', async (request) => {
    const body = RenderTimelineBodySchema.parse(request.body ?? {});
    return service.renderTimeline(request.params.id, body);
  });
}
