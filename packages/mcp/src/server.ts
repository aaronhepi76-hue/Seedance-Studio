import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AnySchema } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import {
  AspectRatioSchema,
  AudioModeSchema,
  CANONICAL_TOOLS,
  DAWExportFormatSchema,
  MODEL_ID_ALIASES,
  ResolutionSchema,
  SeedanceTaskModeSchema,
  TrackEqSchema,
  listModelProfiles,
  type CanonicalToolName,
} from '@seedance/core';
import { z } from 'zod';
import { registerSeedancePrompts } from './prompts.js';
import type { CreateMcpServerOptions, SeedanceToolExecutor } from './types.js';

const OPEN_WORLD_TOOLS = new Set<CanonicalToolName>([
  'run_workflow',
  'generate_media',
  'sync_daw_connector',
  'compose_chat_action',
]);

const MCP_DAW_SYNC_ACTIONS = [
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

const MCP_EDIT_TIMELINE_OPERATIONS = [
  'add_clip',
  'trim_clip',
  'split_clip',
  'move_clip',
  'slip_clip',
  'delete_clip',
  'remove_clip',
  'reorder_clip',
  'duplicate_clip',
  'set_speed',
  'set_transition',
  'add_overlay',
  'update_overlay',
  'add_track',
  'remove_track',
  'update_track',
  'add_marker',
  'remove_marker',
  'auto_assemble',
  'auto_assemble_from_shots',
  'split',
  'trim',
  'move',
  'slip',
  'delete',
  'reorder',
  'duplicate',
  'speed',
  'undo',
  'redo',
] as const;

/**
 * Returns a pure `z.ZodObject` runtime input schema for `@modelcontextprotocol/sdk`
 * (never `ZodEffects`) so MCP clients using REST/shorthand aliases work seamlessly
 * while keeping `CANONICAL_TOOLS` untouched for 100% static plugin parity.
 */
function getMcpRuntimeInputSchema(tool: (typeof CANONICAL_TOOLS)[number]): AnySchema {
  switch (tool.name) {
    case 'register_workflow': {
      const schemaWithPassthrough = tool.inputSchema as unknown as { passthrough?: () => unknown };
      return (
        typeof schemaWithPassthrough.passthrough === 'function'
          ? schemaWithPassthrough.passthrough()
          : tool.inputSchema
      ) as unknown as AnySchema;
    }

    case 'generate_shot_list': {
      return z
        .object({
          projectId: z.string().min(1).describe('Target project ID'),
          targetModel: z
            .string()
            .optional()
            .describe('Seedance model ID or alias (e.g. seedance-2.5, seedance-2.0)'),
          targetModelProfile: z
            .string()
            .optional()
            .describe('Seedance model profile alias (equivalent to targetModel)'),
          sceneIds: z.array(z.string()).optional().describe('Optional subset of scene IDs to break down'),
          pacing: z.enum(['tight', 'balanced', 'long_take']).optional().describe('Shot duration pacing profile'),
          audioMode: AudioModeSchema.optional().describe('Project audio routing mode'),
        })
        .passthrough() as unknown as AnySchema;
    }

    case 'edit_timeline': {
      return z
        .object({
          projectId: z.string().min(1).describe('Target project ID'),
          operation: z.enum(MCP_EDIT_TIMELINE_OPERATIONS).optional().describe('Timeline edit operation'),
          op: z.string().min(1).optional().describe('Shorthand alias for operation'),
          clipId: z.string().optional().describe('Target clip ID'),
          trackId: z.string().optional().describe('Target track ID'),
          payload: z.record(z.string(), z.unknown()).optional().describe('Operation-specific parameters'),
        })
        .passthrough() as unknown as AnySchema;
    }

    case 'update_mix_bus': {
      const McpBusPatchSchema = z.object({
        volumeDb: z.number().min(-60).max(12).optional().describe('Bus gain in dB (-60..12)'),
        pan: z.number().min(-1).max(1).optional().describe('Stereo pan (-1 left .. +1 right)'),
        muted: z.boolean().optional().describe('Mute toggle'),
        solo: z.boolean().optional().describe('Solo toggle'),
        eq: TrackEqSchema.partial().optional().describe('3-band EQ adjustments in dB'),
        useDawMixdown: z.boolean().optional().describe('Enable imported external DAW mixdown'),
        dawMixdownAssetId: z.string().optional().describe('Imported DAW mixdown asset ID'),
      });
      return z
        .object({
          projectId: z.string().min(1).describe('Target project ID'),
          trackId: z.string().min(1).optional().describe('Target track or mix bus ID'),
          bus: z.string().min(1).optional().describe('Target mix bus alias (e.g. dialogue, sfx, music, master)'),
          track: z.string().min(1).optional().describe('Target track alias (equivalent to trackId/bus)'),
          busId: z.string().min(1).optional().describe('Target mix bus ID alias'),
          volumeDb: z.number().min(-60).max(12).optional().describe('Bus gain in dB (-60..12)'),
          pan: z.number().min(-1).max(1).optional().describe('Stereo pan (-1 left .. +1 right)'),
          muted: z.boolean().optional().describe('Mute toggle'),
          solo: z.boolean().optional().describe('Solo toggle'),
          eq: TrackEqSchema.partial().optional().describe('3-band EQ adjustments in dB'),
          useDawMixdown: z.boolean().optional().describe('Enable imported external DAW mixdown'),
          dawMixdownAssetId: z.string().optional().describe('Imported DAW mixdown asset ID'),
          enableMasterMix: z.boolean().optional().describe('Toggle external master mix A/B'),
          buses: z
            .union([
              z.record(z.string(), McpBusPatchSchema),
              z.array(
                McpBusPatchSchema.extend({
                  trackId: z.string().min(1).optional(),
                  bus: z.string().min(1).optional(),
                  track: z.string().min(1).optional(),
                  busId: z.string().min(1).optional(),
                  kind: z.string().min(1).optional(),
                  id: z.string().min(1).optional(),
                  name: z.string().min(1).optional(),
                })
              ),
            ])
            .optional()
            .describe('Batch bus patch map or array'),
          renderMixdown: z.boolean().optional().describe('Render updated stereo WAV mixdown'),
        })
        .passthrough() as unknown as AnySchema;
    }

    case 'sync_daw_connector': {
      return z
        .object({
          projectId: z.string().min(1).describe('Target project ID'),
          connectorId: z.string().min(1).describe('Registered DAW connector ID'),
          action: z.enum(MCP_DAW_SYNC_ACTIONS).optional().describe('DAW sync action'),
          command: z
            .enum([...MCP_DAW_SYNC_ACTIONS, 'trackParam'])
            .optional()
            .describe('Alias for action (supports trackParam)'),
          transportCmd: z.enum(['play', 'stop', 'pause', 'seek']).optional(),
          timeSec: z.number().nonnegative().optional().describe('Seek position in seconds'),
          bpm: z.number().positive().optional().describe('Project tempo in BPM'),
          trackIndex: z.number().int().nonnegative().optional().describe('Target DAW track index'),
          param: z.enum(['volume', 'pan', 'mute', 'solo']).optional().describe('Track mixer parameter'),
          value: z.union([z.number(), z.boolean()]).optional().describe('Parameter value'),
          exportFormat: DAWExportFormatSchema.optional().describe('DAW export format for push_project'),
          mixdownPath: z.string().optional().describe('Optional mixdown WAV path for import_mixdown'),
        })
        .passthrough() as unknown as AnySchema;
    }

    case 'compile_seedance_prompt': {
      return z
        .object({
          projectId: z.string().min(1).describe('Target project ID'),
          shotId: z.string().min(1).describe('Target shot ID'),
          modelProfileId: z.string().optional().describe('Seedance model profile override'),
          modelProfile: z.string().optional().describe('Alias for modelProfileId'),
          providerId: z.string().optional().describe('Target provider/gateway ID'),
          audioMode: AudioModeSchema.optional().describe('Audio routing mode override'),
          autoWorkaround: z
            .boolean()
            .optional()
            .default(true)
            .describe('Auto-convert conflicting first_frame + reference_image via Omni workaround'),
          autoFix: z.boolean().optional().describe('Apply auto-fixable pre-flight lint fixes'),
          taskMode: SeedanceTaskModeSchema.optional().describe('Seedance task mode override'),
          seedanceTaskMode: SeedanceTaskModeSchema.optional().describe('Alias for taskMode'),
          ratio: AspectRatioSchema.optional().describe('Output aspect ratio override'),
          aspectRatio: AspectRatioSchema.optional().describe('Alias for ratio'),
          duration: z
            .number()
            .optional()
            .describe('Duration override in seconds (-1 for Locked edit_video/edit_audio)'),
          durationSec: z.number().optional().describe('Alias for duration'),
          resolution: ResolutionSchema.optional().describe('Output resolution override'),
          return_last_frame: z.boolean().optional().describe('Request last-frame return for chaining'),
          returnLastFrame: z.boolean().optional().describe('Alias for return_last_frame'),
          draft: z.boolean().optional().describe('Enable Seedance 2.5 480p Draft Mode'),
          draftMode: z.boolean().optional().describe('Alias for draft'),
          draft_task_id: z
            .string()
            .optional()
            .describe('Seedance 2.5 draft_task_id for 1080p upgrade'),
          draftTaskId: z.string().optional().describe('Alias for draft_task_id'),
          chainFromPreviousShotId: z
            .string()
            .optional()
            .describe('Predecessor shot ID for return_last_frame chaining'),
          whiteModelTagStyle: z.enum(['en', 'zh']).optional().describe('White-model tag syntax style'),
        })
        .passthrough() as unknown as AnySchema;
    }

    case 'validate_seedance_shot': {
      return z
        .object({
          projectId: z.string().min(1).describe('Target project ID'),
          shotId: z.string().min(1).describe('Target shot ID'),
          modelProfileId: z.string().optional().describe('Seedance model profile override'),
          providerId: z.string().optional().describe('Target provider/gateway ID'),
          audioMode: AudioModeSchema.optional().describe('Audio routing mode override'),
          autoFix: z.boolean().optional().describe('Apply auto-fixable pre-flight lint fixes'),
          framingStrategy: z
            .enum(['omni_workaround', 'two_pass'])
            .optional()
            .describe('Conflict resolution strategy for first_frame + reference_image'),
          chainFromPreviousShotId: z
            .string()
            .optional()
            .describe('Predecessor shot ID for return_last_frame chaining validation'),
        })
        .passthrough() as unknown as AnySchema;
    }

    case 'run_workflow': {
      return z
        .object({
          projectId: z.string().min(1).describe('Target project ID'),
          workflowId: z.string().min(1).describe('Workflow manifest ID to run'),
          inputs: z.record(z.string(), z.unknown()).optional().describe('Workflow input parameters'),
          dryRun: z
            .boolean()
            .optional()
            .default(false)
            .describe('Validate and plan without external spend'),
          resumeExecutionId: z
            .string()
            .min(1)
            .optional()
            .describe('Paused workflow execution ID to resume at a human_gate'),
          gateDecision: z
            .object({
              stepId: z.string().min(1).describe('Paused human_gate step ID'),
              approved: z.boolean().describe('Whether to approve or reject the gate'),
              payload: z.unknown().optional(),
              note: z.string().optional(),
              reason: z.string().optional(),
            })
            .optional()
            .describe('Human approval gate decision when resuming a paused workflow'),
        })
        .passthrough() as unknown as AnySchema;
    }

    default:
      return tool.inputSchema as unknown as AnySchema;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateMcpRuntimeToolArgs(
  toolName: CanonicalToolName,
  args: Record<string, unknown>
): void {
  if (toolName === 'edit_timeline') {
    const op =
      (typeof args['operation'] === 'string' && args['operation'].trim()) ||
      (typeof args['op'] === 'string' && args['op'].trim()) ||
      '';
    if (!op) {
      throw new Error('edit_timeline requires non-empty "operation" or "op"');
    }
  } else if (toolName === 'update_mix_bus') {
    const rawBuses = args['buses'];
    let hasNonEmptyBuses = false;
    if (rawBuses !== undefined) {
      if (Array.isArray(rawBuses)) {
        if (rawBuses.length === 0) {
          throw new Error('update_mix_bus "buses" array must not be empty');
        }
        hasNonEmptyBuses = true;
      } else if (isPlainObject(rawBuses)) {
        if (Object.keys(rawBuses).length === 0) {
          throw new Error('update_mix_bus "buses" object must not be empty');
        }
        hasNonEmptyBuses = true;
      } else {
        throw new Error('update_mix_bus "buses" must be a non-empty object or array');
      }
    }
    const hasTarget =
      (typeof args['trackId'] === 'string' && args['trackId'].trim().length > 0) ||
      (typeof args['bus'] === 'string' && args['bus'].trim().length > 0) ||
      (typeof args['track'] === 'string' && args['track'].trim().length > 0) ||
      (typeof args['busId'] === 'string' && args['busId'].trim().length > 0) ||
      hasNonEmptyBuses ||
      typeof args['enableMasterMix'] === 'boolean' ||
      args['renderMixdown'] === true;
    if (!hasTarget) {
      throw new Error(
        'update_mix_bus requires at least one of "trackId", "bus", "track", "busId", non-empty "buses", "enableMasterMix", or "renderMixdown"'
      );
    }
  } else if (toolName === 'sync_daw_connector') {
    const actionOrCmd =
      (typeof args['action'] === 'string' && args['action'].trim()) ||
      (typeof args['command'] === 'string' && args['command'].trim()) ||
      '';
    if (!actionOrCmd) {
      throw new Error('sync_daw_connector requires non-empty "action" or "command"');
    }
  }
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  if (typeof err === 'string') {
    return err;
  }
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function toJsonText(data: unknown): string {
  if (typeof data === 'string') {
    return data;
  }
  return JSON.stringify(data ?? null, null, 2);
}

/**
 * Creates a configured `@modelcontextprotocol/sdk` `McpServer` registering:
 * - All 18 canonical Seedance tools (matching `CANONICAL_TOOLS` names, schemas, and consequential annotations)
 * - 3 static MCP resources (`seedance://models`, `seedance://workflows`, `seedance://providers`)
 * - 1 dynamic MCP resource template (`seedance://projects/{projectId}`)
 * - 3 MCP prompts (`seedance-director`, `screenplay-breakdown`, `sound-spotting`)
 */
export function createSeedanceMcpServer(
  executor: SeedanceToolExecutor,
  options?: CreateMcpServerOptions
): McpServer {
  const server = new McpServer({
    name: options?.name ?? 'seedance-director-studio',
    version: options?.version ?? '0.1.0',
  });

  // 1. Register all 18 canonical tools (omit outputSchema so embedded & proxy outputs remain universal)
  for (const tool of CANONICAL_TOOLS) {
    const annotations: ToolAnnotations = {
      title: tool.summary,
      readOnlyHint: !tool.consequential,
      destructiveHint: tool.consequential,
      idempotentHint: !tool.consequential,
      openWorldHint: OPEN_WORLD_TOOLS.has(tool.name),
    };

    const effectiveInputSchema = getMcpRuntimeInputSchema(tool);

    server.registerTool(
      tool.name,
      {
        title: tool.summary,
        description: tool.description,
        inputSchema: effectiveInputSchema,
        annotations,
      },
      async (
        args: Record<string, unknown>,
        extra: { signal?: AbortSignal; requestId?: string | number }
      ): Promise<CallToolResult> => {
        try {
          const safeArgs = args ?? {};
          validateMcpRuntimeToolArgs(tool.name, safeArgs);
          const result = await executor.executeTool(
            tool.name,
            safeArgs,
            {
              signal: extra?.signal,
              requestId: extra?.requestId,
            }
          );
          return {
            content: [
              {
                type: 'text',
                text: toJsonText(result),
              },
            ],
          };
        } catch (err) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: formatErrorMessage(err),
              },
            ],
          };
        }
      }
    );
  }

  // 2. Register static resources
  server.registerResource(
    'seedance-models',
    'seedance://models',
    {
      title: 'Seedance 2.0 & 2.5 Capability Profiles',
      description: 'Official Seedance 2.0 and 2.5 model capability profiles and aliases.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const payload = executor.readModelsResource
        ? await executor.readModelsResource()
        : {
            models: listModelProfiles(),
            aliases: MODEL_ID_ALIASES,
          };
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: toJsonText(payload),
          },
        ],
      };
    }
  );

  server.registerResource(
    'seedance-workflows',
    'seedance://workflows',
    {
      title: 'Seedance Workflows',
      description: 'Built-in and registered custom Seedance Studio workflows.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const payload = executor.readWorkflowsResource
        ? await executor.readWorkflowsResource()
        : await executor.executeTool('list_workflows', {});
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: toJsonText(payload),
          },
        ],
      };
    }
  );

  server.registerResource(
    'seedance-providers',
    'seedance://providers',
    {
      title: 'Media Generation Providers',
      description: 'Registered image, video, and audio generation providers and readiness state.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const payload = executor.readProvidersResource
        ? await executor.readProvidersResource()
        : await executor.executeTool('list_media_providers', {});
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: toJsonText(payload),
          },
        ],
      };
    }
  );

  // 3. Register dynamic project resource template
  server.registerResource(
    'seedance-project',
    new ResourceTemplate('seedance://projects/{projectId}', { list: undefined }),
    {
      title: 'Seedance Project State',
      description: 'Live screenplay, Visual Bible, shot list, spotting sheet, and timeline state for a project.',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const rawId = variables['projectId'];
      const projectId = Array.isArray(rawId) ? rawId[0] ?? '' : String(rawId ?? '');
      const payload = executor.readProjectResource
        ? await executor.readProjectResource(projectId)
        : await executor.executeTool('get_project_state', { projectId });
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: toJsonText(payload),
          },
        ],
      };
    }
  );

  // 4. Register prompts
  registerSeedancePrompts(server);

  return server;
}
