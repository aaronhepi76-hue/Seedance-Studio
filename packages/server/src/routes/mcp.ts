import { createStatelessMcpHandler } from '@seedance/mcp';
import type { FastifyInstance } from 'fastify';
import type { StudioService } from '../services/studio-service.js';

export function registerMcpRoutes(app: FastifyInstance, service: StudioService): void {
  const mcpHandler = createStatelessMcpHandler(service, {
    name: 'seedance-director-studio',
    version: '0.1.0',
  });

  app.route({
    method: ['POST', 'GET', 'DELETE', 'PUT', 'PATCH'],
    url: '/mcp',
    handler: async (request, reply) => {
      reply.hijack();
      const rawRes = reply.raw;
      const origin = request.headers.origin;
      rawRes.setHeader('Access-Control-Allow-Origin', origin || '*');
      rawRes.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version'
      );
      rawRes.setHeader('Access-Control-Allow-Methods', 'POST, GET, DELETE, OPTIONS');
      rawRes.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, MCP-Protocol-Version');

      await mcpHandler(request.raw, rawRes, request.body);
    },
  });
}
