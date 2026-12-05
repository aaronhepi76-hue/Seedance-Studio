import { z } from 'zod';
import {
  AspectRatioSchema,
  AudioModeSchema,
  CANONICAL_TOOL_NAMES,
  DAWExportFormatSchema,
  MediaKindSchema,
  MediaTaskModeSchema,
  ResolutionSchema,
  type CanonicalToolDefinition,
  type CanonicalToolName,
} from '../schemas/index.js';
import { zodToJsonSchema } from './schema-cleaner.js';

export interface CanonicalToolSpec extends CanonicalToolDefinition {
  inputSchema: z.ZodTypeAny;
  outputSchema: z.ZodTypeAny;
}

function defineTool(spec: {
  name: CanonicalToolName;
  operationId: string;
  httpMethod: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  httpPath: string;
  summary: string;
  description: string;
  consequential: boolean;
  category: CanonicalToolDefinition['category'];
  inputSchema: z.ZodTypeAny;
  outputSchema: z.ZodTypeAny;
}): CanonicalToolSpec {
  return {
    ...spec,
    inputJsonSchema: zodToJsonSchema(spec.inputSchema),
    outputJsonSchema: zodToJsonSchema(spec.outputSchema),
  };
}

/**
 * Exact 18 Canonical Tool Definitions matching PROJECT.md § Interface Contracts verbatim
 * (9 read-only consequential: false, 9 mutating consequential: true; safely <= 30 ChatGPT cap).
 */
export const CANONICAL_TOOLS: readonly CanonicalToolSpec[] = [
  // 1. parse_screenplay
  defineTool({
    name: 'parse_screenplay',
    operationId: 'parse_screenplay',
    httpMethod: 'POST',
    httpPath: '/api/projects/{projectId}/screenplay/parse',
    summary: 'Parse a Fountain, Final Draft (.fdx), Markdown, or plain-text screenplay',
    description:
      'Parses screenplay text or FDX XML into a structured Scene AST, extracts Cast/Locations/Props/Wardrobe/Audio cues/Page-Eighths, and initializes a Visual Bible.',
    consequential: false,
    category: 'screenplay',
    inputSchema: z.object({
      projectId: z.string().optional().describe('Optional target project ID to attach parsed screenplay'),
      content: z.string().min(1).describe('Raw Fountain, FDX XML, Markdown, or plain-text screenplay'),
      format: z
        .enum(['auto', 'fountain', 'fdx', 'markdown', 'plaintext'])
        .optional()
        .describe('Source format (auto-detected if omitted)'),
      filename: z.string().optional().describe('Optional original filename hint'),
    }),
    outputSchema: z.object({
      format: z.string(),
      scenes: z.array(z.record(z.string(), z.unknown())),
      breakdown: z.record(z.string(), z.unknown()),
      visualBible: z.record(z.string(), z.unknown()),
      warnings: z.array(z.record(z.string(), z.unknown())),
      fidelityReport: z.record(z.string(), z.unknown()).optional(),
    }),
  }),

  // 2. generate_shot_list
  defineTool({
    name: 'generate_shot_list',
    operationId: 'generate_shot_list',
    httpMethod: 'POST',
    httpPath: '/api/projects/{projectId}/shots/generate',
    summary: 'Generate Master-first shot breakdown with 180° continuity floorplan & spotting sheet',
    description:
      'Breaks parsed scenes into Master-first coverage shots (1A, 1B, 1C...) with explicit 180° axis-of-action floorplans, 30° jump-cut safety, dialogue timing budgets, and a 24fps 5-stem spotting sheet.',
    consequential: false,
    category: 'shots',
    inputSchema: z.object({
      projectId: z.string().min(1).describe('Target project ID'),
      targetModel: z.string().optional().describe('Seedance model ID or alias (e.g. seedance-2.5, seedance-2.0)'),
      sceneIds: z.array(z.string()).optional().describe('Optional subset of scene IDs to break down'),
      pacing: z.enum(['tight', 'balanced', 'long_take']).optional().describe('Shot duration pacing profile'),
      audioMode: AudioModeSchema.optional().describe('Project audio routing mode'),
    }),
    outputSchema: z.object({
      shots: z.array(z.record(z.string(), z.unknown())),
      floorplans: z.array(z.record(z.string(), z.unknown())),
      spottingSheet: z.record(z.string(), z.unknown()),
      continuityAudit: z.record(z.string(), z.unknown()),
    }),
  }),

  // 3. compile_seedance_prompt
  defineTool({
    name: 'compile_seedance_prompt',
    operationId: 'compile_seedance_prompt',
    httpMethod: 'POST',
    httpPath: '/api/projects/{projectId}/shots/{shotId}/compile',
    summary: 'Compile a best-practice 5-layer Seedance 2.0 or 2.5 prompt & Ark payload',
    description:
      'Compiles a shot with @Image/@Video/@Audio/@WhiteModel bindings, official ()/<>/{}/[] audio & subtitle markup, Shot 1..N (2.0) vs [start-end] + End state (2.5), pre-flight lint, and token cost estimate.',
    consequential: false,
    category: 'shots',
    inputSchema: z.object({
      projectId: z.string().min(1).describe('Target project ID'),
      shotId: z.string().min(1).describe('Target shot ID'),
      modelProfileId: z.string().optional().describe('Seedance model profile override'),
      audioMode: AudioModeSchema.optional().describe('Audio routing mode override'),
      autoWorkaround: z
        .boolean()
        .optional()
        .describe('Auto-apply Omni-Reference first-frame workaround if framing + ref roles collide'),
    }),
    outputSchema: z.object({
      shotId: z.string(),
      modelProfileId: z.string(),
      compiledPrompt: z.string(),
      apiPayload: z.record(z.string(), z.unknown()),
      lintResult: z.record(z.string(), z.unknown()),
      costEstimate: z.record(z.string(), z.unknown()),
    }),
  }),

  // 4. validate_seedance_shot
  defineTool({
    name: 'validate_seedance_shot',
    operationId: 'validate_seedance_shot',
    httpMethod: 'POST',
    httpPath: '/api/projects/{projectId}/shots/{shotId}/validate',
    summary: 'Run pre-flight Seedance 2.0/2.5 API, prompt, media cap & continuity linter',
    description:
      'Validates role mutual exclusion, Locked/Unlocked parameters, Draft Mode support, native 4K routing, real-face asset:// compliance, media limits, and 180°/30° continuity with auto-fix suggestions.',
    consequential: false,
    category: 'shots',
    inputSchema: z.object({
      projectId: z.string().min(1).describe('Target project ID'),
      shotId: z.string().min(1).describe('Target shot ID'),
      modelProfileId: z.string().optional().describe('Seedance model profile ID or alias'),
      providerId: z.string().optional().describe('Gateway/provider profile ID (e.g. byteplus-modelark, fal-ai)'),
    }),
    outputSchema: z.object({
      valid: z.boolean(),
      errors: z.array(z.record(z.string(), z.unknown())),
      warnings: z.array(z.record(z.string(), z.unknown())),
      autoFixes: z.array(z.record(z.string(), z.unknown())),
      continuityIssues: z.array(z.record(z.string(), z.unknown())),
    }),
  }),

  // 5. list_workflows
  defineTool({
    name: 'list_workflows',
    operationId: 'list_workflows',
    httpMethod: 'GET',
    httpPath: '/api/workflows',
    summary: 'List built-in Seedance workflows and registered custom workflow plugins',
    description:
      'Returns all 10 built-in Seedance filmmaking workflows plus any user-registered declarative seedance-studio/v1 YAML/JSON workflow plugins.',
    consequential: false,
    category: 'workflows',
    inputSchema: z.object({
      tag: z.string().optional().describe('Optional tag filter'),
      model: z.string().optional().describe('Optional compatible model filter (e.g. seedance-2.5)'),
    }),
    outputSchema: z.object({
      workflows: z.array(z.record(z.string(), z.unknown())),
    }),
  }),

  // 6. run_workflow
  defineTool({
    name: 'run_workflow',
    operationId: 'run_workflow',
    httpMethod: 'POST',
    httpPath: '/api/projects/{projectId}/workflows/{workflowId}/run',
    summary: 'Execute a built-in or custom declarative Seedance workflow DAG',
    description:
      'Runs a validated workflow DAG in deterministic topological order with permission enforcement, cost guards, and step-by-step execution trace.',
    consequential: true,
    category: 'workflows',
    inputSchema: z.object({
      projectId: z.string().min(1).describe('Target project ID'),
      workflowId: z.string().min(1).describe('Workflow plugin ID'),
      inputs: z.record(z.string(), z.unknown()).optional().describe('Workflow input parameters'),
      dryRun: z.boolean().optional().describe('When true, simulate execution without side effects'),
    }),
    outputSchema: z.object({
      executionId: z.string(),
      workflowId: z.string(),
      status: z.string(),
      stepTraces: z.array(z.record(z.string(), z.unknown())),
      totalEstimatedCostUsd: z.number(),
      outputs: z.record(z.string(), z.unknown()),
    }),
  }),

  // 7. register_workflow
  defineTool({
    name: 'register_workflow',
    operationId: 'register_workflow',
    httpMethod: 'POST',
    httpPath: '/api/workflows',
    summary: 'Register a custom declarative seedance-studio/v1 YAML or JSON workflow plugin',
    description:
      'Parses, schema-validates, checks for DAG cycles, and registers a custom workflow plugin so it can be executed on any project.',
    consequential: true,
    category: 'workflows',
    inputSchema: z.object({
      manifest: z.string().optional().describe('YAML or JSON string of a seedance-studio/v1 workflow manifest'),
      definition: z.record(z.string(), z.unknown()).optional().describe('Parsed workflow definition object'),
    }),
    outputSchema: z.object({
      registered: z.boolean(),
      workflowId: z.string(),
      version: z.string(),
      validationWarnings: z.array(z.string()),
    }),
  }),

  // 8. generate_media
  defineTool({
    name: 'generate_media',
    operationId: 'generate_media',
    httpMethod: 'POST',
    httpPath: '/api/projects/{projectId}/media/generate',
    summary: 'Generate image, video, or audio via Antigravity native, Seedance Ark, external APIs, or local synth',
    description:
      'Submits an image, video, or audio generation job to any configured provider (antigravity-native, seedance-ark, fal-media, runway, kling, google-genai, elevenlabs, openai-compatible-media, local-deterministic).',
    consequential: true,
    category: 'media',
    inputSchema: z.object({
      projectId: z.string().min(1).describe('Target project ID'),
      shotId: z.string().optional().describe('Optional shot ID to associate generated asset'),
      kind: MediaKindSchema.describe('Media type: image, video, or audio'),
      providerId: z.string().min(1).describe('Provider ID (e.g. antigravity-native, seedance-ark, local-deterministic)'),
      modelId: z.string().optional().describe('Optional provider model ID'),
      prompt: z.string().min(1).describe('Generation prompt'),
      aspectRatio: AspectRatioSchema.optional().describe('Aspect ratio'),
      resolution: ResolutionSchema.optional().describe('Output resolution'),
      durationSec: z.number().optional().describe('Video/audio duration in seconds'),
      generateAudio: z.boolean().optional().describe('Enable native audio generation'),
      references: z.array(z.record(z.string(), z.unknown())).optional().describe('Multimodal reference slots'),
      taskMode: MediaTaskModeSchema.optional().describe('Task mode (t2v, i2v, omni_reference, video_edit, etc.)'),
    }),
    outputSchema: z.object({
      jobId: z.string(),
      status: z.string(),
      providerId: z.string(),
      asset: z.record(z.string(), z.unknown()).optional(),
      handoff: z.record(z.string(), z.unknown()).optional(),
    }),
  }),

  // 9. get_media_job
  defineTool({
    name: 'get_media_job',
    operationId: 'get_media_job',
    httpMethod: 'GET',
    httpPath: '/api/media/jobs/{jobId}',
    summary: 'Poll status and retrieve asset output for an async media generation job',
    description:
      'Returns current status, progress, completed AssetRecord, Antigravity handoff payload, or error details for a media generation job.',
    consequential: false,
    category: 'media',
    inputSchema: z.object({
      jobId: z.string().min(1).describe('Media generation job ID'),
    }),
    outputSchema: z.object({
      jobId: z.string(),
      status: z.string(),
      progress: z.number().optional(),
      asset: z.record(z.string(), z.unknown()).optional(),
      handoff: z.record(z.string(), z.unknown()).optional(),
      error: z.record(z.string(), z.unknown()).optional(),
    }),
  }),

  // 10. list_media_providers
  defineTool({
    name: 'list_media_providers',
    operationId: 'list_media_providers',
    httpMethod: 'GET',
    httpPath: '/api/media/providers',
    summary: 'List all available image, video, and audio generation providers and readiness',
    description:
      'Returns all registered media providers (Antigravity native bridge, Seedance Ark, external APIs, local deterministic synth) with supported kinds, readiness flags, and capabilities.',
    consequential: false,
    category: 'media',
    inputSchema: z.object({
      kind: MediaKindSchema.optional().describe('Optional filter by image, video, or audio'),
    }),
    outputSchema: z.object({
      providers: z.array(z.record(z.string(), z.unknown())),
    }),
  }),

  // 11. get_timeline
  defineTool({
    name: 'get_timeline',
    operationId: 'get_timeline',
    httpMethod: 'GET',
    httpPath: '/api/projects/{projectId}/timeline',
    summary: 'Fetch the multi-track NLE timeline for a project',
    description:
      'Returns the complete multi-track TimelineProject (video, dialogue, SFX, ambience, music, overlays, markers, and mix buses).',
    consequential: false,
    category: 'timeline',
    inputSchema: z.object({
      projectId: z.string().min(1).describe('Target project ID'),
    }),
    outputSchema: z.object({
      timeline: z.record(z.string(), z.unknown()),
    }),
  }),

  // 12. edit_timeline
  defineTool({
    name: 'edit_timeline',
    operationId: 'edit_timeline',
    httpMethod: 'POST',
    httpPath: '/api/projects/{projectId}/timeline/edit',
    summary: 'Apply a non-destructive edit operation to the NLE timeline',
    description:
      'Performs add_clip, trim_clip, split_clip, move_clip, slip_clip, delete_clip, set_speed, set_transition, add_overlay, add_track, undo, or redo on the project timeline.',
    consequential: true,
    category: 'timeline',
    inputSchema: z.object({
      projectId: z.string().min(1).describe('Target project ID'),
      operation: z
        .enum([
          'add_clip',
          'trim_clip',
          'split_clip',
          'move_clip',
          'slip_clip',
          'delete_clip',
          'set_speed',
          'set_transition',
          'add_overlay',
          'add_track',
          'undo',
          'redo',
        ])
        .describe('Timeline edit operation'),
      clipId: z.string().optional().describe('Target clip ID'),
      trackId: z.string().optional().describe('Target track ID'),
      payload: z.record(z.string(), z.unknown()).optional().describe('Operation-specific parameters'),
    }),
    outputSchema: z.object({
      timeline: z.record(z.string(), z.unknown()),
      appliedOperation: z.string(),
      canUndo: z.boolean(),
      canRedo: z.boolean(),
    }),
  }),

  // 13. render_timeline
  defineTool({
    name: 'render_timeline',
    operationId: 'render_timeline',
    httpMethod: 'POST',
    httpPath: '/api/projects/{projectId}/timeline/render',
    summary: 'Render the NLE timeline to MP4 via FFmpeg or export OTIO / FCPXML / EDL / SRT',
    description:
      'Executes a real FFmpeg -filter_complex H.264/AAC MP4 render or exports industry-standard NLE interchange (.otio, .fcpxml, .edl, .srt).',
    consequential: true,
    category: 'timeline',
    inputSchema: z.object({
      projectId: z.string().min(1).describe('Target project ID'),
      format: z.enum(['mp4', 'otio', 'fcpxml', 'edl', 'srt']).describe('Output render or interchange format'),
      resolution: z.enum(['480p', '720p', '1080p']).optional().describe('Target video render resolution'),
      fps: z.number().int().positive().optional().describe('Output frame rate (default 24)'),
    }),
    outputSchema: z.object({
      jobId: z.string().optional(),
      status: z.string(),
      format: z.string(),
      outputUrl: z.string().optional(),
      mimeType: z.string(),
      diagnostics: z.record(z.string(), z.unknown()).optional(),
    }),
  }),

  // 14. export_daw_project
  defineTool({
    name: 'export_daw_project',
    operationId: 'export_daw_project',
    httpMethod: 'POST',
    httpPath: '/api/projects/{projectId}/daw/export',
    summary: 'Export time-aligned DAW project (.dawproject, .rpp, .mid, WAV stems bundle, OTIO/FCPXML/EDL)',
    description:
      'Exports a spec-compliant .dawproject v1.0 ZIP, REAPER .rpp, MIDI marker file, or 48kHz WAV Stem Bundle ZIP with optional 24fps SMPTE 5-stem spotting sheet.',
    consequential: true,
    category: 'daw',
    inputSchema: z.object({
      projectId: z.string().min(1).describe('Target project ID'),
      format: DAWExportFormatSchema.describe('DAW export format'),
      includeSpottingSheet: z.boolean().optional().describe('Include 24fps 5-stem spotting sheet CSV/JSON'),
    }),
    outputSchema: z.object({
      format: z.string(),
      downloadUrl: z.string(),
      fileCount: z.number().int().nonnegative(),
      warnings: z.array(z.string()),
    }),
  }),

  // 15. sync_daw_connector
  defineTool({
    name: 'sync_daw_connector',
    operationId: 'sync_daw_connector',
    httpMethod: 'POST',
    httpPath: '/api/projects/{projectId}/daw/sync',
    summary: 'Send live transport, track sync, stem push, or mixdown import commands to a connected DAW',
    description:
      'Controls plugged-in DAWs (REAPER, Ableton, Logic, Pro Tools, Custom) over UDP OSC, Companion HTTP/WS bridge, or Watch-Folder round-trip mixdown import.',
    consequential: true,
    category: 'daw',
    inputSchema: z.object({
      projectId: z.string().min(1).describe('Target project ID'),
      connectorId: z.string().min(1).describe('Registered DAW connector ID'),
      action: z
        .enum(['connect', 'play', 'stop', 'pause', 'seek', 'push_stems', 'import_mixdown'])
        .describe('DAW sync command'),
      timeSec: z.number().nonnegative().optional().describe('Seek position in seconds'),
      trackIndex: z.number().int().nonnegative().optional().describe('Target DAW track index'),
      param: z.enum(['volume', 'pan', 'mute', 'solo']).optional().describe('Track mixer parameter'),
      value: z.union([z.number(), z.boolean()]).optional().describe('Parameter value'),
    }),
    outputSchema: z.object({
      connectorId: z.string(),
      ok: z.boolean(),
      details: z.record(z.string(), z.unknown()),
    }),
  }),

  // 16. update_mix_bus
  defineTool({
    name: 'update_mix_bus',
    operationId: 'update_mix_bus',
    httpMethod: 'POST',
    httpPath: '/api/projects/{projectId}/daw/mix',
    summary: 'Adjust fader, pan, mute, solo, or 3-band EQ on an in-studio audio bus or render mixdown',
    description:
      'Updates track/bus mixer state (Dialogue, SFX, Ambience, Music, Master) and optionally renders an updated 48kHz stereo WAV mixdown.',
    consequential: true,
    category: 'daw',
    inputSchema: z.object({
      projectId: z.string().min(1).describe('Target project ID'),
      trackId: z.string().min(1).describe('Target track or mix bus ID'),
      volumeDb: z.number().min(-60).max(12).optional().describe('Bus gain in dB (-60..12)'),
      pan: z.number().min(-1).max(1).optional().describe('Stereo pan (-1 left .. +1 right)'),
      muted: z.boolean().optional().describe('Mute toggle'),
      solo: z.boolean().optional().describe('Solo toggle'),
      eq: z
        .object({
          lowDb: z.number().min(-24).max(24).optional(),
          midDb: z.number().min(-24).max(24).optional(),
          highDb: z.number().min(-24).max(24).optional(),
        })
        .optional()
        .describe('3-band EQ adjustments in dB'),
      renderMixdown: z.boolean().optional().describe('Render updated stereo WAV mixdown'),
    }),
    outputSchema: z.object({
      track: z.record(z.string(), z.unknown()),
      mixdownAssetId: z.string().optional(),
    }),
  }),

  // 17. get_project_state
  defineTool({
    name: 'get_project_state',
    operationId: 'get_project_state',
    httpMethod: 'GET',
    httpPath: '/api/projects/{projectId}',
    summary: 'Retrieve current project state including Visual Bible, scenes, shots, timeline & assets',
    description:
      'Returns the complete or selectively hydrated ScreenplayProject state for inspection by AI hosts, workflows, or the Studio UI.',
    consequential: false,
    category: 'project',
    inputSchema: z.object({
      projectId: z.string().min(1).describe('Target project ID'),
      includeAst: z.boolean().optional().describe('Include full ScreenplayAST'),
      includeShots: z.boolean().optional().describe('Include full shots array'),
      includeTimeline: z.boolean().optional().describe('Include NLE timeline'),
    }),
    outputSchema: z.object({
      project: z.record(z.string(), z.unknown()),
    }),
  }),

  // 18. compose_chat_action
  defineTool({
    name: 'compose_chat_action',
    operationId: 'compose_chat_action',
    httpMethod: 'POST',
    httpPath: '/api/projects/{projectId}/chat',
    summary: 'Send a directing instruction to the Multi-LLM Director Chat Composer',
    description:
      'Uses Gemini, Claude, ChatGPT, Kimi K, Antigravity/Local LLM, or the built-in Deterministic Director fallback to compile and compose shots, workflows, audio, and timeline edits according to Seedance best practices.',
    consequential: true,
    category: 'chat',
    inputSchema: z.object({
      projectId: z.string().min(1).describe('Target project ID'),
      message: z.string().min(1).describe('User directing request or chat prompt'),
      provider: z
        .enum(['gemini', 'claude', 'openai', 'kimi', 'antigravity', 'deterministic'])
        .optional()
        .describe('Preferred LLM provider'),
      applyPatches: z
        .boolean()
        .optional()
        .describe('When true, immediately apply proposed patches; otherwise propose diff for review'),
    }),
    outputSchema: z.object({
      reply: z.string(),
      toolCalls: z.array(z.record(z.string(), z.unknown())),
      proposedPatches: z.array(z.record(z.string(), z.unknown())),
      applied: z.boolean(),
    }),
  }),
];

export function getCanonicalTool(name: CanonicalToolName): CanonicalToolSpec {
  const hit = CANONICAL_TOOLS.find((t) => t.name === name);
  if (!hit) {
    throw new Error(`Unknown canonical tool "${name}". Expected one of: ${CANONICAL_TOOL_NAMES.join(', ')}`);
  }
  return hit;
}

export function listCanonicalToolDefinitions(): CanonicalToolDefinition[] {
  return CANONICAL_TOOLS.map(({ inputSchema: _i, outputSchema: _o, ...def }) => def);
}
