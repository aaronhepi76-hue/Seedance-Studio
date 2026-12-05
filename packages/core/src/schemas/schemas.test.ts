import { describe, expect, it } from 'vitest';
import {
  CANONICAL_TOOL_NAMES,
  ChatMessageSchema,
  DAWConnectorConfigSchema,
  LintResultSchema,
  MediaGenerationRequestSchema,
  MediaJobSchema,
  ModelCapabilityProfileSchema,
  OFFICIAL_SEEDANCE_PROFILES,
  ScreenplayProjectSchema,
  SpottingSheetCueSchema,
  TimelineEditOperationSchema,
  TimelineProjectSchema,
  VisualBibleSchema,
  WorkflowDefinitionSchema,
} from '../index.js';

describe('Canonical Schemas (@seedance/core/schemas)', () => {
  it('validates all 5 official Seedance ModelCapabilityProfiles', () => {
    const profiles = Object.values(OFFICIAL_SEEDANCE_PROFILES);
    expect(profiles).toHaveLength(5);
    for (const profile of profiles) {
      expect(() => ModelCapabilityProfileSchema.parse(profile)).not.toThrow();
    }
  });

  it('validates ScreenplayProject with defaults and nested structures', () => {
    const project = ScreenplayProjectSchema.parse({
      id: 'proj_01',
      title: 'Neon Rain',
      createdAt: '2026-12-02T00:00:00Z',
      updatedAt: '2026-12-02T00:00:00Z',
    });
    expect(project.targetModelProfile).toBe('seedance-2.5');
    expect(project.globalStyle.fps).toBe(24);
    expect(project.globalStyle.aspectRatio).toBe('16:9');
    expect(project.revision).toBe(1);
  });

  it('enforces SMPTE HH:MM:SS:FF regex on SpottingSheetCue', () => {
    const valid = SpottingSheetCueSchema.parse({
      cueId: '1M1',
      stem: 'MX',
      framesIn: 0,
      framesOut: 120,
      tcIn: '00:00:00:00',
      tcOut: '00:00:05:00',
      durationFrames: 120,
      durationSec: 5,
      sceneId: 'sc_01',
      shotId: 'sc_01_sh_01',
      audioSource: 'daw-mix',
      description: 'Opening theme',
    });
    expect(valid.syncToleranceFrames).toBe(2);

    expect(() =>
      SpottingSheetCueSchema.parse({
        cueId: '1M2',
        stem: 'MX',
        framesIn: 0,
        framesOut: 24,
        tcIn: '00:00:00', // missing :FF
        tcOut: '00:00:01:00',
        durationFrames: 24,
        durationSec: 1,
        sceneId: 'sc_01',
        shotId: 'sc_01_sh_01',
        audioSource: 'daw-mix',
        description: 'Bad TC',
      })
    ).toThrow();
  });

  it('validates TimelineProject, TimelineEditOperation discriminated unions, DAWConnectorConfig, MediaJob, ChatMessage, LintResult, and VisualBible', () => {
    const tl = TimelineProjectSchema.parse({
      id: 'tl_1',
      name: 'Main Cut',
    });
    expect(tl.fps).toBe(24);
    expect(tl.sampleRate).toBe(48000);

    const editOp = TimelineEditOperationSchema.parse({
      op: 'set_speed',
      clipId: 'clip_1',
      speed: 1.5,
    });
    expect(editOp.op).toBe('set_speed');

    const daw = DAWConnectorConfigSchema.parse({
      id: 'daw_reaper',
      name: 'REAPER Local',
      dawPreset: 'reaper',
      transport: 'osc',
      host: '127.0.0.1',
      sendPort: 8000,
    });
    expect(daw.enabled).toBe(true);

    const req = MediaGenerationRequestSchema.parse({
      kind: 'video',
      providerId: 'seedance-ark',
      prompt: 'Rain on neon glass',
      durationSec: 6,
    });
    expect(req.kind).toBe('video');

    const job = MediaJobSchema.parse({
      jobId: 'job_1',
      providerId: 'antigravity-native',
      modelId: 'native-image',
      kind: 'image',
      status: 'awaiting_handoff',
      createdAt: '2026-12-02T00:00:00Z',
      updatedAt: '2026-12-02T00:00:00Z',
      handoff: {
        action: 'invoke_native_tool',
        toolName: 'generate_image',
        arguments: { Prompt: 'Concept art' },
        ingestEndpoint: '/api/assets/ingest',
        jobId: 'job_1',
      },
    });
    expect(job.handoff?.toolName).toBe('generate_image');

    const msg = ChatMessageSchema.parse({
      id: 'msg_1',
      role: 'assistant',
      content: 'Compiled shot 1A for Seedance 2.5',
      providerId: 'gemini',
      thoughtSignature: 'sig_abc123',
      createdAt: '2026-12-02T00:00:00Z',
    });
    expect(msg.thoughtSignature).toBe('sig_abc123');

    const lint = LintResultSchema.parse({
      valid: true,
      modelId: 'dreamina-seedance-2-5-260628',
      providerId: 'byteplus-modelark',
      issues: [],
      errorCount: 0,
      warningCount: 0,
      infoCount: 0,
    });
    expect(lint.valid).toBe(true);

    const vb = VisualBibleSchema.parse({});
    expect(vb.characters).toEqual([]);

    expect(CANONICAL_TOOL_NAMES).toHaveLength(18);
    expect(() =>
      WorkflowDefinitionSchema.parse({
        metadata: { id: 'wf-test', name: 'Test', description: 'Desc' },
        steps: [{ id: 's1', type: 'builtin_tool', tool: 'get_project_state' }],
      })
    ).not.toThrow();
  });
});
