# Kimi K on Phone — Mobile Setup & Pairing Guide

Use **Seedance Director Studio** seamlessly alongside **Kimi K** on Android and iOS phones, or wire Kimi K (`kimi-k2`, `kimi-k2.5`, `kimi-k3`) directly into the Studio's server-side Director Chat Composer.

---

## 1. Install Seedance Director Studio as a Phone PWA

1. Start the Studio server reachable from your phone (LAN IP or HTTPS tunnel, setting `STUDIO_PUBLIC_URL=https://your-studio-host`):
   ```bash
   HOST=0.0.0.0 PORT=4173 STUDIO_PUBLIC_URL=https://your-studio-host pnpm start
   ```
2. Open the URL on your phone:
   - **Android (Chrome / Edge)**: Tap the browser menu → **Install app** / **Add to Home screen**. The app registers `/manifest.webmanifest` (`display: "standalone"`) and `/sw.js`.
   - **iOS (Safari)**: Tap **Share** → **Add to Home Screen** for full-screen PWA mode (`390×844` responsive bottom navigation and touch drawers).

---

## 2. Sending Screenplays & Shots from Kimi K App to Studio

### Option A — Android Native Share Sheet (`share_target`)
Because `/manifest.webmanifest` declares a Web Share Target (`POST /share-intake`, `multipart/form-data`, accepting `title`, `text`, `url`, and `files` for `.fountain`, `.fdx`, `.txt`, `.md`, `image/*`, `video/*`, `audio/*`):
1. Draft a scene or shot list in **Kimi K** on Android (using `kimi-plus-prompt.md`).
2. Tap **Share** → select **Seedance Director Studio**.
3. The Studio automatically ingests the script or media into your project (`POST /share-intake`) and redirects to `/?project=<id>&shared=<intakeId>&imported=1`.

### Option B — iOS Safari Deep Links & Clipboard Import
iOS Safari does not implement Web `share_target`. Use either:
- **1-Tap Deep Link**: Open `https://your-studio-host/?import=<base64url-encoded-payload>` from Kimi K or an iOS Shortcut.
- **Clipboard Import**: Copy the screenplay/JSON in Kimi K and tap **Import from Clipboard** inside the Studio PWA.

### Option C — 6-Digit Mobile Pairing & Webhook Bridge (Android + iOS + Shortcuts)
1. **Create a 6-digit pairing code** in the Studio UI (or via API):
   ```bash
   curl -s -X POST http://127.0.0.1:4173/api/mobile/bridge/pair \
     -H "Content-Type: application/json" \
     -d '{"action":"create","projectId":"<projectId>","deviceLabel":"My Phone Kimi K","ttlSeconds":900}'
   ```
   Returns `{ pairingId, code, token: "sdm_...", expiresAt, deepLinkUrl, webhookUrl }`.
2. **Verify / Exchange the 6-digit code** from your phone / iOS Shortcut / Tasker flow:
   ```bash
   curl -s -X POST https://your-studio-host/api/mobile/bridge/pair \
     -H "Content-Type: application/json" \
     -d '{"action":"exchange","code":"123456"}'
   ```
   *(Protected by IP rate limiting: max 10 failed attempts / 60s.)*
3. **Invoke any of the 8 supported webhook actions** via `POST /api/mobile/bridge/webhook` with `Authorization: Bearer sdm_...` (or `X-Pairing-Code: <6-digit>`):
   - `create_project` — Create a new Seedance project from phone
   - `import_screenplay` — Attach raw screenplay text to a project
   - `parse_screenplay` — Parse `.fountain`/`.fdx`/`.md`/`.txt` into scenes & Visual Bible
   - `append_note` — Append a director's voice/text note on the go
   - `generate_shots` — Generate Master-first Seedance 2.0 / 2.5 coverage
   - `run_workflow` — Trigger any of the 10 built-in or custom `.sdworkflow.yaml` workflows
   - `get_state` — Fetch compact project state summary
   - `chat` — Run the Director Chat Composer (including Kimi K tool calling)
4. **Revoke a pairing code** at any time via `POST /api/mobile/bridge/pair` with `{"action":"revoke","code":"123456"}`.

---

## 3. Server-Side Kimi K Tool Calling (Moonshot `.ai` & `.cn`)

Configure the Studio server to call Moonshot's Kimi K models directly in the Director Chat Composer (`POST /api/projects/:id/chat` with `provider: "kimi"`):

| Region | Base URL | Env Vars |
|---|---|---|
| **International** (`region: "intl"`, default) | `https://api.moonshot.ai/v1` | `KIMI_API_KEY` (or `MOONSHOT_API_KEY`), `KIMI_MODEL=kimi-k2.5` |
| **Mainland China** (`region: "cn"`) | `https://api.moonshot.cn/v1` | `KIMI_API_KEY` (or `MOONSHOT_API_KEY`), `KIMI_BASE_URL=https://api.moonshot.cn/v1` |

When invoking Moonshot's OpenAI-compatible `/chat/completions` API directly from external scripts or mobile agents, pass `plugins/kimi-mobile/kimi-tools.json` as the `tools` array (all 18 canonical Studio tools) or connect Kimi Code / CLI to `plugins/kimi-mobile/kimi-mcp.json`.
