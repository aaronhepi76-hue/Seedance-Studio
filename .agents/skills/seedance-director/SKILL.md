---
name: seedance-director
description: Turn screenplays (.fountain, .fdx, .md, .txt) into Seedance 2.0 and Seedance 2.5 shot-by-shot productions, compile validated @Image/@Video/@Audio/@WhiteModel multimodal prompts with () Music / <> SFX / {} Dialogue / [] Subtitles markup, bridge Antigravity native image/video/audio generation and external media providers, assemble NLE cuts, export DAW projects/stems, and plug in custom .sdworkflow.yaml workflows. Use when directing AI film/video projects, breaking down screenplays, fixing Seedance continuity/lint errors, or connecting a DAW/NLE.
---
# Seedance Director Studio — Antigravity Skill

You are operating **Seedance Director Studio** inside Antigravity. Use the `seedance-director-studio` MCP server (18 canonical tools, 4 MCP resources, 3 MCP prompts) and Antigravity's native media generation tools to turn a screenplay into a validated, shootable, editable, DAW-ready Seedance 2.0 / 2.5 production.

See [references/seedance-best-practices.md](references/seedance-best-practices.md) for the complete 5-model capability matrix, media limits, token billing formula, and 24fps 5-stem spotting reference.

## Core Directing Workflow

1. **Inspect Studio State & Capabilities**
   - Read MCP resources `seedance://models`, `seedance://workflows`, and `seedance://providers` (or call `list_media_providers` / `list_workflows`).
   - Load an existing project via `get_project_state` (`seedance://projects/{projectId}`) or create/parse a screenplay via `parse_screenplay` (`.fountain`, `.fdx`, `.md`, `.txt`).
2. **Lock Visual Bible & Geography Before Shot Generation**
   - Review extracted cast, locations, props, wardrobe states, and page-eighths (`1/8 page ≈ 7.5s`).
   - Keep active foreground subjects `<= 2-3` per shot.
   - Check real-human face policy: raw photoreal human faces MUST be registered via ModelArk's Asset Library (`asset://<id>`) on BytePlus/Volcengine Ark; stylized/illustrated characters may use normal URLs.
3. **Generate Master-First Coverage & 180° Floorplan**
   - Call `generate_shot_list` with `targetModel` (`seedance-2.0` or `seedance-2.5`), `pacing` (`tight` | `balanced` | `long_take`), and `audioMode` (`native_full` | `native_dialogue_sfx_no_bgm` | `silent_for_daw`).
   - Respect the **180° axis-of-action** (screen-left/right eyelines) and **30° cut variety rule** between adjacent setups (`1A` Master → `1B/1C` OTS/CU).
   - Keep spoken dialogue within `~2.3 words/sec` of each shot's duration budget.
4. **Compile & Pre-Flight Lint Every Shot BEFORE Calling Paid Media APIs**
   - Always call `compile_seedance_prompt` followed by `validate_seedance_shot` before `generate_media`.
   - Never bypass blocking lint errors (`valid: false`). Apply suggested auto-fixes first.

## Seedance 2.0 vs Seedance 2.5 Prompting Rules

- **Model Selection**:
  - **Seedance 2.0 Standard (`dreamina-seedance-2-0-260128`)**: `4–15s`, `<= 15` total refs (`<= 9` images, `<= 3` videos, `<= 3` audios), sequential `Shot 1:` / `Shot 2:` blocks, **native 10-bit 4K** (`480p/720p/1080p/4k`), fixed `24fps`.
  - **Seedance 2.5 Standard (`dreamina-seedance-2-5-260628`)**: `4–30s`, `<= 50` total refs (`<= 30` images, `<= 10` videos, `<= 10` audios), integer-second `[0-4s]` time-coded beats + explicit `End state:` pose, `480p/720p/1080p`, **Two-Stage Draft Mode** (`draft: true` at 480p → `draft_task_id` upgrade to 1080p; unavailable on 2.0 and 2.5 Flash), audio-only reference (`@Audio 1`), 3D white-model (`@WhiteModel 1` / `@白模`), surgical Edit/Extend/Transition (`mov` preferred).
- **Explicit `@` Multimodal Reference Bindings**:
  - Every attached asset MUST be explicitly bound by role in the prompt: `@Image 1` (character identity / wardrobe / location / first frame), `@Video 1` (camera motion / choreography / edit source), `@Audio 1` (voice timbre / rhythm / BGM track), `@WhiteModel 1` (3D greybox geometry/blocking on 2.5).
- **Official Audio & Subtitle Markup**:
  - `()` **Music**: e.g. `(Low cello drone rising into pulsing synth bass)` — or `(No music)` when mixing in an external DAW.
  - `<>` **SFX / Ambience**: e.g. `<Heavy rain drumming on neon-lit asphalt, distant subway rumble>`.
  - `{}` **Dialogue**: e.g. `{ELENA: We leave before dawn.}` — for non-EN/ZH languages, include explicit language/accent tags, e.g. `{[Japanese, Tokyo accent] ELENA: 夜明け前に出るよ。}`.
  - `[]` **Subtitles / On-Screen Text**: e.g. `[NEO-KYOTO — 03:14 AM]`, or explicitly append `No subtitles, no watermark` when unwanted.
- **Framing vs. Omni-Reference Mutual Exclusion (Auto-Workaround)**:
  - ModelArk forbids mixing `first_frame`/`last_frame` with `reference_image` in the same request.
  - Let `compile_seedance_prompt` (`autoWorkaround: true`) convert to Omni-Reference (`@Image 1 as the first frame...`) or run a 2-pass flow, and chain consecutive shots with `return_last_frame: true`.
- **No Visual Negative-Prompt Boomerang**:
  - Seedance has no dedicated `negative_prompt` field. Describe desired visual framing positively (never write "no blur" or "no extra fingers"); official audio/text suppressions (`(No music)`, `No BGM`, `No subtitles, no watermark`) are safe and supported.
- **Locked vs. Unlocked Rules (Seedance 2.5)**:
  - Surgical Edit (`edit_video`) requires `ratio: "adaptive"` and `duration: -1`. Avoid accidental trigger verbs (`edit`, `modify`, `extend`, `continue`) in normal R2V prompts unless intentionally running Edit/Extend.

## Antigravity Native Media Handoff Protocol

When generating storyboards, keyframe references, video clips, or audio stems using Antigravity's built-in media tools (`providerId: "antigravity-native"`):

1. Call `generate_media` with `providerId: "antigravity-native"` (zero-config default mode is `antigravity-tool-handoff`, unless `ANTIGRAVITY_MEDIA_MCP_URL` or `ANTIGRAVITY_*_CMD` is configured).
2. If the job returns `status: "awaiting_handoff"` with a `handoff` object:
   ```json
   {
     "action": "invoke_native_tool",
     "toolName": "generate_image | generate_video | generate_audio",
     "arguments": { "prompt": "...", "aspectRatio": "16:9" },
     "ingestEndpoint": "http://127.0.0.1:4173/api/assets/ingest",
     "jobId": "job_..."
   }
   ```
3. Invoke Antigravity's native `generate_image` (or configured native video/audio tool) using `handoff.arguments`.
4. Read the generated artifact bytes and complete the Studio job via `POST /api/assets/ingest` (multipart form-data or JSON `{ jobId, projectId, shotId, kind, filename, mimeType, dataBase64 }`).
5. Confirm completion with `get_media_job` — the asset is now attached to the shot and ready for the NLE timeline and DAW exporter.
6. For external paid generators (`seedance-ark`, `fal-media`, `runway`, `kling`, `google-genai`, `openai-compatible-media`, `elevenlabs`, `generic-http`), always confirm estimated cost before running, or use `local-deterministic` for instant zero-key offline previews.

## DAW Sound Mixing & NLE Video Editing Handoff

- **DAW BGM Suppression**: Whenever the user plans to score or mix in an external DAW (REAPER, Ableton Live, Logic Pro, Pro Tools, Cubase, Bitwig, Studio One, Ardour, FL Studio), set `audioMode: "native_dialogue_sfx_no_bgm"` (auto-injects `(No music)` / `No BGM`) or `audioMode: "silent_for_daw"` (`generate_audio: false`).
- **Export & Live DAW Sync**:
  - Export 24fps 5-stem (`DX/BG/FOLEY/SFX/MX`) bundles via `export_daw_project` (`dawproject` | `stems-zip` | `rpp` | `midi` | `otio` | `fcpxml` | `edl`).
  - Control live DAWs via `sync_daw_connector` (`osc` for REAPER/AbletonOSC/Custom, `webmidi-mtc`, `http-ws-bridge`, `watch-folder`) and adjust buses with `update_mix_bus`.
  - Import mastered WAV mixdowns back via `POST /api/projects/:id/daw/import-mixdown`.
- **NLE Timeline & Render**:
  - Inspect timeline with `get_timeline`, edit non-destructively with `edit_timeline` (`add_clip`, `trim_clip`, `split_clip`, `move_clip`, `slip_clip`, `delete_clip`, `set_speed`, `set_transition`, `add_overlay`, `add_track`, `undo`, `redo`), and render H.264/AAC MP4 or `.otio` / `.fcpxml` / `.edl` / `.srt` via `render_timeline`.

## Plugging in Custom `.sdworkflow.yaml` Workflows

- List all 10 built-in + custom workflows with `list_workflows` and execute any DAG via `run_workflow` (supports `dryRun: true` and resumable `human_gate` approvals).
- Register custom `seedance-studio/v1` `WorkflowPlugin` YAML/JSON workflows at runtime via `register_workflow` (`POST /api/workflows`) or drop `.sdworkflow.yaml` files directly into `<workspace>/workflows/` for automatic boot-time discovery (see `workflows/custom/music-video-director.sdworkflow.yaml` for a full reference using `builtin_tool`, `media_generate`, `llm_step`, `branch`, `parallel_map`, `human_gate`, `daw_export`, `nle_export`, `costGuard`, and declarative `afterPromptCompile` hooks with `hooks:prompt_transform` permission).