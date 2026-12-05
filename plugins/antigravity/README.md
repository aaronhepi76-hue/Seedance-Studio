# Seedance Director Studio — Antigravity Plugin Pack

This plugin pack integrates **Seedance Director Studio** natively into **Antigravity**, including workspace skill auto-discovery, MCP stdio & Streamable HTTP server configuration, cleaned OpenAPI-subset tool declarations (`antigravity-tools.json`), specialized agent/rule definitions, and the **3-mode Antigravity Native Media Bridge**.

## Quick Setup

### 1. Workspace Auto-Discovery (Already Wired in This Repo)
Opening this repository in Antigravity automatically discovers:
- `.agents/skills/seedance-director/SKILL.md` (+ `references/seedance-best-practices.md`)
- `.agents/mcp_config.json` (`seedance-director-studio` stdio server pointing to `packages/mcp/dist/cli.js`)

Start the Studio server first (optional — `packages/mcp/dist/cli.js` also works in standalone embedded mode if `STUDIO_API_URL` is omitted):
```bash
pnpm start
# Listening on http://127.0.0.1:4173
```

### 2. Global Antigravity Install
Copy `plugins/antigravity/mcp_config.json` into `~/.gemini/config/mcp_config.json` (or legacy `~/.gemini/antigravity/mcp_config.json`), updating `"packages/mcp/dist/cli.js"` to the absolute path on your machine.
To use the remote stateless Streamable HTTP MCP transport instead of stdio, enable the `seedance-director-studio-remote` entry (`http://127.0.0.1:4173/mcp`).

## Antigravity Native Media Bridge (3 Modes)

Calling `generate_media` with `providerId: "antigravity-native"` supports three modes:

1. **`antigravity-tool-handoff` (Zero-Config Default)**:
   - `POST /api/projects/:id/media/generate` returns HTTP `202` with `status: "awaiting_handoff"` and a `handoff` descriptor (`toolName`, `arguments`, `ingestEndpoint`, `jobId`).
   - Antigravity invokes its built-in `generate_image` (or native video/audio tool), then completes the job via `POST /api/assets/ingest`.
2. **`antigravity-mcp-proxy`**:
   - Set `ANTIGRAVITY_MEDIA_MCP_URL` (and optional `ANTIGRAVITY_MEDIA_MCP_TOKEN`) to forward media calls directly to an Antigravity media MCP endpoint.
3. **`antigravity-env-hook`**:
   - Set `ANTIGRAVITY_IMAGE_CMD`, `ANTIGRAVITY_VIDEO_CMD`, or `ANTIGRAVITY_AUDIO_CMD` to invoke a local CLI wrapper (strict shell metacharacter validation enforced).

## Verify Installation
```bash
curl -s http://127.0.0.1:4173/api/plugins/antigravity | jq '.files'
node scripts/validate-plugins.mjs
```
