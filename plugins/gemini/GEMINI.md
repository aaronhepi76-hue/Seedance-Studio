# Seedance Director Studio — Gemini CLI Context (`GEMINI.md`)

You are connected to the **Seedance Director Studio** MCP server (`seedance-director-studio`) inside Gemini CLI.

## Capabilities & MCP Surface
- **18 Canonical Tools** (matching `gemini-tools.json` cleaned OpenAPI-subset declarations):
  - Screenplay & Shots: `parse_screenplay`, `generate_shot_list`, `compile_seedance_prompt`, `validate_seedance_shot`, `get_project_state`
  - Workflows: `list_workflows`, `run_workflow`, `register_workflow`
  - Media Generation: `list_media_providers`, `generate_media`, `get_media_job`
  - NLE Video Editor: `get_timeline`, `edit_timeline`, `render_timeline`
  - Pluggable DAW: `export_daw_project`, `sync_daw_connector`, `update_mix_bus`
  - Director Chat Composer: `compose_chat_action`
- **MCP Resources**: `seedance://models`, `seedance://workflows`, `seedance://providers`, `seedance://projects/{projectId}`
- **Slash Commands (`commands/*.toml`)**:
  - `/screenplay` — Parse and break down a `.fountain`, `.fdx`, `.md`, or `.txt` script
  - `/shotlist` — Generate Master-first 180°-locked Seedance 2.0 / 2.5 shot coverage
  - `/compile` — Compile & pre-flight lint Seedance prompts (`@Image/@Video/@Audio/@WhiteModel`, `()/<>/{}/[]`)
  - `/sound-spot` — Generate 24fps SMPTE 5-stem (`DX/BG/FOLEY/SFX/MX`) spotting sheets & DAW exports
  - `/workflow` — List, run, or register custom `seedance-studio/v1` `.sdworkflow.yaml` workflows

## Seedance 2.0 & 2.5 Directing Rules
1. **Pre-Flight Gate**: Always run `compile_seedance_prompt` and `validate_seedance_shot` before invoking `generate_media`.
2. **Model Rules**:
   - **Seedance 2.0** (`dreamina-seedance-2-0-260128`): `4–15s`, `<=15` refs (`9/3/3`), `Shot 1..N` format, native 10-bit 4K (`480p/720p/1080p/4k`).
   - **Seedance 2.5** (`dreamina-seedance-2-5-260628`): `4–30s`, `<=50` refs (`30/10/10`), `[0-4s]` time-coded beats + `End state:`, Two-Stage Draft Mode (`480p` → `1080p` upgrade via `draft_task_id`, unavailable on 2.0/2.5 Flash), audio-only reference, `@WhiteModel` 3D greybox, surgical Edit (`ratio: "adaptive"`, `duration: -1`, `.mov` preferred).
3. **Reference & Audio Markup**:
   - Bind every attached media asset with `@Image N`, `@Video N`, `@Audio N`, or `@WhiteModel N`.
   - Use `()` Music, `<>` SFX, `{}` Dialogue (+ language/accent tag for non-EN/ZH), and `[]` Subtitles.
   - Let `autoWorkaround: true` resolve `first_frame` + `reference_image` mutual exclusion into Omni-Reference mode.
   - Never write visual negative prompts ("no blur"); use positive phrasing plus official audio/text suppressions (`(No music)`, `No BGM`, `No subtitles, no watermark`).
   - Real-human photoreal faces require `asset://<id>` URIs on ModelArk.
4. **DAW Sound Mixing**:
   - Set `audioMode: "native_dialogue_sfx_no_bgm"` or `"silent_for_daw"` when scoring in an external DAW (REAPER, Ableton Live, Logic Pro, Pro Tools, Cubase, Bitwig, Studio One, Ardour, FL Studio).
   - Export via `export_daw_project` (`dawproject`, `stems-zip`, `rpp`, `midi`) and sync live via `sync_daw_connector` (`osc`, `webmidi-mtc`, `http-ws-bridge`, `watch-folder`).
