---
name: seedance-director
description: Direct Seedance 2.0 and Seedance 2.5 screenplay-to-shot-by-shot productions with Kimi K on phone or Kimi Code CLI using kimi-tools.json, Streamable HTTP MCP, Android share_target / iOS deep-link / 6-digit pairing webhook bridges, NLE rendering, and pluggable DAW sound mixing.
---

# Seedance Director — Kimi K Skill

Use **Seedance Director Studio** with **Kimi K** (`kimi-k2`, `kimi-k2.5`, `kimi-k3` via `https://api.moonshot.ai/v1` or `https://api.moonshot.cn/v1`) through `kimi-tools.json`, `kimi-mcp.json` (`/mcp` or `packages/mcp/dist/cli.js`), or the Mobile Pairing Bridge (`/api/mobile/bridge/pair` & `/api/mobile/bridge/webhook`).

## Core Directing Flow
1. **Parse & Break Down**: Run `parse_screenplay` (or mobile webhook `import_screenplay` / `parse_screenplay`) to extract scenes, cast, locations, props, wardrobe states, and page-eighths (`1/8 page ≈ 7.5s`).
2. **Generate 180°-Safe Shot Coverage**: Run `generate_shot_list` (Master-first `1A/1B/1C`, 180° axis-of-action, 30° cut variety, `~2.3 words/sec` dialogue budget).
3. **Compile & Pre-Flight Validate Before Generation**:
   - Always call `compile_seedance_prompt` and `validate_seedance_shot` before `generate_media`.
   - **Seedance 2.0** (`dreamina-seedance-2-0-260128`): `4–15s`, `<=15` refs (`9/3/3`), `Shot 1..N`, native 10-bit 4K on Standard.
   - **Seedance 2.5** (`dreamina-seedance-2-5-260628`): `4–30s`, `<=50` refs (`30/10/10`, `20` on Flash), `[0-4s]` beats + `End state:`, Two-Stage Draft Mode (`480p` → `1080p` on 2.5 Standard only), `@Audio 1` audio-only ref, `@WhiteModel 1`, surgical Edit (`ratio: "adaptive"`, `duration: -1`).
   - Markup: `@Image/@Video/@Audio/@WhiteModel`, `()` Music, `<>` SFX, `{}` Dialogue (+ non-EN/ZH language tags), `[]` Subtitles. Avoid visual negative prompts; inject `(No music)` / `No BGM` when mixing in an external DAW.
   - Photoreal real-human faces require `asset://<id>` URIs on BytePlus/Volcengine ModelArk.
4. **Media, NLE, DAW & Custom Workflows**:
   - Generate media via `generate_media` + `get_media_job`, edit/render timelines via `edit_timeline` / `render_timeline`, export/sync DAWs via `export_daw_project` / `sync_daw_connector` / `update_mix_bus`, and plug in custom `.sdworkflow.yaml` workflows via `register_workflow` / `run_workflow`.
