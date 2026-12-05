# Seedance 2.0 & 2.5 Best-Practices Cheat Sheet

Authoritative reference aligned with `@seedance/core` (`OFFICIAL_SEEDANCE_PROFILES`, prompt compiler, pre-flight linter, continuity auditor, and 24fps 5-stem spotting engine).

---

## 1. Official 5-Model Capability Matrix

| Model ID | Alias | Duration | FPS | Resolutions (Bit Depth) | Max Refs (`Total: Img/Vid/Aud`) | Draft Mode | Audio-Only Ref | Edit/Extend & `@WhiteModel` | Output Formats |
|---|---|---|---|---|---|---|---|---|---|
| `dreamina-seedance-2-0-260128` | `seedance-2.0` | `4–15s` (`-1` auto) | `24` (fixed) | `480p, 720p, 1080p` (8-bit), **`4k` (10-bit native)** | `15` (`9 / 3 / 3`) | No | No | No | `mp4` |
| `dreamina-seedance-2-0-fast-260128` | `seedance-2.0-fast` | `4–15s` (`-1` auto) | `24` (fixed) | `480p, 720p` (8-bit) | `15` (`9 / 3 / 3`) | No | No | No | `mp4` |
| `dreamina-seedance-2-0-mini-260615` | `seedance-2.0-mini` | `4–15s` (`-1` auto) | `24` (fixed) | `480p, 720p` (8-bit) | `15` (`9 / 3 / 3`) | No | No | No | `mp4` |
| `dreamina-seedance-2-5-260628` | `seedance-2.5` | `4–30s` (`-1` auto, rec `<=15s`) | `24` (fixed) | `480p, 720p, 1080p` (8-bit) | `50` (`30 / 10 / 10`) | **Yes** (`480p` → `draft_task_id`) | **Yes** | **Yes** | `mp4, mov` (`mov` preferred for edit/extend) |
| `dreamina-seedance-2-5-flash-261115` | `seedance-2.5-flash` | `4–30s` (`-1` auto, rec `<=15s`) | `24` (fixed) | `480p, 720p` (8-bit) | `20` (`10 / 5 / 5`) | No | **Yes** | **Yes** | `mp4` |

- **Aspect Ratios**: `21:9`, `16:9`, `4:3`, `1:1`, `3:4`, `9:16`, `adaptive` (plus `9:21` on Seedance 2.5).
- **Prompt Length**: Hard cap `10,000` chars; recommended UI soft cap `<= 4,000` chars.
- **No `seed` or `negative_prompt` API fields**: Seedance models do not accept a numeric seed or dedicated negative-prompt parameter.

---

## 2. Media Reference Limits (ModelArk Pre-Flight Rules)

| Media Kind | Allowed Formats | Size Cap | Spatial / FPS / Aspect Bounds | Duration Bounds |
|---|---|---|---|---|
| **Image** | `jpeg, jpg, png, webp, bmp, tiff, gif, heic, heif` | `< 30 MB` (`31,457,280` bytes exclusive) | `300–6000 px` per side; AR `0.4–2.5` | N/A |
| **Video** | `mp4, mov` | `<= 200 MB` (`209,715,200` bytes inclusive) | `300–6000 px` per side; `407,696–8,295,044` total px; AR `0.4–2.5`; `24–60 fps` | `2–15s` (2.0) / `2–30s` (2.5); Edit clips `4–30s` |
| **Audio** | `wav, mp3` | `<= 15 MB` (`15,728,640` bytes inclusive) | N/A | `2–15s` (2.0) / `2–30s` (2.5) |
| **JSON Request** | UTF-8 JSON | `<= 64 MB` (`67,108,864` bytes) | — | — |

---

## 3. Prompt Syntax & Locked vs. Unlocked Modes

### Dual Timeline Formatting
- **Seedance 2.0 (`shot_markers`)**: Sequential `Shot 1: ... Shot 2: ...` blocks (total `4–15s`).
- **Seedance 2.5 (`timecoded_beats`)**: Integer-second beats `[0-4s] ... [4-9s] ...` + explicit `End state:` final pose/camera anchor for clean shot-to-shot chaining.

### Official Markup Tokens
- **References**: `@Image 1`, `@Video 1`, `@Audio 1`, `@WhiteModel 1` (`@白模 1` in `zh` mode). Every uploaded reference MUST be cited with an explicit role.
- **Audio & Text**:
  - `()` **Music** — `(Tense analog synth pulse)` or `(No music)`
  - `<>` **SFX / Ambience** — `<Rain hitting steel shutters, distant siren>`
  - `{}` **Dialogue** — `{MARA: Stay behind the pillar.}` or `{[Korean, Seoul accent] MARA: 기둥 뒤에 숨어.}`
  - `[]` **Subtitles / Titles** — `[ACT I — THE HARBOR]`

### Locked vs. Unlocked Rules & Workarounds
1. **Framing vs. Omni-Ref Mutual Exclusion**: Never mix `first_frame`/`last_frame` with `reference_image` in a single request. Auto-workaround converts to Omni-Reference (`@Image 1 as the first frame...`) or runs a 2-pass flow.
2. **First/Last Frame Aspect Ratio Parity**: First and last frame images should match the target aspect ratio to prevent warping.
3. **Seedance 2.5 Locked Edit/Extend**:
   - Surgical Video/Audio Edit (`edit_video`): MUST lock `ratio: "adaptive"` and `duration: -1`; prefer `.mov` source container to minimize generational loss.
   - Avoid trigger words (`edit`, `replace`, `extend`, `continue from`) in standard Unlocked R2V prompts so the model doesn't misroute into edit mode.
4. **Real-Human Face Policy**: Photorealistic real human faces submitted to BytePlus/Volcengine ModelArk MUST be enrolled in the Asset Library (`asset://<id>`).
5. **Two-Stage Draft Mode (2.5 Standard Only)**: Generate at `480p` (`draft: true`), review motion/timing, then upgrade approved takes via `draft_task_id` to `1080p`. Never set `draft: true` on 2.0 or 2.5 Flash.

---

## 4. Token Billing Formula

$$\text{billable\_tokens} = \frac{(\text{input\_video\_sec} + \text{output\_sec}) \times W \times H \times \text{fps}}{1024}$$

- Always computed at fixed `fps = 24`.
- Seedance 2.5 Flash carries a `~0.66x` relative cost factor compared to 2.5 Standard.
- Two-stage Draft Mode (`480p` preview → selective `1080p` upgrade) reduces wasted render tokens dramatically on multi-beat scenes.

---

## 5. Continuity, Coverage & 24fps 5-Stem Spotting Rules

- **Master-First Coverage**: Establish room geography in Master (`1A`), then cut into Singles/OTS/Insert (`1B`, `1C`, `1D`).
- **180° Axis of Action**: Lock camera positions to one side of the character interaction line; maintain consistent screen-left / screen-right eyelines unless executing an intentional camera move across the line.
- **30° Cut Variety Rule**: Change camera angle by `>= 30°` or shot scale by at least one step (e.g., Medium → Close-Up) between consecutive cuts to avoid jump cuts.
- **Dialogue Pacing Budget**: Estimate `~2.3 words/sec` (`~140 wpm`). Split lines that exceed shot duration.
- **Single-Move Clarity**: Avoid stacking simultaneous camera moves (e.g. dolly-in + 360° orbit + whip-pan) inside a single 4s beat.
- **24fps SMPTE 5-Stem Spotting Sheet (`HH:MM:SS:FF`)**:
  - `DX` — Dialogue / ADR / Production speech
  - `BG` — Room tone / Backgrounds / Ambience
  - `FOLEY` — Footsteps / Cloth / Prop contact
  - `SFX` — Hard effects / Impacts / Mechanical cues
  - `MX` — Music score / Cue IDs (`1M1`, `1M2`, ...)
  - Sync tolerance target: `±2 frames` (`±83.3ms` at 24fps).
  - **DAW Mode Rule**: When scoring externally in a DAW, ALWAYS use `native_dialogue_sfx_no_bgm` (injects `(No music)` / `No BGM`) or `silent_for_daw` (`generate_audio: false`) so Seedance BGM never bleeds into the dialogue stem.
