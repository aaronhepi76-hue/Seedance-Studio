export interface CompanionScriptOptions {
  projectId?: string;
  studioApiUrl?: string;
  watchFolderPath?: string;
}

function shQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function luaQuote(value: string): string {
  return (
    '"' +
    value
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\r/g, '\\r')
      .replace(/\n/g, '\\n') +
    '"'
  );
}

function sanitizeSingleLineComment(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

/**
 * Generates a ready-to-run REAPER Lua ReaScript that imports Seedance Studio's time-aligned
 * WAV stem bundle onto named tracks at 0.0s and optionally renders master_mixdown.wav.
 */
export function generateReaperLuaScript(options?: CompanionScriptOptions): string {
  const watchDir = (options?.watchFolderPath ?? './seedance-daw-sync').replace(/\\/g, '/');
  const projectId = sanitizeSingleLineComment(options?.projectId ?? 'default');

  return `-- Seedance Director Studio — REAPER ReaScript Companion (Lua)
-- Project ID: ${projectId}
-- Usage: Actions -> Show Action List -> ReaScript: Load -> Run

local WATCH_DIR = ${luaQuote(watchDir)}
local OUT_DIR = WATCH_DIR .. "/out"
local IN_DIR = WATCH_DIR .. "/in"

local STEMS = {
  { file = "01_Dialogue.wav", name = "Dialogue (DX)" },
  { file = "02_SFX.wav", name = "SFX" },
  { file = "03_Ambience.wav", name = "Ambience (BG)" },
  { file = "04_Music.wav", name = "Music (MX)" },
}

local function file_exists(path)
  local f = io.open(path, "rb")
  if f then
    f:close()
    return true
  end
  return false
end

local function import_stems()
  reaper.Undo_BeginBlock()
  reaper.SetEditCurPos(0.0, false, false)

  local imported = 0
  for idx, stem in ipairs(STEMS) do
    local wav_path = OUT_DIR .. "/" .. stem.file
    if file_exists(wav_path) then
      local track_idx = reaper.CountTracks(0)
      reaper.InsertTrackAtIndex(track_idx, true)
      local track = reaper.GetTrack(0, track_idx)
      reaper.GetSetMediaTrackInfo_String(track, "P_NAME", stem.name, true)
      reaper.SetOnlyTrackSelected(track)
      reaper.SetEditCurPos(0.0, false, false)
      reaper.InsertMedia(wav_path, 0)
      imported = imported + 1
    end
  end

  reaper.TrackList_AdjustWindows(false)
  reaper.UpdateArrange()
  reaper.Undo_EndBlock("Seedance Studio: Import Time-Aligned WAV Stems", -1)
  reaper.ShowConsoleMsg(string.format("[Seedance Studio] Imported %d stem(s) from %s\\n", imported, OUT_DIR))
end

local function bounce_master_mixdown()
  -- Configure REAPER render output directory to IN_DIR/master_mixdown.wav
  reaper.GetSetProjectInfo_String(0, "RENDER_FILE", IN_DIR, true)
  reaper.GetSetProjectInfo_String(0, "RENDER_PATTERN", "master_mixdown", true)
  -- Action 41824: File: Render project, using the most recent render settings
  reaper.Main_OnCommand(41824, 0)
end

import_stems()
-- Uncomment to auto-bounce mixdown back into Seedance Studio watch folder:
-- bounce_master_mixdown()
`;
}

/**
 * Generates a zero-dependency Node 22 ESM Watch-Folder companion CLI (.mjs) that monitors
 * `<watchFolder>/in/` for bounced WAV mixdowns and uploads them to Seedance Studio's
 * `/api/projects/:id/daw/import-mixdown` endpoint.
 */
export function generateWatchFolderCliMjs(options?: CompanionScriptOptions): string {
  const projectId = options?.projectId ?? 'default';
  const studioApiUrl = (options?.studioApiUrl ?? 'http://127.0.0.1:4173').replace(/\/$/, '');
  const watchDir = options?.watchFolderPath ?? './seedance-daw-sync';

  return `#!/usr/bin/env node
// Seedance Director Studio — Generic DAW Watch-Folder Companion CLI (Node 22+ ESM)
import fs from 'node:fs/promises';
import path from 'node:path';

const STUDIO_API_URL = process.env.STUDIO_API_URL || ${JSON.stringify(studioApiUrl)};
const PROJECT_ID = process.env.SEEDANCE_PROJECT_ID || ${JSON.stringify(projectId)};
const WATCH_ROOT = path.resolve(process.env.SEEDANCE_WATCH_FOLDER || ${JSON.stringify(watchDir)});
const IN_DIR = path.join(WATCH_ROOT, 'in');
const OUT_DIR = path.join(WATCH_ROOT, 'out');
const POLL_MS = Number(process.env.POLL_MS || 2000);

const seenMtimes = new Map();

async function ensureDirs() {
  await fs.mkdir(IN_DIR, { recursive: true });
  await fs.mkdir(OUT_DIR, { recursive: true });
}

async function uploadMixdown(filePath) {
  const filename = path.basename(filePath);
  const wavBytes = await fs.readFile(filePath);
  const endpoint = \`\${STUDIO_API_URL}/api/projects/\${encodeURIComponent(PROJECT_ID)}/daw/import-mixdown\`;

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      filename,
      localPath: filePath,
      wavBase64: wavBytes.toString('base64'),
      activateMasterMix: true,
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    console.error(\`[Seedance Watch] Failed to import \${filename} (\${res.status}): \${text}\`);
    return;
  }
  const data = await res.json();
  console.log(\`[Seedance Watch] Imported mixdown \${filename} -> assetId=\${data.assetId || 'ok'}\`);
}

async function scanOnce() {
  const entries = await fs.readdir(IN_DIR, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.wav')) continue;
    const full = path.join(IN_DIR, entry.name);
    const st = await fs.stat(full);
    if (st.size < 44) continue;
    if (seenMtimes.get(full) === st.mtimeMs) continue;
    seenMtimes.set(full, st.mtimeMs);
    await uploadMixdown(full);
  }
}

await ensureDirs();
console.log(\`[Seedance Watch] Watching \${IN_DIR} -> \${STUDIO_API_URL}/api/projects/\${PROJECT_ID}/daw/import-mixdown\`);
await scanOnce();
setInterval(() => {
  scanOnce().catch((err) => console.error('[Seedance Watch] Scan error:', err));
}, POLL_MS);
`;
}

/**
 * Generates a POSIX shell wrapper (.sh) for launching the Watch-Folder companion CLI.
 */
export function generateWatchFolderShellScript(options?: CompanionScriptOptions): string {
  const projectId = options?.projectId ?? 'default';
  const studioApiUrl = (options?.studioApiUrl ?? 'http://127.0.0.1:4173').replace(/\/$/, '');
  const watchDir = options?.watchFolderPath ?? './seedance-daw-sync';

  return `#!/usr/bin/env bash
set -euo pipefail
# Seedance Director Studio — DAW Watch-Folder Companion Launcher
DEFAULT_STUDIO_API_URL=${shQuote(studioApiUrl)}
DEFAULT_PROJECT_ID=${shQuote(projectId)}
DEFAULT_WATCH_DIR=${shQuote(watchDir)}
export STUDIO_API_URL="\${STUDIO_API_URL:-\$DEFAULT_STUDIO_API_URL}"
export SEEDANCE_PROJECT_ID="\${SEEDANCE_PROJECT_ID:-\$DEFAULT_PROJECT_ID}"
export SEEDANCE_WATCH_FOLDER="\${SEEDANCE_WATCH_FOLDER:-\$DEFAULT_WATCH_DIR}"

SCRIPT_DIR="$(cd "$(dirname "\${BASH_SOURCE[0]:-\$0}")" && pwd)"
exec node "\${SCRIPT_DIR}/seedance-daw-watch.mjs"
`;
}
