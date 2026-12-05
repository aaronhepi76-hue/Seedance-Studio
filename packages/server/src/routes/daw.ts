import {
  DAWConnectorConfigSchema,
  DAWExportFormatSchema,
  TrackEqSchema,
  type DAWConnectorConfig,
} from '@seedance/core';
import {
  generateReaperLuaScript,
  generateWatchFolderCliMjs,
  generateWatchFolderShellScript,
} from '@seedance/media';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { badRequest } from '../errors.js';
import type { StudioService } from '../services/studio-service.js';
import { resolveRequestOrigin } from './health-openapi.js';
import { parseOptionalQueryString } from './query-utils.js';

const ExportDawBodySchema = z.object({
  format: DAWExportFormatSchema.default('dawproject'),
  includeSpottingSheet: z.boolean().optional(),
  bpm: z.number().min(20).max(300).optional(),
});

const DAW_SYNC_ACTIONS = [
  'connect',
  'disconnect',
  'transport',
  'track_param',
  'set_param',
  'push_project',
  'export_project',
  'import_mixdown',
  'play',
  'stop',
  'pause',
  'seek',
  'push_stems',
] as const;

const SyncDawActionSchema = z.enum(DAW_SYNC_ACTIONS);
const SyncDawCommandSchema = z.enum([...DAW_SYNC_ACTIONS, 'trackParam']);

const SyncDawBodySchema = z
  .object({
    connectorId: z.string().min(1),
    action: SyncDawActionSchema.optional(),
    command: SyncDawCommandSchema.optional(),
    transportCmd: z.enum(['play', 'stop', 'pause', 'seek']).optional(),
    timeSec: z.number().nonnegative().optional(),
    bpm: z.number().positive().optional(),
    trackIndex: z.number().int().min(0).optional(),
    param: z.enum(['volume', 'pan', 'mute', 'solo']).optional(),
    value: z.union([z.number(), z.boolean()]).optional(),
    exportFormat: DAWExportFormatSchema.optional(),
    mixdownPath: z.string().optional(),
  })
  .refine((v) => Boolean(v.action || v.command), {
    message: 'Requires "action" or "command" field',
  });

const BusPatchSchema = z.object({
  volumeDb: z.number().min(-60).max(12).optional(),
  pan: z.number().min(-1).max(1).optional(),
  muted: z.boolean().optional(),
  solo: z.boolean().optional(),
  eq: TrackEqSchema.partial().optional(),
  useDawMixdown: z.boolean().optional(),
  dawMixdownAssetId: z.string().optional(),
});

const MixBusBodySchema = z
  .object({
    trackId: z.string().min(1).optional(),
    bus: z.string().min(1).optional(),
    track: z.string().min(1).optional(),
    busId: z.string().min(1).optional(),
    volumeDb: z.number().min(-60).max(12).optional(),
    pan: z.number().min(-1).max(1).optional(),
    muted: z.boolean().optional(),
    solo: z.boolean().optional(),
    eq: TrackEqSchema.partial().optional(),
    useDawMixdown: z.boolean().optional(),
    dawMixdownAssetId: z.string().optional(),
    enableMasterMix: z.boolean().optional(),
    renderMixdown: z.boolean().optional(),
    buses: z
      .union([
        z.record(z.string(), BusPatchSchema),
        z.array(
          BusPatchSchema.extend({
            id: z.string().optional(),
            trackId: z.string().optional(),
            track: z.string().optional(),
            busId: z.string().optional(),
            kind: z.string().optional(),
            name: z.string().optional(),
            bus: z.string().optional(),
          })
        ),
      ])
      .optional(),
  })
  .superRefine((v, ctx) => {
    let hasNonEmptyBuses = false;
    if (v.buses !== undefined) {
      if (Array.isArray(v.buses)) {
        if (v.buses.length === 0) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['buses'],
            message: '"buses" array must not be empty',
          });
        } else {
          hasNonEmptyBuses = true;
        }
      } else if (Object.keys(v.buses).length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['buses'],
          message: '"buses" object must not be empty',
        });
      } else {
        hasNonEmptyBuses = true;
      }
    }

    const hasTrackTarget = Boolean(
      v.trackId?.trim() || v.bus?.trim() || v.track?.trim() || v.busId?.trim()
    );
    const hasAction =
      hasTrackTarget ||
      hasNonEmptyBuses ||
      typeof v.enableMasterMix === 'boolean' ||
      v.renderMixdown === true;

    if (!hasAction) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'Requires at least one of "trackId", "bus", "track", "busId", non-empty "buses", "enableMasterMix", or "renderMixdown"',
      });
    }
  });

export function registerDawRoutes(app: FastifyInstance, service: StudioService): void {
  app.post<{ Params: { id: string } }>('/api/projects/:id/daw/export', async (request) => {
    const body = ExportDawBodySchema.parse(request.body ?? {});
    return service.exportDaw(request.params.id, body);
  });

  app.post<{ Params: { id: string } }>(
    '/api/projects/:id/daw/connectors',
    async (request, reply) => {
      const rawObj = (
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? { ...(request.body as Record<string, unknown>) }
          : {}
      ) as Record<string, unknown>;
      if (typeof rawObj['bridgeUrl'] !== 'string' || !rawObj['bridgeUrl'].trim()) {
        if (typeof rawObj['endpoint'] === 'string' && rawObj['endpoint'].trim()) {
          rawObj['bridgeUrl'] = rawObj['endpoint'].trim();
        } else if (typeof rawObj['url'] === 'string' && rawObj['url'].trim()) {
          rawObj['bridgeUrl'] = rawObj['url'].trim();
        } else if (
          rawObj['transport'] === 'http-ws-bridge' &&
          typeof rawObj['host'] === 'string' &&
          rawObj['host'].trim() &&
          typeof rawObj['sendPort'] === 'number' &&
          Number.isFinite(rawObj['sendPort'])
        ) {
          rawObj['bridgeUrl'] = `http://${rawObj['host'].trim()}:${Math.trunc(rawObj['sendPort'])}`;
        }
      }
      // Validate shape with optional id allowed
      const partialSchema = DAWConnectorConfigSchema.partial({ id: true });
      const parsed = partialSchema.parse(rawObj as Partial<DAWConnectorConfig>);
      const res = service.registerDawConnector(request.params.id, parsed);
      return reply.code(201).send(res);
    }
  );

  app.get<{ Params: { id: string } }>('/api/projects/:id/daw/connectors', async (request) => {
    return service.listDawConnectors(request.params.id);
  });

  app.post<{ Params: { id: string } }>('/api/projects/:id/daw/sync', async (request) => {
    const body = SyncDawBodySchema.parse(request.body ?? {});
    const resolvedAction =
      body.action ?? (body.command === 'trackParam' ? 'track_param' : body.command!);
    const isOneBasedCommandTrackParam =
      body.action === undefined && body.command === 'trackParam';
    const normalizedTrackIndex =
      isOneBasedCommandTrackParam && typeof body.trackIndex === 'number'
        ? body.trackIndex >= 1
          ? body.trackIndex - 1
          : 0
        : body.trackIndex;

    return service.syncDawConnector(request.params.id, {
      connectorId: body.connectorId,
      action: resolvedAction,
      transportCmd: body.transportCmd,
      timeSec: body.timeSec,
      bpm: body.bpm,
      trackIndex: normalizedTrackIndex,
      param: body.param,
      value: body.value,
      exportFormat: body.exportFormat,
      mixdownPath: body.mixdownPath,
    });
  });

  app.post<{ Params: { id: string } }>('/api/projects/:id/daw/mix', async (request) => {
    const body = MixBusBodySchema.parse(request.body ?? {});
    const resolvedTrackId = [body.trackId, body.bus, body.track, body.busId]
      .find((v) => typeof v === 'string' && v.trim().length > 0)
      ?.trim();
    return service.updateMixBus(request.params.id, {
      ...body,
      trackId: resolvedTrackId,
    });
  });

  app.post<{ Params: { id: string } }>(
    '/api/projects/:id/daw/import-mixdown',
    async (request) => {
      if (request.isMultipart()) {
        const fields: Record<string, string> = {};
        let wavBuffer: Buffer | undefined;
        let filename: string | undefined;

        for await (const part of request.parts()) {
          if (part.type === 'file') {
            const buf = await part.toBuffer();
            if (!wavBuffer) {
              wavBuffer = buf;
              filename = part.filename;
            }
          } else {
            fields[part.fieldname] = String(part.value ?? '');
          }
        }

        if (!wavBuffer || wavBuffer.byteLength === 0) {
          throw badRequest('Multipart mixdown import requires a non-empty WAV file');
        }

        return service.importDawMixdown(request.params.id, {
          wavBuffer,
          filename: fields['filename'] || filename || 'daw_mixdown.wav',
          label: fields['label'] || undefined,
          activateMasterMix: fields['activateMasterMix'] !== 'false',
        });
      }

      if (Buffer.isBuffer(request.body)) {
        return service.importDawMixdown(request.params.id, {
          wavBuffer: request.body,
          filename: 'daw_mixdown.wav',
          activateMasterMix: true,
        });
      }

      const obj = (request.body ?? {}) as Record<string, unknown>;
      const base64Str =
        typeof obj['wavBase64'] === 'string'
          ? obj['wavBase64']
          : typeof obj['dataBase64'] === 'string'
            ? obj['dataBase64']
            : typeof obj['contentBase64'] === 'string'
              ? obj['contentBase64']
              : undefined;
      const wavBuffer = base64Str
        ? Buffer.from(
            base64Str.startsWith('data:') && base64Str.includes(',')
              ? base64Str.slice(base64Str.indexOf(',') + 1)
              : base64Str,
            'base64'
          )
        : undefined;

      return service.importDawMixdown(request.params.id, {
        wavBuffer,
        assetId: typeof obj['assetId'] === 'string' ? obj['assetId'] : undefined,
        filename: typeof obj['filename'] === 'string' ? obj['filename'] : undefined,
        label: typeof obj['label'] === 'string' ? obj['label'] : undefined,
        activateMasterMix:
          typeof obj['activateMasterMix'] === 'boolean' ? obj['activateMasterMix'] : true,
      });
    }
  );

  app.get<{
    Params: { id: string };
    Querystring: { script?: unknown };
  }>('/api/projects/:id/daw/companion-scripts', async (request, reply) => {
    const project = service.requireProject(request.params.id);
    const origin = resolveRequestOrigin(request, service.config.publicBaseUrl);
    const script = parseOptionalQueryString(request.query.script, 'script') ?? 'reaper-lua';

    if (script === 'watch-folder-mjs') {
      reply.header('Content-Type', 'application/javascript; charset=utf-8');
      return reply.send(
        generateWatchFolderCliMjs({
          studioApiUrl: origin,
          projectId: project.id,
        })
      );
    }
    if (script === 'watch-folder-sh') {
      reply.header('Content-Type', 'text/x-shellscript; charset=utf-8');
      return reply.send(
        generateWatchFolderShellScript({
          studioApiUrl: origin,
          projectId: project.id,
        })
      );
    }
    reply.header('Content-Type', 'text/plain; charset=utf-8');
    return reply.send(
      generateReaperLuaScript({
        studioApiUrl: origin,
        projectId: project.id,
      })
    );
  });
}
