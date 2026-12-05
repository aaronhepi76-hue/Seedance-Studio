import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { GetPromptResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

export function buildSeedanceDirectorPrompt(args: {
  targetModel?: string;
  projectId?: string;
  goal?: string;
}): GetPromptResult {
  const model = args.targetModel?.trim() || 'seedance-2.5';
  const projectNote = args.projectId ? `Active project ID: ${args.projectId}.` : 'Create or select a project first with parse_screenplay or get_project_state.';
  const goalNote = args.goal?.trim() || 'Turn the screenplay into a production-ready Seedance shot-by-shot package.';

  return {
    description: 'Best-practice Seedance 2.0 / 2.5 Director instructions for screenplay breakdown, multimodal prompting, continuity, NLE editing, and DAW mixing.',
    messages: [
      {
        role: 'user',
        content: {
          type: 'text',
          text: [
            `You are the Seedance Director Studio AI Director targeting ${model}.`,
            projectNote,
            `Director Goal: ${goalNote}`,
            '',
            'Seedance 2.0 vs 2.5 Best-Practice Rules:',
            '1. Model profiles: Seedance 2.0 (4-15s, <=15 refs, native 4K 10-bit, sequential "Shot 1..N:" blocks) vs Seedance 2.5 (4-30s, <=50 refs / 20 Flash, 1080p native, integer-second "[0-4s]" beats + explicit "End state:", Draft Mode 480p->1080p on 2.5 Standard only, fixed 24fps).',
            '2. Multimodal reference bindings: Always use explicit @Image N, @Video N, @Audio N, or @WhiteModel N role bindings. Never combine first_frame/last_frame with reference_image in the same request — use Omni-Reference ("@Image 1 as the first frame") or a 2-pass workaround.',
            '3. Official audio & subtitle markup: () Music, <> SFX, {} Dialogue (include language tag for non-EN/ZH), [] Subtitles.',
            '4. DAW audio mode: When mixing externally in a DAW (silent_for_daw or native_dialogue_sfx_no_bgm), suppress BGM via "(No music)" / "No BGM" or generate_audio: false.',
            '5. Continuity: Maintain 180-degree axis of action, screen-left/right eyelines, 30-degree cut variety, verbatim Visual Bible descriptions, and real-human asset:// URI compliance.',
            '6. Always run validate_seedance_shot before calling generate_media.',
          ].join('\n'),
        },
      },
    ],
  };
}

export function buildScreenplayBreakdownPrompt(args: {
  format?: string;
  pacing?: string;
  targetModel?: string;
}): GetPromptResult {
  const format = args.format?.trim() || 'auto';
  const pacing = args.pacing?.trim() || 'balanced';
  const targetModel = args.targetModel?.trim() || 'seedance-2.5';

  return {
    description: 'Step-by-step screenplay parsing, Visual Bible extraction, shot breakdown, prompt compilation, and pre-flight validation.',
    messages: [
      {
        role: 'user',
        content: {
          type: 'text',
          text: [
            `Execute a complete Seedance screenplay breakdown targeting ${targetModel} (format: ${format}, pacing: ${pacing}):`,
            '1. Call parse_screenplay with the raw screenplay text to extract AST, scenes, cast, locations, props, wardrobe states, and the Visual Bible.',
            '2. Call generate_shot_list with master-first coverage (1A, 1B, ...), 180-degree floorplan continuity, and 24fps spotting sheet.',
            '3. For each key shot, call compile_seedance_prompt to emit 5-layer prompts with @Image/@Video/@Audio bindings and official ()/<>/{}/[] markup.',
            '4. Call validate_seedance_shot on every compiled shot and resolve any framing/reference, duration, or real-face compliance issues before media generation.',
          ].join('\n'),
        },
      },
    ],
  };
}

export function buildSoundSpottingPrompt(args: {
  audioMode?: string;
  dawTarget?: string;
  projectId?: string;
}): GetPromptResult {
  const audioMode = args.audioMode?.trim() || 'native_dialogue_sfx_no_bgm';
  const dawTarget = args.dawTarget?.trim() || 'dawproject';
  const projectNote = args.projectId ? `Project ID: ${args.projectId}.` : '';

  return {
    description: '24fps SMPTE 5-stem sound spotting (DX/BG/FOLEY/SFX/MX), DAW BGM suppression, mix bus balancing, and DAW export.',
    messages: [
      {
        role: 'user',
        content: {
          type: 'text',
          text: [
            `Perform a 24fps SMPTE 5-stem sound spotting & DAW handoff session (audioMode: ${audioMode}, export: ${dawTarget}). ${projectNote}`.trim(),
            '1. Inspect current shots and spotting cues via get_project_state and get_timeline.',
            '2. Organize audio into 5 stems: DX (Dialogue), BG (Ambience/Background), FOLEY, SFX, and MX (Music) with HH:MM:SS:FF 24fps timecode and reel-cue IDs (e.g. 1M1).',
            '3. Suppress generative BGM bleed when scoring in an external DAW by using "(No music)" / "No BGM" or generate_audio: false.',
            '4. Adjust bus gain/pan/EQ/mute/solo via update_mix_bus (optionally rendering a 48kHz stereo WAV mixdown).',
            '5. Export interchange files via export_daw_project (dawproject, stems-zip, rpp, midi) or sync live transport via sync_daw_connector.',
          ].join('\n'),
        },
      },
    ],
  };
}

export function registerSeedancePrompts(server: McpServer): void {
  server.registerPrompt(
    'seedance-director',
    {
      title: 'Seedance 2.0 / 2.5 Director Guide',
      description: 'Best-practice directing instructions for Seedance 2.0 and 2.5 production workflows.',
      argsSchema: {
        targetModel: z.string().optional().describe('Target Seedance model profile (e.g., seedance-2.5, seedance-2.0)'),
        projectId: z.string().optional().describe('Optional project identifier'),
        goal: z.string().optional().describe('Specific production or directing goal'),
      },
    },
    async (args) => buildSeedanceDirectorPrompt(args)
  );

  server.registerPrompt(
    'screenplay-breakdown',
    {
      title: 'Screenplay Breakdown Pipeline',
      description: 'Structured workflow to parse a screenplay, generate master-first coverage shots, compile Seedance prompts, and lint.',
      argsSchema: {
        format: z.string().optional().describe('Screenplay input format: auto, fountain, fdx, markdown, or plaintext'),
        pacing: z.string().optional().describe('Editorial pacing: tight, balanced, or long_take'),
        targetModel: z.string().optional().describe('Target Seedance model profile'),
      },
    },
    async (args) => buildScreenplayBreakdownPrompt(args)
  );

  server.registerPrompt(
    'sound-spotting',
    {
      title: '24fps Sound Spotting & DAW Handoff',
      description: '24fps SMPTE 5-stem audio spotting (DX/BG/FOLEY/SFX/MX), DAW BGM suppression, mix bus balancing, and export.',
      argsSchema: {
        audioMode: z.string().optional().describe('Audio routing mode (native_full, native_dialogue_sfx_no_bgm, silent_for_daw, external_audio_driven)'),
        dawTarget: z.string().optional().describe('Target DAW export format (dawproject, stems-zip, rpp, midi)'),
        projectId: z.string().optional().describe('Optional project identifier'),
      },
    },
    async (args) => buildSoundSpottingPrompt(args)
  );
}
