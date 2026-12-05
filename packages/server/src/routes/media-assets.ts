import { createReadStream } from 'node:fs';
import {
  MediaKindSchema,
  type MediaGenerationRequest,
  type MediaKind,
} from '@seedance/core';
import type { FastifyInstance } from 'fastify';
import { badRequest } from '../errors.js';
import { isValidHttpMediaType, parseHttpRange } from '../services/asset-storage.js';
import type { StudioService } from '../services/studio-service.js';
import {
  isPlainObjectRecord,
  parseOptionalBodyString,
  parseOptionalQueryString,
} from './query-utils.js';

export function registerMediaAndAssetRoutes(
  app: FastifyInstance,
  service: StudioService
): void {
  app.get<{ Querystring: { kind?: unknown } }>('/api/media/providers', async (request) => {
    const kindRaw = parseOptionalQueryString(request.query.kind, 'kind');
    const kind = kindRaw ? MediaKindSchema.parse(kindRaw) : undefined;
    return service.listMediaProviders(kind);
  });

  app.post<{ Params: { id: string } }>(
    '/api/projects/:id/media/generate',
    async (request, reply) => {
      const body = (request.body ?? {}) as Partial<MediaGenerationRequest> & {
        fallbackToLocal?: boolean;
      };
      const job = await service.generateMedia(request.params.id, body);
      const isPending =
        job.status === 'queued' ||
        job.status === 'in_progress' ||
        job.status === 'awaiting_handoff';
      return reply.code(isPending ? 202 : 201).send(job);
    }
  );

  app.get<{ Params: { jobId: string } }>('/api/media/jobs/:jobId', async (request) => {
    return service.getMediaJob(request.params.jobId);
  });

  app.post<{
    Querystring: {
      projectId?: unknown;
      shotId?: unknown;
      jobId?: unknown;
      kind?: unknown;
      filename?: unknown;
      mimeType?: unknown;
      sourceType?: unknown;
    };
  }>('/api/assets/ingest', async (request, reply) => {
    // Reject duplicate / non-string query parameters upfront across all ingest modes
    const queryProjectId = parseOptionalQueryString(request.query.projectId, 'projectId');
    const queryShotId = parseOptionalQueryString(request.query.shotId, 'shotId');
    const queryJobId = parseOptionalQueryString(request.query.jobId, 'jobId');
    const queryKindRaw = parseOptionalQueryString(request.query.kind, 'kind');
    const queryFilename = parseOptionalQueryString(request.query.filename, 'filename');
    const queryMimeType = parseOptionalQueryString(request.query.mimeType, 'mimeType');
    const querySourceType = parseOptionalQueryString(request.query.sourceType, 'sourceType');

    // Mode A: multipart/form-data
    if (request.isMultipart()) {
      const fields: Record<string, string> = {};
      let fileBuffer: Buffer | undefined;
      let fileFilename: string | undefined;
      let fileMimeType: string | undefined;

      for await (const part of request.parts()) {
        if (part.type === 'file') {
          const buf = await part.toBuffer();
          if (!fileBuffer) {
            fileBuffer = buf;
            fileFilename = part.filename;
            fileMimeType = part.mimetype;
          }
        } else {
          fields[part.fieldname] = String(part.value ?? '');
        }
      }

      if (!fileBuffer || fileBuffer.byteLength === 0) {
        throw badRequest('Multipart asset ingest requires a non-empty file part');
      }

      const kindRaw = fields['kind'] !== undefined ? fields['kind'] : queryKindRaw;
      const kind = kindRaw !== undefined ? MediaKindSchema.parse(kindRaw) : undefined;

      const result = await service.ingestAsset({
        projectId: fields['projectId'] !== undefined ? fields['projectId'] : queryProjectId,
        shotId: fields['shotId'] || queryShotId,
        jobId: fields['jobId'] !== undefined ? fields['jobId'] : queryJobId,
        kind,
        filename: fields['filename'] || fileFilename || queryFilename,
        mimeType: fields['mimeType'] || fileMimeType || queryMimeType,
        sourceType: fields['sourceType'] || querySourceType,
        bytes: fileBuffer,
      });
      return reply.code(201).send(result);
    }

    // Mode C: raw binary Buffer body
    if (Buffer.isBuffer(request.body)) {
      const kind = queryKindRaw !== undefined ? MediaKindSchema.parse(queryKindRaw) : undefined;
      const result = await service.ingestAsset({
        projectId: queryProjectId,
        shotId: queryShotId,
        jobId: queryJobId,
        kind,
        filename: queryFilename,
        mimeType:
          queryMimeType ||
          (typeof request.headers['content-type'] === 'string'
            ? request.headers['content-type'].split(';')[0]?.trim()
            : undefined),
        sourceType: querySourceType,
        bytes: request.body,
      });
      return reply.code(201).send(result);
    }

    // Mode B: application/json (dataBase64 | contentBase64 | textContent)
    if (request.body !== undefined && !isPlainObjectRecord(request.body)) {
      throw badRequest('JSON asset ingest body must be a plain JSON object', 'VALIDATION_ERROR');
    }
    const obj = (request.body ?? {}) as Record<string, unknown>;

    const bodyProjectId = parseOptionalBodyString(obj, 'projectId');
    const bodyShotId = parseOptionalBodyString(obj, 'shotId');
    const bodyJobId = parseOptionalBodyString(obj, 'jobId');
    const bodyKindRaw = parseOptionalBodyString(obj, 'kind');
    const bodyFilename = parseOptionalBodyString(obj, 'filename');
    const bodyMimeType = parseOptionalBodyString(obj, 'mimeType');
    const bodySourceType = parseOptionalBodyString(obj, 'sourceType');

    let metadata: Record<string, unknown> | undefined;
    if (obj['metadata'] !== undefined) {
      if (!isPlainObjectRecord(obj['metadata'])) {
        throw badRequest("Field 'metadata' must be a plain JSON object", 'VALIDATION_ERROR');
      }
      metadata = obj['metadata'];
    }

    const dataBase64 = parseOptionalBodyString(obj, 'dataBase64');
    const contentBase64 = parseOptionalBodyString(obj, 'contentBase64');
    const textContent = parseOptionalBodyString(obj, 'textContent');

    let bytes: Buffer | undefined;
    const base64Str = dataBase64 ?? contentBase64;

    if (base64Str !== undefined) {
      const trimmedBase64 = base64Str.trim();
      let stripped = trimmedBase64;
      if (trimmedBase64.startsWith('data:')) {
        if (!/^data:[^,]*;base64,/i.test(trimmedBase64)) {
          throw badRequest('Invalid base64 payload in contentBase64/dataBase64', 'INVALID_BASE64');
        }
        stripped = trimmedBase64.slice(trimmedBase64.indexOf(',') + 1);
      }
      const compact = stripped.replace(/\s+/g, '');
      const hasInvalidPadding =
        compact.includes('=') &&
        (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/_-]+={1,2}$/.test(compact));
      if (
        compact.length === 0 ||
        compact.length % 4 === 1 ||
        hasInvalidPadding ||
        !/^[A-Za-z0-9+/_-]*={0,2}$/.test(compact)
      ) {
        throw badRequest('Invalid base64 payload in contentBase64/dataBase64', 'INVALID_BASE64');
      }
      const normalized = compact.replace(/-/g, '+').replace(/_/g, '/');
      bytes = Buffer.from(normalized, 'base64');
      if (bytes.byteLength === 0) {
        throw badRequest('Invalid base64 payload in contentBase64/dataBase64', 'INVALID_BASE64');
      }
    } else if (textContent !== undefined) {
      bytes = Buffer.from(textContent, 'utf8');
    }

    if (!bytes || bytes.byteLength === 0) {
      throw badRequest(
        'JSON asset ingest requires non-empty "dataBase64", "contentBase64", or "textContent"'
      );
    }

    const kind: MediaKind | undefined =
      bodyKindRaw !== undefined
        ? MediaKindSchema.parse(bodyKindRaw)
        : queryKindRaw !== undefined
          ? MediaKindSchema.parse(queryKindRaw)
          : undefined;

    const result = await service.ingestAsset({
      projectId: bodyProjectId !== undefined ? bodyProjectId : queryProjectId,
      shotId: bodyShotId !== undefined ? bodyShotId : queryShotId,
      jobId: bodyJobId !== undefined ? bodyJobId : queryJobId,
      kind,
      filename: bodyFilename !== undefined ? bodyFilename : queryFilename,
      mimeType: bodyMimeType !== undefined ? bodyMimeType : queryMimeType,
      sourceType: bodySourceType !== undefined ? bodySourceType : querySourceType,
      metadata,
      bytes,
    });
    return reply.code(201).send(result);
  });

  // HTTP Range Streaming (GET + HEAD)
  app.route<{ Params: { assetId: string } }>({
    method: ['GET', 'HEAD'],
    url: '/api/assets/:assetId/content',
    handler: async (request, reply) => {
      const { asset, localPath, size, etag } = service.getAssetForServing(
        request.params.assetId
      );

      const safeDispName = asset.filename.replace(/[^\x20-\x7e]|["\\]/g, '_');
      const rawCandidateMime = asset.mimeType || '';
      const candidateMime = rawCandidateMime.trim();
      const rawMime =
        !/[^\x20-\x7e]/.test(rawCandidateMime) && isValidHttpMediaType(candidateMime)
          ? candidateMime
          : 'application/octet-stream';
      const normalizedMime = rawMime.split(';')[0]!.trim().toLowerCase();
      const activeDocumentMimes = new Set([
        'text/html',
        'application/xhtml+xml',
        'application/javascript',
        'text/javascript',
        'application/ecmascript',
        'text/ecmascript',
      ]);
      const disposition = activeDocumentMimes.has(normalizedMime) ? 'attachment' : 'inline';
      reply.header('Accept-Ranges', 'bytes');
      reply.header('Content-Type', rawMime);
      reply.header('ETag', etag);
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header(
        'Content-Security-Policy',
        "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'"
      );
      reply.header('Content-Disposition', `${disposition}; filename="${safeDispName}"`);
      reply.header('Cache-Control', 'public, max-age=3600');

      const rangeHeader = request.headers.range;
      if (rangeHeader) {
        const parsed = parseHttpRange(rangeHeader, size);
        if (!parsed.ok) {
          reply.removeHeader('Content-Disposition');
          reply.header('Content-Type', 'application/json; charset=utf-8');
          reply.header('Content-Range', `bytes */${size}`);
          return reply.code(416).send({
            error: {
              code: 'RANGE_NOT_SATISFIABLE',
              message: `Requested range "${rangeHeader}" is not satisfiable for size ${size}`,
            },
          });
        }

        reply.header('Content-Range', `bytes ${parsed.start}-${parsed.end}/${size}`);
        reply.header('Content-Length', String(parsed.length));
        reply.code(206);
        if (request.method === 'HEAD') {
          return reply.send();
        }
        return reply.send(createReadStream(localPath, { start: parsed.start, end: parsed.end }));
      }

      reply.header('Content-Length', String(size));
      reply.code(200);
      if (request.method === 'HEAD') {
        return reply.send();
      }
      return reply.send(createReadStream(localPath));
    },
  });
}
