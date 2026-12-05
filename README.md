# Seedance Director Studio & Multi-Platform AI Plugin

An end-to-end, best-practice screenplay-to-shot-by-shot production studio and multi-platform plugin ecosystem for **Seedance 2.0** and **Seedance 2.5**, built for **Antigravity**, **Claude**, **Gemini**, **ChatGPT**, and **Kimi K on phone**.

Includes a responsive Google AI Studio-format visual interface (desktop 3-pane + mobile phone PWA), **Antigravity native media handoff** + pluggable external image/video/audio providers + zero-key local deterministic media synthesis, a **Non-Linear Video Editor (NLE)** with real FFmpeg rendering and `.otio`/`.fcpxml`/`.edl`/`.srt` exports, a **Pluggable DAW Sound Engine** (`.dawproject`, `.rpp`, `.mid`, 48kHz WAV stems, 24fps 5-stem spotting sheet, live OSC / WebMIDI MTC / Companion / Watch-Folder bridges, and built-in Web Audio mixer), a **Multi-Provider LLM Director Chat Composer**, **10 built-in Seedance workflows**, and a **declarative custom `.sdworkflow.yaml` workflow engine**.

---

## Architecture & Packages

```text
seedance-director-studio/
├── packages/
│   ├── core/          # @seedance/core — Screenplay parser (.fountain/.fdx/.md/.txt), Visual Bible,
│   │                  #   Seedance 2.0/2.5 capability profiles, prompt compiler, pre-flight linter,
│   │                  #   180° continuity floorplan, 24fps 5-stem spotting, workflow DAG engine,
│   │                  #   18 canonical tool schemas & platform exporters
│   ├── media/         # @seedance/media — MediaProviderRegistry (Antigravity native + Ark + external +
│   │                  #   zero-key local synth), NLE timeline ops, FFmpeg renderer, OTIO/FCPXML/EDL/SRT,
│   │                  #   DAWproject/RPP/MIDI/Stems, OSC/Companion/Watch-Folder DAW connectors
│   ├── server/        # @seedance/server — Fastify REST/SSE/OpenAPI 3.1 server (default :4173),
│   │                  #   SQLite persistence, HTTP Range streaming, Multi-LLM Chat Composer,
│   │                  #   Mobile PWA share/pair/webhook bridge, stateless /mcp endpoint
│   └── mcp/           # @seedance/mcp — Official MCP server (stdio packages/mcp/dist/cli.js +
│                      #   stateless Streamable HTTP /mcp) exposing 18 tools, 4 resources, 3 prompts
├── apps/
│   └── studio/        # @seedance/studio — Responsive React 19 + Vite AI Studio PWA (desktop + phone)
├── plugins/
│   ├── antigravity/   # Antigravity plugin manifest, MCP config, cleaned tools, agent, rules, hooks
│   ├── claude/        # Claude Code & Claude Desktop plugin, .mcp.json, anthropic-tools.json, skill
│   ├── chatgpt/       # OpenAPI 3.1.0 (28 ops <= 30), gpt-instructions.md, Remote MCP, openai-tools.json
│   ├── gemini/        # Gemini CLI extension (settings[].envVar), 5 TOML commands, cleaned tools, Gem/Skill
│   └── kimi-mobile/   # Kimi K tools (.ai/.cn), MCP config, Kimi+ prompt, Android/iOS PWA pairing guide
├── .agents/
│   ├── mcp_config.json                       # Workspace Antigravity MCP registration
│   └── skills/seedance-director/SKILL.md     # Workspace Antigravity skill + Seedance cheat sheet
├── workflows/
│   ├── *.sdworkflow.yaml                     # 10 auto-discovered built-in Seedance workflows
│   └── custom/music-video-director.sdworkflow.yaml  # Sample custom plugged-in workflow
└── scripts/
    └── validate-plugins.mjs                  # Zero-dependency Node 22 ESM plugin & workflow validator
```

---

## Quickstart

### Prerequisites
- **Node.js `>= 22.0.0`** & **`pnpm`**
- **`ffmpeg` & `ffprobe`** on `PATH` for real MP4 rendering and media verification (zero-key local synth gracefully falls back if FFmpeg is absent)

### Install, Build, Validate & Run
```bash
pnpm install
pnpm build
pnpm validate:plugins   # runs node scripts/validate-plugins.mjs
pnpm test               # runs Vitest unit & integration suites
pnpm typecheck          # strict TypeScript check across all packages
pnpm start              # starts Studio server on http://127.0.0.1:4173
```

For hot development:
```bash
pnpm dev
```

---

## Verified End-to-End `curl` Quickstart (Zero API Keys Required)

Every route below runs 100% locally using the built-in deterministic media synthesizer and deterministic Director fallback:

### 1. Health & Create Project
```bash
curl -s http://127.0.0.1:4173/api/health

PROJECT_ID=$(curl -s -X POST http://127.0.0.1:4173/api/projects \
  -H "Content-Type: application/json" \
  -d '{"title":"Neon Rain","targetModelProfile":"seedance-2.5"}' | node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.project.id);")
echo "Project: $PROJECT_ID"
```

### 2. Parse Screenplay → Generate Coverage Shots → Compile & Lint
```bash
curl -s -X POST "http://127.0.0.1:4173/api/projects/$PROJECT_ID/screenplay/parse" \
  -H "Content-Type: application/json" \
  -d '{"format":"fountain","content":"INT. SUBWAY PLATFORM - NIGHT\n\nRain drips through steel grates. MARA (30s, waxed trench coat) checks her watch.\n\nMARA\n(low)\nTwo minutes until the last train.\n"}'

SHOT_ID=$(curl -s -X POST "http://127.0.0.1:4173/api/projects/$PROJECT_ID/shots/generate" \
  -H "Content-Type: application/json" \
  -d '{"targetModel":"seedance-2.5","pacing":"balanced","audioMode":"native_dialogue_sfx_no_bgm"}' | node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.shots[0].shotId);")

curl -s -X POST "http://127.0.0.1:4173/api/projects/$PROJECT_ID/shots/$SHOT_ID/compile" \
  -H "Content-Type: application/json" \
  -d '{"modelProfileId":"seedance-2.5","audioMode":"native_dialogue_sfx_no_bgm","autoWorkaround":true}'

curl -s -X POST "http://127.0.0.1:4173/api/projects/$PROJECT_ID/shots/$SHOT_ID/validate" \
  -H "Content-Type: application/json" \
  -d '{"modelProfileId":"seedance-2.5"}'
```

### 3. Generate Media (Local Zero-Key & Antigravity Native Handoff)
```bash
# Instant local deterministic MP4/WAV/PNG generation (zero API keys)
curl -s -X POST "http://127.0.0.1:4173/api/projects/$PROJECT_ID/media/generate" \
  -H "Content-Type: application/json" \
  -d "{\"shotId\":\"$SHOT_ID\",\"kind\":\"video\",\"providerId\":\"local-deterministic\",\"prompt\":\"Neon subway platform at 24fps, Mara checks her watch\",\"durationSec\":5}"

# Antigravity Native Handoff (returns HTTP 202 awaiting_handoff with toolName & ingestEndpoint)
curl -s -X POST "http://127.0.0.1:4173/api/projects/$PROJECT_ID/media/generate" \
  -H "Content-Type: application/json" \
  -d "{\"shotId\":\"$SHOT_ID\",\"kind\":\"image\",\"providerId\":\"antigravity-native\",\"prompt\":\"Mara 4-angle turnaround sheet, waxed trench coat\",\"aspectRatio\":\"16:9\"}"
```

### 4. Non-Linear Video Editor (NLE) & FFmpeg Render
```bash
curl -s -X POST "http://127.0.0.1:4173/api/projects/$PROJECT_ID/timeline/edit" \
  -H "Content-Type: application/json" \
  -d '{"operation":"add_clip"}'

curl -s -X POST "http://127.0.0.1:4173/api/projects/$PROJECT_ID/timeline/render" \
  -H "Content-Type: application/json" \
  -d '{"format":"mp4","resolution":"720p","fps":24}'
# Also supports format: "otio" | "fcpxml" | "edl" | "srt"
```

### 5. Pluggable DAW Export, Live Connectors & Companion Scripts
```bash
# Export .dawproject v1.0 (or "stems-zip" | "rpp" | "midi" | "otio" | "fcpxml" | "edl")
curl -s -X POST "http://127.0.0.1:4173/api/projects/$PROJECT_ID/daw/export" \
  -H "Content-Type: application/json" \
  -d '{"format":"dawproject","includeSpottingSheet":true,"bpm":120}'

# Register a live DAW connector (transport: "osc" | "webmidi-mtc" | "http-ws-bridge" | "watch-folder")
curl -s -X POST "http://127.0.0.1:4173/api/projects/$PROJECT_ID/daw/connectors" \
  -H "Content-Type: application/json" \
  -d '{"name":"REAPER Studio OSC","dawPreset":"reaper","transport":"osc","host":"127.0.0.1","sendPort":8000,"listenPort":9000}'

# Download pre-wired REAPER Lua ReaScript or Watch-Folder helper
curl -s "http://127.0.0.1:4173/api/projects/$PROJECT_ID/daw/companion-scripts?script=reaper-lua"
```

### 6. Director Chat Composer (JSON or SSE)
```bash
curl -s -X POST "http://127.0.0.1:4173/api/projects/$PROJECT_ID/chat" \
  -H "Content-Type: application/json" \
  -d '{"message":"Audit continuity and suggest tighter 2.5 beats for Scene 1","provider":"deterministic-director"}'
```

### 7. Kimi K Mobile 6-Digit Pairing & Webhook Bridge
```bash
PAIR_JSON=$(curl -s -X POST http://127.0.0.1:4173/api/mobile/bridge/pair \
  -H "Content-Type: application/json" \
  -d "{\"action\":\"create\",\"projectId\":\"$PROJECT_ID\",\"deviceLabel\":\"Phone Kimi K\"}")
TOKEN=$(echo "$PAIR_JSON" | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).token)")

curl -s -X POST http://127.0.0.1:4173/api/mobile/bridge/webhook \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $TOKEN" \
  -d "{\"action\":\"append_note\",\"projectId\":\"$PROJECT_ID\",\"note\":\"Push slower on Mara's watch reveal\"}"
```

---

## Seedance 2.0 & 2.5 Best Practices Built Into the Engine

| Model ID | Alias | Duration | FPS | Resolutions | Max Refs (`Img/Vid/Aud`) | Draft Mode | Audio-Only / Edit / `@WhiteModel` |
|---|---|---|---|---|---|---|---|
| `dreamina-seedance-2-0-260128` | `seedance-2.0` | `4–15s` | `24` | `480p, 720p, 1080p`, **`4k` (10-bit)** | `15` (`9/3/3`) | No | No |
| `dreamina-seedance-2-0-fast-260128` | `seedance-2.0-fast` | `4–15s` | `24` | `480p, 720p` | `15` (`9/3/3`) | No | No |
| `dreamina-seedance-2-0-mini-260615` | `seedance-2.0-mini` | `4–15s` | `24` | `480p, 720p` | `15` (`9/3/3`) | No | No |
| `dreamina-seedance-2-5-260628` | `seedance-2.5` | `4–30s` | `24` | `480p, 720p, 1080p` | `50` (`30/10/10`) | **Yes** (`480p`→`1080p`) | **Yes** (`mp4, mov`) |
| `dreamina-seedance-2-5-flash-261115` | `seedance-2.5-flash` | `4–30s` | `24` | `480p, 720p` | `20` (`10/5/5`) | No | **Yes** (`mp4`) |

- **Dual Prompt Grammar**: `Shot 1:` / `Shot 2:` sequential markers for Seedance 2.0 vs. integer-second `[0-4s]` time-coded beats + `End state:` for Seedance 2.5.
- **Official `@` & Audio/Text Markup**: `@Image N`, `@Video N`, `@Audio N`, `@WhiteModel N` (`@白模`), plus `()` Music, `<>` SFX/Ambience, `{}` Dialogue (with language/accent tags for non-EN/ZH), and `[]` Subtitles.
- **Pre-Flight Safety Linter**: Prevents mixing `first_frame`/`last_frame` with `reference_image` (auto-converts to Omni-Reference `@Image 1 as the first frame`), enforces Locked Edit rules (`ratio: "adaptive"`, `duration: -1`), checks media MB/px/duration caps, warns against visual negative-prompt boomerangs, enforces `asset://<id>` for photoreal real-human faces on ModelArk, and suppresses BGM (`(No music)` / `No BGM`) whenever scoring in an external DAW.
- **Token Cost Estimation**: $\text{tokens} = \frac{(\text{input\_video\_sec} + \text{output\_sec}) \times W \times H \times 24}{1024}$ (`~0.66x` relative cost on 2.5 Flash).

---

## Multi-Platform Plugin Installation (All 5 Platforms)

Live plugin bundle metadata is also served dynamically at `GET /api/plugins/:platform` (`antigravity`, `claude`, `chatgpt`, `gemini`, `kimi-mobile`) alongside the stateless Streamable HTTP MCP server at `POST /mcp` (18 canonical tools, 4 MCP resources, 3 MCP prompts).

### 1. Antigravity (`plugins/antigravity/` + `.agents/`)
- **Automatic workspace discovery**: `.agents/skills/seedance-director/SKILL.md` and `.agents/mcp_config.json` (`node packages/mcp/dist/cli.js`) are pre-wired in this repository.
- **Global install**: Merge `plugins/antigravity/mcp_config.json` into `~/.gemini/config/mcp_config.json` (or legacy `~/.gemini/antigravity/mcp_config.json`) with the absolute path to `packages/mcp/dist/cli.js`, or enable the remote `/mcp` entry.
- **Antigravity Native Media Bridge (`providerId: "antigravity-native"`)**:
  1. `antigravity-tool-handoff` (default): `generate_media` returns `202 awaiting_handoff` with `{ toolName, arguments, ingestEndpoint, jobId }`; Antigravity invokes native `generate_image`/`generate_video`/`generate_audio` and completes the job via `POST /api/assets/ingest`.
  2. `antigravity-mcp-proxy`: Set `ANTIGRAVITY_MEDIA_MCP_URL` (+ optional `ANTIGRAVITY_MEDIA_MCP_TOKEN`).
  3. `antigravity-env-hook`: Set `ANTIGRAVITY_IMAGE_CMD`, `ANTIGRAVITY_VIDEO_CMD`, or `ANTIGRAVITY_AUDIO_CMD`.

### 2. Claude (`plugins/claude/`)
- **Claude Code**: Load `plugins/claude` (`.claude-plugin/plugin.json`, `.mcp.json`, `skills/seedance-director/SKILL.md`) or run:
  ```bash
  claude mcp add seedance-director-studio -- node packages/mcp/dist/cli.js
  # Or Streamable HTTP:
  claude mcp add --transport http seedance-director-studio http://127.0.0.1:4173/mcp
  ```
- **Claude Desktop**: Merge `plugins/claude/claude_desktop_config.json` into `claude_desktop_config.json` (`~/Library/Application Support/Claude/`, `%APPDATA%\Claude\`, or `~/.config/Claude/`) using the absolute path to `packages/mcp/dist/cli.js`.
- **Anthropic Messages API**: Import `plugins/claude/anthropic-tools.json` directly into `tools`.

### 3. ChatGPT (`plugins/chatgpt/`)
- **Custom GPT Actions**: Import `plugins/chatgpt/openapi.json` (or `openapi.yaml` / `openapi-3.1.json` / live `GET /api/openapi.json` — strictly **28 operations <= 30**, unique `operationId`s, explicit boolean `x-openai-isConsequential`, zero `clientSecret`) and paste `plugins/chatgpt/gpt-instructions.md` into GPT instructions.
- **Remote MCP / Apps SDK**: Point to `https://<your-public-studio>/mcp` using `plugins/chatgpt/mcp.json` (stateless Streamable HTTP, zero `clientSecret`).
- **OpenAI Chat Completions / Responses API**: Load `plugins/chatgpt/openai-tools.json`.

### 4. Gemini (`plugins/gemini/`)
- **Gemini CLI Extension**: Install `plugins/gemini/` (`gemini-extension.json` declaring `STUDIO_API_URL`, `GEMINI_API_KEY`, `ARK_API_KEY`, `SEEDANCE_API_KEY` in `settings[].envVar`, `GEMINI.md`, and 5 slash commands in `commands/*.toml`: `/screenplay`, `/shotlist`, `/compile`, `/sound-spot`, `/workflow`).
- **Gemini Gems & Skills**: Use `plugins/gemini/gem-instructions.md` or `plugins/gemini/skills/seedance-director/SKILL.md`.
- **Gemini API Function Calling**: Load `plugins/gemini/gemini-tools.json` (cleaned OpenAPI-subset `parameters`, zero forbidden keywords).

### 5. Kimi K on Phone (`plugins/kimi-mobile/`)
- **Phone PWA**: Open the Studio URL on Android Chrome or iOS Safari and tap **Add to Home Screen** (`/manifest.webmanifest` + `/sw.js`).
- **Android Share Sheet**: Share `.fountain`/`.txt` text or media from Kimi K directly to **Seedance Director Studio** (`POST /share-intake`).
- **iOS Safari**: Use `/?import=<base64url>` deep links, clipboard import, or the **6-digit pairing webhook** (`POST /api/mobile/bridge/pair` → `POST /api/mobile/bridge/webhook` with `Authorization: Bearer sdm_...`).
- **Kimi K API & CLI**: Load `plugins/kimi-mobile/kimi-tools.json` against `https://api.moonshot.ai/v1` (intl) or `https://api.moonshot.cn/v1` (China) with `kimi-k2` / `kimi-k2.5` / `kimi-k3`, or configure `plugins/kimi-mobile/kimi-mcp.json` + `kimi-plus-prompt.md`. See `plugins/kimi-mobile/mobile-setup.md` for step-by-step phone instructions.

---

## Media Providers, NLE & Pluggable DAW Ecosystem

### Media Providers (`GET /api/media/providers`)
- **Zero-Key Built-In**: `local-deterministic` (PNG/SVG storyboards, 48kHz PCM WAV stems, FFmpeg H.264/AAC MP4 clips) & `antigravity-native` (3-mode Antigravity bridge).
- **External Pluggable Adapters**: `seedance-ark` (BytePlus/Volcengine ModelArk), `fal-media`, `runway`, `kling`, `google-genai` (Veo/Imagen), `openai-compatible-media`, `elevenlabs`, and `generic-http` (Suno/ComfyUI/custom relays).

### Pluggable DAW Integration
- **Interchange Exports (`POST /api/projects/:id/daw/export`)**: `.dawproject` v1.0 ZIP (Bitwig, Studio One, Cubase, Fender Studio), REAPER `.rpp`, MIDI `.mid` markers, 48kHz WAV Stems ZIP + 24fps 5-stem (`DX/BG/FOLEY/SFX/MX`) spotting sheet CSV/JSON, plus `.otio`, `.fcpxml`, `.edl`.
- **Live Connectors (`POST /api/projects/:id/daw/connectors`)**:
  - `osc`: Live UDP OSC relay with built-in presets for **REAPER** (`8000`/`9000`), **Ableton Live / AbletonOSC** (`11000`/`11001`), and **Custom OSC** address maps.
  - `webmidi-mtc`: Browser WebMIDI MTC/MMC transport sync (with Safari/HTTP capability detection).
  - `http-ws-bridge`: Local DAW Companion HTTP/WebSocket bridge + downloadable REAPER Lua ReaScript (`GET /api/projects/:id/daw/companion-scripts?script=reaper-lua`).
  - `watch-folder`: Automated round-trip WAV mixdown importer (`POST /api/projects/:id/daw/import-mixdown`).
- **Supported `dawPreset` Values**: `reaper`, `ableton`, `logic`, `protools`, `flstudio`, `ardour`, `garageband`, `bitwig`, `cubase`, `studioone`, `custom`.

---

## Workflows: 10 Built-in + Plugging In Custom `.sdworkflow.yaml`

All 10 built-in workflows live in `workflows/<id>.sdworkflow.yaml` and are automatically discovered at server startup (`GET /api/workflows?builtInOnly=true`):

1. `screenplay-breakdown` — Multi-format screenplay parsing & element extraction
2. `visual-bible-architect` — Verbatim identity anchors, `asset://` compliance & 4-angle turnarounds
3. `coverage-shot-planner` — Master-first `1A/1B/1C` coverage & 180°/30° continuity floorplan
4. `seedance-2-0-director` — Seedance 2.0 (`4–15s`, `Shot 1..N`, optional native 10-bit 4K) compile → lint → render
5. `seedance-2-5-director` — Seedance 2.5 (`4–30s`, `[0-4s]` + `End state:`) with Two-Stage `480p` Draft → approval → `1080p` upgrade
6. `multimodal-ref-planner` — `@Image/@Video/@Audio` slot optimization, framing-vs-ref workaround & `asset://` checks
7. `continuity-pacing-auditor` — Full 180°/30°/dialogue-budget continuity audit & reversible patch synthesis
8. `edit-extend-doctor` — Seedance 2.5 Locked surgical Edit (`duration: -1`, `ratio: adaptive`), Extend & Seamless Transition router
9. `sound-spotting-director` — 24fps SMPTE 5-stem spotting sheet, BGM suppression & `.dawproject`/stem export
10. `rough-cut-assembler` — NLE auto-assembly, 24fps MP4 rough cut render, `.otio` + `.dawproject` export

### Plugging In Your Own Custom Workflow
See [`workflows/custom/music-video-director.sdworkflow.yaml`](workflows/custom/music-video-director.sdworkflow.yaml) for a complete custom `seedance-studio/v1` plugin demonstrating `builtin_tool`, `media_generate`, `llm_step`, `branch`, `parallel_map`, `human_gate`, `daw_export`, `nle_export`, `costGuard`, `bestPracticeRules`, and declarative `afterPromptCompile` hooks (`hooks:prompt_transform`).

Register a custom workflow in either of two ways:
1. **Runtime API / MCP (`register_workflow` / `POST /api/workflows`)**:
   ```bash
   curl -s -X POST http://127.0.0.1:4173/api/workflows \
     -H "Content-Type: text/yaml" \
     --data-binary @workflows/custom/music-video-director.sdworkflow.yaml

   curl -s -X POST "http://127.0.0.1:4173/api/projects/$PROJECT_ID/workflows/music-video-director/run" \
     -H "Content-Type: application/json" \
     -d '{"inputs":{"bpm":124,"targetModel":"seedance-2.5","provider":"local-deterministic"}}'
   ```
2. **Boot-Time Auto-Discovery**: Copy your `*.sdworkflow.yaml` directly into `<workspace>/workflows/` (top-level directory scanned by `WORKFLOWS_DIR`).

---

## Complete Environment Variable Reference

### Server & MCP
| Variable | Default | Purpose |
|---|---|---|
| `HOST` | `127.0.0.1` | Fastify HTTP bind host |
| `PORT` | `4173` | Fastify HTTP listen port |
| `STUDIO_PUBLIC_URL` | *(request origin)* | Public HTTPS/LAN URL for OpenAPI `servers`, plugin bundles & mobile deep links |
| `STUDIO_WORKSPACE_ROOT` | *(auto-detected repo root)* | Root directory containing `workflows/`, `plugins/`, `.agents/` |
| `STUDIO_DATA_DIR` (`DATA_DIR`, `STORAGE_DIR`) | `<root>/.seedance-data` | SQLite DB & managed project asset storage |
| `SQLITE_PATH` (`DB_PATH`) | `<dataDir>/studio.sqlite` | SQLite database path (or `:memory:`) |
| `WORKFLOWS_DIR` | `<root>/workflows` | Top-level `.sdworkflow.yaml` auto-discovery folder |
| `STUDIO_DIST_DIR` | `<root>/apps/studio/dist` | Static React PWA bundle served by Fastify |
| `STUDIO_API_URL` | *(unset → embedded mode)* | Target Studio URL for `packages/mcp/dist/cli.js` stdio proxy |
| `SEEDANCE_MCP_DEBUG` | *(unset)* | Set to `1` for stderr debug logs in MCP stdio CLI |

### Media Generation Providers
| Provider | Variables |
|---|---|
| `antigravity-native` | `ANTIGRAVITY_MEDIA_MCP_URL`, `ANTIGRAVITY_MEDIA_MCP_TOKEN`, `ANTIGRAVITY_IMAGE_CMD`, `ANTIGRAVITY_VIDEO_CMD`, `ANTIGRAVITY_AUDIO_CMD` |
| `seedance-ark` | `ARK_API_KEY`, `ARK_REGION` (`intl` \| `cn`, default `intl`), `ARK_BASE_URL` |
| `fal-media` | `FAL_KEY` |
| `runway` | `RUNWAYML_API_SECRET` |
| `kling` | `KLING_ACCESS_KEY`, `KLING_SECRET_KEY` |
| `google-genai` | `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) |
| `openai-compatible-media` | `OPENAI_API_KEY` (`OPENAI_MEDIA_API_KEY`), `OPENAI_MEDIA_BASE_URL` (`OPENAI_BASE_URL`) |
| `elevenlabs` | `ELEVENLABS_API_KEY` |
| `generic-http` | `GENERIC_MEDIA_SUBMIT_URL`, `GENERIC_MEDIA_POLL_URL` |

### Director Chat Composer LLM Providers
| Provider (`provider` field) | Default Model | Variables |
|---|---|---|
| `deterministic-director` | built-in | *(none — works offline with zero keys)* |
| `gemini` | `gemini-2.5-flash` (`GEMINI_MODEL`) | `GEMINI_API_KEY` or `GOOGLE_API_KEY` |
| `claude` (`anthropic`) | `claude-sonnet-4-20250514` (`ANTHROPIC_MODEL`) | `ANTHROPIC_API_KEY` |
| `chatgpt` (`openai`) | `gpt-4.1` (`OPENAI_MODEL`) | `OPENAI_API_KEY` |
| `kimi` (`moonshot`) | `kimi-k2.5` (`KIMI_MODEL`) | `KIMI_API_KEY` or `MOONSHOT_API_KEY`, `KIMI_BASE_URL` (`https://api.moonshot.ai/v1` / `https://api.moonshot.cn/v1`) |
| `antigravity-local` / `openai-compatible` | `ANTIGRAVITY_LLM_MODEL` / `OPENAI_COMPAT_MODEL` | `ANTIGRAVITY_LLM_BASE_URL` / `OPENAI_COMPAT_BASE_URL`, `ANTIGRAVITY_LLM_API_KEY` / `OPENAI_COMPAT_API_KEY` |

*(You can also supply a per-request key via header `X-LLM-API-Key` or JSON body `apiKey`.)*
