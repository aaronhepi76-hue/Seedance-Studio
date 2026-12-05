# E2E Test Suite Ready (`TEST_READY.md`)

**Status**: **READY** (Verified by Unanimous 5/5 Wave 4 Gate: 2 Reviewers `APPROVE`, 2 Challengers `APPROVE`, Forensic Auditor `CLEAN`)  
**Specification**: [`/home/antigravity/TEST_INFRA.md`](/home/antigravity/TEST_INFRA.md) & [`/home/antigravity/PROJECT.md`](/home/antigravity/PROJECT.md)  
**Test Suite Root**: `/home/antigravity/tests/e2e/` (100% self-contained zero-install Node 22 ESM + pre-installed Python `playwright 1.65.2`)

---

## 1. Test Runner Commands

Run from `/home/antigravity` after the Implementation Track builds the product (`pnpm install && pnpm -r build` and `ffmpeg`/`ffprobe` installed):

### Sequential Per-Tier Execution (Recommended for Final Milestone M6 Phase 1)
```bash
# Tier 1 — Feature Coverage (45 isolated happy-path tests across Areas A–H)
node tests/e2e/run.mjs --tier=1

# Tier 2 — Boundary & Corner Cases (52 boundary/edge/negative tests covering E1–E20 & Survey 3 Edges 1–17)
node tests/e2e/run.mjs --tier=2

# Tier 3 — Cross-Feature Pairwise Combinations (12 multi-subsystem integration tests)
node tests/e2e/run.mjs --tier=3

# Tier 4 — Real-World Application Scenarios (8 complete production & Desktop/Mobile Playwright walkthroughs)
node tests/e2e/run.mjs --tier=4
```

### Full Suite & Utility Commands
```bash
# Run ALL 4 tiers sequentially (117 opaque-box E2E tests; spawns isolated ephemeral-port server & temp SQLite DB)
node tests/e2e/run.mjs --tier=all

# List all discovered tests without starting the server
node tests/e2e/run.mjs --list

# Run the self-contained harness self-test (validates CLI, all binary/XML/ZIP/OSC/MCP/HTTP validators, and Playwright Desktop+Mobile)
node tests/e2e/run.mjs --self-test --verbose

# Run against an already-running Studio server (skips spawning packages/server)
node tests/e2e/run.mjs --tier=all --base-url=http://127.0.0.1:4173

# Run targeted test(s) with verbose logs or JSON report output
node tests/e2e/run.mjs --tier=4 --filter=T4-07 --verbose
node tests/e2e/run.mjs --tier=all --json --report=/tmp/e2e-report.json
```

**Environment Notes**:
- **Zero npm installs required inside `tests/e2e/`** (pure Node.js `v22.23.5` ESM + pre-installed Python `playwright 1.65.2` using `PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright`).
- **Zero paid API keys required** (exercises `local-deterministic` media synth, `deterministic` Chat Composer fallback, real `ffmpeg`/`ffprobe`, real SQLite persistence, real MCP stdio & concurrent HTTP `/mcp`, real UDP OSC loopback, and real headless Chromium Desktop `1440×900` + Mobile `390×844`).
- **Exit Codes**: `0` = 100% of executed tests passed (`executed > 0`), `1` = one or more tests failed or server failed to start, `2` = invalid CLI arguments.

---

## 2. Coverage Summary

| Tier | Suite File | Description | Exact Test Count | Pass Threshold (M6) |
|---|---|---|---:|---:|
| **Tier 1** | `tests/e2e/tiers/tier1-feature-coverage.mjs` | Feature Coverage (≥5 happy-path tests per major requirement area A–H) | **45** | 100% (`45/45`) |
| **Tier 2** | `tests/e2e/tiers/tier2-boundary-cases.mjs` | Boundary & Corner Cases (≥5 edge/negative tests per area A–H; 100% of `E1`–`E20`) | **52** | 100% (`52/52`) |
| **Tier 3** | `tests/e2e/tiers/tier3-pairwise-combinations.mjs` | Cross-Feature Pairwise Integration (`T3-01`..`T3-12`) | **12** | 100% (`12/12`) |
| **Tier 4** | `tests/e2e/tiers/tier4-real-world-scenarios.mjs` | Real-World Filmmaking & Desktop/Mobile Playwright Scenarios (`T4-01`..`T4-08`) | **8** | 100% (`8/8`) |
| **Total** | `tests/e2e/run.mjs` | **Complete Opaque-Box E2E Suite (`F1`–`F27` = 100% Covered)** | **117** | **100% (`117/117`)** |

**Harness Self-Test (`--self-test`)**: **11/11 PASS** (zero-dependency verification of CLI flags, all 6 disk fixtures including E15 two-space blank line, positive & negative assertions for PNG/WAV/MP4/XML/DAWproject/Stems-ZIP/OTIO/FCPXML/EDL/RPP/MIDI/SRT/OpenAPI/5-platform manifests, real UDP OSC 1.0 loopback, MCP stdio + 10× concurrent HTTP with wire-level `Accept` omission proof, chunked CRLF SSE parsing, and real headless Chromium Desktop `1440×900` & Mobile `390×844` layout/overflow/touch-target/chat-helper regressions).

---

## 3. Feature Checklist Mapping `PROJECT.md` `F1`–`F27` Across Tiers 1–4

| # | Feature (`PROJECT.md § Feature Inventory`) | Tier 1 | Tier 2 | Tier 3 | Tier 4 |
|---|---|---|---|---|---|
| **F1** | Seedance 2.0 & 2.5 Model Capability Registry | `T1-B1`, `T1-B2` | `T2-B1`, `T2-B2` | `T3-06`, `T3-07` | `T4-01`, `T4-02` |
| **F2** | Official Seedance `@` Multimodal Ref & Audio/Subtitle Markup Compiler | `T1-B1`, `T1-B2` | `T2-B12` | `T3-01`, `T3-05` | `T4-01`, `T4-02`, `T4-03` |
| **F3** | Dual-Format Timeline Prompt Formatter (`Shot 1..N` vs `[0-4s]` + End State) | `T1-B1`, `T1-B2` | `T2-B1` | `T3-01`, `T3-05` | `T4-01`, `T4-02` |
| **F4** | Pre-Flight Seedance API & Prompt Linter | `T1-B3` | `T2-B1`..`T2-B12` | `T3-06`, `T3-07`, `T3-11` | `T4-02`, `T4-03` |
| **F5** | Framing + Omni-Ref Auto-Workaround & `return_last_frame` Chaining | `T1-B3` | `T2-B3` | `T3-06` | `T4-02` |
| **F6** | Seedance 2.5 Two-Stage Draft Mode & Token Cost Estimator | `T1-B4` | `T2-B6`, `T2-B9` | `T3-07` | — |
| **F7** | Seedance 2.5 Surgical Edit, Forward/Backward Extension & Transitions | `T1-B5` | `T2-B5` | `T3-07` | — |
| **F8** | Seedance 2.5 3D White-Model (`@白模`) & Green-Screen Physics Modes | `T1-B6` | — | `T3-11` | — |
| **F9** | Real-Human Face Asset Library (`asset://`) Compliance Routing | `T1-B6` | `T2-B8` | `T3-11` | — |
| **F10** | Multi-Format Screenplay Parser (`.fountain`, `.fdx`, `.md`, `.txt`) | `T1-A1`, `T1-A2`, `T1-A3` | `T2-A1`..`T2-A6` | `T3-01`, `T3-08` | `T4-01`, `T4-02`, `T4-03`, `T4-04` |
| **F11** | Automated Element Extraction & Visual Bible Manager | `T1-A4` | `T2-A3`, `T2-A5` | `T3-01`, `T3-08` | `T4-01`, `T4-03`, `T4-04` |
| **F12** | Scene → Beat → Shot Breakdown & 180° Continuity Floorplan | `T1-A5` | `T2-A7`, `T2-A8` | — | `T4-01`, `T4-03` |
| **F13** | 24fps SMPTE Spotting Sheet & 5-Stem Audio Routing (`DX/BG/FOLEY/SFX/MX`) | `T1-B7` | `T2-B11` | `T3-02`, `T3-08` | `T4-01`, `T4-03`, `T4-04` |
| **F14** | Declarative Pluggable Workflow DAG Engine & Canonical 18-Tool Registry | `T1-G1`..`T1-G5` | `T2-G1`..`T2-G5` | `T3-04`, `T3-10` | `T4-05`, `T4-06` |
| **F15** | Antigravity Native Media Provider Bridge | `T1-C1`, `T1-C5` | `T2-C6` | `T3-03` | `T4-06` |
| **F16** | Seedance 2.0/2.5 BytePlus/Volcengine Ark Adapter | `T1-C1`, `T1-C6` | `T2-C1`, `T2-C3` | — | — |
| **F17** | External Image, Video & Audio Generation Adapters | `T1-C1`, `T1-C6` | `T2-C1`, `T2-C2`, `T2-C4` | — | — |
| **F18** | Built-in Deterministic Zero-Key Local Media Engine | `T1-C1`..`T1-C4` | — | `T3-01` | `T4-01`, `T4-02`, `T4-05` |
| **F19** | Non-Linear Multi-Track Video Editor (NLE), FFmpeg Render & Interchange | `T1-D1`..`T1-D5` | `T2-D1`..`T2-D6` | `T3-01`, `T3-03`, `T3-06` | `T4-01`, `T4-02` |
| **F20** | Pluggable DAW Interchange & Live Connector Engine | `T1-E1`..`T1-E5` | `T2-E1`..`T2-E4` | `T3-02`, `T3-08`, `T3-12` | `T4-01`, `T4-04`, `T4-05` |
| **F21** | SQLite Persistence, Fastify REST/SSE API & OpenAPI 3.1 Server | `T1-C4`, `T1-C5`, `T1-F1`, `T1-F2`, `T1-F6` | `T2-C5`, `T2-F3`, `T2-F5` | `T3-01`, `T3-03`, `T3-09`, `T3-10` | `T4-01`, `T4-06` |
| **F22** | Dual-Transport MCP Server (`stdio` + Stateless Streamable HTTP `/mcp`) | `T1-F4`, `T1-F5`, `T1-G5` | `T2-F1`, `T2-F2` | `T3-04`, `T3-09`, `T3-10`, `T3-12` | `T4-05`, `T4-06` |
| **F23** | Multi-Provider LLM Director Chat Composer | `T1-F3`, `T1-H3` | `T2-F4` | `T3-04` | `T4-07`, `T4-08` |
| **F24** | 5-Platform Plugin Packs (Antigravity, Claude, ChatGPT, Gemini, Kimi K Mobile) | `T1-F6`, `T1-H1`, `T1-H5` | `T2-F5`, `T2-H1`..`T2-H3` | `T3-05`, `T3-10` | `T4-06`, `T4-08` |
| **F25** | 10 Built-in Seedance Workflows/Skills + Sample Custom Workflow Plugin | `T1-G1`..`T1-G4` | `T2-G1`..`T2-G5` | `T3-04` | `T4-05` |
| **F26** | Responsive Google AI Studio Visual Interface (Desktop + Mobile Phone PWA) | `T1-H2`..`T1-H5` | `T2-H4`, `T2-H5` | `T3-05` | `T4-07`, `T4-08` |
| **F27** | In-Studio Web Audio Multitrack Mixer & WebMIDI MTC/MMC Bridge | `T1-E5`, `T1-E6` | `T2-E4`, `T2-E5` | `T3-12` | `T4-01`, `T4-07`, `T4-08` |

---

## 4. Independent Verification Gate Sign-Off

- **Audit Sub-Scope**: `/home/antigravity/TEST_INFRA.md`, `/home/antigravity/tests/e2e/**` (21 files; 100% opaque-box; zero edits outside exclusive write ownership; zero `__pycache__`, `node_modules`, or stray temp dirs).
- **Final Wave 4 Verdicts**:
  - Forensic Integrity Auditor (`e2e_auditor_4`): **`CLEAN`**
  - Primary Reviewer (`e2e_reviewer_7`): **`APPROVE`**
  - Secondary Reviewer (`e2e_reviewer_8`): **`APPROVE`**
  - Adversarial Challenger 1 (`e2e_challenger_7`): **`APPROVE`**
  - Adversarial Challenger 2 (`e2e_challenger_8`): **`APPROVE`**
- **Empirical Adversarial Hardening**: Verified 0/117 false positives across 7 broken facade server modes (`200 {}`, `200 { ok: true, id: "fake" }`, `200 { ok: true, id: "fake", status: "completed" }`, `400 {}`, `201 + 400 {}`, `201 + 400 { error }`, and static `<main>` HTML), plus verified 0 false negatives on compliant responsive mobile layouts with CSS-hidden desktop `<nav>` + in-page `[role="tablist"]` + sticky bottom `<nav>`.
