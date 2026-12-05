# E2E Test Infrastructure Specification (`TEST_INFRA.md`)

**Project**: Seedance Director Studio & Multi-Platform Plugin  
**Author**: `sub_orch_e2e` (E2E Testing Track Orchestrator)  
**Specification Source**: `/home/antigravity/PROJECT.md` & `/home/antigravity/.agents/teamwork/ORIGINAL_REQUEST.md`  
**Exclusive Write Scope**: `/home/antigravity/TEST_INFRA.md`, `/home/antigravity/TEST_READY.md`, `/home/antigravity/tests/e2e/**`

---

## 1. Test Philosophy

1. **Requirement-Driven & Strictly Opaque-Box**:
   - Every E2E test is derived solely from user requirements (`ORIGINAL_REQUEST.md`), authoritative domain/platform specs (`PROJECT.md` and surveys), and public interface contracts (`PROJECT.md § Interface Contracts`).
   - Tests interact **exclusively** through public user-facing entry points:
     - **HTTP REST / SSE / OpenAPI 3.1 API** (`http://127.0.0.1:<ephemeral_port>/api/...`, `/share-intake`, `/manifest.webmanifest`, `/sw.js`, `/`)
     - **Dual-Transport MCP Server** (`stdio` binary `node packages/mcp/dist/cli.js` AND concurrent Stateless Streamable HTTP `POST /mcp`)
     - **Real Binary Media & Interchange Artifacts** (PNG magic bytes + IHDR, 48kHz PCM WAV RIFF headers, real H.264/AAC MP4 verified via `ffprobe`, `.dawproject` v1.0 ZIP verified via `unzip -t` + XML + embedded WAVs, WAV stems ZIP + CSV/JSON spotting sheet, REAPER `.rpp`, MIDI `.mid` `MThd`/`MTrk`, `.otio` v0.18.1, `.fcpxml` v1.11, CMX 3600 `.edl`, `.srt`, and live UDP OSC 1.0 loopback packets)
     - **On-Disk Platform Plugin Packs & Validator** (`plugins/{antigravity,claude,chatgpt,gemini,kimi-mobile}`, `.agents/skills/seedance-director/SKILL.md`, `.agents/mcp_config.json`, `workflows/*.sdworkflow.yaml`, `node scripts/validate-plugins.mjs`)
     - **Responsive Visual AI Studio PWA via Real Headless Chromium (Playwright)** at both **Desktop (`1440×900`)** and **Mobile Phone (`390×844`, `hasTouch: true`, `isMobile: true`)**
   - **FORBIDDEN**: Importing internal `packages/*/src/**` or `apps/studio/src/**` modules directly, or coupling assertions to internal CSS class hashes / private DB table layouts.
2. **Progressive 4-Tier Methodology**:
   - **Tier 1 (Feature Coverage)**: Isolated happy-path verification (≥5 tests per major requirement area across Areas A–H; **45 tests**) using the simplest appropriate public channel.
   - **Tier 2 (Boundary & Corner Cases)**: Edge, negative, concurrency, and spec-trap verification (≥5 tests per major requirement area; **52 tests**) covering 100% of domain edge cases `E1`–`E20` and platform/media/NLE/DAW edge cases.
   - **Tier 3 (Cross-Feature Pairwise Combinations)**: Multi-subsystem interaction workflows (**12 tests**, `T3-01`..`T3-12`) testing state handoffs across REST, MCP, SQLite restarts, FFmpeg, DAW round-trip, Antigravity native bridge, Kimi mobile bridge, and multi-platform schema parity.
   - **Tier 4 (Real-World Application Scenarios)**: Complete, realistic end-to-end filmmaking workloads (**8 scenarios**, `T4-01`..`T4-08`), including full Desktop `1440×900` and Mobile `390×844` Playwright walkthroughs.
3. **Zero-Key Offline Determinism + Real Binary Verification**:
   - All E2E tests execute with **zero paid third-party API keys** using `local-deterministic` media generation and `deterministic` Director Chat Composer fallback, while still exercising **real** FFmpeg/ffprobe, real SQLite persistence, real MCP stdio & concurrent HTTP, real UDP OSC sockets, real ZIP/XML/MIDI/PNG/WAV parsing, and real Chromium rendering.
   - Zero silent skips or vacuous assertions: every test enforces concrete observable postconditions and fails loudly on missing capabilities (e.g., missing `ffprobe`, broken ZIP, console errors, horizontal overflow).
4. **Zero-Interference Self-Contained Architecture**:
   - `tests/e2e/` uses pure **Node.js `v22.23.5` ESM (`.mjs`)** with zero npm dependencies (`node:http`, `node:net`, `node:dgram`, `node:zlib`, `node:child_process`, native `fetch`/`FormData`/`Blob`) plus a thin persistent NDJSON Python worker (`lib/playwright_driver.py`) leveraging pre-installed Python `playwright 1.65.2` + `PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright` (`chromium-1255`).
   - Zero edits to root `package.json`, `pnpm-workspace.yaml`, `packages/**`, `apps/**`, `plugins/**`, `workflows/**`, or `.agents/skills/**`.
   - Every test run spawns the server on an ephemeral `127.0.0.1` port with an isolated `mktemp -d` SQLite/asset directory and cleans up all child processes, sockets, and temp directories on exit or signal.

---

## 2. Feature Inventory Mapped to `PROJECT.md § Feature Inventory` (F1–F27)

Every feature `F1`–`F27` in `PROJECT.md` is mapped to a Major Requirement Area (`A`–`H`) and traced across Tiers 1–4 (`F28` is the execution of this suite plus Tier 5 in M6):

| Area | Requirement Area | Features (`PROJECT.md`) | Tier 1 (Happy Path) | Tier 2 (Boundary/Edge) | Tier 3 (Pairwise) | Tier 4 (Scenarios) |
|---|---|---|---|---|---|---|
| **A** | Screenplay Parsing, Visual Bible & 180° Continuity | `F10`, `F11`, `F12` | `T1-A1`..`T1-A5` (5) | `T2-A1`..`T2-A8` (8) | `T3-01`, `T3-08`, `T3-09` | `T4-01`, `T4-03`, `T4-04` |
| **B** | Seedance 2.0/2.5 Profiles, Compiler, Linter, Pro Modes & Spotting | `F1`–`F9`, `F13` | `T1-B1`..`T1-B7` (7) | `T2-B1`..`T2-B12` (12) | `T3-01`, `T3-02`, `T3-06`, `T3-07`, `T3-11` | `T4-01`, `T4-02`, `T4-03` |
| **C** | Media Generation Providers & Deterministic Local Engine | `F15`, `F16`, `F17`, `F18` | `T1-C1`..`T1-C6` (6) | `T2-C1`..`T2-C6` (6) | `T3-01`, `T3-03`, `T3-08` | `T4-01`, `T4-02`, `T4-06`, `T4-07` |
| **D** | Non-Linear Video Editor (NLE), FFmpeg Render & Interchange | `F19` | `T1-D1`..`T1-D5` (5) | `T2-D1`..`T2-D6` (6) | `T3-01`, `T3-03`, `T3-06`, `T3-09` | `T4-01`, `T4-02`, `T4-07` |
| **E** | Pluggable DAW Interchange, Live Connectors & Web Audio/WebMIDI | `F20`, `F27` | `T1-E1`..`T1-E6` (6) | `T2-E1`..`T2-E5` (5) | `T3-02`, `T3-08`, `T3-12` | `T4-01`, `T4-04`, `T4-07`, `T4-08` |
| **F** | Backend API, SQLite Persistence, LLM Chat Composer & Dual MCP | `F21`, `F22`, `F23` | `T1-F1`..`T1-F6` (6) | `T2-F1`..`T2-F5` (5) | `T3-03`, `T3-04`, `T3-09`, `T3-10`, `T3-12` | `T4-05`, `T4-06`, `T4-07`, `T4-08` |
| **G** | Pluggable Workflow DAG Engine & Built-In Workflows | `F14`, `F25` | `T1-G1`..`T1-G5` (5) | `T2-G1`..`T2-G5` (5) | `T3-04`, `T3-10` | `T4-05`, `T4-07` |
| **H** | 5-Platform Plugin Packs & Responsive Visual AI Studio UI | `F24`, `F26` | `T1-H1`..`T1-H5` (5) | `T2-H1`..`T2-H5` (5) | `T3-05`, `T3-10` | `T4-06`, `T4-07`, `T4-08` |
| **ALL** | **Total (`F1`–`F27` = 100% Covered)** | **27 Features** | **45 Tests** | **52 Tests** | **12 Tests** | **8 Scenarios** |

**Grand Total**: **117 opaque-box E2E tests** across Tiers 1–4.

---

## 3. Test Architecture (`/home/antigravity/tests/e2e/`)

### 3.1 Directory Layout

```text
tests/e2e/
├── run.mjs                                   # CLI entrypoint (--tier=1|2|3|4|all, --list, --self-test, --base-url, --skip-server-spawn, --filter, --verbose, --json, --report)
├── self-test.mjs                             # Harness self-test suite (CLI flags, all validators pos+neg, MCP framing, UDP OSC, live Playwright Desktop+Mobile against ephemeral mock server)
├── lib/
│   ├── server-lifecycle.mjs                  # Ephemeral TCP port allocator, isolated mktemp -d SQLite/data dir, dynamic packages/server entrypoint resolver, /api/health poller, zero-orphan SIGTERM/SIGKILL teardown
│   ├── http-client.mjs                       # Typed fetch wrapper (JSON, multipart FormData, HTTP Range 206, binary Buffer, SSE stream parser, async MediaJob poller)
│   ├── extractors.mjs                        # Contract-resilient envelope extractors (strict on PROJECT.md routes/domain invariants; tolerant of benign wrapper keys)
│   ├── mcp-client.mjs                        # Stdio JSON-RPC 2.0 client (packages/mcp/dist/cli.js) + Stateless Streamable HTTP POST /mcp client (supports concurrent batches with & without Accept header)
│   ├── validators.mjs                        # Zero-dep strict validators: PNG, WAV, MP4 (ffprobe), XML (Python ElementTree), DAWproject ZIP, OTIO, FCPXML, CMX 3600 EDL, REAPER RPP, MIDI, SRT, UDP OSC 1.0 loopback, OpenAPI 3.1, SKILL.md YAML frontmatter, Gemini/Claude/ChatGPT/Antigravity/Kimi manifests, PWA manifest
│   ├── browser-driver.mjs                    # Node async controller for persistent Python Playwright worker
│   ├── playwright_driver.py                  # Persistent NDJSON-over-stdio Python Playwright 1.65.2 Chromium worker (Desktop 1440×900 + Mobile 390×844 hasTouch=True, overflow/touch-target/console/pageerror audits)
│   ├── fixtures.mjs                          # Loader for tests/e2e/fixtures/* + pure-Node deterministic PNG (zlib/CRC32) & 48kHz 16-bit stereo PCM WAV generators
│   └── test-helpers.mjs                      # Shared DRY opaque-box helpers (project/shot setup, local media gen, temp dirs, manifest tool set assertions)
├── fixtures/
│   ├── sci-fi-short.fountain                 # Multi-scene Fountain screenplay (Signal at Lagrange 4)
│   ├── fountain-edge-cases.fountain          # All 19 Fountain elements + E12–E16 + Japanese dialogue + dual dialogue
│   ├── production-sample.fdx                 # Valid Final Draft XML (<TitlePage>, <DualDialogue>, <SceneProperties Length="4/8">, <ScriptNote>, <TagData>, omitted scene)
│   ├── commercial-4k.md                      # 4K 10-bit Markdown commercial script (Aurelia Chronograph)
│   ├── custom-workflow-valid.sdworkflow.yaml # Valid custom pluggable DAG workflow (com.e2e.music-video-lipsync)
│   └── custom-workflow-cyclic.sdworkflow.yaml# Intentionally cyclic 3-node workflow for E19 rejection testing
└── tiers/
    ├── tier1-feature-coverage.mjs            # Tier 1: 45 isolated happy-path tests (T1-A1..T1-H5)
    ├── tier2-boundary-cases.mjs              # Tier 2: 52 boundary, edge & negative tests (T2-A1..T2-H5)
    ├── tier3-pairwise-combinations.mjs       # Tier 3: 12 cross-feature pairwise integration tests (T3-01..T3-12)
    └── tier4-real-world-scenarios.mjs        # Tier 4: 8 end-to-end production scenarios (T4-01..T4-08)
```

### 3.2 CLI Interface (`node tests/e2e/run.mjs`)
- `--tier=1|2|3|4|all` (also accepts comma lists like `--tier=1,2`; default `all`)
- `--list` — enumerates all matching tests by Tier, ID, Feature Tags, and Name without starting the server; exits `0`
- `--self-test` — executes `self-test.mjs` against a self-contained ephemeral mock server & synthetic fixtures in `mktemp -d` (requires zero Implementation Track code)
- `--base-url=<url>` — runs against an already-running Studio server (implies `--skip-server-spawn`)
- `--skip-server-spawn` — uses `--base-url` or `http://127.0.0.1:4173` without spawning a child server
- `--filter=<substring>` — runs only tests whose ID or title matches `<substring>`
- `--verbose` — prints detailed diagnostics and child server stderr
- `--json` / `--report=<path>` — emits structured JSON result summary
- **Exit codes**: `0` = all executed tests passed (`executed > 0`), `1` = any test failed / server failed to boot, `2` = invalid CLI arguments.

### 3.3 Server Isolation & Teardown Protocol
- Allocates a free `127.0.0.1` TCP port via ephemeral `net.createServer().listen(0)`.
- Creates `fs.mkdtemp(path.join(os.tmpdir(), 'seedance-e2e-'))` and passes `PORT`, `HOST=127.0.0.1`, `DATA_DIR`, `STUDIO_DATA_DIR`, `SQLITE_PATH`, `DB_PATH`, `STORAGE_DIR`, `NODE_ENV=test` to the spawned `packages/server` entrypoint (`package.json` `bin` → `dist/cli.js` → `dist/server.js` → `dist/index.js` → `package.json` `main`).
- Polls `GET /api/health` every 200ms (20s timeout) until `{ status: "ok" }`.
- Registers `exit`, `SIGINT`, `SIGTERM` handlers ensuring server process, MCP stdio subprocesses, UDP OSC sockets, Playwright worker, and temp directories are always terminated and deleted.

### 3.4 Contract Resilience vs. Strict Invariants
- **Strict (never relaxed)**: Exact routes from `PROJECT.md § Interface Contracts`, exact 18 canonical MCP tool names & consequential flags, exact Seedance 2.0/2.5 capability bounds & linter rules, real binary validation (`ffprobe`, `unzip -t`, XML parse, PNG/WAV/MIDI headers, UDP OSC), ChatGPT ≤30 ops & zero `clientSecret`, Gemini `settings[].envVar` & cleaned schemas, Desktop/Mobile zero console/page errors, zero horizontal overflow, ≥44px mobile touch targets.
- **Resilient (`lib/extractors.mjs`)**: Accepts both unwrapped (`{ id, ... }`) and resource-wrapped (`{ project: { id, ... } }` / `{ data: ... }`) JSON envelopes, both direct binary downloads and `{ assetId, url }` descriptors on export endpoints, semantic regex matching for lint messages, and accessible ARIA/text/label Playwright selectors over internal CSS classes.

---

## 4. Real-World Application Scenarios (Tier 4 — 8 Workloads)

| ID | Scenario Name | Features Covered | Key End-to-End Verification |
|---|---|---|---|
| **T4-01** | Sci-Fi Short Film in Seedance 2.5 (30s Multi-Beat + DAW Mix) | `F1`–`F3`, `F10`–`F13`, `F18`–`F21`, `F27` | Fountain parse → Visual Bible → 30s 4-beat Seedance 2.5 `[0-5s]`..`[25-30s]` + `End state:` → Local PNG/WAV/MP4 → NLE split/crossfade/title → `ffprobe` H.264/AAC MP4 → `.dawproject` + WAV stems ZIP (`unzip -t` + XML + WAV) → Round-Trip Mixdown WAV import |
| **T4-02** | 4K 10-bit Luxury Commercial in Seedance 2.0 | `F1`–`F5`, `F10`, `F18`, `F19` | Markdown script → Seedance 2.0 Standard `4k` 10-bit (`≤15s`, `≤15` refs, `Shot 1..N`) + E6 contrast vs 2.5 → `return_last_frame` chaining → Local clips + lower-third → `ffprobe` MP4 + `.fcpxml` v1.11 + CMX 3600 `.edl` + `.srt` |
| **T4-03** | Fountain Dialogue Scene with 180° Continuity, Dual Dialogue & Non-English Speech | `F2`, `F4`, `F10`–`F13` | Full 19-element Fountain + E12–E16 (`...`, `!`, `@McCLANE`, 2-space dialogue, `^` dual dialogue, `~Lyrics`, `/* Boneyard */`) → 180° axis floorplan → Japanese `says in Japanese {...}` (E10) → injected axis flip & 48-word overflow (E18) caught → 24fps SMPTE 5-stem spotting sheet |
| **T4-04** | Final Draft `.fdx` Production Import + REAPER OSC & `.rpp` DAW Pipeline | `F10`, `F11`, `F13`, `F20` | `.fdx` XML (`<TitlePage>`, `<DualDialogue>`, `<SceneProperties Length="4/8">`, `<ScriptNote>`, `<TagData>`, omitted scene) → Conversion Fidelity Report → `.rpp` + `.mid` + `.dawproject` → real UDP OSC loopback verification (REAPER `/play`, `/time`, `/track/1/volume` + AbletonOSC `/live/song/start_playing`) → Round-Trip Mixdown import |
| **T4-05** | Custom Plugged-In Workflow DAG & 10 Built-In Seedance Workflows | `F14`, `F18`, `F20`, `F22`, `F25` | Verify all 10 built-in workflows exist & execute → reject cyclic `.sdworkflow.yaml` (`400`, E19) → dynamically register `com.e2e.music-video-lipsync` (`builtin_tool`, `branch`, `parallel_map`, `media_generate`, `daw_export`) → execute DAG & verify trace + artifacts + MCP `list_workflows` |
| **T4-06** | Multi-Platform Plugin Pack & Protocol Verification (All 5 Platforms) | `F14`, `F15`, `F21`, `F22`, `F24` | `node scripts/validate-plugins.mjs` exit 0 + disk & live protocol validation across Antigravity (skill, `mcp_config.json`, native handoff+ingest), Claude (`plugin.json`, `.mcp.json`, MCP stdio + 5× concurrent `/mcp` HTTP), ChatGPT (OpenAPI 3.1 ≤30 ops, no `clientSecret`), Gemini (`settings[].envVar`, cleaned schemas), Kimi K Mobile (`manifest.webmanifest` `share_target`, `/share-intake`, pairing/webhook) |
| **T4-07** | Full Desktop `1440×900` Visual AI Studio Playwright Walkthrough | `F23`, `F26`, `F27` | Headless Chromium `1440×900`: 3-pane layout, zero console/page errors, zero horizontal overflow, traverse all 7 views (`Screenplay`, `Shot List`, `Media Lab`, `Video Editor`, `Audio / DAW Mixer`, `Workflows`, `Platform Plugins`), interactive parse → shot compile → Chat Composer tool loop → media gen → mixer & WebMIDI status → custom workflow → export |
| **T4-08** | Full Phone `390×844` Mobile Studio & Kimi K Companion Playwright Walkthrough | `F23`, `F24`, `F26`, `F27` | Headless Chromium `390×844` (`hasTouch: true`, `isMobile: true`): `/?import=<base64url>` deep link, sticky bottom nav with all primary buttons `>= 44×44px`, zero horizontal overflow across all 5 mobile tabs & open Chat/Inspector slide-over drawers, mobile timeline & mixer controls, `/manifest.webmanifest` `share_target`, 6-digit Kimi pairing code generation |

---

## 5. Coverage Thresholds & Verification Gates

1. **Test Suite Completeness (E2E Track Gate)**:
   - **Feature Coverage**: 27/27 features (`F1`–`F27`) mapped across Tier 1–4 (`100%`).
   - **Tier Minimums**:
     - Tier 1: ≥5 happy-path tests per major requirement area (Actual: **45 tests** across 8 areas).
     - Tier 2: ≥5 boundary/negative tests per major requirement area (Actual: **52 tests** across 8 areas, covering 100% of `E1`–`E20` and Survey 3 Edges `1`–`17`).
     - Tier 3: ≥10 pairwise integration tests (Actual: **12 tests**).
     - Tier 4: ≥8 real-world application scenarios (Actual: **8 scenarios**).
   - **Pre-Implementation Verification (before publishing `TEST_READY.md`)**:
     - `node --check` passes on every `.mjs` file under `tests/e2e/` and `python3 -m py_compile` passes on `lib/playwright_driver.py`.
     - `node tests/e2e/run.mjs --list` discovers all **117 tests** across Tiers 1–4 cleanly with exit code `0`.
     - `node tests/e2e/run.mjs --self-test` passes **100%** (proving CLI flags, positive + negative assertions on every validator, UDP OSC loopback, MCP stdio & concurrent HTTP framing, and real Desktop `1440×900` + Mobile `390×844` Playwright Chromium launch against an ephemeral mock server in `mktemp -d`, with complete cleanup).
     - Independent verification by 2 Reviewers (`APPROVE`), 2 Challengers (`APPROVE`/`PASS`), and 1 Forensic Auditor (`CLEAN`).
2. **Product Acceptance Threshold (Final Milestone M6 Gate)**:
   - **100% pass rate** (`117/117` passed, `0` failed, `0` skipped) sequentially through Tier 1 → Tier 2 → Tier 3 → Tier 4 against the built product.
