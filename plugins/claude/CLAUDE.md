# Seedance Director Studio — Claude Code & Claude Desktop Guide

This workspace includes the **Seedance Director Studio** plugin for **Seedance 2.0** and **Seedance 2.5** filmmaking, exposed through MCP (`stdio` and stateless Streamable HTTP `/mcp`) and Anthropic Messages API tool definitions (`anthropic-tools.json`).

## Installation

### Claude Code
1. Build and optionally start the Studio server (`pnpm build && pnpm start` → `http://127.0.0.1:4173`).
2. Load `plugins/claude` as a Claude Code plugin (reads `.claude-plugin/plugin.json`, `.mcp.json`, and `skills/seedance-director/SKILL.md`), or register the MCP server directly:
   ```bash
   claude mcp add seedance-director-studio -- node packages/mcp/dist/cli.js
   # Or remote Streamable HTTP:
   claude mcp add --transport http seedance-director-studio http://127.0.0.1:4173/mcp
   ```

### Claude Desktop
Merge `plugins/claude/claude_desktop_config.json` into your Claude Desktop config file (replace `"packages/mcp/dist/cli.js"` with the absolute path to `packages/mcp/dist/cli.js`):
- **macOS**: `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows**: `%APPDATA%\Claude\claude_desktop_config.json`
- **Linux**: `~/.config/Claude/claude_desktop_config.json`

### Direct Anthropic Messages API
Load `plugins/claude/anthropic-tools.json` directly into the `tools` parameter of `POST https://api.anthropic.com/v1/messages` (all 18 canonical tools with `input_schema`).

## Available MCP Surface
- **18 Canonical Tools**: `parse_screenplay`, `generate_shot_list`, `compile_seedance_prompt`, `validate_seedance_shot`, `list_workflows`, `run_workflow`, `register_workflow`, `generate_media`, `get_media_job`, `list_media_providers`, `get_timeline`, `edit_timeline`, `render_timeline`, `export_daw_project`, `sync_daw_connector`, `update_mix_bus`, `get_project_state`, `compose_chat_action`.
- **MCP Resources**: `seedance://models`, `seedance://workflows`, `seedance://providers`, `seedance://projects/{projectId}`.
- **MCP Prompts**: `seedance-director`, `screenplay-breakdown`, `sound-spotting`.

## Directing Best Practices
- Always run `compile_seedance_prompt` and `validate_seedance_shot` before invoking `generate_media`.
- Use Seedance 2.0 (`4–15s`, `<=15` refs, `Shot 1..N`) when you need native 10-bit 4K; use Seedance 2.5 (`4–30s`, `<=50` refs, `[0-4s]` beats + `End state:`) for longer takes, Two-Stage Draft Mode (`480p` → `1080p`), audio-only references, `@WhiteModel` 3D greybox renders, or surgical Edit/Extend (`ratio: "adaptive"`, `duration: -1`).
- Bind every attached media asset explicitly with `@Image N`, `@Video N`, `@Audio N`, or `@WhiteModel N`, and use official `()` Music, `<>` SFX, `{}` Dialogue, and `[]` Subtitles markup.
- For external DAW sound mixing (REAPER, Ableton Live, Logic Pro, Pro Tools, Cubase, Bitwig, Studio One, Ardour, FL Studio), compile shots with `audioMode: "native_dialogue_sfx_no_bgm"` (injects `(No music)` / `No BGM`) or `"silent_for_daw"`, export via `export_daw_project`, and sync live via `sync_daw_connector`.
- Use `register_workflow` to plug in custom `seedance-studio/v1` `.sdworkflow.yaml` DAG pipelines.
