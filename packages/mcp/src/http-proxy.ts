import {
  MODEL_ID_ALIASES,
  listModelProfiles,
  type CanonicalToolName,
} from '@seedance/core';
import type {
  HttpProxyExecutorOptions,
  SeedanceToolExecutor,
  ToolExecutionContext,
} from './types.js';

function enc(value: unknown, fieldName: string): string {
  if (value === undefined || value === null || String(value).trim() === '') {
    throw new Error(`Missing required path parameter "${fieldName}"`);
  }
  return encodeURIComponent(String(value));
}

function buildQuery(params: Record<string, unknown>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    qs.set(k, String(v));
  }
  const str = qs.toString();
  return str ? `?${str}` : '';
}

function stripUndefined(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Creates a `SeedanceToolExecutor` that proxies all 18 canonical MCP tools
 * and MCP resources over HTTP to a running `@seedance/server` (`STUDIO_API_URL`).
 */
export function createHttpProxyExecutor(
  baseUrl: string,
  options?: HttpProxyExecutorOptions
): SeedanceToolExecutor {
  const normalizedBaseUrl = baseUrl.replace(/\/+$/, '');
  const fetchImpl = options?.fetch ?? globalThis.fetch;
  const timeoutMs = options?.timeoutMs ?? 60_000;
  const baseHeaders = options?.headers ?? {};

  async function requestJson(
    method: 'GET' | 'POST',
    pathAndQuery: string,
    body?: Record<string, unknown>,
    ctx?: ToolExecutionContext
  ): Promise<unknown> {
    const url = `${normalizedBaseUrl}${pathAndQuery}`;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = ctx?.signal
      ? AbortSignal.any([ctx.signal, timeoutSignal])
      : timeoutSignal;

    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...baseHeaders,
    };
    const init: RequestInit = {
      method,
      headers,
      signal,
    };
    if (method === 'POST') {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body ?? {});
    }

    const response = await fetchImpl(url, init);
    const rawText = await response.text();
    let parsed: unknown = undefined;
    if (rawText.trim().length > 0) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = rawText;
      }
    }

    if (!response.ok) {
      let detail = `status ${response.status}`;
      if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>;
        if (obj['error'] && typeof obj['error'] === 'object') {
          const errObj = obj['error'] as Record<string, unknown>;
          if (typeof errObj['message'] === 'string') {
            detail = errObj['message'];
          }
        } else if (typeof obj['message'] === 'string') {
          detail = obj['message'];
        }
      } else if (typeof parsed === 'string' && parsed.trim().length > 0) {
        detail = parsed.trim().slice(0, 300);
      }
      throw new Error(`HTTP ${response.status} ${method} ${pathAndQuery}: ${detail}`);
    }

    return parsed ?? {};
  }

  const executor: SeedanceToolExecutor = {
    async executeTool(
      name: CanonicalToolName,
      args: Record<string, unknown>,
      ctx?: ToolExecutionContext
    ): Promise<unknown> {
      switch (name) {
        case 'parse_screenplay': {
          let projectId =
            typeof args['projectId'] === 'string' && args['projectId'].trim().length > 0
              ? args['projectId'].trim()
              : undefined;
          let autoCreatedProject = false;

          if (!projectId) {
            const filename = typeof args['filename'] === 'string' ? args['filename'].trim() : '';
            const created = (await requestJson(
              'POST',
              '/api/projects',
              { title: filename || 'MCP Screenplay Project' },
              ctx
            )) as Record<string, unknown>;
            const createdProject = (created['project'] ?? created) as Record<string, unknown>;
            if (typeof createdProject['id'] !== 'string' || !createdProject['id']) {
              throw new Error('Failed to auto-create project for parse_screenplay');
            }
            projectId = createdProject['id'];
            autoCreatedProject = true;
          }

          const result = await requestJson(
            'POST',
            `/api/projects/${enc(projectId, 'projectId')}/screenplay/parse`,
            stripUndefined({
              content: args['content'],
              format: args['format'],
              filename: args['filename'],
            }),
            ctx
          );

          if (result && typeof result === 'object' && !Array.isArray(result)) {
            return {
              projectId,
              ...(autoCreatedProject ? { autoCreatedProject: true } : {}),
              ...(result as Record<string, unknown>),
            };
          }
          return result;
        }

        case 'generate_shot_list': {
          return requestJson(
            'POST',
            `/api/projects/${enc(args['projectId'], 'projectId')}/shots/generate`,
            stripUndefined({
              targetModel: args['targetModel'] ?? args['targetModelProfile'],
              sceneIds: args['sceneIds'],
              pacing: args['pacing'],
              audioMode: args['audioMode'],
            }),
            ctx
          );
        }

        case 'compile_seedance_prompt': {
          return requestJson(
            'POST',
            `/api/projects/${enc(args['projectId'], 'projectId')}/shots/${enc(args['shotId'], 'shotId')}/compile`,
            stripUndefined({
              modelProfileId: args['modelProfileId'] ?? args['modelProfile'],
              providerId: args['providerId'],
              audioMode: args['audioMode'],
              autoWorkaround: args['autoWorkaround'],
              autoFix: args['autoFix'],
              whiteModelTagStyle: args['whiteModelTagStyle'],
              taskMode: args['taskMode'],
              seedanceTaskMode: args['seedanceTaskMode'],
              ratio: args['ratio'],
              aspectRatio: args['aspectRatio'],
              duration: args['duration'],
              durationSec: args['durationSec'],
              resolution: args['resolution'],
              return_last_frame: args['return_last_frame'],
              returnLastFrame: args['returnLastFrame'],
              draft: args['draft'],
              draftMode: args['draftMode'],
              draft_task_id: args['draft_task_id'],
              draftTaskId: args['draftTaskId'],
              chainFromPreviousShotId: args['chainFromPreviousShotId'],
              output_format: args['output_format'],
              outputFormat: args['outputFormat'],
              multimodalRefs: args['multimodalRefs'],
            }),
            ctx
          );
        }

        case 'validate_seedance_shot': {
          return requestJson(
            'POST',
            `/api/projects/${enc(args['projectId'], 'projectId')}/shots/${enc(args['shotId'], 'shotId')}/validate`,
            stripUndefined({
              modelProfileId: args['modelProfileId'],
              providerId: args['providerId'],
              audioMode: args['audioMode'],
              autoFix: args['autoFix'],
              framingStrategy: args['framingStrategy'],
              chainFromPreviousShotId: args['chainFromPreviousShotId'],
            }),
            ctx
          );
        }

        case 'list_workflows': {
          const query = buildQuery({
            tag: args['tag'],
            model: args['model'],
          });
          return requestJson('GET', `/api/workflows${query}`, undefined, ctx);
        }

        case 'run_workflow': {
          return requestJson(
            'POST',
            `/api/projects/${enc(args['projectId'], 'projectId')}/workflows/${enc(args['workflowId'], 'workflowId')}/run`,
            stripUndefined({
              inputs: args['inputs'],
              dryRun: args['dryRun'],
              resumeExecutionId: args['resumeExecutionId'],
              gateDecision: args['gateDecision'],
            }),
            ctx
          );
        }

        case 'register_workflow': {
          return requestJson(
            'POST',
            '/api/workflows',
            stripUndefined({
              manifest: args['manifest'] ?? args['workflowYaml'] ?? args['yaml'],
              definition: args['definition'],
            }),
            ctx
          );
        }

        case 'generate_media': {
          return requestJson(
            'POST',
            `/api/projects/${enc(args['projectId'], 'projectId')}/media/generate`,
            stripUndefined({
              shotId: args['shotId'],
              kind: args['kind'],
              providerId: args['providerId'],
              modelId: args['modelId'],
              prompt: args['prompt'],
              aspectRatio: args['aspectRatio'],
              resolution: args['resolution'],
              durationSec: args['durationSec'],
              generateAudio: args['generateAudio'],
              references: args['references'],
              taskMode: args['taskMode'],
            }),
            ctx
          );
        }

        case 'get_media_job': {
          return requestJson(
            'GET',
            `/api/media/jobs/${enc(args['jobId'], 'jobId')}`,
            undefined,
            ctx
          );
        }

        case 'list_media_providers': {
          const query = buildQuery({ kind: args['kind'] });
          return requestJson('GET', `/api/media/providers${query}`, undefined, ctx);
        }

        case 'get_timeline': {
          return requestJson(
            'GET',
            `/api/projects/${enc(args['projectId'], 'projectId')}/timeline`,
            undefined,
            ctx
          );
        }

        case 'edit_timeline': {
          const opName =
            (typeof args['operation'] === 'string' && args['operation'].trim()) ||
            (typeof args['op'] === 'string' && args['op'].trim()) ||
            '';
          if (!opName) {
            throw new Error('edit_timeline requires "operation" or "op"');
          }
          const { projectId: _pid, ...rest } = args;
          return requestJson(
            'POST',
            `/api/projects/${enc(args['projectId'], 'projectId')}/timeline/edit`,
            stripUndefined(rest),
            ctx
          );
        }

        case 'render_timeline': {
          return requestJson(
            'POST',
            `/api/projects/${enc(args['projectId'], 'projectId')}/timeline/render`,
            stripUndefined({
              format: args['format'],
              resolution: args['resolution'],
              fps: args['fps'],
            }),
            ctx
          );
        }

        case 'export_daw_project': {
          return requestJson(
            'POST',
            `/api/projects/${enc(args['projectId'], 'projectId')}/daw/export`,
            stripUndefined({
              format: args['format'],
              includeSpottingSheet: args['includeSpottingSheet'],
            }),
            ctx
          );
        }

        case 'sync_daw_connector': {
          const hasActionOrCommand =
            (typeof args['action'] === 'string' && args['action'].trim().length > 0) ||
            (typeof args['command'] === 'string' && args['command'].trim().length > 0);
          if (!hasActionOrCommand) {
            throw new Error('sync_daw_connector requires "action" or "command"');
          }
          return requestJson(
            'POST',
            `/api/projects/${enc(args['projectId'], 'projectId')}/daw/sync`,
            stripUndefined({
              connectorId: args['connectorId'],
              action: args['action'],
              command: args['command'],
              transportCmd: args['transportCmd'],
              timeSec: args['timeSec'],
              bpm: args['bpm'],
              trackIndex: args['trackIndex'],
              param: args['param'],
              value: args['value'],
              exportFormat: args['exportFormat'],
              mixdownPath: args['mixdownPath'],
            }),
            ctx
          );
        }

        case 'update_mix_bus': {
          const pickNonEmptyString = (...vals: unknown[]): string | undefined => {
            for (const v of vals) {
              if (typeof v === 'string' && v.trim().length > 0) {
                return v.trim();
              }
            }
            return undefined;
          };
          const trackId = pickNonEmptyString(
            args['trackId'],
            args['bus'],
            args['track'],
            args['busId']
          );
          const rawBuses = args['buses'];
          let hasNonEmptyBuses = false;
          if (rawBuses !== undefined) {
            if (Array.isArray(rawBuses)) {
              if (rawBuses.length === 0) {
                throw new Error('update_mix_bus "buses" array must not be empty');
              }
              hasNonEmptyBuses = true;
            } else if (rawBuses && typeof rawBuses === 'object') {
              if (Object.keys(rawBuses as Record<string, unknown>).length === 0) {
                throw new Error('update_mix_bus "buses" object must not be empty');
              }
              hasNonEmptyBuses = true;
            } else {
              throw new Error('update_mix_bus "buses" must be a non-empty object or array');
            }
          }
          const hasTarget =
            Boolean(trackId) ||
            hasNonEmptyBuses ||
            typeof args['enableMasterMix'] === 'boolean' ||
            args['renderMixdown'] === true;
          if (!hasTarget) {
            throw new Error(
              'update_mix_bus requires "trackId", "bus", "track", "busId", non-empty "buses", "enableMasterMix", or "renderMixdown"'
            );
          }
          return requestJson(
            'POST',
            `/api/projects/${enc(args['projectId'], 'projectId')}/daw/mix`,
            stripUndefined({
              trackId,
              volumeDb: args['volumeDb'],
              pan: args['pan'],
              muted: args['muted'],
              solo: args['solo'],
              eq: args['eq'],
              useDawMixdown: args['useDawMixdown'],
              dawMixdownAssetId: args['dawMixdownAssetId'],
              enableMasterMix: args['enableMasterMix'],
              buses: args['buses'],
              renderMixdown: args['renderMixdown'],
            }),
            ctx
          );
        }

        case 'get_project_state': {
          const query = buildQuery({
            includeAst: args['includeAst'],
            includeShots: args['includeShots'],
            includeTimeline: args['includeTimeline'],
          });
          return requestJson(
            'GET',
            `/api/projects/${enc(args['projectId'], 'projectId')}${query}`,
            undefined,
            ctx
          );
        }

        case 'compose_chat_action': {
          return requestJson(
            'POST',
            `/api/projects/${enc(args['projectId'], 'projectId')}/chat`,
            stripUndefined({
              message: args['message'],
              provider: args['provider'],
              applyPatches: args['applyPatches'],
              stream: false,
            }),
            ctx
          );
        }

        default: {
          const exhaustive: never = name;
          throw new Error(`Unsupported canonical tool: ${String(exhaustive)}`);
        }
      }
    },

    async readModelsResource() {
      return {
        models: listModelProfiles(),
        aliases: MODEL_ID_ALIASES,
      };
    },

    async readWorkflowsResource() {
      return requestJson('GET', '/api/workflows');
    },

    async readProvidersResource() {
      return requestJson('GET', '/api/media/providers');
    },

    async readProjectResource(projectId: string) {
      return requestJson('GET', `/api/projects/${enc(projectId, 'projectId')}`);
    },
  };

  return executor;
}
