import { randomBytes, randomInt } from 'node:crypto';
import path from 'node:path';
import { AudioModeSchema, generateId } from '@seedance/core';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { badRequest, forbidden, notFound, tooManyRequests, unauthorized } from '../errors.js';
import { sanitizeFilename } from '../services/asset-storage.js';
import type { StudioService } from '../services/studio-service.js';
import { sha256Hex } from '../store/studio-store.js';
import { resolveRequestOrigin } from './health-openapi.js';

const MobilePairRequestSchema = z.object({
  action: z.enum(['create', 'verify', 'exchange', 'revoke']).optional(),
  projectId: z.string().optional(),
  deviceLabel: z.string().max(120).optional(),
  deviceName: z.string().max(120).optional(),
  ttlSeconds: z.number().int().min(60).max(3600).optional(),
  code: z.string().regex(/^\d{6}$/).optional(),
});

const MobileWebhookBodySchema = z.object({
  code: z.string().optional(),
  action: z.enum([
    'import_screenplay',
    'parse_screenplay',
    'create_project',
    'append_note',
    'chat',
    'generate_shots',
    'generate_and_compile',
    'compile_shots',
    'run_workflow',
    'get_state',
  ]),
  projectId: z.string().optional(),
  title: z.string().optional(),
  content: z.string().optional(),
  text: z.string().optional(),
  screenplay: z.string().optional(),
  note: z.string().optional(),
  sceneId: z.string().optional(),
  format: z.enum(['auto', 'fountain', 'fdx', 'markdown', 'plaintext']).optional(),
  targetModel: z.string().optional(),
  targetModelProfile: z.string().optional(),
  autoWorkaround: z.boolean().optional(),
  pacing: z.string().optional(),
  audioMode: AudioModeSchema.optional(),
  message: z.string().optional(),
  provider: z.string().optional(),
  modelId: z.string().optional(),
  proposeOnly: z.boolean().optional(),
  workflowId: z.string().optional(),
  inputs: z.record(z.string(), z.unknown()).optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
});

const TEXT_SCRIPT_EXTENSIONS = new Set(['.fountain', '.fdx', '.txt', '.md', '.xml']);

function isSafeSharedUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function prefersHtml(acceptHeader: string | undefined): boolean {
  if (!acceptHeader) return false;
  const lower = acceptHeader.toLowerCase();
  if (!lower.includes('text/html')) return false;
  // If client explicitly prioritizes application/json before text/html, return JSON
  const htmlIdx = lower.indexOf('text/html');
  const jsonIdx = lower.indexOf('application/json');
  if (jsonIdx !== -1 && jsonIdx < htmlIdx) return false;
  return true;
}

class SlidingWindowRateLimiter {
  private readonly failures = new Map<string, number[]>();
  private readonly maxFailures: number;
  private readonly windowMs: number;

  constructor(maxFailures = 10, windowMs = 60_000) {
    this.maxFailures = maxFailures;
    this.windowMs = windowMs;
  }

  public isLimited(key: string): boolean {
    const now = Date.now();
    const list = (this.failures.get(key) ?? []).filter((ts) => now - ts < this.windowMs);
    this.failures.set(key, list);
    return list.length >= this.maxFailures;
  }

  public recordFailure(key: string): void {
    const now = Date.now();
    const list = (this.failures.get(key) ?? []).filter((ts) => now - ts < this.windowMs);
    list.push(now);
    this.failures.set(key, list);
  }
}

export function registerMobileBridgeRoutes(
  app: FastifyInstance,
  service: StudioService
): void {
  const verifyRateLimiter = new SlidingWindowRateLimiter(10, 60_000);

  // ---------------------------------------------------------------------------
  // POST /share-intake (PWA Web Share Target + JSON + form-urlencoded)
  // ---------------------------------------------------------------------------
  app.post('/share-intake', async (request, reply) => {
    let title: string | undefined;
    let text: string | undefined;
    let url: string | undefined;
    let projectId: string | undefined;
    let parseNow = true;
    const uploadedFiles: Array<{ filename: string; mimeType: string; buffer: Buffer }> = [];

    if (request.isMultipart()) {
      for await (const part of request.parts()) {
        if (part.type === 'file') {
          const buffer = await part.toBuffer();
          if (buffer.byteLength > 0) {
            uploadedFiles.push({
              filename: sanitizeFilename(part.filename, 'shared_file.bin'),
              mimeType: part.mimetype || 'application/octet-stream',
              buffer,
            });
          }
        } else {
          const val = String(part.value ?? '').trim();
          if (!val) continue;
          if (part.fieldname === 'title') title = val;
          else if (part.fieldname === 'text') text = val;
          else if (part.fieldname === 'url') url = val;
          else if (part.fieldname === 'projectId') projectId = val;
          else if (part.fieldname === 'parseNow') parseNow = val !== 'false';
        }
      }
    } else {
      const obj = (request.body ?? {}) as Record<string, unknown>;
      title = typeof obj['title'] === 'string' && obj['title'].trim() ? obj['title'].trim() : undefined;
      text = typeof obj['text'] === 'string' && obj['text'].trim() ? obj['text'].trim() : undefined;
      url = typeof obj['url'] === 'string' && obj['url'].trim() ? obj['url'].trim() : undefined;
      projectId =
        typeof obj['projectId'] === 'string' && obj['projectId'].trim()
          ? obj['projectId'].trim()
          : undefined;
      if (obj['parseNow'] === false || obj['parseNow'] === 'false') {
        parseNow = false;
      }
    }

    if (!title && !text && !url && uploadedFiles.length === 0) {
      throw badRequest(
        'Share intake requires at least one of title, text, url, or files.',
        'EMPTY_SHARE_PAYLOAD'
      );
    }

    if (url && !isSafeSharedUrl(url)) {
      throw badRequest(
        'Shared URL must use http:// or https:// protocol.',
        'INVALID_SHARED_URL'
      );
    }

    // Create or load target project
    let created = false;
    let targetProjectId: string;
    if (projectId) {
      const existing = service.requireProject(projectId);
      targetProjectId = existing.id;
    } else {
      const createdProj = service.createProject({
        title: title || 'Mobile Shared Project',
      });
      targetProjectId = createdProj.id;
      created = true;
    }

    // Separate screenplay text files from media files
    let screenplayText = text;
    let screenplayFilename: string | undefined;
    const ingestedAssetIds: string[] = [];
    const intakeFileSummaries: Array<{ filename: string; mimeType: string; assetId?: string }> = [];

    for (const f of uploadedFiles) {
      const ext = path.extname(f.filename).toLowerCase();
      const isTextScript =
        TEXT_SCRIPT_EXTENSIONS.has(ext) ||
        f.mimeType.startsWith('text/') ||
        f.mimeType === 'application/xml';

      if (isTextScript && !screenplayText) {
        screenplayText = f.buffer.toString('utf8');
        screenplayFilename = f.filename;
        intakeFileSummaries.push({ filename: f.filename, mimeType: f.mimeType });
      } else {
        const ingested = await service.ingestAsset({
          projectId: targetProjectId,
          filename: f.filename,
          mimeType: f.mimeType,
          bytes: f.buffer,
          sourceType: 'mobile-share-intake',
        });
        ingestedAssetIds.push(ingested.asset.assetId);
        intakeFileSummaries.push({
          filename: f.filename,
          mimeType: f.mimeType,
          assetId: ingested.asset.assetId,
        });
      }
    }

    let parsed = false;
    let sceneCount = 0;
    if (screenplayText && screenplayText.trim().length > 0 && parseNow) {
      const parseRes = await service.parseProjectScreenplay(targetProjectId, {
        content: screenplayText,
        format: screenplayFilename?.toLowerCase().endsWith('.fdx') ? 'fdx' : 'auto',
        filename: screenplayFilename,
      });
      parsed = true;
      sceneCount = parseRes.scenes.length;
    }

    const intakeId = generateId('share');
    service.store.saveShareIntake({
      id: intakeId,
      projectId: targetProjectId,
      title,
      text: screenplayText,
      url,
      files: intakeFileSummaries,
      createdAt: new Date().toISOString(),
    });

    const redirectUrl = `/?project=${encodeURIComponent(targetProjectId)}&shared=${encodeURIComponent(intakeId)}&imported=1`;
    if (prefersHtml(request.headers.accept)) {
      return reply.code(303).header('Location', redirectUrl).send();
    }

    const project = service.requireProject(targetProjectId);
    return reply.code(created ? 201 : 200).send({
      ok: true,
      intakeId,
      projectId: project.id,
      title: project.title,
      created,
      parsed,
      sceneCount: parsed ? sceneCount : project.scenes.length,
      assetIds: ingestedAssetIds,
      ...(url ? { url } : {}),
      redirectUrl,
    });
  });

  // ---------------------------------------------------------------------------
  // POST /api/mobile/bridge/pair (6-digit code creation & verification/exchange)
  // ---------------------------------------------------------------------------
  app.post('/api/mobile/bridge/pair', async (request, reply) => {
    const body = MobilePairRequestSchema.parse(request.body ?? {});
    const origin = resolveRequestOrigin(request, service.config.publicBaseUrl);
    const isVerifyMode =
      body.action === 'verify' ||
      body.action === 'exchange' ||
      (body.code !== undefined && body.action !== 'revoke');

    if (body.action === 'revoke') {
      const clientKey = request.ip || 'unknown';
      if (verifyRateLimiter.isLimited(clientKey)) {
        throw tooManyRequests('Too many failed pairing attempts. Please retry later.');
      }
      if (!body.code) {
        verifyRateLimiter.recordFailure(clientKey);
        throw badRequest('Pairing code is required for revoke');
      }
      const existing = service.store.getMobilePairingByCode(body.code);
      if (!existing) {
        verifyRateLimiter.recordFailure(clientKey);
        throw notFound('Pairing code not found');
      }
      service.store.revokeMobilePairing(existing.id);
      return { revoked: true, pairingId: existing.id };
    }

    if (isVerifyMode) {
      const clientKey = request.ip || 'unknown';
      if (verifyRateLimiter.isLimited(clientKey)) {
        throw tooManyRequests('Too many failed pairing attempts. Please retry later.');
      }
      if (!body.code) {
        verifyRateLimiter.recordFailure(clientKey);
        throw unauthorized('Valid 6-digit pairing code is required.', 'INVALID_OR_EXPIRED_PAIRING_CODE');
      }
      const existing = service.store.getMobilePairingByCode(body.code);
      if (
        !existing ||
        existing.status !== 'pending' ||
        Date.parse(existing.expiresAt) <= Date.now()
      ) {
        verifyRateLimiter.recordFailure(clientKey);
        throw unauthorized(
          'Pairing code is invalid, already used, revoked, or expired.',
          'INVALID_OR_EXPIRED_PAIRING_CODE'
        );
      }

      const freshToken = `sdm_${randomBytes(32).toString('base64url')}`;
      service.store.markMobilePairingPaired(existing.id, sha256Hex(freshToken));

      const deepLinkUrl = existing.projectId
        ? `${origin}/?pair=${existing.code}&project=${encodeURIComponent(existing.projectId)}`
        : `${origin}/?pair=${existing.code}`;

      return {
        paired: true,
        pairingId: existing.id,
        token: freshToken,
        expiresAt: existing.expiresAt,
        projectId: existing.projectId,
        deepLinkUrl,
        webhookUrl: `${origin}/api/mobile/bridge/webhook`,
      };
    }

    // Create new 6-digit pairing code + hashed bearer token
    const boundProjectId =
      body.projectId !== undefined ? body.projectId.trim() : undefined;
    if (body.projectId !== undefined && !boundProjectId) {
      throw badRequest('projectId must be a non-empty string when provided');
    }
    if (boundProjectId) {
      service.requireProject(boundProjectId);
    }

    const ttlSeconds = body.ttlSeconds ?? 900;
    const now = Date.now();
    const createdAt = new Date(now).toISOString();
    const expiresAt = new Date(now + ttlSeconds * 1000).toISOString();
    const rawToken = `sdm_${randomBytes(32).toString('base64url')}`;
    const tokenHash = sha256Hex(rawToken);
    const pairingId = generateId('pair');

    let code = '';
    for (let attempt = 0; attempt < 5; attempt++) {
      const candidate = String(randomInt(100000, 1000000));
      if (!service.store.getMobilePairingByCode(candidate)) {
        code = candidate;
        break;
      }
    }
    if (!code) {
      throw badRequest('Unable to allocate unique 6-digit pairing code');
    }

    service.store.createMobilePairing({
      id: pairingId,
      code,
      tokenHash,
      projectId: boundProjectId,
      deviceLabel: body.deviceLabel ?? body.deviceName,
      status: 'pending',
      createdAt,
      expiresAt,
    });

    const deepLinkUrl = boundProjectId
      ? `${origin}/?pair=${code}&project=${encodeURIComponent(boundProjectId)}`
      : `${origin}/?pair=${code}`;

    return reply.code(201).send({
      pairingId,
      code,
      token: rawToken,
      expiresAt,
      ttlSeconds,
      projectId: boundProjectId,
      deepLinkUrl,
      webhookUrl: `${origin}/api/mobile/bridge/webhook`,
    });
  });

  // ---------------------------------------------------------------------------
  // POST /api/mobile/bridge/webhook (Authenticated Mobile Dispatch)
  // ---------------------------------------------------------------------------
  app.post('/api/mobile/bridge/webhook', async (request) => {
    const clientKey = request.ip || 'unknown';
    if (verifyRateLimiter.isLimited(clientKey)) {
      throw tooManyRequests('Too many failed authentication attempts. Please retry later.');
    }

    const authHeader = String(request.headers.authorization ?? '').trim();
    const headerCode =
      typeof request.headers['x-pairing-code'] === 'string'
        ? request.headers['x-pairing-code'].trim()
        : undefined;
    const rawObj = (request.body && typeof request.body === 'object'
      ? (request.body as Record<string, unknown>)
      : {}) as Record<string, unknown>;
    const bodyCode = typeof rawObj['code'] === 'string' ? rawObj['code'].trim() : undefined;

    let pairing = undefined;
    let authenticatedViaRawCode = false;
    if (authHeader.toLowerCase().startsWith('bearer ')) {
      const rawToken = authHeader.slice(7).trim();
      if (rawToken) {
        pairing = service.store.verifyMobilePairingToken(rawToken);
      }
    } else if (headerCode || bodyCode) {
      pairing = service.store.getMobilePairingByCode(headerCode || bodyCode!);
      authenticatedViaRawCode = true;
    }

    if (
      !pairing ||
      pairing.status === 'revoked' ||
      (authenticatedViaRawCode && pairing.status !== 'pending') ||
      Date.parse(pairing.expiresAt) <= Date.now()
    ) {
      verifyRateLimiter.recordFailure(clientKey);
      throw unauthorized(
        'Valid Bearer token or unexpired pending 6-digit pairing code is required.',
        'UNAUTHORIZED'
      );
    }
    service.store.touchMobilePairing(pairing.id);

    // Flatten optional nested payload into body for ergonomic mobile calls
    const mergedRaw =
      rawObj['payload'] && typeof rawObj['payload'] === 'object' && !Array.isArray(rawObj['payload'])
        ? { ...(rawObj['payload'] as Record<string, unknown>), ...rawObj }
        : rawObj;

    const body = MobileWebhookBodySchema.parse(mergedRaw);
    const origin = resolveRequestOrigin(request, service.config.publicBaseUrl);
    const requestedProjectId =
      body.projectId !== undefined ? body.projectId.trim() : undefined;
    if (body.projectId !== undefined && !requestedProjectId) {
      throw badRequest('projectId must be a non-empty string when provided');
    }
    if (pairing.projectId && requestedProjectId && requestedProjectId !== pairing.projectId) {
      throw forbidden(
        'Mobile pairing token is scoped to a different project.',
        'PROJECT_SCOPE_MISMATCH'
      );
    }
    const targetProjectId = pairing.projectId ?? requestedProjectId;
    const makeDeepLink = (pid: string) =>
      `${origin}/?project=${encodeURIComponent(pid)}&mobile=1`;

    switch (body.action) {
      case 'create_project': {
        if (pairing.projectId) {
          throw forbidden(
            'Project-scoped mobile pairing cannot create new projects.',
            'PROJECT_SCOPE_MISMATCH'
          );
        }
        const script = body.content ?? body.text ?? body.screenplay;
        const proj = service.createProject({
          title: body.title ?? 'Mobile Project',
          rawScreenplay: script,
        });
        return {
          ok: true,
          action: body.action,
          projectId: proj.id,
          title: proj.title,
          sceneCount: proj.screenplayAst?.scenes.length ?? proj.scenes.length,
          deepLinkUrl: makeDeepLink(proj.id),
        };
      }

      case 'import_screenplay':
      case 'parse_screenplay': {
        const script = body.content ?? body.text ?? body.screenplay;
        if (!script || !script.trim()) {
          throw badRequest('import_screenplay requires non-empty content/text/screenplay');
        }
        const pid =
          targetProjectId ??
          service.createProject({ title: body.title ?? 'Mobile Screenplay' }).id;
        const res = await service.parseProjectScreenplay(pid, {
          content: script,
          format: body.format ?? 'auto',
        });
        return {
          ok: true,
          action: body.action,
          projectId: pid,
          format: res.format,
          sceneCount: res.scenes.length,
          characterCount: res.visualBible.characters.length,
          warningCount: res.warnings.length,
          deepLinkUrl: makeDeepLink(pid),
        };
      }

      case 'append_note': {
        const noteText = body.note ?? body.text;
        if (!noteText || !noteText.trim()) {
          throw badRequest('append_note requires non-empty note or text');
        }
        if (!targetProjectId) {
          throw badRequest('append_note requires projectId');
        }
        const project = service.requireProject(targetProjectId);
        const scenes = [...project.scenes];
        let sceneId = body.sceneId;
        if (scenes.length > 0) {
          const idx = sceneId ? scenes.findIndex((s) => s.sceneId === sceneId) : 0;
          const targetIdx = idx >= 0 ? idx : 0;
          const targetScene = { ...scenes[targetIdx]!, notes: [...scenes[targetIdx]!.notes, noteText.trim()] };
          scenes[targetIdx] = targetScene;
          sceneId = targetScene.sceneId;
          const updated = await service.updateProject(targetProjectId, { scenes });
          return {
            ok: true,
            action: body.action,
            projectId: updated.id,
            sceneId,
            noteCount: targetScene.notes.length,
            revision: updated.revision,
          };
        }
        // No scenes yet: append to rawScreenplay notes block
        const updated = await service.updateProject(targetProjectId, {
          rawScreenplay: `${project.rawScreenplay ?? ''}\n[[${noteText.trim()}]]\n`.trim(),
        });
        return {
          ok: true,
          action: body.action,
          projectId: updated.id,
          noteCount: 1,
          revision: updated.revision,
        };
      }

      case 'generate_shots': {
        if (!targetProjectId) {
          throw badRequest('generate_shots requires projectId');
        }
        const requestedModel = body.targetModelProfile ?? body.targetModel;
        const res = await service.generateProjectShots(targetProjectId, {
          targetModel: requestedModel,
          targetModelProfile: requestedModel,
          pacing: body.pacing,
          audioMode: body.audioMode,
        });
        return {
          ok: true,
          action: body.action,
          projectId: targetProjectId,
          modelProfileId: res.modelProfileId,
          shotCount: res.shots.length,
          shots: res.shots.slice(0, 20).map((s) => ({
            shotId: s.shotId,
            shotCode: s.shotCode,
            durationSec: s.durationSec,
            shotSize: s.shotSize,
          })),
          deepLinkUrl: makeDeepLink(targetProjectId),
        };
      }

      case 'generate_and_compile': {
        if (!targetProjectId) {
          throw badRequest('generate_and_compile requires projectId');
        }
        const requestedModel = body.targetModelProfile ?? body.targetModel;
        const genRes = await service.generateProjectShots(targetProjectId, {
          targetModel: requestedModel,
          targetModelProfile: requestedModel,
          pacing: body.pacing,
          audioMode: body.audioMode,
        });
        const compiled: Array<Awaited<ReturnType<StudioService['compileProjectShot']>>> = [];
        for (const shot of genRes.shots) {
          const comp = await service.compileProjectShot(targetProjectId, shot.shotId, {
            modelProfileId: genRes.modelProfileId,
            audioMode: body.audioMode,
            autoWorkaround: body.autoWorkaround ?? true,
          });
          compiled.push(comp);
        }
        return {
          ok: true,
          action: body.action,
          projectId: targetProjectId,
          modelProfileId: genRes.modelProfileId,
          shotCount: genRes.shots.length,
          compiledCount: compiled.length,
          shots: genRes.shots.slice(0, 20).map((s, idx) => ({
            shotId: s.shotId,
            shotCode: s.shotCode,
            durationSec: s.durationSec,
            shotSize: s.shotSize,
            compiledPrompt: compiled[idx]?.compiledPrompt,
          })),
          compiledPrompt: compiled[0]?.compiledPrompt,
          apiPayload: compiled[0]?.apiPayload,
          deepLinkUrl: makeDeepLink(targetProjectId),
        };
      }

      case 'compile_shots': {
        if (!targetProjectId) {
          throw badRequest('compile_shots requires projectId');
        }
        const project = service.requireProject(targetProjectId);
        const requestedModel = body.targetModelProfile ?? body.targetModel;
        const compiled: Array<Awaited<ReturnType<StudioService['compileProjectShot']>>> = [];
        for (const shot of project.shots) {
          const comp = await service.compileProjectShot(targetProjectId, shot.shotId, {
            modelProfileId: requestedModel ?? project.targetModelProfile,
            audioMode: body.audioMode,
            autoWorkaround: body.autoWorkaround ?? true,
          });
          compiled.push(comp);
        }
        return {
          ok: true,
          action: body.action,
          projectId: targetProjectId,
          modelProfileId: compiled[0]?.modelProfileId ?? requestedModel ?? project.targetModelProfile,
          shotCount: project.shots.length,
          compiledCount: compiled.length,
          compiledPrompt: compiled[0]?.compiledPrompt,
          apiPayload: compiled[0]?.apiPayload,
          deepLinkUrl: makeDeepLink(targetProjectId),
        };
      }

      case 'run_workflow': {
        if (!targetProjectId || !body.workflowId) {
          throw badRequest('run_workflow requires projectId and workflowId');
        }
        const trace = await service.runWorkflow(targetProjectId, body.workflowId, {
          inputs: body.inputs ?? {},
        });
        return {
          ok: true,
          action: body.action,
          projectId: targetProjectId,
          workflowId: trace.workflowId,
          status: trace.status,
          executionId: trace.executionId,
          deepLinkUrl: makeDeepLink(targetProjectId),
        };
      }

      case 'get_state': {
        if (!targetProjectId) {
          throw badRequest('get_state requires projectId');
        }
        const proj = service.getProjectState(targetProjectId, {
          includeAst: false,
          includeShots: true,
          includeTimeline: false,
        });
        return {
          ok: true,
          action: body.action,
          projectId: proj.id,
          title: proj.title,
          targetModelProfile: proj.targetModelProfile,
          sceneCount: proj.scenes.length,
          shotCount: proj.shots.length,
          revision: proj.revision,
          deepLinkUrl: makeDeepLink(proj.id),
        };
      }

      case 'chat': {
        const msgText = body.message ?? body.text;
        if (!msgText || !msgText.trim()) {
          throw badRequest('chat requires non-empty message or text');
        }
        if (!targetProjectId) {
          throw badRequest('chat requires projectId');
        }
        const chatRes = await service.composeChat(targetProjectId, {
          message: msgText,
          provider: body.provider,
          modelId: body.modelId,
          proposeOnly: body.proposeOnly,
          stream: false,
        });
        return {
          ok: true,
          action: body.action,
          projectId: targetProjectId,
          providerId: chatRes.providerId,
          reply: chatRes.reply,
          toolCallCount: chatRes.toolCalls.length,
          proposedActions: chatRes.proposedActions,
          applied: chatRes.applied,
          deepLinkUrl: makeDeepLink(targetProjectId),
        };
      }
    }
  });
}
