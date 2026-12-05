import type { FastifyInstance, FastifyRequest } from 'fastify';
import { buildOpenApiDocument, serializeOpenApiYaml } from '../openapi/generator.js';
import type { StudioService } from '../services/studio-service.js';

export function resolveRequestOrigin(
  request: FastifyRequest,
  publicBaseUrl?: string
): string {
  if (publicBaseUrl && publicBaseUrl.trim()) {
    return publicBaseUrl.replace(/\/+$/, '');
  }
  const forwardedProto =
    typeof request.headers['x-forwarded-proto'] === 'string'
      ? request.headers['x-forwarded-proto'].split(',')[0]?.trim().toLowerCase()
      : undefined;
  const reqProto = (request.protocol || 'http').toLowerCase();
  const proto =
    forwardedProto === 'http' || forwardedProto === 'https'
      ? forwardedProto
      : reqProto === 'https'
        ? 'https'
        : 'http';

  const rawHost = typeof request.headers.host === 'string' ? request.headers.host.trim() : '';
  const isValidHost =
    /^[a-zA-Z0-9.-]+(?::\d{1,5})?$/.test(rawHost) ||
    /^\[[0-9a-fA-F:]+\](?::\d{1,5})?$/.test(rawHost);
  const host = isValidHost ? rawHost : '127.0.0.1:4173';
  return `${proto}://${host}`;
}

export function registerHealthAndOpenApiRoutes(
  app: FastifyInstance,
  service: StudioService
): void {
  app.get('/api/health', async () => {
    return service.getHealth();
  });

  app.get('/api/openapi.json', async (request, reply) => {
    const origin = resolveRequestOrigin(request, service.config.publicBaseUrl);
    const doc = buildOpenApiDocument({ serverUrl: origin });
    reply.header('Content-Type', 'application/json; charset=utf-8');
    return doc;
  });

  app.get('/api/openapi.yaml', async (request, reply) => {
    const origin = resolveRequestOrigin(request, service.config.publicBaseUrl);
    const doc = buildOpenApiDocument({ serverUrl: origin });
    const yamlText = serializeOpenApiYaml(doc);
    reply.header('Content-Type', 'application/yaml; charset=utf-8');
    return reply.send(yamlText);
  });
}
