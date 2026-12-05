---
name: seedance-director
description: Turn screenplays into Seedance 2.0 and Seedance 2.5 shot-by-shot productions in Gemini CLI and Gemini Gems using cleaned OpenAPI-subset tools, pre-flight linting, 180-degree continuity coverage, NLE rendering, 24fps 5-stem DAW exports, and custom .sdworkflow.yaml workflows.
---

# Seedance Director — Gemini Skill

Direct end-to-end Seedance 2.0 and Seedance 2.5 film productions using the `seedance-director-studio` MCP extension (`gemini-extension.json`) or the 18 cleaned Gemini function declarations (`gemini-tools.json`).

## Workflow
1. **Parse & Lock Visual Bible**: Run `parse_screenplay` (`.fountain`, `.fdx`, `.md`, `.txt`) or `get_project_state`, lock verbatim cast/location/prop anchors, and note real-human `asset://<id>` requirements for BytePlus/Volcengine ModelArk.
2. **Generate Continuity-Safe Shots**: Run `generate_shot_list` (Master-first `1A/1B/1C`, 180° axis-of-action, 30° cut variety, `~2.3 words/sec` dialogue budget).
3. **Compile & Pre-Flight Validate**: Always call `compile_seedance_prompt` and `validate_seedance_shot` before `generate_media`.
   - Seedance 2.0: `4–15s`, `<=15` refs (`9/3/3`), `Shot 1..N`, native 10-bit 4K on Standard.
   - Seedance 2.5: `4–30s`, `<=50` refs (`30/10/10`, `20` on Flash), `[0-4s]` beats + `End state:`, Draft Mode (`480p` → `1080p`) on 2.5 Standard only, `@WhiteModel` 3D greybox, surgical Edit (`ratio: "adaptive"`, `duration: -1`).
   - Markup: `@Image/@Video/@Audio/@WhiteModel`, `()` Music, `<>` SFX, `{}` Dialogue (+ non-EN/ZH language tags), `[]` Subtitles. Avoid visual negative prompts; use `(No music)` / `No BGM` when mixing in an external DAW.
4. **Render, Edit & Mix**: Generate media via `generate_media` + `get_media_job` (supports `local-deterministic`, `google-genai`, `seedance-ark`, `fal-media`, `runway`, `kling`, `openai-compatible-media`, `elevenlabs`, `generic-http`), edit/render via `edit_timeline` / `render_timeline`, export/sync DAWs via `export_daw_project` / `sync_daw_connector` / `update_mix_bus`, and plug in custom `.sdworkflow.yaml` pipelines via `register_workflow` / `run_workflow`.
