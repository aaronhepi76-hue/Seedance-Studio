import cors from '@fastify/cors';
import formbody from '@fastify/formbody';
import multipart from '@fastify/multipart';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  resolveStudioConfig,
  type ResolvedStudioConfig,
  type StudioServerOptions,
} from './config.js';
import { collectEnvSecrets, mapErrorToHttpResponse } from './errors.js';
import { registerChatRoutes } from './routes/chat.js';
import { registerDawRoutes } from './routes/daw.js';
import { registerHealthAndOpenApiRoutes } from './routes/health-openapi.js';
import { registerMcpRoutes } from './routes/mcp.js';
import { registerMediaAndAssetRoutes } from './routes/media-assets.js';
import { registerMobileBridgeRoutes } from './routes/mobile-bridge.js';
import { registerPluginRoutes } from './routes/plugins.js';
import { registerProjectRoutes } from './routes/projects.js';
import { registerStaticUiRoutes } from './routes/static-ui.js';
import { registerTimelineRoutes } from './routes/timeline.js';
import { registerWorkflowRoutes } from './routes/workflows.js';
import { StudioService } from './services/studio-service.js';

export interface StudioServerInstance {
  app: FastifyInstance;
  service: StudioService;
  config: ResolvedStudioConfig;
  close: () => Promise<void>;
}

export interface StartedStudioServer extends StudioServerInstance {
  address: string;
  port: number;
}

export async function createStudioServer(
  options?: StudioServerOptions
): Promise<StudioServerInstance> {
  const config = resolveStudioConfig(options);
  const service = new StudioService({
    config,
    llmFetchImpl: options?.llmFetchImpl,
    mediaFetchImpl: options?.mediaFetchImpl,
  });

  const app = Fastify({
    logger: options?.logger
      ? {
          redact: {
            paths: [
              'req.headers.authorization',
              'req.headers["x-llm-api-key"]',
              'req.headers["x-api-key"]',
              'req.headers["x-goog-api-key"]',
              'req.headers["x-pairing-code"]',
            ],
            censor: '[REDACTED]',
          },
        }
      : false,
    bodyLimit: 50 * 1024 * 1024,
    forceCloseConnections: true,
  });

  await app.register(cors, {
    origin: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Accept',
      'Authorization',
      'Range',
      'X-LLM-API-Key',
      'X-Pairing-Code',
      'Mcp-Session-Id',
      'MCP-Protocol-Version',
    ],
    exposedHeaders: [
      'Content-Range',
      'Accept-Ranges',
      'ETag',
      'Content-Disposition',
      'Mcp-Session-Id',
      'MCP-Protocol-Version',
    ],
  });

  await app.register(formbody, {
    bodyLimit: 5 * 1024 * 1024,
  });

  await app.register(multipart, {
    limits: {
      fileSize: 100 * 1024 * 1024,
      files: 10,
      fields: 50,
      fieldSize: 5 * 1024 * 1024,
    },
  });

  // Support YAML and plain text request bodies (e.g., POST /api/workflows)
  for (const textType of ['text/yaml', 'application/yaml', 'application/x-yaml', 'text/plain']) {
    app.addContentTypeParser(textType, { parseAs: 'string' }, (_req, body, done) => {
      done(null, body);
    });
  }

  // Support raw binary uploads (e.g., POST /api/assets/ingest, POST /daw/import-mixdown)
  for (const binType of [
    'application/octet-stream',
    'audio/wav',
    'audio/x-wav',
    'audio/mpeg',
    'image/png',
    'image/jpeg',
    'image/webp',
    'video/mp4',
  ]) {
    app.addContentTypeParser(binType, { parseAs: 'buffer' }, (_req, body, done) => {
      done(null, body);
    });
  }

  // Global structured error handler (redacts secrets, never leaks stack traces)
  app.setErrorHandler((err, request, reply) => {
    const headerApiKey =
      typeof request.headers['x-llm-api-key'] === 'string'
        ? request.headers['x-llm-api-key']
        : undefined;
    const bodyObj =
      request.body && typeof request.body === 'object' && !Array.isArray(request.body)
        ? (request.body as Record<string, unknown>)
        : undefined;
    const bodyApiKey = typeof bodyObj?.['apiKey'] === 'string' ? bodyObj['apiKey'] : undefined;
    const providerOpts =
      bodyObj?.['providerOptions'] &&
      typeof bodyObj['providerOptions'] === 'object' &&
      !Array.isArray(bodyObj['providerOptions'])
        ? (bodyObj['providerOptions'] as Record<string, unknown>)
        : undefined;
    const providerSecrets = [
      providerOpts?.['apiKey'],
      providerOpts?.['token'],
      providerOpts?.['secretKey'],
    ].filter((s): s is string => typeof s === 'string' && s.trim().length > 0);

    const mapped = mapErrorToHttpResponse(err, [
      ...collectEnvSecrets(config.env),
      ...[headerApiKey, bodyApiKey, ...providerSecrets].filter((s): s is string => Boolean(s)),
    ]);
    return reply.code(mapped.statusCode).send(mapped.body);
  });

  // Register all routes
  registerHealthAndOpenApiRoutes(app, service);
  registerPluginRoutes(app, service);
  registerProjectRoutes(app, service);
  registerWorkflowRoutes(app, service);
  registerMediaAndAssetRoutes(app, service);
  registerTimelineRoutes(app, service);
  registerDawRoutes(app, service);
  registerChatRoutes(app, service);
  registerMobileBridgeRoutes(app, service);
  registerMcpRoutes(app, service);
  await registerStaticUiRoutes(app, service);

  // Clean shutdown: disconnect DAW connectors and close SQLite
  let closed = false;
  app.addHook('onClose', async () => {
    if (closed) return;
    closed = true;
    await service.close();
  });

  const close = async () => {
    await app.close();
    if (!closed) {
      closed = true;
      await service.close();
    }
  };

  return { app, service, config, close };
}

export async function startStudioServer(
  options?: StudioServerOptions
): Promise<StartedStudioServer> {
  const instance = await createStudioServer(options);
  const address = await instance.app.listen({
    host: instance.config.host,
    port: instance.config.port,
  });

  const addrInfo = instance.app.server.address();
  const actualPort =
    addrInfo && typeof addrInfo === 'object' ? addrInfo.port : instance.config.port;

  return {
    ...instance,
    address,
    port: actualPort,
  };
}
