# Project: Seedance Director Studio & Multi-Platform Plugin

## Overview
An end-to-end, best-practice screenplay-to-shot-by-shot production studio and multi-platform AI plugin system for **Seedance 2.0** and **Seedance 2.5**, built to work seamlessly across **Antigravity**, **Claude**, **Gemini**, **ChatGPT**, and **Kimi K on phone**. Includes a responsive Google AI Studio-format visual interface (desktop + mobile phone PWA), native Antigravity media bridging + pluggable external image/video/audio generation + zero-key local deterministic media synthesis, a non-linear video editor (NLE) with real FFmpeg rendering, pluggable DAW sound mixing (interchange + live OSC/WebMIDI/Companion/Watch-Folder bridges + built-in Web Audio multitrack mixer), a multi-LLM interactive Director Chat Composer, 10 built-in Seedance filmmaking workflows/skills, and a declarative custom workflow plugin engine.

---

## Architecture
- **Monorepo**: `pnpm` workspaces + TypeScript 5 (`strict`), Node.js `v22.23.5`, Vitest unit/integration tests, Playwright (`1440×900` desktop & `390×844` mobile) UI tests, real FFmpeg (`6.1.1`) + `ffprobe` media verification.
- **Single Canonical Core + Thin Multi-Platform Adapters**:
  - `packages/core` (`@seedance/core`): Pure domain engine — Fountain/FDX/plain-text screenplay parser, Visual Bible & 180° continuity floorplan, Seedance 2.0 & 2.5 Capability Profile Registry, 5-layer prompt compiler (`@Image/@Video/@Audio`, `()` Music, `<>` SFX, `{}` Dialogue, `[]` Subtitles, `Shot 1..N` vs `[0-4s]` time-coded beats + End State), Pre-Flight Linter, 24fps SMPTE 5-stem spotting sheet, declarative JSON/YAML Workflow DAG engine, and the **Canonical 18-Tool Schema Registry** (safely under ChatGPT's 30-operation cap).
  - `packages/media` (`@seedance/media`): Unified async `MediaProviderRegistry` (`antigravity-native`, `seedance-ark`, `fal-media`, `runway`, `kling`, `google-genai`, `openai-compatible-media`, `elevenlabs`, `generic-http`, `local-deterministic`), Non-Linear Video Editor operations & real FFmpeg `-filter_complex` renderer, NLE interchange exporters (`.otio` v0.18.1, `.fcpxml` v1.11, CMX 3600 `.edl`, `.srt`), and Pluggable DAW Engine (`.dawproject` v1.0 ZIP, `.rpp` REAPER, `.mid` markers, time-aligned 48kHz WAV stems + spotting sheet, live OSC UDP relay for REAPER/AbletonOSC/Custom, Companion/Watch-Folder round-trip mixdown importer).
  - `packages/server` (`@seedance/server`): Fastify REST + SSE + OpenAPI 3.1 server (default port `4173`, configurable via `PORT`), SQLite persistence (`node:sqlite` or `better-sqlite3`, zero external daemon), managed project asset storage with HTTP `Range` streaming, Multi-Provider LLM Director Chat Composer (Gemini, Claude, ChatGPT, Kimi K, Antigravity/Local OpenAI-compatible, + Built-in Deterministic Director fallback), Mobile PWA share-intake / deep-link / 6-digit pairing webhook bridge, mounted Stateless Streamable HTTP MCP endpoint (`/mcp`), and static hosting for `apps/studio`.
  - `packages/mcp` (`@seedance/mcp`): Official `@modelcontextprotocol/sdk` dual-transport MCP server (`stdio` CLI entrypoint + per-request stateless `StreamableHTTPServerTransport` factory) exposing all 18 canonical tools, MCP Resources, and MCP Prompts.
  - `plugins/` + `.agents/skills/` + `workflows/`: Spec-compliant platform plugin packs for **Antigravity**, **Claude**, **ChatGPT**, **Gemini**, and **Kimi K on phone**, plus 10 built-in Seedance `.sdworkflow.yaml` workflows and a sample custom plugged-in workflow.
  - `apps/studio` (`@seedance/studio`): Responsive React 19 + Vite + TypeScript + Vanilla CSS Google AI Studio-inspired PWA functioning seamlessly on desktop (`≥1024px` 3-pane workspace) and phone (`<768px`, `390×844` single-pane + sticky bottom nav + slide-over Chat/Inspector drawers + Web Audio multitrack mixer + WebMIDI MTC/MMC).

---

## Code Layout (Exclusive Write Ownership)
| Path | Owner Milestone | Purpose |
|------|-----------------|---------|
| `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `vitest.config.ts`, `.gitignore` | **M1** | Root monorepo config & scripts (`build`, `test`, `typecheck`, `dev`, `start`) |
| `packages/core/**` | **M1** | `@seedance/core` domain types, parsers, Seedance 2.0/2.5 compiler & linter, continuity, spotting sheet, workflow DAG engine, 18-tool registry |
| `packages/media/**` | **M2** | `@seedance/media` media provider adapters, local deterministic synth, NLE operations, FFmpeg renderer, OTIO/FCPXML/EDL/SRT, DAWproject/RPP/MIDI/Stems, OSC/Companion/Watch-Folder DAW bridge |
| `packages/server/**` | **M3** | `@seedance/server` Fastify API, SQLite store, HTTP Range media serving, OpenAPI 3.1 generator, Multi-LLM Chat Composer, Mobile Bridge, static UI serving |
| `packages/mcp/**` | **M3** | `@seedance/mcp` stdio + Streamable HTTP MCP server (`bin/seedance-studio-mcp.js`, tools, resources, prompts) |
| `plugins/**`, `.agents/skills/**`, `.agents/mcp_config.json`, `workflows/**`, `scripts/validate-plugins.mjs` | **M4** | 5 platform plugin packs (`antigravity`, `claude`, `chatgpt`, `gemini`, `kimi-mobile`), Antigravity workspace skill/MCP config, 10 built-in + sample custom workflows, manifest validator |
| `apps/studio/**` | **M5** | `@seedance/studio` React 19 + Vite + Vanilla CSS responsive desktop/phone PWA, Web Audio mixer, WebMIDI MTC, NLE UI, Chat Composer UI |
| `tests/e2e/**`, `TEST_INFRA.md`, `TEST_READY.md` | **E2E Track** | Opaque-box 4-tier E2E test infrastructure & suite (self-contained runner in `tests/e2e/`; never edits root `package.json` during M1) |
| `README.md` | **M4** (updated by **M6** if needed) | Full project, installation, platform plugin setup, DAW setup, and custom workflow documentation |

> **Workspace Hygiene Rule**: NEVER place source code, tests, or data files inside `.agents/teamwork/` (metadata only). Workspace Antigravity skill/config files under `.agents/skills/` and `.agents/mcp_config.json` are official Antigravity workspace discovery paths, distinct from `.agents/teamwork/`.

---

## Feature Inventory
Every feature discovered across all 3 Survey reports (`explorer_survey_1`, `spec_miner_survey_2`, `spec_miner_survey_3`) is assigned a milestone below (0 unassigned):

| # | Feature | Description | Milestone | Source |
|---|---------|-------------|-----------|--------|
| F1 | Seedance 2.0 & 2.5 Model Capability Registry | Declarative `ModelCapabilityProfile` profiles for all 5 official models (`dreamina-seedance-2-0-260128`, `2-0-fast`, `2-0-mini`, `2-5-260628`, `2-5-flash-261115`) + provider/gateway overrides (2.0: 4–15s, ≤15 refs, native 4K 10-bit; 2.5: 4–30s, ≤50 refs / 20 Flash, 1080p native, Draft Mode, Locked/Unlocked modes, fixed 24fps) | M1 | survey_2, survey_3 |
| F2 | Official Seedance `@` Multimodal Ref & Audio/Subtitle Markup Compiler | Compiles shot specs with explicit `@Image N`/`@Video N`/`@Audio N`/`@WhiteModel N` role bindings and official `()` Music, `<>` SFX, `{}` Dialogue (+ non-EN/ZH language tags), and `[]` Subtitles syntax | M1 | survey_2 |
| F3 | Dual-Format Timeline Prompt Formatter (`Shot 1..N` vs `[0-4s]` + End State) | Emits sequential `Shot N:` blocks for Seedance 2.0 (4–15s) and integer-second `[start-end]` beats + explicit `End state:` poses for Seedance 2.5 (4–30s) | M1 | survey_2 |
| F4 | Pre-Flight Seedance API & Prompt Linter | Validates Locked vs Unlocked rules (`ratio: "adaptive"`, `duration: -1` for edit), framing-vs-reference role mutual exclusion, accidental 2.5 edit/extend trigger verbs, first/last frame AR parity, media MB/px/duration caps, visual negative-prompt boomerang, BGM bleed in DAW mode, and real-face `asset://` policy with auto-fix suggestions | M1 | survey_2, survey_3 |
| F5 | Framing + Omni-Ref Auto-Workaround & `return_last_frame` Chaining | Auto-converts conflicting `first_frame` + `reference_image` to Omni-Reference (`@Image 1 as the first frame`) or 2-pass flow; propagates `return_last_frame` links across consecutive shots | M1 | survey_2 |
| F6 | Seedance 2.5 Two-Stage Draft Mode & Token Cost Estimator | Estimates token-formula billing `(input_vid_s + output_s) × W × H × fps / 1024`; supports 480p Draft → `draft_task_id` upgrade exclusively on 2.5 Standard (blocked on 2.0 / 2.5 Flash) | M1 | survey_2 |
| F7 | Seedance 2.5 Surgical Edit, Forward/Backward Extension & Transitions | Structured task builders for timestamped Video/Audio Editing (`duration: -1`, `ratio: adaptive`), Forward/Backward Extension, and Seamless In-Between Transitions (`mov` container preference) | M1 | survey_2 |
| F8 | Seedance 2.5 3D White-Model (`@白模`) & Green-Screen Physics Modes | Specialized R2V prompt & payload modes attaching 3D greybox/white-model or green-screen clips alongside material/scene `@Image` references | M1 | survey_2 |
| F9 | Real-Human Face Asset Library (`asset://`) Compliance Routing | Tracks stylized vs real-actor `asset://<id>` URIs in `VisualBible.characters` and warns before submitting raw photoreal human faces to ModelArk API | M1 | survey_2 |
| F10 | Multi-Format Screenplay Parser (`.fountain`, `.fdx`, `.md`, `.txt`) | Full Fountain 19-element spec (incl. forcing markers `.`, `!`, `@`, `>`, `^`, `~`, 2-space dialogue blank lines, boneyard, notes), Final Draft XML (`<Paragraph>`, `<DualDialogue>`, `<SceneProperties>`, `<ScriptNote>`, `<TagData>`, Conversion Fidelity Report), and Plain-Text/Markdown parser | M1 | survey_2 |
| F11 | Automated Element Extraction & Visual Bible Manager | Extracts Cast, Locations, Props, Wardrobe States, Sound/Music cues, Page-Eighths (`1/8 page ≈ 7.5s`); manages multi-angle turnaround sheets, verbatim descriptions, and voice profiles | M1 | survey_2 |
| F12 | Scene → Beat → Shot Breakdown & 180° Continuity Floorplan | Master-first coverage (`1A`, `1B`...), explicit 180° axis-of-action floorplan, screen-left/right positions, eyelines, 30° cut variety rule, lens specs, and dialogue timing budget (`~2.3 words/s`) | M1 | survey_2 |
| F13 | 24fps SMPTE Spotting Sheet & 5-Stem Audio Routing (`DX/BG/FOLEY/SFX/MX`) | Frame-accurate (`HH:MM:SS:FF` at 24fps) spotting sheets with reel-cue IDs (`1M1`), ±2-frame sync targets, and routing between Seedance native audio, external audio, and DAW mixing (auto-suppressing BGM via `(No music)` / `No BGM` or `generate_audio: false`) | M1 | survey_2 |
| F14 | Declarative Pluggable Workflow DAG Engine & Canonical 18-Tool Registry | JSON/YAML `seedance-studio/v1` DAG validator/executor (cycle detection, `builtin_tool`, `llm_step`, `media_generate`, `parallel_map`, `branch`, `human_gate`, `daw_export`/`nle_export`, sandboxed hooks, cost guards) + 18 canonical tool schemas + OpenAPI-subset schema cleaner | M1 | survey_2, survey_3 |
| F15 | Antigravity Native Media Provider Bridge | 3-mode bridge (`antigravity-mcp-proxy`, structured agent `handoff` for native `generate_image`/MCP video & audio tools + `POST /api/assets/ingest`, env CLI hook) exposing Antigravity's already-present image/video/audio generation | M2, M3 | survey_1, survey_3 |
| F16 | Seedance 2.0/2.5 BytePlus/Volcengine Ark Adapter | Native async adapter for `/api/v3/contents/generations/tasks` (T2V, I2V, First/Last Frame, Omni Reference 30/10/10, Video Edit, Video Extend, Draft Mode, native stereo audio) | M2 | survey_2, survey_3 |
| F17 | External Image, Video & Audio Generation Adapters | Pluggable async adapters for Fal.ai (`queue.fal.run`), Runway (`X-Runway-Version: 2024-11-06`), Kling (fresh HS256 JWT), Google GenAI (Veo/Imagen), OpenAI-compatible (`gpt-image-1`, TTS, `/v1/videos` relays), ElevenLabs (TTS/SFX), and Generic HTTP (Suno/ComfyUI/custom) | M2 | survey_1, survey_3 |
| F18 | Built-in Deterministic Zero-Key Local Media Engine | Generates real valid PNG + SVG storyboards, real playable 48kHz 16-bit PCM WAV audio stems, and real playable H.264/AAC MP4 clips via FFmpeg (with graceful fallback when FFmpeg absent) so everything works & tests 100% offline | M2 | survey_1, survey_3 |
| F19 | Non-Linear Multi-Track Video Editor (NLE) & FFmpeg Render Pipeline | Multi-track timeline (Video, Dialogue, SFX, Music, Subtitles/Overlays) supporting add, trim, split, reorder, slip, speed (`0.25x–4x`), transitions (`cut`, `crossfade`, `fade_to_black`, `wipe`), text/lower-third/subtitle overlays, undo/redo, real FFmpeg `-filter_complex` H.264/AAC MP4 render (`ffprobe`-verified, source-immutable) + `.otio` v0.18.1, `.fcpxml` v1.11, CMX 3600 `.edl`, `.srt` | M2 | survey_1, survey_3 |
| F20 | Pluggable DAW Interchange & Live Connector Engine | Spec-compliant `.dawproject` v1.0 ZIP (`project.xml` + `metadata.xml` + WAV stems), REAPER `.rpp`, MIDI `.mid` markers, time-aligned WAV Stem Bundle ZIP + Spotting Sheet CSV/JSON, live `DAWConnectorRegistry` (UDP OSC relay for REAPER/AbletonOSC/Custom, Companion HTTP/WS bridge + ReaScript helper, Watch-Folder Round-Trip Mixdown Importer) | M2, M3 | survey_1, survey_3 |
| F21 | SQLite Persistence, Fastify REST/SSE API & OpenAPI 3.1 Server | Persistent project/shot/asset/timeline/workflow/chat storage (`node:sqlite` / `better-sqlite3`), HTTP `Range` media streaming, async `202` jobs, `/api/openapi.json` & `.yaml` (≤30 ops, `x-openai-isConsequential`), asset ingest, workflow auto-discovery (`workflows/`), mobile share/pair/webhook bridge | M3 | survey_1, survey_3 |
| F22 | Dual-Transport MCP Server (`stdio` + Stateless Streamable HTTP `/mcp`) | `@modelcontextprotocol/sdk` server exposing all 18 canonical tools, Resources, and Prompts; fresh per-request `McpServer` + `StreamableHTTPServerTransport` + `Accept` header normalization preventing concurrent `Already connected` errors | M3 | survey_1, survey_3 |
| F23 | Multi-Provider LLM Director Chat Composer | Normalized tool-calling composer across Gemini (thought signatures, `systemInstruction`), Claude (`/v1/messages`), ChatGPT/OpenAI, Kimi K (`api.moonshot.ai/v1` & `.cn`), Antigravity/Local OpenAI-compatible, + Built-in Deterministic Director Engine fallback; JSON-Schema tool validation, propose-diff patches with undo, bounded 8-turn loop | M3 | survey_1, survey_2, survey_3 |
| F24 | 5-Platform Plugin Packs (Antigravity, Claude, ChatGPT, Gemini, Kimi K Mobile) | Validated native manifests & install packs: Antigravity (`.antigravity-plugin/plugin.json`, `.agents/skills/seedance-director/SKILL.md`, `.agents/mcp_config.json`, agents/rules/hooks), Claude (`.claude-plugin/plugin.json`, `.mcp.json`, `claude_desktop_config.json`, `anthropic-tools.json`), ChatGPT (OpenAPI 3.1 ≤30 ops, `gpt-instructions.md`, Remote MCP `mcp.json` without `clientSecret`, `openai-tools.json`), Gemini (`gemini-extension.json` with `settings[].envVar`, `GEMINI.md`, `commands/*.toml`, cleaned `gemini-tools.json`, Gem pack), Kimi K Mobile (`kimi-tools.json`, `kimi-mcp.json`, `kimi-plus-prompt.md`, PWA `share_target`, deep-link & 6-digit pairing guide) | M4 | survey_1, survey_3 |
| F25 | 10 Built-in Seedance Workflows/Skills + Sample Custom Workflow Plugin | Turnkey `.sdworkflow.yaml` packs (`screenplay-breakdown`, `visual-bible-architect`, `coverage-shot-planner`, `seedance-2-0-director`, `seedance-2-5-director`, `multimodal-ref-planner`, `continuity-pacing-auditor`, `edit-extend-doctor`, `sound-spotting-director`, `rough-cut-assembler`) + custom pluggable workflow example + plugin validator script | M4 | survey_2, survey_3 |
| F26 | Responsive Google AI Studio Visual Interface (Desktop + Mobile Phone PWA) | React 19 + Vite + Vanilla CSS cinema-studio PWA: Desktop 3-pane (Nav Rail + 7-View Stage + Right Chat/Inspector) ↔ Phone <768px (`390×844` sticky bottom nav, ≥44px touch targets, slide-over drawers, touch timeline, zero horizontal overflow, PWA `manifest.webmanifest` + Service Worker + `share_target` + `/?import=` deep link + Kimi Mobile pairing modal) | M5 | survey_1, survey_3 |
| F27 | In-Studio Web Audio Multitrack Mixer & WebMIDI MTC/MMC Bridge | Browser `AudioContext` 5-bus mixer (Dialogue, SFX, Ambience, Music, Master: fader, pan, M/S, 3-band EQ, compressor, real-time VU meters, `OfflineAudioContext` 48kHz WAV mixdown) + WebMIDI MTC/MMC transport sync with clean Safari/HTTP feature detection | M5 | survey_1, survey_3 |
| F28 | Full E2E Verification (Tiers 1–4) & Adversarial Coverage Hardening (Tier 5) | 100% pass on opaque-box 4-tier E2E suite (API, MCP stdio & concurrent HTTP, real FFmpeg MP4/WAV `ffprobe`, DAW exports, all 5 platform manifests, Playwright desktop `1440×900` + mobile `390×844` full workflows) + white-box Tier 5 adversarial challenger hardening | M6 (tests by E2E Track) | survey_1, survey_2, survey_3 |

---

## Milestones
| # | Name | Scope | Dependencies | Status | Sub-Orchestrator Conv ID |
|---|------|-------|--------------|--------|--------------------------|
| M1 | Foundation & Core Domain (`packages/core`) | Monorepo setup, `ffmpeg` 6.1.1 installed, `@seedance/core` (F1–F14, E1–E20, 54/54 tests, 252 exports, Gate 4 unanimous 5/5 PASS) | none | DONE | 336a7790c930daa2b37db3d7a06d8846 |
| M2 | Media Providers, NLE Video Editor & DAW Engine (`packages/media`) | Unified MediaProviderRegistry (Antigravity bridge, Seedance Ark, external adapters, local deterministic PNG/WAV/MP4 synth), NLE ops + FFmpeg renderer + OTIO/FCPXML/EDL/SRT, DAWproject/RPP/MIDI/Stems + OSC/Companion/Watch-Folder DAW connectors (F15–F20, 52/52 media tests, 106/106 total, 90 exports, Gate 3 unanimous 5/5 PASS) | M1 | DONE | 1e563d33ee40af74138cd42b5fb35d3e |
| M3 | Backend API, SQLite, Multi-LLM Chat & MCP Server (`packages/server`, `packages/mcp`) | Fastify REST/SSE/OpenAPI 3.1 server (28 ops), SQLite persistence (`node:sqlite`), HTTP Range 206/416, Multi-Provider LLM Chat Composer + deterministic fallback, Mobile bridge, Dual-transport MCP server (`stdio` + stateless Streamable HTTP `/mcp`) (F15, F20–F23, 33/33 M3 tests, 139/139 total, Gate 3 unanimous 5/5 PASS) | M1, M2 | DONE | 428729279b73f5b6b86b58ef488b6210 |
| M4 | Multi-Platform Plugins, Skills & Built-in Workflows (`plugins/`, `.agents/skills/`, `workflows/`) | All 5 platform plugin packs (Antigravity, Claude, ChatGPT, Gemini, Kimi K Mobile), 10 built-in + 1 custom `.sdworkflow.yaml` workflows, zero-dep `scripts/validate-plugins.mjs`, comprehensive `README.md` (F24, F25, 51 files, Gate 2 unanimous 5/5 PASS) | M1, M3 | DONE | a2664786ab272ec42bac6cb0de7da3c6 |
| M5 | Visual AI Studio Responsive PWA (`apps/studio`) | React 19 + Vite + Vanilla CSS Desktop + Phone AI Studio UI (all 7 views + Chat Composer + Inspector + Web Audio Multitrack Mixer + WebMIDI MTC + PWA `manifest.webmanifest`/SW) (F26, F27, 31/31 studio tests, 170/170 total, 48/48 Desktop + 59/59 Mobile/Tablet Playwright probes, Gate 2 unanimous 5/5 PASS) | M3 | DONE | be425de89f7bb0e76255ed1aeaedba4d |
| M6 | Final Milestone: E2E Tiers 1–4 Pass & Tier 5 Adversarial Hardening | Phase 1: Tiers 1–4 (`117/117` E2E, `214/214` unit, `9/9` plugins, Whole-Project Forensic Audit `CLEAN`) DONE 5/5 GREEN; Phase 2: Tier 5 White-Box Hardening (6 rounds converged `NO REMAINING GAPS` on both tracks, `256/256` unit across `28/28` files, `9/9` plugins, `117/117` full E2E PASS, `129/129` JS + `10/10` studio dist parity, `21/21` `tests/e2e/**` untampered SHA-256, Whole-Project Forensic Audit `CLEAN`) DONE 3/3 GREEN (F28) | M1–M5, `TEST_READY.md` | DONE | 9577b70a5e57c48a2d135ff662f8fbbc |
| E2E | E2E Testing Track (`tests/e2e/`, `TEST_INFRA.md`, `TEST_READY.md`) | Opaque-box requirement-driven E2E test infra + Tiers 1–4 covering F1–F27 (117 tests, Wave 4 unanimous 5/5 PASS) | none (parallel) | DONE | 751dde0e94c7d170ed2f644123f01446 |

---

## Interface Contracts

### 1. Canonical Server Entry Points & Environment
- **HTTP Server**: `packages/server` listens on `process.env.PORT ?? 4173` (`HOST ?? '127.0.0.1'`), exposing:
  - `GET /api/health` → `{ status: "ok", ffmpegAvailable: boolean, ffprobeAvailable: boolean, version: string, providersReady: string[] }`
  - `GET /api/openapi.json` & `GET /api/openapi.yaml` → OpenAPI 3.1.0 schema (≤30 ops, unique `operationId`, `x-openai-isConsequential`).
  - `POST|GET|DELETE /mcp` → Stateless Streamable HTTP MCP transport (per-request `McpServer`, `Accept` normalization).
  - `POST /api/projects`, `GET /api/projects`, `GET /api/projects/:id`, `PATCH /api/projects/:id`, `DELETE /api/projects/:id`
  - `POST /api/projects/:id/screenplay/parse` (`parse_screenplay`)
  - `POST /api/projects/:id/shots/generate` (`generate_shot_list`)
  - `POST /api/projects/:id/shots/:shotId/compile` (`compile_seedance_prompt`)
  - `POST /api/projects/:id/shots/:shotId/validate` (`validate_seedance_shot`)
  - `GET /api/workflows`, `POST /api/workflows`, `POST /api/projects/:id/workflows/:workflowId/run` (`list_workflows`, `register_workflow`, `run_workflow`)
  - `GET /api/media/providers`, `POST /api/projects/:id/media/generate` (`202` or completed `MediaJob`), `GET /api/media/jobs/:jobId`, `POST /api/assets/ingest`, `GET /api/assets/:assetId/content` (supports HTTP `Range`)
  - `GET /api/projects/:id/timeline`, `POST /api/projects/:id/timeline/edit`, `POST /api/projects/:id/timeline/render` (MP4 / OTIO / FCPXML / EDL / SRT)
  - `POST /api/projects/:id/daw/export` (`dawproject` | `stems-zip` | `rpp` | `midi` | `otio` | `fcpxml` | `edl`), `POST /api/projects/:id/daw/connectors`, `GET /api/projects/:id/daw/connectors`, `POST /api/projects/:id/daw/sync`, `POST /api/projects/:id/daw/mix`, `POST /api/projects/:id/daw/import-mixdown`
  - `POST /api/projects/:id/chat` (LLM Director Chat Composer with SSE or JSON mode; `compose_chat_action`)
  - `GET /api/plugins/:platform` (returns validated manifest bundle metadata for `antigravity | claude | chatgpt | gemini | kimi-mobile`)
  - `POST /share-intake`, `POST /api/mobile/bridge/pair`, `POST /api/mobile/bridge/webhook` (Kimi K Mobile bridge)
  - `GET /` & SPA fallback → serves built `apps/studio/dist` (including `/manifest.webmanifest` with `Content-Type: application/manifest+json` and `/sw.js`).
- **MCP Stdio Binary**: `node packages/mcp/dist/cli.js` (with `STUDIO_API_URL` env var or embedded core/server fallback), exposing the exact **18 Canonical Tools**:
  1. `parse_screenplay` (`consequential: false`)
  2. `generate_shot_list` (`consequential: false`)
  3. `compile_seedance_prompt` (`consequential: false`)
  4. `validate_seedance_shot` (`consequential: false`)
  5. `list_workflows` (`consequential: false`)
  6. `run_workflow` (`consequential: true`)
  7. `register_workflow` (`consequential: true`)
  8. `generate_media` (`consequential: true`)
  9. `get_media_job` (`consequential: false`)
  10. `list_media_providers` (`consequential: false`)
  11. `get_timeline` (`consequential: false`)
  12. `edit_timeline` (`consequential: true`)
  13. `render_timeline` (`consequential: true`)
  14. `export_daw_project` (`consequential: true`)
  15. `sync_daw_connector` (`consequential: true`)
  16. `update_mix_bus` (`consequential: true`)
  17. `get_project_state` (`consequential: false`)
  18. `compose_chat_action` (`consequential: true`)

### 2. `@seedance/core` ↔ `@seedance/media` ↔ `@seedance/server`
- All shared data structures (`ScreenplayProject`, `ScreenplayAST`, `VisualBible`, `Scene`, `Shot`, `ModelCapabilityProfile`, `LintResult`, `SpottingSheetCue`, `TimelineProject`, `TimelineTrack`, `TimelineClip`, `MediaGenerationRequest`, `MediaJob`, `DAWConnectorConfig`, `WorkflowDefinition`, `WorkflowExecutionTrace`, `CanonicalToolDefinition`, `ChatMessage`) are exported from `@seedance/core` with Zod runtime schemas.
- `packages/core` has ZERO runtime dependency on FFmpeg, Fastify, React, or filesystem I/O (pure TypeScript + Zod + YAML parser) so it can be imported cleanly anywhere (including browser/frontend validation).
- `packages/media` imports types/validators from `@seedance/core` and exports `MediaProviderRegistry`, `TimelineEngine`, `FFmpegRenderer`, `NLEExporter`, `DAWExporter`, `DAWConnectorRegistry`, and `LocalDeterministicMediaEngine`.
- `packages/server` imports `@seedance/core`, `@seedance/media`, and `@seedance/mcp` (`createStatelessMcpHandler`).

### 3. Build & Verification Commands
- Install & build: `pnpm install && pnpm -r build`
- Typecheck: `pnpm -r typecheck`
- Unit/Integration tests: `pnpm -r test`
- Plugin manifest validation: `node scripts/validate-plugins.mjs`
- E2E tests: Defined in `TEST_READY.md` (run from `tests/e2e/`)
- System media prerequisite (installed in M1): `ffmpeg` and `ffprobe` on `PATH` (`sudo apt-get update && sudo apt-get install -y ffmpeg`).

---

## Survey Artifacts Reference
- `/home/antigravity/.agents/teamwork/explorer_survey_1/handoff.md` — Environment, toolchains, Antigravity conventions, stack
- `/home/antigravity/.agents/teamwork/spec_miner_survey_2/handoff.md` — Seedance 2.0/2.5 specs, Fountain/FDX, continuity, workflows (F1–F16, E1–E20)
- `/home/antigravity/.agents/teamwork/spec_miner_survey_3/handoff.md` — 5 platform plugins, media adapters, DAW, NLE, AI Studio UI, Chat Composer (FI-01..FI-06)
