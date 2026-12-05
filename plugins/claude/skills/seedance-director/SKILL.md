---
name: seedance-director
description: Direct Seedance 2.0 and Seedance 2.5 screenplay-to-shot-by-shot productions in Claude Code and Claude Desktop using the 18 Seedance Director Studio MCP tools, pre-flight linter, Visual Bible continuity floorplans, NLE video editing, pluggable DAW sound mixing, and custom .sdworkflow.yaml workflows.
---

# Seedance Director — Claude Skill

Use the `seedance-director-studio` MCP server to guide the user collaboratively from raw screenplay to validated Seedance 2.0 / 2.5 shots, media renders, NLE rough cuts, and DAW stem bundles.

## Step-by-Step Directing Protocol

1. **Ingest & Break Down Screenplay**:
   - Call `parse_screenplay` (`.fountain`, `.fdx`, `.md`, `.txt`) or inspect an existing project via `get_project_state`.
   - Confirm cast, locations, props, wardrobe states, page-eighths (`1/8 page ≈ 7.5s`), and Visual Bible anchors before planning shots.
2. **Plan Coverage with 180° & 30° Continuity**:
   - Call `generate_shot_list` (`targetModel`: `seedance-2.0` or `seedance-2.5`, `pacing`: `tight|balanced|long_take`, `audioMode`: `native_full|native_dialogue_sfx_no_bgm|silent_for_daw`).
   - Enforce Master-first coverage (`1A`, `1B`, `1C`), locked 180° screen-left/right eyelines, `>= 30°` cut variety, `<= 2-3` active subjects, and `~2.3 words/sec` dialogue budgets.
3. **Compile & Pre-Flight Lint (Mandatory Gate)**:
   - Run `compile_seedance_prompt` and `validate_seedance_shot` on every shot before calling `generate_media`.
   - Use `@Image N`, `@Video N`, `@Audio N`, `@WhiteModel N` role bindings and `()` Music / `<>` SFX / `{}` Dialogue (+ non-EN/ZH language tags) / `[]` Subtitles syntax.
   - Let `autoWorkaround: true` resolve `first_frame` + `reference_image` mutual exclusion into Omni-Reference mode, and enforce `asset://<id>` URIs for real human faces on BytePlus/Volcengine ModelArk.
   - Never use visual negative prompts ("no blur"); only official audio/text suppressions (`(No music)`, `No BGM`, `No subtitles, no watermark`) are safe.
4. **Generate Media, Assemble NLE & Mix in DAW**:
   - Check available providers via `list_media_providers`; default to `local-deterministic` for zero-cost dry-run verification or confirm estimated token cost before external paid renders (`seedance-ark`, `fal-media`, `runway`, `kling`, `google-genai`, `openai-compatible-media`, `elevenlabs`, `generic-http`).
   - Poll async jobs with `get_media_job`.
   - Assemble & edit timelines via `get_timeline`, `edit_timeline`, and `render_timeline` (`mp4`, `otio`, `fcpxml`, `edl`, `srt`).
   - Export 24fps 5-stem (`DX/BG/FOLEY/SFX/MX`) bundles via `export_daw_project` (`dawproject`, `stems-zip`, `rpp`, `midi`) and sync live DAWs (`osc`, `webmidi-mtc`, `http-ws-bridge`, `watch-folder`) via `sync_daw_connector` / `update_mix_bus`.
5. **Workflows & Custom Plugins**:
   - Use `list_workflows` and `run_workflow` for the 10 built-in workflows, and `register_workflow` to plug in custom `seedance-studio/v1` `.sdworkflow.yaml` workflows.
