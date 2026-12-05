import type { WorkflowDefinition } from '../schemas/index.js';

/**
 * All 10 official built-in Seedance filmmaking workflows (seedance-studio/v1).
 */
export const BUILTIN_WORKFLOWS: readonly WorkflowDefinition[] = [
  // 1. screenplay-breakdown
  {
    apiVersion: 'seedance-studio/v1',
    kind: 'WorkflowPlugin',
    metadata: {
      id: 'screenplay-breakdown',
      name: 'Screenplay Breakdown',
      version: '1.0.0',
      author: 'Seedance Director Studio',
      description:
        'Parses Fountain, Final Draft (.fdx), Markdown, or plain-text screenplays into a structured Scene AST, element breakdown, and initial Visual Bible.',
      tags: ['screenplay', 'breakdown', 'pre-production'],
      builtIn: true,
      compatibleModels: ['seedance-2.0', 'seedance-2.5'],
      compatibleHosts: ['antigravity', 'gemini', 'claude', 'chatgpt', 'kimi', 'web-studio'],
    },
    permissions: ['project:read', 'project:write'],
    inputs: {
      type: 'object',
      required: ['content'],
      properties: {
        content: { type: 'string', description: 'Raw screenplay text or FDX XML' },
        format: { type: 'string', enum: ['auto', 'fountain', 'fdx', 'markdown', 'plaintext'] },
        requireReview: { type: 'boolean', default: false },
      },
    },
    skills: [],
    steps: [
      {
        id: 'parse_script',
        name: 'Parse Screenplay & Extract Elements',
        type: 'builtin_tool',
        tool: 'parse_screenplay',
        with: {
          projectId: '{{projectId}}',
          content: '{{inputs.content}}',
          format: '{{inputs.format}}',
        },
      },
      {
        id: 'review_breakdown',
        name: 'Director Breakdown Review',
        type: 'human_gate',
        dependsOn: ['parse_script'],
        when: '{{inputs.requireReview == true}}',
        prompt: 'Review extracted scenes, cast, locations, props, and page-eighths.',
        uiView: 'screenplay_editor',
        required: true,
      },
    ],
  },

  // 2. visual-bible-architect
  {
    apiVersion: 'seedance-studio/v1',
    kind: 'WorkflowPlugin',
    metadata: {
      id: 'visual-bible-architect',
      name: 'Visual Bible Architect',
      version: '1.0.0',
      author: 'Seedance Director Studio',
      description:
        'Locks verbatim character, location, and prop visual anchors, enforces real-face asset:// compliance, and renders 4-angle turnaround reference sheets.',
      tags: ['visual-bible', 'turnaround', 'characters', 'pre-production'],
      builtIn: true,
      compatibleModels: ['seedance-2.0', 'seedance-2.5'],
      compatibleHosts: ['antigravity', 'gemini', 'claude', 'chatgpt', 'kimi', 'web-studio'],
    },
    permissions: ['project:read', 'project:write', 'llm:invoke', 'media:generate_image'],
    inputs: {
      type: 'object',
      properties: {
        imageProvider: { type: 'string', default: 'local-deterministic' },
      },
    },
    skills: [
      {
        id: 'visual_bible_anchor_writer',
        name: 'Visual Anchor Writer',
        inlineSystemPrompt:
          'Author concise, verbatim visual identity descriptions (age, hair, facial structure, build, signature wardrobe) for consistent Seedance multimodal referencing.',
      },
    ],
    steps: [
      {
        id: 'load_project',
        name: 'Load Project State',
        type: 'builtin_tool',
        tool: 'get_project_state',
        with: { projectId: '{{projectId}}' },
      },
      {
        id: 'draft_anchors',
        name: 'Draft Verbatim Visual Anchors',
        type: 'llm_step',
        dependsOn: ['load_project'],
        skill: 'visual_bible_anchor_writer',
        promptTemplate: 'Refine visual bible anchors for project {{projectId}}.',
      },
      {
        id: 'approve_bible',
        name: 'Approve Visual Bible Board',
        type: 'human_gate',
        dependsOn: ['draft_anchors'],
        prompt: 'Approve character descriptions, wardrobe states, and real-face asset:// policies before generating turnarounds.',
        uiView: 'visual_bible_board',
        required: false,
      },
      {
        id: 'render_turnarounds',
        name: 'Generate 4-Angle Turnaround Sheets',
        type: 'parallel_map',
        dependsOn: ['approve_bible'],
        items: '{{steps.load_project.output.project.visualBible.characters}}',
        maxConcurrency: 3,
        step: {
          id: 'render_character_turnaround',
          name: 'Render Character Turnaround',
          type: 'media_generate',
          mediaKind: 'image',
          provider: '{{inputs.imageProvider}}',
          params: {
            kind: 'image',
            prompt: '{{item.turnaroundPrompts.front}}',
            aspectRatio: '16:9',
          },
        },
      },
    ],
  },

  // 3. coverage-shot-planner
  {
    apiVersion: 'seedance-studio/v1',
    kind: 'WorkflowPlugin',
    metadata: {
      id: 'coverage-shot-planner',
      name: 'Coverage Shot Planner (180° Floorplan)',
      version: '1.0.0',
      author: 'Seedance Director Studio',
      description:
        'Generates Master-first shot lists (1A, 1B, 1C...) with explicit 180° axis-of-action floorplans, 30° jump-cut safety, and dialogue timing budgets.',
      tags: ['shots', 'coverage', 'continuity', '180-rule'],
      builtIn: true,
      compatibleModels: ['seedance-2.0', 'seedance-2.5'],
      compatibleHosts: ['antigravity', 'gemini', 'claude', 'chatgpt', 'kimi', 'web-studio'],
    },
    permissions: ['project:read', 'project:write'],
    inputs: {
      type: 'object',
      properties: {
        targetModel: { type: 'string', default: 'seedance-2.5' },
        pacing: { type: 'string', enum: ['tight', 'balanced', 'long_take'], default: 'balanced' },
        audioMode: {
          type: 'string',
          enum: ['native_full', 'native_dialogue_sfx_no_bgm', 'silent_for_daw'],
          default: 'native_full',
        },
      },
    },
    skills: [],
    steps: [
      {
        id: 'load_project',
        name: 'Load Project State',
        type: 'builtin_tool',
        tool: 'get_project_state',
        with: { projectId: '{{projectId}}' },
      },
      {
        id: 'plan_coverage',
        name: 'Generate Master-First Coverage Shots',
        type: 'builtin_tool',
        dependsOn: ['load_project'],
        tool: 'generate_shot_list',
        with: {
          projectId: '{{projectId}}',
          targetModel: '{{inputs.targetModel}}',
          pacing: '{{inputs.pacing}}',
          audioMode: '{{inputs.audioMode}}',
        },
      },
      {
        id: 'audit_floorplan',
        name: 'Validate Shots & Continuity Floorplan',
        type: 'builtin_tool',
        dependsOn: ['plan_coverage'],
        tool: 'validate_seedance_shot',
        with: {
          projectId: '{{projectId}}',
          shotId: '{{steps.plan_coverage.output.shots[0].shotId}}',
          modelProfileId: '{{inputs.targetModel}}',
        },
      },
    ],
  },

  // 4. seedance-2-0-director
  {
    apiVersion: 'seedance-studio/v1',
    kind: 'WorkflowPlugin',
    metadata: {
      id: 'seedance-2-0-director',
      name: 'Seedance 2.0 Director (4–15s / Native 4K)',
      version: '1.0.0',
      author: 'Seedance Director Studio',
      description:
        'Compiles sequential Shot 1..N prompts for Seedance 2.0 (4–15s, <=15 refs, optional native 10-bit 4K), runs pre-flight linting, and renders clips.',
      tags: ['seedance-2.0', 'director', '4k', 'video'],
      builtIn: true,
      compatibleModels: ['seedance-2.0', 'seedance-2.0-fast', 'seedance-2.0-mini'],
      compatibleHosts: ['antigravity', 'gemini', 'claude', 'chatgpt', 'kimi', 'web-studio'],
    },
    permissions: ['project:read', 'project:write', 'media:generate_video'],
    inputs: {
      type: 'object',
      properties: {
        provider: { type: 'string', default: 'local-deterministic' },
        resolution: { type: 'string', enum: ['480p', '720p', '1080p', '4k'], default: '1080p' },
        maxBudgetUsd: { type: 'number', default: 25 },
      },
    },
    skills: [],
    steps: [
      {
        id: 'load_project',
        name: 'Load Project',
        type: 'builtin_tool',
        tool: 'get_project_state',
        with: { projectId: '{{projectId}}', includeShots: true },
      },
      {
        id: 'compile_20_shots',
        name: 'Compile Seedance 2.0 Shot Prompts',
        type: 'parallel_map',
        dependsOn: ['load_project'],
        items: '{{steps.load_project.output.project.shots}}',
        step: {
          id: 'compile_single_20',
          type: 'builtin_tool',
          tool: 'compile_seedance_prompt',
          with: {
            projectId: '{{projectId}}',
            shotId: '{{item.shotId}}',
            modelProfileId: 'seedance-2.0',
          },
        },
      },
      {
        id: 'lint_20_shots',
        name: 'Pre-Flight Lint Seedance 2.0 Shots',
        type: 'parallel_map',
        dependsOn: ['compile_20_shots'],
        items: '{{steps.load_project.output.project.shots}}',
        step: {
          id: 'lint_single_20',
          type: 'builtin_tool',
          tool: 'validate_seedance_shot',
          with: {
            projectId: '{{projectId}}',
            shotId: '{{item.shotId}}',
            modelProfileId: 'seedance-2.0',
          },
        },
      },
      {
        id: 'render_20_clips',
        name: 'Render Seedance 2.0 Video Clips',
        type: 'media_generate',
        dependsOn: ['lint_20_shots'],
        mediaKind: 'video',
        provider: '{{inputs.provider}}',
        costGuard: { requireConfirmationAboveUsd: 10 },
        params: {
          kind: 'video',
          modelId: 'dreamina-seedance-2-0-260128',
          resolution: '{{inputs.resolution}}',
        },
      },
    ],
  },

  // 5. seedance-2-5-director
  {
    apiVersion: 'seedance-studio/v1',
    kind: 'WorkflowPlugin',
    metadata: {
      id: 'seedance-2-5-director',
      name: 'Seedance 2.5 Director (4–30s / Two-Stage Draft)',
      version: '1.0.0',
      author: 'Seedance Director Studio',
      description:
        'Compiles [start-end] time-coded beats + End State prompts for Seedance 2.5 (4–30s, <=50 refs), optionally runs 480p Draft Mode -> approval gate -> 1080p draft_task_id upgrade.',
      tags: ['seedance-2.5', 'director', 'draft-mode', 'video'],
      builtIn: true,
      compatibleModels: ['seedance-2.5', 'seedance-2.5-flash'],
      compatibleHosts: ['antigravity', 'gemini', 'claude', 'chatgpt', 'kimi', 'web-studio'],
    },
    permissions: ['project:read', 'project:write', 'media:generate_video'],
    inputs: {
      type: 'object',
      properties: {
        provider: { type: 'string', default: 'local-deterministic' },
        useDraftMode: { type: 'boolean', default: true },
        targetResolution: { type: 'string', enum: ['720p', '1080p'], default: '1080p' },
        requireApproval: { type: 'boolean', default: false },
      },
    },
    skills: [],
    steps: [
      {
        id: 'load_project',
        name: 'Load Project',
        type: 'builtin_tool',
        tool: 'get_project_state',
        with: { projectId: '{{projectId}}', includeShots: true },
      },
      {
        id: 'compile_25_shots',
        name: 'Compile Seedance 2.5 Time-Coded Prompts',
        type: 'parallel_map',
        dependsOn: ['load_project'],
        items: '{{steps.load_project.output.project.shots}}',
        step: {
          id: 'compile_single_25',
          type: 'builtin_tool',
          tool: 'compile_seedance_prompt',
          with: {
            projectId: '{{projectId}}',
            shotId: '{{item.shotId}}',
            modelProfileId: 'seedance-2.5',
          },
        },
      },
      {
        id: 'lint_25_shots',
        name: 'Pre-Flight Lint Seedance 2.5 Shots',
        type: 'parallel_map',
        dependsOn: ['compile_25_shots'],
        items: '{{steps.load_project.output.project.shots}}',
        step: {
          id: 'lint_single_25',
          type: 'builtin_tool',
          tool: 'validate_seedance_shot',
          with: {
            projectId: '{{projectId}}',
            shotId: '{{item.shotId}}',
            modelProfileId: 'seedance-2.5',
          },
        },
      },
      {
        id: 'render_drafts',
        name: 'Render 480p Draft Previews',
        type: 'media_generate',
        dependsOn: ['lint_25_shots'],
        when: '{{inputs.useDraftMode == true}}',
        mediaKind: 'video',
        provider: '{{inputs.provider}}',
        costGuard: { requireConfirmationAboveUsd: 10 },
        params: {
          kind: 'video',
          modelId: 'dreamina-seedance-2-5-260628',
          draft: true,
          resolution: '480p',
        },
      },
      {
        id: 'approve_drafts',
        name: 'Approve Draft Takes for Master Upgrade',
        type: 'human_gate',
        dependsOn: ['render_drafts'],
        when: '{{inputs.useDraftMode == true && inputs.requireApproval == true}}',
        prompt: 'Select approved 480p draft takes to upgrade via draft_task_id.',
        uiView: 'shot_studio',
        required: true,
      },
      {
        id: 'upgrade_masters',
        name: 'Render / Upgrade 1080p Masters',
        type: 'media_generate',
        dependsOn: ['approve_drafts'],
        mediaKind: 'video',
        provider: '{{inputs.provider}}',
        costGuard: { requireConfirmationAboveUsd: 20 },
        params: {
          kind: 'video',
          modelId: 'dreamina-seedance-2-5-260628',
          resolution: '{{inputs.targetResolution}}',
        },
      },
    ],
  },

  // 6. multimodal-ref-planner
  {
    apiVersion: 'seedance-studio/v1',
    kind: 'WorkflowPlugin',
    metadata: {
      id: 'multimodal-ref-planner',
      name: 'Multimodal Reference Planner (@Image/@Video/@Audio)',
      version: '1.0.0',
      author: 'Seedance Director Studio',
      description:
        'Optimizes multimodal reference slots, resolves framing-vs-reference mutual exclusion (E1), and enforces ModelArk real-face asset:// compliance (F9).',
      tags: ['references', 'omni-r2v', 'asset-library'],
      builtIn: true,
      compatibleModels: ['seedance-2.0', 'seedance-2.5'],
      compatibleHosts: ['antigravity', 'gemini', 'claude', 'chatgpt', 'kimi', 'web-studio'],
    },
    permissions: ['project:read', 'project:write', 'llm:invoke'],
    inputs: {
      type: 'object',
      properties: {
        providerId: { type: 'string', default: 'byteplus-modelark' },
      },
    },
    skills: [
      {
        id: 'ref_slot_optimizer',
        inlineSystemPrompt:
          'Assign explicit @Image/@Video/@Audio roles while preventing first_frame + reference_image collisions and enforcing asset:// URIs for real human faces.',
      },
    ],
    steps: [
      {
        id: 'load_project',
        name: 'Load Project',
        type: 'builtin_tool',
        tool: 'get_project_state',
        with: { projectId: '{{projectId}}', includeShots: true },
      },
      {
        id: 'optimize_refs',
        name: 'Optimize Reference Bindings',
        type: 'llm_step',
        dependsOn: ['load_project'],
        skill: 'ref_slot_optimizer',
        promptTemplate: 'Optimize multimodal refs for provider {{inputs.providerId}}.',
      },
      {
        id: 'validate_refs',
        name: 'Validate All Shot Reference Slots',
        type: 'parallel_map',
        dependsOn: ['optimize_refs'],
        items: '{{steps.load_project.output.project.shots}}',
        step: {
          id: 'validate_shot_refs',
          type: 'builtin_tool',
          tool: 'validate_seedance_shot',
          with: {
            projectId: '{{projectId}}',
            shotId: '{{item.shotId}}',
            providerId: '{{inputs.providerId}}',
          },
        },
      },
    ],
  },

  // 7. continuity-pacing-auditor
  {
    apiVersion: 'seedance-studio/v1',
    kind: 'WorkflowPlugin',
    metadata: {
      id: 'continuity-pacing-auditor',
      name: 'Continuity & Pacing Auditor (180° / 30° / E18)',
      version: '1.0.0',
      author: 'Seedance Director Studio',
      description:
        'Audits every shot for 180° axis-of-action flips, eyeline breaks, 30° jump cuts, dialogue duration overflow, and pre-flight Seedance errors.',
      tags: ['continuity', 'audit', 'pacing', 'linter'],
      builtIn: true,
      compatibleModels: ['seedance-2.0', 'seedance-2.5'],
      compatibleHosts: ['antigravity', 'gemini', 'claude', 'chatgpt', 'kimi', 'web-studio'],
    },
    permissions: ['project:read', 'project:write', 'llm:invoke'],
    inputs: {
      type: 'object',
      properties: {
        requireApproval: { type: 'boolean', default: false },
      },
    },
    skills: [
      {
        id: 'continuity_doctor',
        inlineSystemPrompt:
          'Synthesize concrete, reversible shot patches fixing 180° axis violations, 30° jump cuts, and dialogue duration overflows.',
      },
    ],
    steps: [
      {
        id: 'load_project',
        name: 'Load Project',
        type: 'builtin_tool',
        tool: 'get_project_state',
        with: { projectId: '{{projectId}}', includeShots: true },
      },
      {
        id: 'lint_all_shots',
        name: 'Run Pre-Flight Linter on All Shots',
        type: 'parallel_map',
        dependsOn: ['load_project'],
        items: '{{steps.load_project.output.project.shots}}',
        step: {
          id: 'lint_one',
          type: 'builtin_tool',
          tool: 'validate_seedance_shot',
          with: { projectId: '{{projectId}}', shotId: '{{item.shotId}}' },
        },
      },
      {
        id: 'director_audit',
        name: 'Synthesize Continuity Patch Recommendations',
        type: 'llm_step',
        dependsOn: ['lint_all_shots'],
        skill: 'continuity_doctor',
        promptTemplate: 'Audit continuity and pacing for project {{projectId}}.',
      },
      {
        id: 'approve_patches',
        name: 'Approve Continuity Fixes',
        type: 'human_gate',
        dependsOn: ['director_audit'],
        when: '{{inputs.requireApproval == true}}',
        prompt: 'Review and approve proposed continuity fixes.',
        uiView: 'shot_studio',
        required: true,
      },
    ],
  },

  // 8. edit-extend-doctor
  {
    apiVersion: 'seedance-studio/v1',
    kind: 'WorkflowPlugin',
    metadata: {
      id: 'edit-extend-doctor',
      name: 'Seedance 2.5 Surgical Edit & Extend Doctor',
      version: '1.0.0',
      author: 'Seedance Director Studio',
      description:
        'Routes Seedance 2.5 surgical video/audio editing (duration: -1, ratio: adaptive), forward/backward extension, or seamless in-between transitions with MOV preservation.',
      tags: ['seedance-2.5', 'edit', 'extend', 'transition'],
      builtIn: true,
      compatibleModels: ['seedance-2.5', 'seedance-2.5-flash'],
      compatibleHosts: ['antigravity', 'gemini', 'claude', 'chatgpt', 'kimi', 'web-studio'],
    },
    permissions: ['project:read', 'project:write', 'media:generate_video'],
    inputs: {
      type: 'object',
      required: ['shotId', 'repairMode'],
      properties: {
        shotId: { type: 'string' },
        repairMode: { type: 'string', enum: ['edit', 'extend', 'transition'] },
        instruction: { type: 'string' },
        provider: { type: 'string', default: 'local-deterministic' },
      },
    },
    skills: [],
    steps: [
      {
        id: 'load_project',
        name: 'Load Project',
        type: 'builtin_tool',
        tool: 'get_project_state',
        with: { projectId: '{{projectId}}', includeShots: true },
      },
      {
        id: 'route_repair',
        name: 'Route Seedance 2.5 Repair Strategy',
        type: 'branch',
        dependsOn: ['load_project'],
        cases: [
          {
            when: "{{inputs.repairMode == 'edit'}}",
            step: {
              id: 'compile_edit',
              type: 'builtin_tool',
              tool: 'compile_seedance_prompt',
              with: {
                projectId: '{{projectId}}',
                shotId: '{{inputs.shotId}}',
                modelProfileId: 'seedance-2.5',
                taskMode: 'edit_video',
                ratio: 'adaptive',
                duration: -1,
              },
            },
          },
          {
            when: "{{inputs.repairMode == 'extend'}}",
            step: {
              id: 'compile_extend',
              type: 'builtin_tool',
              tool: 'compile_seedance_prompt',
              with: {
                projectId: '{{projectId}}',
                shotId: '{{inputs.shotId}}',
                modelProfileId: 'seedance-2.5',
                taskMode: 'extend_forward',
                ratio: 'adaptive',
              },
            },
          },
        ],
        default: {
          id: 'compile_transition',
          type: 'builtin_tool',
          tool: 'compile_seedance_prompt',
          with: {
            projectId: '{{projectId}}',
            shotId: '{{inputs.shotId}}',
            modelProfileId: 'seedance-2.5',
            taskMode: 'seamless_transition',
            ratio: 'adaptive',
          },
        },
      },
      {
        id: 'validate_repair',
        name: 'Validate Locked Seedance 2.5 Repair Payload',
        type: 'builtin_tool',
        dependsOn: ['route_repair'],
        tool: 'validate_seedance_shot',
        with: {
          projectId: '{{projectId}}',
          shotId: '{{inputs.shotId}}',
          modelProfileId: 'seedance-2.5',
        },
      },
      {
        id: 'execute_repair',
        name: 'Execute Seedance 2.5 Repair Generation',
        type: 'media_generate',
        dependsOn: ['validate_repair'],
        mediaKind: 'video',
        provider: '{{inputs.provider}}',
        costGuard: { requireConfirmationAboveUsd: 10 },
        params: {
          kind: 'video',
          modelId: 'dreamina-seedance-2-5-260628',
          shotId: '{{inputs.shotId}}',
          prompt: '{{inputs.instruction}}',
        },
      },
    ],
  },

  // 9. sound-spotting-director
  {
    apiVersion: 'seedance-studio/v1',
    kind: 'WorkflowPlugin',
    metadata: {
      id: 'sound-spotting-director',
      name: 'Sound Spotting & DAW Export Director (24fps / 5-Stem)',
      version: '1.0.0',
      author: 'Seedance Director Studio',
      description:
        'Generates a frame-accurate 24fps SMPTE 5-stem (DX/BG/FOLEY/SFX/MX) spotting sheet, suppresses Seedance BGM for DAW scoring (E20), and exports a .dawproject bundle.',
      tags: ['audio', 'spotting', 'daw', '5-stem', '24fps'],
      builtIn: true,
      compatibleModels: ['seedance-2.0', 'seedance-2.5'],
      compatibleHosts: ['antigravity', 'gemini', 'claude', 'chatgpt', 'kimi', 'web-studio'],
    },
    permissions: ['project:read', 'project:write', 'llm:invoke', 'media:generate_audio', 'daw:export'],
    inputs: {
      type: 'object',
      properties: {
        dawFormat: {
          type: 'string',
          enum: ['dawproject', 'stems-zip', 'rpp', 'midi'],
          default: 'dawproject',
        },
      },
    },
    skills: [
      {
        id: 'spotting_sheet_director',
        inlineSystemPrompt:
          'Coordinate 24fps SMPTE DX/BG/FOLEY/SFX/MX stem routing and ensure (No music) No BGM suppression whenever scoring in an external DAW.',
      },
    ],
    steps: [
      {
        id: 'load_project',
        name: 'Load Project',
        type: 'builtin_tool',
        tool: 'get_project_state',
        with: { projectId: '{{projectId}}', includeShots: true },
      },
      {
        id: 'generate_spotting',
        name: 'Coordinate 5-Stem Spotting Sheet',
        type: 'llm_step',
        dependsOn: ['load_project'],
        skill: 'spotting_sheet_director',
        promptTemplate: 'Coordinate 5-stem 24fps spotting sheet for project {{projectId}}.',
      },
      {
        id: 'export_stems',
        name: 'Export DAW Project Bundle',
        type: 'daw_export',
        dependsOn: ['generate_spotting'],
        format: '{{inputs.dawFormat}}',
        params: { includeSpottingSheet: true },
      },
    ],
  },

  // 10. rough-cut-assembler
  {
    apiVersion: 'seedance-studio/v1',
    kind: 'WorkflowPlugin',
    metadata: {
      id: 'rough-cut-assembler',
      name: 'Rough Cut Assembler (NLE Render + OTIO + DAW)',
      version: '1.0.0',
      author: 'Seedance Director Studio',
      description:
        'Auto-assembles approved shot takes onto the multi-track NLE timeline, renders an H.264/AAC MP4 rough cut, and exports OpenTimelineIO (.otio) + DAWproject bundles.',
      tags: ['nle', 'assembly', 'ffmpeg', 'otio', 'daw'],
      builtIn: true,
      compatibleModels: ['seedance-2.0', 'seedance-2.5'],
      compatibleHosts: ['antigravity', 'gemini', 'claude', 'chatgpt', 'kimi', 'web-studio'],
    },
    permissions: ['project:read', 'project:write', 'nle:export', 'daw:export'],
    inputs: {
      type: 'object',
      properties: {
        resolution: { type: 'string', enum: ['480p', '720p', '1080p'], default: '720p' },
      },
    },
    skills: [],
    steps: [
      {
        id: 'load_timeline',
        name: 'Load Timeline',
        type: 'builtin_tool',
        tool: 'get_timeline',
        with: { projectId: '{{projectId}}' },
      },
      {
        id: 'assemble_cuts',
        name: 'Auto-Assemble Approved Takes',
        type: 'builtin_tool',
        dependsOn: ['load_timeline'],
        tool: 'edit_timeline',
        with: {
          projectId: '{{projectId}}',
          operation: 'add_clip',
        },
      },
      {
        id: 'render_rough_cut',
        name: 'Render MP4 Rough Cut',
        type: 'nle_export',
        dependsOn: ['assemble_cuts'],
        format: 'mp4',
        params: { resolution: '{{inputs.resolution}}', fps: 24 },
      },
      {
        id: 'export_otio',
        name: 'Export OpenTimelineIO (.otio)',
        type: 'nle_export',
        dependsOn: ['assemble_cuts'],
        format: 'otio',
      },
      {
        id: 'export_daw',
        name: 'Export DAWproject (.dawproject)',
        type: 'daw_export',
        dependsOn: ['assemble_cuts'],
        format: 'dawproject',
      },
    ],
  },
];
