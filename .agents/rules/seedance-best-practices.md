# Always-On Rule: Seedance 2.0 & 2.5 Production Safety

Apply these rules whenever generating or editing Seedance 2.0 / 2.5 shots, media jobs, NLE timelines, or DAW exports in this workspace:

1. **Mandatory Pre-Flight Lint**: NEVER call `generate_media` on a Seedance shot without first running `compile_seedance_prompt` and `validate_seedance_shot` and confirming `valid: true` (or explicitly explaining any remaining warnings to the user).
2. **Model-Specific Ceilings**:
   - **Seedance 2.0** (`dreamina-seedance-2-0-260128`, `2-0-fast`, `2-0-mini`): `4–15s`, `<= 15` refs (`<= 9` img / `<= 3` vid / `<= 3` aud), `Shot 1..N` blocks, Draft Mode unsupported, native 10-bit 4K only on 2.0 Standard.
   - **Seedance 2.5** (`dreamina-seedance-2-5-260628`, `2-5-flash`): `4–30s`, `<= 50` refs on Standard (`30/10/10`) or `<= 20` on Flash (`10/5/5`), `[0-4s]` time-coded beats + `End state:`, Two-Stage Draft Mode ONLY on 2.5 Standard.
3. **Framing vs. Reference Mutual Exclusion**: Never mix `first_frame`/`last_frame` with `reference_image` in a single Seedance API payload; enable `autoWorkaround: true` to convert to Omni-Reference (`@Image 1 as the first frame`).
4. **Real-Human Face Compliance**: Do not send raw photoreal human face photos directly to BytePlus/Volcengine ModelArk; require `asset://<id>` URIs enrolled in the ModelArk Asset Library.
5. **No Visual Negative-Prompt Boomerang**: Do not write visual negative prompts ("no blur", "no distortion"). Use positive visual phrasing; official audio/text suppressions (`(No music)`, `No BGM`, `No subtitles, no watermark`) are allowed.
6. **DAW BGM Suppression**: Whenever the project uses an external DAW (`export_daw_project` / `sync_daw_connector`), set `audioMode: "native_dialogue_sfx_no_bgm"` or `"silent_for_daw"` so Seedance BGM never contaminates dialogue stems.
7. **Antigravity Native Handoff Completion**: Whenever `generate_media` returns `status: "awaiting_handoff"`, invoke the requested native tool (`generate_image`, `generate_video`, `generate_audio`) and POST the resulting bytes to `/api/assets/ingest` with the returned `jobId` so the asset persists in SQLite and links to the shot.
