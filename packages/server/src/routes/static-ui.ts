import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import fastifyStatic from '@fastify/static';
import type { FastifyInstance } from 'fastify';
import type { StudioService } from '../services/studio-service.js';

const FALLBACK_MANIFEST = {
  name: 'Seedance Director Studio',
  short_name: 'Seedance',
  description: 'Screenplay-to-shot-by-shot AI production studio for Seedance 2.0 & 2.5.',
  start_url: '/',
  display: 'standalone',
  background_color: '#0e0f12',
  theme_color: '#1b1d24',
  icons: [
    {
      src: '/icons/icon.svg',
      sizes: 'any',
      type: 'image/svg+xml',
      purpose: 'any maskable',
    },
    {
      src: '/icons/icon-192.svg',
      sizes: '192x192',
      type: 'image/svg+xml',
      purpose: 'any maskable',
    },
    {
      src: '/icons/icon-512.svg',
      sizes: '512x512',
      type: 'image/svg+xml',
      purpose: 'any maskable',
    },
  ],
  share_target: {
    action: '/share-intake',
    method: 'POST',
    enctype: 'multipart/form-data',
    params: {
      title: 'title',
      text: 'text',
      url: 'url',
      files: [
        {
          name: 'files',
          accept: [
            '.fountain',
            '.fdx',
            '.txt',
            '.md',
            'text/plain',
            'image/*',
            'video/*',
            'audio/*',
          ],
        },
      ],
    },
  },
};

const FALLBACK_SW_JS = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
`;

const FALLBACK_INDEX_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Seedance Director Studio</title>
    <link rel="manifest" href="/manifest.webmanifest" />
  </head>
  <body>
    <main>
      <h1>Seedance Director Studio API</h1>
      <p>The Studio backend server is running. Build <code>apps/studio</code> to enable the full visual interface.</p>
      <ul>
        <li><a href="/api/health">/api/health</a></li>
        <li><a href="/api/openapi.json">/api/openapi.json</a></li>
        <li><a href="/api/openapi.yaml">/api/openapi.yaml</a></li>
        <li><a href="/manifest.webmanifest">/manifest.webmanifest</a></li>
      </ul>
    </main>
  </body>
</html>
`;

function extractPathname(rawUrl: string): string {
  const qIdx = rawUrl.indexOf('?');
  return qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
}

function hasUnsafeUrlPath(rawUrl: string): boolean {
  const rawPath = extractPathname(rawUrl);
  const lowerRaw = rawPath.toLowerCase();

  if (
    rawPath.includes('\0') ||
    lowerRaw.includes('%00') ||
    rawPath.includes('\\') ||
    lowerRaw.includes('%5c')
  ) {
    return true;
  }

  for (const seg of lowerRaw.split('/')) {
    if (seg === '..' || seg === '%2e%2e' || seg === '.%2e' || seg === '%2e.') {
      return true;
    }
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return true;
  }

  if (decoded.includes('\0') || decoded.includes('\\')) {
    return true;
  }

  for (const seg of decoded.split('/')) {
    if (seg === '..') {
      return true;
    }
  }

  return false;
}

function isReservedApiPath(rawUrl: string): boolean {
  const rawPath = extractPathname(rawUrl);
  let decoded = rawPath;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    decoded = rawPath;
  }
  const normalized = decoded.toLowerCase();
  return (
    normalized === '/api' ||
    normalized.startsWith('/api/') ||
    normalized === '/mcp' ||
    normalized.startsWith('/mcp/') ||
    normalized === '/share-intake' ||
    normalized.startsWith('/share-intake/')
  );
}

export async function registerStaticUiRoutes(
  app: FastifyInstance,
  service: StudioService
): Promise<void> {
  const distDir = service.config.studioDistDir;
  const hasBuiltUi = existsSync(path.join(distDir, 'index.html'));

  // Always serve /manifest.webmanifest with exact application/manifest+json Content-Type
  app.get('/manifest.webmanifest', async (_request, reply) => {
    const diskManifest = path.join(distDir, 'manifest.webmanifest');
    reply.header('Content-Type', 'application/manifest+json; charset=utf-8');
    if (hasBuiltUi && existsSync(diskManifest)) {
      return reply.send(readFileSync(diskManifest, 'utf8'));
    }
    return reply.send(JSON.stringify(FALLBACK_MANIFEST, null, 2));
  });

  // Always serve /sw.js with exact application/javascript Content-Type
  app.get('/sw.js', async (_request, reply) => {
    const diskSw = path.join(distDir, 'sw.js');
    reply.header('Content-Type', 'application/javascript; charset=utf-8');
    reply.header('Service-Worker-Allowed', '/');
    if (hasBuiltUi && existsSync(diskSw)) {
      return reply.send(readFileSync(diskSw, 'utf8'));
    }
    return reply.send(FALLBACK_SW_JS);
  });

  if (hasBuiltUi) {
    await app.register(fastifyStatic, {
      root: distDir,
      prefix: '/',
      wildcard: false,
      globIgnore: ['manifest.webmanifest', 'sw.js'],
    });
  } else {
    app.get('/', async (_request, reply) => {
      reply.header('Content-Type', 'text/html; charset=utf-8');
      return reply.send(FALLBACK_INDEX_HTML);
    });
  }

  // SPA fallback: NEVER serve traversal paths or swallow /api/*, /mcp*, or /share-intake*!
  app.setNotFoundHandler(async (request, reply) => {
    if (hasUnsafeUrlPath(request.url)) {
      return reply.code(400).send({
        error: {
          code: 'PATH_TRAVERSAL',
          message: 'Invalid request path',
        },
      });
    }

    if (isReservedApiPath(request.url) || request.method !== 'GET') {
      return reply.code(404).send({
        error: {
          code: 'NOT_FOUND',
          message: `Route not found: ${request.method} ${request.url}`,
        },
      });
    }

    reply.header('Content-Type', 'text/html; charset=utf-8');
    if (hasBuiltUi) {
      return reply.send(readFileSync(path.join(distDir, 'index.html'), 'utf8'));
    }
    return reply.send(FALLBACK_INDEX_HTML);
  });
}
