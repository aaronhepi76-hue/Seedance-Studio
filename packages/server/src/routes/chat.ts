import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ChatComposerRequestSchema, type ChatSseEvent } from '../chat/types.js';
import { collectEnvSecrets, mapErrorToHttpResponse, redactSecrets } from '../errors.js';
import type { StudioService } from '../services/studio-service.js';

const UndoChatBodySchema = z.object({
  snapshotId: z.string().optional(),
});

export function registerChatRoutes(app: FastifyInstance, service: StudioService): void {
  app.get<{ Params: { id: string } }>('/api/projects/:id/chat', async (request) => {
    return service.chatComposer.getHistory(request.params.id);
  });

  app.post<{ Params: { id: string } }>('/api/projects/:id/chat', async (request, reply) => {
    const parsed = ChatComposerRequestSchema.parse(request.body ?? {});
    const headerApiKey =
      typeof request.headers['x-llm-api-key'] === 'string'
        ? request.headers['x-llm-api-key'].trim()
        : undefined;

    const accept = String(request.headers.accept ?? '').toLowerCase();
    const useSse =
      parsed.stream === true ||
      (parsed.stream !== false && accept.includes('text/event-stream'));

    // Ensure project exists before hijacking SSE stream
    service.requireProject(request.params.id);

    if (!useSse) {
      return service.composeChat(request.params.id, parsed, {
        headerApiKey,
        stream: false,
      });
    }

    // SSE Mode via Fastify reply.hijack()
    reply.hijack();
    const rawRes = reply.raw;
    const originHeader = request.headers.origin;
    rawRes.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': originHeader || '*',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, Accept, X-LLM-API-Key',
    });

    const abortController = new AbortController();
    rawRes.once('close', () => {
      if (!rawRes.writableEnded) {
        abortController.abort();
      }
    });

    const writeEvent = (evt: ChatSseEvent) => {
      if (rawRes.writableEnded || rawRes.destroyed) return;
      rawRes.write(`event: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`);
    };

    try {
      await service.composeChat(request.params.id, parsed, {
        headerApiKey,
        stream: true,
        signal: abortController.signal,
        onEvent: writeEvent,
      });
    } catch (err) {
      const extraSecrets = [
        ...collectEnvSecrets(service.config.env),
        ...(parsed.apiKey ? [parsed.apiKey] : []),
        ...(headerApiKey ? [headerApiKey] : []),
      ];
      const mapped = mapErrorToHttpResponse(err, extraSecrets);
      writeEvent({
        type: 'error',
        code: mapped.body.error.code,
        message: redactSecrets(mapped.body.error.message, extraSecrets),
        retryable: mapped.statusCode >= 500 || mapped.statusCode === 429,
      });
    } finally {
      if (!rawRes.writableEnded && !rawRes.destroyed) {
        rawRes.end();
      }
    }
  });

  app.post<{ Params: { id: string; actionId: string } }>(
    '/api/projects/:id/chat/actions/:actionId/apply',
    async (request) => {
      return service.locks.runExclusive(request.params.id, () =>
        service.chatComposer.applyProposedAction(request.params.id, request.params.actionId)
      );
    }
  );

  app.post<{ Params: { id: string } }>('/api/projects/:id/chat/undo', async (request) => {
    const body = UndoChatBodySchema.parse(request.body ?? {});
    return service.locks.runExclusive(request.params.id, () =>
      service.chatComposer.undoToSnapshot(request.params.id, body.snapshotId)
    );
  });
}
