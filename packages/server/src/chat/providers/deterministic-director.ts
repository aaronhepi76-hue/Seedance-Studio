import {
  BUILTIN_WORKFLOWS,
  generateId,
  type AudioMode,
  type MediaKind,
  type ScreenplayProject,
} from '@seedance/core';
import type {
  LlmProviderAdapter,
  ProviderTurnInput,
  ProviderTurnOutput,
  RawProviderToolCall,
} from '../types.js';

const BUILTIN_WORKFLOW_IDS = BUILTIN_WORKFLOWS.map((w) => w.metadata.id);

function detectTargetModel(message: string, fallback: string): string {
  const lower = message.toLowerCase();
  if (/seedance\s*2\.0\s*fast/.test(lower)) return 'seedance-2.0-fast';
  if (/seedance\s*2\.0\s*mini/.test(lower)) return 'seedance-2.0-mini';
  if (/seedance\s*2\.0/.test(lower) || /\b4k\b/.test(lower)) return 'seedance-2.0';
  if (/seedance\s*2\.5\s*flash/.test(lower)) return 'seedance-2.5-flash';
  if (/seedance\s*2\.5/.test(lower)) return 'seedance-2.5';
  return fallback;
}

function detectAudioMode(message: string, fallback: AudioMode): AudioMode {
  const lower = message.toLowerCase();
  if (/\bsilent\b|\bsilent_for_daw\b|\bexternal\s*audio\b/.test(lower)) return 'silent_for_daw';
  if (/\bno\s*bgm\b|\bno\s*music\b|\bdaw\b/.test(lower)) return 'native_dialogue_sfx_no_bgm';
  return fallback;
}

function detectPacing(message: string): 'tight' | 'balanced' | 'long_take' {
  const lower = message.toLowerCase();
  if (/\btight\b|\bfast\b|\baction\b|\bquick\b/.test(lower)) return 'tight';
  if (/\blong[\s_-]?take\b|\boner\b|\bslow\b/.test(lower)) return 'long_take';
  return 'balanced';
}

function extractInlineScreenplay(message: string): string | undefined {
  const codeBlockMatch = /```(?:fountain|fdx|xml|txt)?\s*\n([\s\S]+?)```/i.exec(message);
  if (codeBlockMatch && codeBlockMatch[1]!.trim().length > 10) {
    return codeBlockMatch[1]!.trim();
  }
  if (/<FinalDraft\b/i.test(message)) {
    const start = message.indexOf('<');
    return message.slice(start).trim();
  }
  const headingMatch = /\b(?:INT\.|EXT\.|INT\.\/EXT\.|I\/E\.)[\s\S]+/i.exec(message);
  if (headingMatch && headingMatch[0].trim().length > 15) {
    return headingMatch[0].trim();
  }
  return undefined;
}

function detectTargetShotIds(message: string, project: ScreenplayProject): string[] {
  if (project.shots.length === 0) return [];
  const lower = message.toLowerCase();
  const matched = project.shots
    .filter(
      (s) =>
        lower.includes(s.shotId.toLowerCase()) ||
        new RegExp(`\\b${s.shotCode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(message)
    )
    .map((s) => s.shotId);
  if (matched.length > 0) return matched.slice(0, 4);
  if (/\ball\s+shots\b/i.test(message)) {
    return project.shots.slice(0, 4).map((s) => s.shotId);
  }
  return [project.shots[0]!.shotId];
}

function planDeterministicToolCalls(
  message: string,
  project: ScreenplayProject
): RawProviderToolCall[] {
  const calls: RawProviderToolCall[] = [];
  const lower = message.toLowerCase();
  const targetModel = detectTargetModel(message, project.targetModelProfile);
  const audioMode = detectAudioMode(message, project.globalStyle.audioMode);

  // 1. Inline screenplay or explicit parse request
  const inlineScript = extractInlineScreenplay(message);
  if (
    inlineScript ||
    (/\b(parse|import|ingest)\b.*\b(script|screenplay|fountain|fdx)\b/i.test(message) &&
      project.rawScreenplay)
  ) {
    calls.push({
      id: generateId('det'),
      name: 'parse_screenplay',
      arguments: {
        projectId: project.id,
        content: inlineScript ?? project.rawScreenplay ?? message,
        format: inlineScript?.includes('<FinalDraft') ? 'fdx' : 'auto',
      },
    });
  }

  // 2. Workflow discovery or execution
  if (/\b(list|show|available)\b.*\bworkflows?\b/i.test(message)) {
    calls.push({
      id: generateId('det'),
      name: 'list_workflows',
      arguments: {},
    });
  }

  const matchedBuiltinWorkflow = BUILTIN_WORKFLOW_IDS.find((wfId) =>
    lower.includes(wfId.toLowerCase())
  );
  const explicitWfMatch = /\brun\s+workflow\s+([a-z0-9_-]+)/i.exec(message);
  const workflowToRun = explicitWfMatch?.[1] ?? matchedBuiltinWorkflow;
  if (workflowToRun && /\b(run|execute|start|trigger)\b/i.test(message)) {
    calls.push({
      id: generateId('det'),
      name: 'run_workflow',
      arguments: {
        projectId: project.id,
        workflowId: workflowToRun,
        inputs: {},
      },
    });
  }

  // 3. Provider discovery
  if (/\b(list|show|available)\b.*\bproviders?\b/i.test(message)) {
    calls.push({
      id: generateId('det'),
      name: 'list_media_providers',
      arguments: {},
    });
  }

  // 4. Shot breakdown / continuity / model switch
  const wantsShotList =
    /\b(shot\s*list|shot[- ]by[- ]shot|break\s*down|coverage|continuity|floorplan|180)\b/i.test(
      message
    ) ||
    (inlineScript !== undefined && /\b(shots?|seedance|compile)\b/i.test(message));

  if (wantsShotList) {
    calls.push({
      id: generateId('det'),
      name: 'generate_shot_list',
      arguments: {
        projectId: project.id,
        targetModel,
        pacing: detectPacing(message),
        audioMode,
      },
    });
  }

  // 5. Compile / validate / lint / switch model on existing shots
  const wantsCompile =
    /\b(compile|prompt|seedance\s*2\.[05]|switch.*2\.[05]|4k)\b/i.test(message);
  const wantsValidate = /\b(validate|lint|check|audit|auto[- ]?fix|fix)\b/i.test(message);

  if ((wantsCompile || wantsValidate) && project.shots.length > 0 && !wantsShotList) {
    const targetShots = detectTargetShotIds(message, project);
    for (const shotId of targetShots) {
      if (wantsCompile) {
        calls.push({
          id: generateId('det'),
          name: 'compile_seedance_prompt',
          arguments: {
            projectId: project.id,
            shotId,
            modelProfileId: targetModel,
            audioMode,
            autoWorkaround: true,
          },
        });
      }
      if (wantsValidate) {
        calls.push({
          id: generateId('det'),
          name: 'validate_seedance_shot',
          arguments: {
            projectId: project.id,
            shotId,
            modelProfileId: targetModel,
          },
        });
      }
    }
  }

  // 6. Media generation
  if (
    /\b(generate|create|synthesize|make)\b.*\b(storyboard|image|frame|video|clip|audio|voice|tts|sfx|music|media)\b/i.test(
      message
    )
  ) {
    let kind: MediaKind = 'image';
    if (/\b(video|clip|mp4)\b/i.test(message)) kind = 'video';
    else if (/\b(audio|voice|tts|sfx|music|wav|sound)\b/i.test(message)) kind = 'audio';

    const providerMatch =
      /\b(antigravity-native|seedance-ark|fal-media|runway|kling|google-genai|elevenlabs|openai-compatible-media|local-deterministic)\b/i.exec(
        message
      );
    const providerId = providerMatch ? providerMatch[1]!.toLowerCase() : 'local-deterministic';
    const firstShot = project.shots[0];

    calls.push({
      id: generateId('det'),
      name: 'generate_media',
      arguments: {
        projectId: project.id,
        shotId: firstShot?.shotId,
        kind,
        providerId,
        prompt: firstShot?.compiledPrompt || firstShot?.description || message,
        aspectRatio: project.globalStyle.aspectRatio,
        resolution: project.globalStyle.resolution,
        durationSec: kind === 'video' ? Math.min(firstShot?.durationSec ?? 5, 10) : undefined,
        generateAudio: audioMode !== 'silent_for_daw',
      },
    });
  }

  // 7. Timeline editing & rendering
  if (
    /\b(assemble|timeline|add\s+clip|trim|split|crossfade|transition|wipe|overlay|subtitle|title|speed|undo|redo)\b/i.test(
      message
    )
  ) {
    if (/\bundo\b/i.test(message)) {
      calls.push({
        id: generateId('det'),
        name: 'edit_timeline',
        arguments: { projectId: project.id, operation: 'undo' },
      });
    } else if (/\bredo\b/i.test(message)) {
      calls.push({
        id: generateId('det'),
        name: 'edit_timeline',
        arguments: { projectId: project.id, operation: 'redo' },
      });
    } else if (/\b(crossfade|fade_to_black|wipe|transition)\b/i.test(message)) {
      const firstClip = project.timeline?.tracks.flatMap((t) => t.clips)[0];
      const transType = /\bwipe\b/i.test(message)
        ? 'wipe'
        : /\bfade_to_black\b/i.test(message)
          ? 'fade_to_black'
          : 'crossfade';
      if (firstClip) {
        calls.push({
          id: generateId('det'),
          name: 'edit_timeline',
          arguments: {
            projectId: project.id,
            operation: 'set_transition',
            clipId: firstClip.id,
            payload: { type: transType, durationSec: 0.5 },
          },
        });
      } else {
        calls.push({
          id: generateId('det'),
          name: 'get_timeline',
          arguments: { projectId: project.id },
        });
      }
    } else if (/\b(assemble|add\s+clip)\b/i.test(message)) {
      calls.push({
        id: generateId('det'),
        name: 'edit_timeline',
        arguments: {
          projectId: project.id,
          operation: 'add_clip',
        },
      });
    } else if (/\b(overlay|subtitle|title)\b/i.test(message)) {
      const firstClip = project.timeline?.tracks.flatMap((t) => t.clips)[0];
      if (firstClip) {
        calls.push({
          id: generateId('det'),
          name: 'edit_timeline',
          arguments: {
            projectId: project.id,
            operation: 'add_overlay',
            clipId: firstClip.id,
            payload: {
              text: project.title,
              position: 'bottom',
              startOffsetSec: 0,
              durationSec: Math.min(3, firstClip.durationSec),
            },
          },
        });
      } else {
        calls.push({
          id: generateId('det'),
          name: 'get_timeline',
          arguments: { projectId: project.id },
        });
      }
    } else {
      calls.push({
        id: generateId('det'),
        name: 'get_timeline',
        arguments: { projectId: project.id },
      });
    }
  }

  if (/\b(render|export)\b.*\b(mp4|video|timeline|otio|fcpxml|edl|srt)\b/i.test(message)) {
    const fmt = /\botio\b/i.test(message)
      ? 'otio'
      : /\bfcpxml\b/i.test(message)
        ? 'fcpxml'
        : /\bedl\b/i.test(message)
          ? 'edl'
          : /\bsrt\b/i.test(message)
            ? 'srt'
            : 'mp4';
    calls.push({
      id: generateId('det'),
      name: 'render_timeline',
      arguments: {
        projectId: project.id,
        format: fmt,
      },
    });
  }

  // 8. DAW export / mix / sync
  if (/\b(dawproject|stems[- ]?zip|stems?|reaper|rpp|midi)\b/i.test(message)) {
    const fmt = /\bstems\b/i.test(message)
      ? 'stems-zip'
      : /\b(rpp|reaper)\b/i.test(message)
        ? 'rpp'
        : /\bmidi\b/i.test(message)
          ? 'midi'
          : 'dawproject';
    calls.push({
      id: generateId('det'),
      name: 'export_daw_project',
      arguments: {
        projectId: project.id,
        format: fmt,
        includeSpottingSheet: true,
      },
    });
  }

  if (/\b(mix\s*bus|volume|gain|pan|mute|solo|mixdown)\b/i.test(message)) {
    const audioTrack =
      project.timeline?.tracks.find(
        (t) =>
          (lower.includes(t.kind) || lower.includes(t.name.toLowerCase())) &&
          t.kind !== 'video' &&
          t.kind !== 'subtitle'
      ) ??
      project.timeline?.tracks.find((t) => t.kind === 'dialogue' || t.kind === 'music') ??
      project.timeline?.tracks[0];
    const dbMatch = /([+-]?\d+(?:\.\d+)?)\s*db/i.exec(message);
    calls.push({
      id: generateId('det'),
      name: 'update_mix_bus',
      arguments: {
        projectId: project.id,
        trackId: audioTrack?.id ?? 'track_dialogue',
        ...(dbMatch ? { volumeDb: Number(dbMatch[1]) } : {}),
        ...(lower.includes('mute') ? { muted: true } : {}),
        ...(lower.includes('solo') ? { solo: true } : {}),
        ...(lower.includes('mixdown') ? { renderMixdown: true } : {}),
      },
    });
  }

  if (/\b(sync\s*daw|osc|ableton)\b/i.test(message) && project.dawConnectors.length > 0) {
    calls.push({
      id: generateId('det'),
      name: 'sync_daw_connector',
      arguments: {
        projectId: project.id,
        connectorId: project.dawConnectors[0]!.id,
        action: /\bstop\b/i.test(message) ? 'stop' : 'play',
      },
    });
  }

  // 9. Default fallback: inspect project state
  if (calls.length === 0) {
    calls.push({
      id: generateId('det'),
      name: 'get_project_state',
      arguments: {
        projectId: project.id,
        includeAst: false,
        includeShots: true,
        includeTimeline: true,
      },
    });
  }

  return calls.slice(0, 8);
}

function summarizeResults(
  project: ScreenplayProject,
  toolResults: Array<{
    toolCallId: string;
    name: string;
    ok: boolean;
    result?: unknown;
    error?: { code: string; message: string };
  }>
): string {
  const lines: string[] = [
    `Seedance Director (${project.targetModelProfile}) completed ${toolResults.length} action${toolResults.length === 1 ? '' : 's'} for "${project.title}":`,
  ];

  for (const r of toolResults) {
    if (!r.ok) {
      lines.push(`- ${r.name}: failed (${r.error?.code ?? 'ERROR'}) — ${r.error?.message ?? 'Unknown error'}`);
      continue;
    }

    const resObj = (r.result && typeof r.result === 'object' ? r.result : {}) as Record<string, unknown>;
    if (resObj['proposed'] === true) {
      lines.push(
        `- ${r.name}: proposed for confirmation (actionId=${String(resObj['actionId'] ?? '')}) — awaiting your approval before applying.`
      );
      continue;
    }

    switch (r.name) {
      case 'parse_screenplay': {
        const scenes = Array.isArray(resObj['scenes']) ? resObj['scenes'].length : 0;
        lines.push(`- parse_screenplay: parsed ${String(resObj['format'] ?? 'auto')} script (${scenes} scene(s)) and updated Visual Bible.`);
        break;
      }
      case 'generate_shot_list': {
        const shots = Array.isArray(resObj['shots']) ? resObj['shots'].length : 0;
        lines.push(`- generate_shot_list: generated ${shots} shot(s) with 180-degree continuity floorplans & 24fps spotting sheet.`);
        break;
      }
      case 'compile_seedance_prompt': {
        const promptPreview = String(resObj['compiledPrompt'] ?? '').slice(0, 120);
        lines.push(
          `- compile_seedance_prompt (${String(resObj['shotId'] ?? '')}, ${String(resObj['modelProfileId'] ?? '')}): "${promptPreview}${promptPreview.length >= 120 ? '...' : ''}"`
        );
        break;
      }
      case 'validate_seedance_shot': {
        const errors = Array.isArray(resObj['errors']) ? resObj['errors'].length : 0;
        const warnings = Array.isArray(resObj['warnings']) ? resObj['warnings'].length : 0;
        lines.push(
          `- validate_seedance_shot: valid=${String(resObj['valid'])} (${errors} error(s), ${warnings} warning(s)).`
        );
        break;
      }
      case 'generate_media': {
        lines.push(
          `- generate_media (${String(resObj['providerId'] ?? '')}, ${String(resObj['kind'] ?? '')}): status=${String(resObj['status'] ?? '')}, jobId=${String(resObj['jobId'] ?? '')}.`
        );
        break;
      }
      case 'edit_timeline': {
        lines.push(
          `- edit_timeline: applied "${String(resObj['appliedOperation'] ?? '')}" (canUndo=${String(resObj['canUndo'])}).`
        );
        break;
      }
      case 'render_timeline': {
        lines.push(
          `- render_timeline (${String(resObj['format'] ?? '')}): status=${String(resObj['status'] ?? '')}, url=${String(resObj['outputUrl'] ?? resObj['outputPath'] ?? '')}.`
        );
        break;
      }
      case 'export_daw_project': {
        lines.push(
          `- export_daw_project (${String(resObj['format'] ?? '')}): ${String(resObj['filename'] ?? '')} (${String(resObj['fileSizeBytes'] ?? 0)} bytes, url=${String(resObj['url'] ?? '')}).`
        );
        break;
      }
      case 'list_workflows': {
        const wfCount = Array.isArray(resObj['workflows']) ? resObj['workflows'].length : 0;
        lines.push(`- list_workflows: ${wfCount} workflow(s) available.`);
        break;
      }
      case 'run_workflow': {
        lines.push(
          `- run_workflow (${String(resObj['workflowId'] ?? '')}): status=${String(resObj['status'] ?? '')}.`
        );
        break;
      }
      case 'list_media_providers': {
        const count = Array.isArray(resObj['providers']) ? resObj['providers'].length : 0;
        lines.push(`- list_media_providers: ${count} provider(s) registered.`);
        break;
      }
      case 'get_project_state': {
        lines.push(
          `- Project "${project.title}" has ${project.scenes.length} scene(s), ${project.shots.length} shot(s), ${project.assets.length} asset(s), targeting ${project.targetModelProfile}.`
        );
        break;
      }
      default:
        lines.push(`- ${r.name}: succeeded.`);
    }
  }

  return lines.join('\n');
}

export class DeterministicDirectorAdapter implements LlmProviderAdapter {
  public readonly id = 'deterministic-director' as const;
  public readonly defaultModelId = 'seedance-deterministic-director-v1';

  public async completeTurn(input: ProviderTurnInput): Promise<ProviderTurnOutput> {
    const modelId = input.modelId || this.defaultModelId;
    const lastMsg = input.messages[input.messages.length - 1];

    // Turn 1: Inspect the latest user message and emit canonical tool calls
    if (lastMsg?.role === 'user') {
      const toolCalls = planDeterministicToolCalls(lastMsg.text, input.project);
      return {
        text: '',
        toolCalls,
        finishReason: 'tool_calls',
        modelId,
      };
    }

    // Follow-up Turn: Synthesize a clear director summary from tool results (and stream deltas if SSE)
    const allResults = input.messages
      .filter((m): m is Extract<typeof m, { role: 'tool_results' }> => m.role === 'tool_results')
      .flatMap((m) => m.results);

    const summary = summarizeResults(input.project, allResults);
    if (input.onDelta) {
      // Emit in natural line chunks for realistic SSE streaming
      const lines = summary.split('\n');
      for (let i = 0; i < lines.length; i++) {
        input.onDelta(i === 0 ? lines[i]! : `\n${lines[i]!}`);
      }
    }

    return {
      text: summary,
      toolCalls: [],
      finishReason: 'stop',
      modelId,
    };
  }
}
