import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

/**
 * Exact 18 Canonical Tools & consequential flags from PROJECT.md § Interface Contracts.
 */
export const CANONICAL_18_TOOLS = Object.freeze([
  { name: 'parse_screenplay', consequential: false },
  { name: 'generate_shot_list', consequential: false },
  { name: 'compile_seedance_prompt', consequential: false },
  { name: 'validate_seedance_shot', consequential: false },
  { name: 'list_workflows', consequential: false },
  { name: 'run_workflow', consequential: true },
  { name: 'register_workflow', consequential: true },
  { name: 'generate_media', consequential: true },
  { name: 'get_media_job', consequential: false },
  { name: 'list_media_providers', consequential: false },
  { name: 'get_timeline', consequential: false },
  { name: 'edit_timeline', consequential: true },
  { name: 'render_timeline', consequential: true },
  { name: 'export_daw_project', consequential: true },
  { name: 'sync_daw_connector', consequential: true },
  { name: 'update_mix_bus', consequential: true },
  { name: 'get_project_state', consequential: false },
  { name: 'compose_chat_action', consequential: true },
]);

export const CANONICAL_18_TOOL_NAMES = Object.freeze(CANONICAL_18_TOOLS.map((t) => t.name));

export const BUILTIN_10_WORKFLOW_IDS = Object.freeze([
  'screenplay-breakdown',
  'visual-bible-architect',
  'coverage-shot-planner',
  'seedance-2-0-director',
  'seedance-2-5-director',
  'multimodal-ref-planner',
  'continuity-pacing-auditor',
  'edit-extend-doctor',
  'sound-spotting-director',
  'rough-cut-assembler',
]);

function throwIfInvalid(label, result) {
  if (!result.valid) {
    assert.fail(`${label} validation failed:\n  - ${result.errors.join('\n  - ')}`);
  }
  return result;
}

// ============================================================================
// 1. PNG Validator
// ============================================================================

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function checkPng(buf) {
  const errors = [];
  if (!Buffer.isBuffer(buf)) return { valid: false, errors: ['Input is not a Buffer'] };
  if (buf.length < 33) return { valid: false, errors: [`PNG too small (${buf.length} bytes)`] };
  if (!buf.subarray(0, 8).equals(PNG_MAGIC)) {
    return { valid: false, errors: [`Invalid PNG magic bytes: ${buf.subarray(0, 8).toString('hex')}`] };
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let sawIhdr = false;
  let sawIdat = false;
  let sawIend = false;

  while (offset + 12 <= buf.length) {
    const chunkLen = buf.readUInt32BE(offset);
    const chunkType = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLen;
    if (dataEnd + 4 > buf.length) {
      errors.push(`Truncated PNG chunk "${chunkType}" at offset ${offset}`);
      break;
    }
    if (chunkType === 'IHDR') {
      if (offset !== 8 || chunkLen !== 13) {
        errors.push(`Invalid IHDR placement/length (offset=${offset}, len=${chunkLen})`);
      } else {
        width = buf.readUInt32BE(dataStart);
        height = buf.readUInt32BE(dataStart + 4);
        sawIhdr = true;
      }
    } else if (chunkType === 'IDAT') {
      if (chunkLen > 0) sawIdat = true;
    } else if (chunkType === 'IEND') {
      sawIend = true;
      break;
    }
    offset = dataEnd + 4;
  }

  if (!sawIhdr) errors.push('Missing valid IHDR chunk');
  if (width <= 0 || height <= 0) errors.push(`Invalid PNG dimensions: ${width}x${height}`);
  if (!sawIdat) errors.push('Missing non-empty IDAT image data chunk');
  if (!sawIend) errors.push('Missing IEND chunk');

  return { valid: errors.length === 0, errors, width, height };
}

export function validatePng(buf) {
  return throwIfInvalid('PNG', checkPng(buf));
}

// ============================================================================
// 2. WAV Validator (RIFF / WAVE subchunk walker)
// ============================================================================

export function checkWav(buf, opts = {}) {
  const errors = [];
  if (!Buffer.isBuffer(buf)) return { valid: false, errors: ['Input is not a Buffer'] };
  if (buf.length < 44) return { valid: false, errors: [`WAV too small (${buf.length} bytes)`] };

  const riff = buf.subarray(0, 4).toString('ascii');
  const wave = buf.subarray(8, 12).toString('ascii');
  if (riff !== 'RIFF') errors.push(`Expected RIFF header, got "${riff}"`);
  if (wave !== 'WAVE') errors.push(`Expected WAVE marker, got "${wave}"`);
  if (errors.length > 0) return { valid: false, errors };

  let offset = 12;
  let fmt = null;
  let dataSize = 0;
  let sawData = false;

  while (offset + 8 <= buf.length) {
    const chunkId = buf.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = buf.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const nextOffset = dataStart + chunkSize + (chunkSize % 2);

    if (chunkId === 'fmt ') {
      if (chunkSize < 16 || dataStart + 16 > buf.length) {
        errors.push(`Invalid fmt chunk size ${chunkSize}`);
      } else {
        fmt = {
          audioFormat: buf.readUInt16LE(dataStart),
          channels: buf.readUInt16LE(dataStart + 2),
          sampleRate: buf.readUInt32LE(dataStart + 4),
          byteRate: buf.readUInt32LE(dataStart + 8),
          blockAlign: buf.readUInt16LE(dataStart + 12),
          bitsPerSample: buf.readUInt16LE(dataStart + 14),
        };
      }
    } else if (chunkId === 'data') {
      sawData = true;
      const available = Math.max(0, buf.length - dataStart);
      if (dataStart + chunkSize > buf.length) {
        errors.push(`Truncated WAV data chunk: declared ${chunkSize} bytes, only ${available} available`);
      }
      dataSize = Math.min(chunkSize, available);
    }

    if (nextOffset <= offset) break;
    offset = nextOffset;
  }

  if (!fmt) {
    errors.push('Missing fmt chunk');
  } else {
    if (fmt.audioFormat !== 1 && fmt.audioFormat !== 3) {
      errors.push(`Unsupported WAV audioFormat ${fmt.audioFormat} (expected 1 PCM or 3 IEEE float)`);
    }
    if (fmt.channels < 1) errors.push(`Invalid WAV channel count ${fmt.channels}`);
    if (fmt.sampleRate <= 0) errors.push(`Invalid WAV sampleRate ${fmt.sampleRate}`);
    if (![8, 16, 24, 32].includes(fmt.bitsPerSample)) {
      errors.push(`Unsupported WAV bitsPerSample ${fmt.bitsPerSample}`);
    }
    if (opts.expectedSampleRate && fmt.sampleRate !== opts.expectedSampleRate) {
      errors.push(`Expected WAV sampleRate ${opts.expectedSampleRate}, got ${fmt.sampleRate}`);
    }
  }

  if (!sawData) errors.push('Missing data chunk');
  if (dataSize <= 0) errors.push('WAV data chunk is empty (0 bytes)');

  let durationSec = 0;
  if (fmt && fmt.sampleRate > 0 && fmt.channels > 0 && fmt.bitsPerSample > 0 && dataSize > 0) {
    const bytesPerFrame = fmt.channels * (fmt.bitsPerSample / 8);
    durationSec = dataSize / (fmt.sampleRate * bytesPerFrame);
  }
  if (durationSec <= 0) errors.push(`Computed WAV duration <= 0 (${durationSec})`);
  if (opts.minDurationSec && durationSec < opts.minDurationSec) {
    errors.push(`WAV duration ${durationSec.toFixed(3)}s < minDurationSec ${opts.minDurationSec}s`);
  }
  if (opts.maxDurationSec && durationSec > opts.maxDurationSec) {
    errors.push(`WAV duration ${durationSec.toFixed(3)}s > maxDurationSec ${opts.maxDurationSec}s`);
  }

  return {
    valid: errors.length === 0,
    errors,
    ...(fmt ?? {}),
    dataSize,
    durationSec,
  };
}

export function validateWav(buf, opts = {}) {
  return throwIfInvalid('WAV', checkWav(buf, opts));
}

// ============================================================================
// 3. MP4 Validator (via ffprobe, zero shell injection)
// ============================================================================

export function checkMp4(filePath, opts = {}) {
  const errors = [];
  if (!filePath || !fs.existsSync(filePath)) {
    return { valid: false, errors: [`MP4 file does not exist: ${filePath}`] };
  }
  const stat = fs.statSync(filePath);
  if (stat.size <= 0) {
    return { valid: false, errors: [`MP4 file is empty (0 bytes): ${filePath}`] };
  }

  const ffprobeBin = opts.ffprobeBin ?? 'ffprobe';
  let stdout = '';
  try {
    stdout = execFileSync(
      ffprobeBin,
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath],
      {
        encoding: 'utf8',
        env: opts.env ?? process.env,
        timeout: opts.timeoutMs ?? 15_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return {
        valid: false,
        errors: [
          `ffprobe executable "${ffprobeBin}" not found on PATH (ENOENT). Install ffmpeg/ffprobe before verifying MP4 media.`,
        ],
      };
    }
    const stderr = err?.stderr ? String(err.stderr).trim() : err.message;
    return { valid: false, errors: [`ffprobe failed on ${filePath}: ${stderr}`] };
  }

  let probe;
  try {
    probe = JSON.parse(stdout);
  } catch (err) {
    return { valid: false, errors: [`ffprobe returned invalid JSON: ${err.message}`] };
  }

  const streams = Array.isArray(probe.streams) ? probe.streams : [];
  const videoStream = streams.find((s) => s.codec_type === 'video');
  const audioStream = streams.find((s) => s.codec_type === 'audio');
  const duration = Number(probe.format?.duration ?? videoStream?.duration ?? 0);

  if (!videoStream) {
    errors.push('MP4 contains no video stream');
  } else {
    if (!(Number(videoStream.width) > 0) || !(Number(videoStream.height) > 0)) {
      errors.push(`Invalid video dimensions: ${videoStream.width}x${videoStream.height}`);
    }
    if (opts.expectedVideoCodec && videoStream.codec_name !== opts.expectedVideoCodec) {
      errors.push(`Expected video codec ${opts.expectedVideoCodec}, got ${videoStream.codec_name}`);
    }
  }

  const requireAudio = opts.requireAudio !== false;
  if (requireAudio && !audioStream) {
    errors.push('MP4 contains no audio stream (requireAudio=true)');
  } else if (audioStream && opts.expectedAudioCodec && audioStream.codec_name !== opts.expectedAudioCodec) {
    errors.push(`Expected audio codec ${opts.expectedAudioCodec}, got ${audioStream.codec_name}`);
  }

  if (!Number.isFinite(duration) || duration <= 0) {
    errors.push(`Invalid MP4 duration: ${duration}`);
  }
  if (opts.minDurationSec && duration < opts.minDurationSec) {
    errors.push(`MP4 duration ${duration}s < minDurationSec ${opts.minDurationSec}s`);
  }
  if (opts.maxDurationSec && duration > opts.maxDurationSec) {
    errors.push(`MP4 duration ${duration}s > maxDurationSec ${opts.maxDurationSec}s`);
  }

  return {
    valid: errors.length === 0,
    errors,
    fileSize: stat.size,
    duration,
    streams,
    videoStream,
    audioStream,
    format: probe.format,
  };
}

export function validateMp4(filePath, opts = {}) {
  return throwIfInvalid('MP4', checkMp4(filePath, opts));
}

// ============================================================================
// 4. Strict XML Validator (Python 3 stdlib xml.etree.ElementTree via stdin)
// ============================================================================

const PY_XML_SCRIPT = `
import json, sys, xml.etree.ElementTree as ET
raw = sys.stdin.read()
if not raw.strip():
    print(json.dumps({"ok": False, "error": "Empty XML input"}))
    sys.exit(0)
try:
    root = ET.fromstring(raw)
    print(json.dumps({"ok": True, "tag": root.tag, "attrib": dict(root.attrib), "childCount": len(list(root))}))
except Exception as e:
    print(json.dumps({"ok": False, "error": str(e)}))
`;

export function checkXml(xmlStr) {
  if (typeof xmlStr !== 'string' || xmlStr.trim().length === 0) {
    return { valid: false, errors: ['Empty XML string'] };
  }
  const out = execFileSync('python3', ['-c', PY_XML_SCRIPT], {
    input: xmlStr,
    encoding: 'utf8',
    timeout: 10_000,
  });
  const parsed = JSON.parse(out);
  if (!parsed.ok) {
    return { valid: false, errors: [`XML parse error: ${parsed.error}`] };
  }
  return { valid: true, errors: [], tag: parsed.tag, attrib: parsed.attrib, childCount: parsed.childCount };
}

export function validateXml(xmlStr) {
  return throwIfInvalid('XML', checkXml(xmlStr));
}

// ============================================================================
// 5. DAWproject v1.0 ZIP & Stems ZIP Validators (unzip -t + Python zipfile/ET)
// ============================================================================

function withZipFilePath(filePathOrBuf, fn) {
  if (typeof filePathOrBuf === 'string') {
    return fn(filePathOrBuf);
  }
  if (!Buffer.isBuffer(filePathOrBuf)) {
    return { valid: false, errors: ['Expected file path or Buffer for ZIP validator'] };
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seedance-zip-val-'));
  const tmpFile = path.join(tmpDir, 'archive.zip');
  try {
    fs.writeFileSync(tmpFile, filePathOrBuf);
    return fn(tmpFile);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const PY_DAWPROJECT_SCRIPT = `
import base64, json, sys, zipfile, xml.etree.ElementTree as ET
zip_path = sys.argv[1]
result = {"ok": True, "errors": [], "entries": [], "audioRefs": [], "wavs": {}}
try:
    with zipfile.ZipFile(zip_path, "r") as zf:
        names = zf.namelist()
        result["entries"] = names
        if "project.xml" not in names:
            result["errors"].append("Missing project.xml in .dawproject archive")
        if "metadata.xml" not in names:
            result["errors"].append("Missing metadata.xml in .dawproject archive")
        if "project.xml" in names:
            try:
                proj = ET.fromstring(zf.read("project.xml"))
                tag_name = proj.tag.split("}")[-1]
                if tag_name != "Project":
                    result["errors"].append(f"project.xml root tag is <{tag_name}>, expected <Project>")
                ver = proj.attrib.get("version", "")
                if ver != "1.0":
                    result["errors"].append(f"project.xml version is '{ver}', expected '1.0'")
                child_tags = {el.tag.split("}")[-1] for el in proj.iter()}
                for req in ("Transport", "Structure", "Arrangement"):
                    if req not in child_tags:
                        result["errors"].append(f"project.xml missing required <{req}> element")
                for el in proj.iter():
                    t = el.tag.split("}")[-1]
                    if t in ("Audio", "File"):
                        p = el.attrib.get("path") or el.attrib.get("file") or ""
                        if p:
                            result["audioRefs"].append(p)
                            norm = p.lstrip("./")
                            if norm not in names:
                                result["errors"].append(f"Referenced audio path '{p}' not found in archive")
            except Exception as e:
                result["errors"].append(f"Malformed project.xml: {e}")
        if "metadata.xml" in names:
            try:
                meta = ET.fromstring(zf.read("metadata.xml"))
                mtag = meta.tag.split("}")[-1]
                if mtag != "MetaData":
                    result["errors"].append(f"metadata.xml root tag is <{mtag}>, expected <MetaData>")
            except Exception as e:
                result["errors"].append(f"Malformed metadata.xml: {e}")
        for name in names:
            if name.lower().endswith(".wav"):
                data = zf.read(name)
                result["wavs"][name] = base64.b64encode(data).decode("ascii")
except Exception as e:
    result["errors"].append(f"Failed reading ZIP: {e}")
result["ok"] = len(result["errors"]) == 0
print(json.dumps(result))
`;

export function checkDawProject(filePathOrBuf) {
  return withZipFilePath(filePathOrBuf, (zipPath) => {
    const errors = [];
    if (!fs.existsSync(zipPath) || fs.statSync(zipPath).size === 0) {
      return { valid: false, errors: ['DAWproject file is missing or empty'] };
    }
    try {
      execFileSync('unzip', ['-t', zipPath], { stdio: 'pipe', timeout: 10_000 });
    } catch (err) {
      return { valid: false, errors: [`unzip -t failed on DAWproject: ${err.stderr?.toString() || err.message}`] };
    }

    const raw = execFileSync('python3', ['-c', PY_DAWPROJECT_SCRIPT, zipPath], {
      encoding: 'utf8',
      timeout: 15_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    const parsed = JSON.parse(raw);
    errors.push(...parsed.errors);

    const wavResults = {};
    for (const [wavName, b64] of Object.entries(parsed.wavs ?? {})) {
      const wavBuf = Buffer.from(b64, 'base64');
      const wres = checkWav(wavBuf);
      wavResults[wavName] = wres;
      if (!wres.valid) {
        errors.push(`Embedded WAV "${wavName}" invalid: ${wres.errors.join('; ')}`);
      }
    }

    return {
      valid: errors.length === 0,
      errors,
      entries: parsed.entries,
      audioRefs: parsed.audioRefs,
      wavCount: Object.keys(wavResults).length,
      wavResults,
    };
  });
}

export function validateDawProject(filePathOrBuf) {
  return throwIfInvalid('DAWproject', checkDawProject(filePathOrBuf));
}

const PY_STEMS_ZIP_SCRIPT = `
import base64, json, sys, zipfile
zip_path = sys.argv[1]
result = {"errors": [], "entries": [], "wavs": {}, "spottingJson": None, "spottingCsv": None}
try:
    with zipfile.ZipFile(zip_path, "r") as zf:
        names = zf.namelist()
        result["entries"] = names
        for name in names:
            low = name.lower()
            if low.endswith(".wav"):
                result["wavs"][name] = base64.b64encode(zf.read(name)).decode("ascii")
            elif low.endswith("spotting-sheet.json"):
                result["spottingJson"] = zf.read(name).decode("utf-8", errors="replace")
            elif low.endswith("spotting-sheet.csv"):
                result["spottingCsv"] = zf.read(name).decode("utf-8", errors="replace")
except Exception as e:
    result["errors"].append(f"Failed reading stems ZIP: {e}")
print(json.dumps(result))
`;

export function checkStemsZip(filePathOrBuf, opts = {}) {
  return withZipFilePath(filePathOrBuf, (zipPath) => {
    const errors = [];
    if (!fs.existsSync(zipPath) || fs.statSync(zipPath).size === 0) {
      return { valid: false, errors: ['Stems ZIP file is missing or empty'] };
    }
    try {
      execFileSync('unzip', ['-t', zipPath], { stdio: 'pipe', timeout: 10_000 });
    } catch (err) {
      return { valid: false, errors: [`unzip -t failed on Stems ZIP: ${err.stderr?.toString() || err.message}`] };
    }

    const raw = execFileSync('python3', ['-c', PY_STEMS_ZIP_SCRIPT, zipPath], {
      encoding: 'utf8',
      timeout: 15_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    const parsed = JSON.parse(raw);
    errors.push(...parsed.errors);

    const wavEntries = Object.entries(parsed.wavs ?? {});
    if (wavEntries.length === 0) {
      errors.push('Stems ZIP contains zero .wav files');
    }

    const wavResults = {};
    const durations = [];
    for (const [name, b64] of wavEntries) {
      const wres = checkWav(Buffer.from(b64, 'base64'), {
        expectedSampleRate: opts.expectedSampleRate,
      });
      wavResults[name] = wres;
      if (!wres.valid) {
        errors.push(`Stem WAV "${name}" invalid: ${wres.errors.join('; ')}`);
      } else {
        durations.push(wres.durationSec);
      }
    }

    if (opts.requireAlignedDurations && durations.length > 1) {
      const minD = Math.min(...durations);
      const maxD = Math.max(...durations);
      if (maxD - minD > 0.25) {
        errors.push(`WAV stem durations are not time-aligned (min=${minD.toFixed(3)}s, max=${maxD.toFixed(3)}s)`);
      }
    }

    if (parsed.spottingJson === null) {
      errors.push('Stems ZIP missing spotting-sheet.json');
    } else {
      try {
        const sj = JSON.parse(parsed.spottingJson);
        if (!Array.isArray(sj) && !Array.isArray(sj?.cues)) {
          errors.push('spotting-sheet.json must be a JSON array or object with cues array');
        }
      } catch (err) {
        errors.push(`spotting-sheet.json is invalid JSON: ${err.message}`);
      }
    }

    if (parsed.spottingCsv === null) {
      errors.push('Stems ZIP missing spotting-sheet.csv');
    } else if (parsed.spottingCsv.trim().length === 0) {
      errors.push('spotting-sheet.csv is empty');
    }

    return {
      valid: errors.length === 0,
      errors,
      entries: parsed.entries,
      wavCount: wavEntries.length,
      wavResults,
      spottingCsv: parsed.spottingCsv,
      spottingJson: parsed.spottingJson,
    };
  });
}

export function validateStemsZip(filePathOrBuf, opts = {}) {
  return throwIfInvalid('Stems ZIP', checkStemsZip(filePathOrBuf, opts));
}

// ============================================================================
// 6. NLE Interchange Validators: OTIO, FCPXML 1.11, CMX 3600 EDL, RPP, MIDI, SRT
// ============================================================================

export function checkOtio(input, opts = {}) {
  const errors = [];
  let data = input;
  if (typeof input === 'string') {
    try {
      data = JSON.parse(input);
    } catch (err) {
      return { valid: false, errors: [`Invalid OTIO JSON: ${err.message}`] };
    }
  }
  if (!data || typeof data !== 'object') return { valid: false, errors: ['OTIO input is not an object'] };
  if (data.OTIO_SCHEMA !== 'Timeline.1') {
    errors.push(`Expected OTIO_SCHEMA "Timeline.1", got "${data.OTIO_SCHEMA}"`);
  }
  if (!data.tracks || data.tracks.OTIO_SCHEMA !== 'Stack.1') {
    errors.push(`Expected tracks.OTIO_SCHEMA "Stack.1", got "${data.tracks?.OTIO_SCHEMA}"`);
  }
  const tracks = Array.isArray(data.tracks?.children) ? data.tracks.children : [];
  if (!opts.allowEmpty && tracks.length === 0) {
    errors.push('OTIO tracks.children is empty');
  }
  let clipCount = 0;
  for (const track of tracks) {
    if (track?.OTIO_SCHEMA !== 'Track.1') {
      errors.push(`Expected Track.1 in stack, got "${track?.OTIO_SCHEMA}"`);
    }
    const items = Array.isArray(track?.children) ? track.children : [];
    for (const item of items) {
      if (item?.OTIO_SCHEMA === 'Clip.2') {
        clipCount++;
        const sr = item.source_range;
        if (!sr || sr.OTIO_SCHEMA !== 'TimeRange.1') {
          errors.push(`Clip "${item.name}" missing TimeRange.1 source_range`);
        } else {
          if (sr.start_time?.OTIO_SCHEMA !== 'RationalTime.1') {
            errors.push(`Clip "${item.name}" start_time must be RationalTime.1`);
          }
          if (sr.duration?.OTIO_SCHEMA !== 'RationalTime.1') {
            errors.push(`Clip "${item.name}" duration must be RationalTime.1`);
          }
        }
      }
    }
  }
  if (!opts.allowEmpty && clipCount === 0) {
    errors.push('OTIO contains zero Clip.2 entries');
  }
  return { valid: errors.length === 0, errors, trackCount: tracks.length, clipCount };
}

export function validateOtio(input, opts = {}) {
  return throwIfInvalid('OTIO', checkOtio(input, opts));
}

const PY_FCPXML_SCRIPT = `
import json, re, sys, xml.etree.ElementTree as ET
raw = sys.stdin.read()
res = {"errors": [], "version": "", "hasResources": False, "eventChildren": 0, "hasSpine": False, "clipCount": 0, "badTimes": []}
try:
    root = ET.fromstring(raw)
except Exception as e:
    res["errors"].append(f"XML parse error: {e}")
    print(json.dumps(res))
    sys.exit(0)
if root.tag != "fcpxml":
    res["errors"].append(f"Root tag is <{root.tag}>, expected <fcpxml>")
res["version"] = root.attrib.get("version", "")
if res["version"] != "1.11":
    res["errors"].append(f"Expected fcpxml version='1.11', got '{res['version']}'")
resources = root.find("resources")
res["hasResources"] = resources is not None
if not res["hasResources"]:
    res["errors"].append("Missing <resources> element")
events = root.findall(".//event")
if not events:
    res["errors"].append("Missing <event> element")
else:
    res["eventChildren"] = sum(len(list(ev)) for ev in events)
    if any(len(list(ev)) == 0 for ev in events):
        res["errors"].append("Empty <event> element found (DaVinci Resolve rejects any empty <event/>)")
spines = root.findall(".//spine")
res["hasSpine"] = len(spines) > 0
if not res["hasSpine"]:
    res["errors"].append("Missing <spine> element")
res["clipCount"] = len(root.findall(".//asset-clip")) + len(root.findall(".//clip")) + len(root.findall(".//gap"))
rat_re = re.compile(r"^\\d+(?:/[1-9]\\d*)?s$")
for el in root.iter():
    for attr in ("duration", "offset", "start", "frameDuration"):
        if attr in el.attrib:
            val = el.attrib[attr]
            if not rat_re.match(val):
                res["badTimes"].append(f"<{el.tag} {attr}='{val}'>")
if res["badTimes"]:
    res["errors"].append("Non-rational FCPXML time values found: " + ", ".join(res["badTimes"][:5]))
print(json.dumps(res))
`;

export function checkFcpxml(xmlStr, opts = {}) {
  if (typeof xmlStr !== 'string' || xmlStr.trim().length === 0) {
    return { valid: false, errors: ['Empty FCPXML string'] };
  }
  const out = execFileSync('python3', ['-c', PY_FCPXML_SCRIPT], {
    input: xmlStr,
    encoding: 'utf8',
    timeout: 10_000,
  });
  const parsed = JSON.parse(out);
  const errors = [...parsed.errors];
  if (!opts.allowEmpty && parsed.clipCount === 0) {
    errors.push('FCPXML spine contains zero clips (asset-clip/clip/gap)');
  }
  return {
    valid: errors.length === 0,
    errors,
    version: parsed.version,
    clipCount: parsed.clipCount,
  };
}

export function validateFcpxml(xmlStr, opts = {}) {
  return throwIfInvalid('FCPXML', checkFcpxml(xmlStr, opts));
}

const EDL_TC = /\d{2}:\d{2}:\d{2}[:;]\d{2}/;
const EDL_EVENT_RE =
  /^(\d{3})\s+(\S+)\s+(\S+)\s+(C|D|W\d{0,3}|K\S*)\s+(?:\d{3}\s+)?(\d{2}:\d{2}:\d{2}[:;]\d{2})\s+(\d{2}:\d{2}:\d{2}[:;]\d{2})\s+(\d{2}:\d{2}:\d{2}[:;]\d{2})\s+(\d{2}:\d{2}:\d{2}[:;]\d{2})\s*$/;

export function checkEdl(text, opts = {}) {
  const errors = [];
  if (typeof text !== 'string' || text.trim().length === 0) {
    return { valid: false, errors: ['Empty EDL string'] };
  }
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (!lines.some((l) => /^TITLE:\s*\S+/i.test(l.trim()))) {
    errors.push('Missing TITLE: header in EDL');
  }
  if (!lines.some((l) => /^FCM:\s*(NON-DROP FRAME|DROP FRAME)/i.test(l.trim()))) {
    errors.push('Missing FCM: (NON-DROP FRAME | DROP FRAME) header in EDL');
  }

  const events = [];
  const clipNames = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(EDL_EVENT_RE);
    if (m) {
      const [, eventNum, reel, channel, editType, srcIn, srcOut, recIn, recOut] = m;
      if (reel.length > 8 || !/^[A-Za-z0-9_]{1,8}$/.test(reel)) {
        errors.push(`EDL event ${eventNum} reel "${reel}" violates CMX 3600 <=8 alphanumeric/underscore limit`);
      }
      events.push({ eventNum, reel, channel, editType, srcIn, srcOut, recIn, recOut });
    } else if (/^\*\s*FROM CLIP NAME:\s*\S+/i.test(line)) {
      clipNames.push(line.replace(/^\*\s*FROM CLIP NAME:\s*/i, '').trim());
    } else if (/^\d{3}\s+/.test(line)) {
      errors.push(`Malformed CMX 3600 event line: "${line}"`);
    }
  }

  if (!opts.allowEmpty && events.length === 0) {
    errors.push('EDL contains zero valid 3-digit CMX 3600 event lines');
  }
  if (!opts.allowEmpty && clipNames.length === 0) {
    errors.push('EDL missing "* FROM CLIP NAME:" comment lines');
  }
  return { valid: errors.length === 0, errors, eventCount: events.length, events, clipNames };
}

export function validateEdl(text, opts = {}) {
  return throwIfInvalid('CMX 3600 EDL', checkEdl(text, opts));
}

export function checkRpp(text) {
  const errors = [];
  if (typeof text !== 'string' || text.trim().length === 0) {
    return { valid: false, errors: ['Empty RPP string'] };
  }
  if (!text.includes('<REAPER_PROJECT')) errors.push('Missing <REAPER_PROJECT header');
  if (!text.includes('<TRACK')) errors.push('Missing <TRACK block');
  if (!text.includes('<ITEM')) errors.push('Missing <ITEM block');

  let depth = 0;
  let maxDepth = 0;
  for (const rawLine of text.replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('<')) {
      depth++;
      if (depth > maxDepth) maxDepth = depth;
    } else if (line === '>') {
      depth--;
      if (depth < 0) {
        errors.push('Unbalanced RPP block: unexpected closing ">"');
        break;
      }
    }
  }
  if (depth !== 0) {
    errors.push(`Unbalanced RPP block nesting: ended at depth ${depth}`);
  }
  return { valid: errors.length === 0, errors, maxDepth };
}

export function validateRpp(text) {
  return throwIfInvalid('REAPER RPP', checkRpp(text));
}

export function checkMidi(buf, opts = {}) {
  const errors = [];
  if (!Buffer.isBuffer(buf)) return { valid: false, errors: ['MIDI input is not a Buffer'] };
  if (buf.length < 14) return { valid: false, errors: [`MIDI too small (${buf.length} bytes)`] };

  const headerId = buf.subarray(0, 4).toString('ascii');
  if (headerId !== 'MThd') {
    return { valid: false, errors: [`Invalid MIDI header magic "${headerId}", expected "MThd"`] };
  }
  const headerLen = buf.readUInt32BE(4);
  if (headerLen !== 6) errors.push(`Expected MThd length 6, got ${headerLen}`);
  const format = buf.readUInt16BE(8);
  const numTracks = buf.readUInt16BE(10);
  const division = buf.readUInt16BE(12);
  if (![0, 1, 2].includes(format)) errors.push(`Invalid MIDI format ${format}`);
  if (numTracks < 1) errors.push(`MIDI numTracks must be >= 1, got ${numTracks}`);
  if (division <= 0) errors.push(`MIDI division must be > 0, got ${division}`);

  let offset = 8 + headerLen;
  let trackCount = 0;
  let markerCount = 0;
  while (offset + 8 <= buf.length) {
    const chunkId = buf.subarray(offset, offset + 4).toString('ascii');
    const chunkLen = buf.readUInt32BE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLen;
    if (dataEnd > buf.length) {
      errors.push(`Truncated MIDI chunk "${chunkId}" claiming ${chunkLen} bytes beyond buffer end`);
      break;
    }
    if (chunkId === 'MTrk') {
      trackCount++;
      const trk = buf.subarray(dataStart, dataEnd);
      for (let i = 0; i + 2 < trk.length; i++) {
        if (trk[i] === 0xff && trk[i + 1] === 0x06) markerCount++;
      }
    }
    offset = dataEnd;
  }

  if (trackCount < 1) errors.push('MIDI contains zero MTrk chunks');
  if (trackCount !== numTracks) {
    errors.push(`MIDI header declares ${numTracks} tracks, found ${trackCount} MTrk chunks`);
  }
  if (opts.requireMarkers && markerCount < 1) {
    errors.push('MIDI contains zero marker meta-events (FF 06)');
  }

  return { valid: errors.length === 0, errors, format, numTracks, division, trackCount, markerCount };
}

export function validateMidi(buf, opts = {}) {
  return throwIfInvalid('MIDI', checkMidi(buf, opts));
}

const SRT_TS_RE = /^(\d{2}):(\d{2}):(\d{2}),(\d{3})\s+-->\s+(\d{2}):(\d{2}):(\d{2}),(\d{3})$/;

function srtToMs(h, m, s, ms) {
  return ((Number(h) * 60 + Number(m)) * 60 + Number(s)) * 1000 + Number(ms);
}

export function checkSrt(text) {
  const errors = [];
  if (typeof text !== 'string' || text.trim().length === 0) {
    return { valid: false, errors: ['Empty SRT string'] };
  }
  const blocks = text
    .replace(/\r\n/g, '\n')
    .trim()
    .split(/\n{2,}/);
  const cues = [];
  for (let i = 0; i < blocks.length; i++) {
    const lines = blocks[i].split('\n').map((l) => l.trimEnd());
    if (lines.length < 3) {
      errors.push(`SRT block ${i + 1} has fewer than 3 lines`);
      continue;
    }
    if (!/^\d+$/.test(lines[0].trim())) {
      errors.push(`SRT block ${i + 1} index "${lines[0]}" is not numeric`);
    }
    const m = lines[1].trim().match(SRT_TS_RE);
    if (!m) {
      errors.push(`SRT block ${i + 1} has invalid timestamp range "${lines[1]}"`);
      continue;
    }
    const startMs = srtToMs(m[1], m[2], m[3], m[4]);
    const endMs = srtToMs(m[5], m[6], m[7], m[8]);
    if (startMs >= endMs) {
      errors.push(`SRT block ${i + 1} start (${startMs}ms) >= end (${endMs}ms)`);
    }
    const cueText = lines.slice(2).join('\n').trim();
    if (!cueText) {
      errors.push(`SRT block ${i + 1} has empty cue text`);
    }
    cues.push({ index: Number(lines[0].trim()), startMs, endMs, text: cueText });
  }
  if (cues.length === 0) errors.push('SRT contains zero valid cues');
  return { valid: errors.length === 0, errors, cueCount: cues.length, cues };
}

export function validateSrt(text) {
  return throwIfInvalid('SRT', checkSrt(text));
}

export function validateSmpte24fps(tc) {
  assert.match(String(tc), /^\d{2}:\d{2}:\d{2}:(?:[01]\d|2[0-3])$/, `Invalid 24fps SMPTE timecode: "${tc}"`);
  return true;
}

// ============================================================================
// 7. OSC 1.0 UDP Packet Codec & Loopback Listener (node:dgram)
// ============================================================================

function pad4(n) {
  const rem = n % 4;
  return rem === 0 ? n : n + (4 - rem);
}

function readOscString(buf, offset) {
  let nul = -1;
  for (let i = offset; i < buf.length; i++) {
    if (buf[i] === 0) {
      nul = i;
      break;
    }
  }
  if (nul === -1) throw new Error(`Unterminated OSC string at offset ${offset}`);
  const str = buf.subarray(offset, nul).toString('utf8');
  const next = pad4(nul + 1);
  if (next > buf.length) throw new Error(`Unaligned/truncated OSC string "${str}"`);
  return { value: str, nextOffset: next };
}

export function parseOscPacket(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8) {
    throw new Error(`Invalid OSC packet: expected Buffer >= 8 bytes, got ${buf?.length}`);
  }
  if (buf.length % 4 !== 0) {
    throw new Error(`Invalid OSC packet length ${buf.length}: must be 4-byte aligned`);
  }
  const addr = readOscString(buf, 0);
  if (!addr.value.startsWith('/')) {
    throw new Error(`Invalid OSC address "${addr.value}": must start with '/'`);
  }
  if (addr.nextOffset >= buf.length) {
    return { address: addr.value, typeTags: '', args: [] };
  }
  const tags = readOscString(buf, addr.nextOffset);
  if (!tags.value.startsWith(',')) {
    throw new Error(`Invalid OSC type tag string "${tags.value}": must start with ','`);
  }
  const argTags = tags.value.slice(1);
  const args = [];
  let off = tags.nextOffset;
  for (const tag of argTags) {
    if (tag === 'i') {
      if (off + 4 > buf.length) throw new Error('Truncated OSC int32 argument');
      args.push(buf.readInt32BE(off));
      off += 4;
    } else if (tag === 'f') {
      if (off + 4 > buf.length) throw new Error('Truncated OSC float32 argument');
      args.push(buf.readFloatBE(off));
      off += 4;
    } else if (tag === 's') {
      const s = readOscString(buf, off);
      args.push(s.value);
      off = s.nextOffset;
    } else if (tag === 'T') {
      args.push(true);
    } else if (tag === 'F') {
      args.push(false);
    } else if (tag === 'N') {
      args.push(null);
    } else {
      throw new Error(`Unsupported OSC type tag '${tag}'`);
    }
  }
  if (off !== buf.length) {
    throw new Error(`Invalid OSC packet: ${buf.length - off} trailing unconsumed bytes after final argument`);
  }
  return { address: addr.value, typeTags: argTags, args };
}

function encodeOscString(str) {
  const raw = Buffer.from(`${str}\0`, 'utf8');
  const paddedLen = pad4(raw.length);
  const out = Buffer.alloc(paddedLen);
  raw.copy(out);
  return out;
}

export function encodeOscPacket(address, args = []) {
  if (!address.startsWith('/')) throw new Error(`OSC address must start with '/': ${address}`);
  let tags = ',';
  const parts = [];
  for (const arg of args) {
    if (typeof arg === 'number') {
      if (Number.isInteger(arg) && !Object.is(arg, -0) && arg >= -2147483648 && arg <= 2147483647 && !Number.isNaN(arg) && String(arg).indexOf('.') === -1 && Math.abs(arg) > 1) {
        // Explicit float objects can be passed as { type: 'f', value }
        tags += 'i';
        const b = Buffer.alloc(4);
        b.writeInt32BE(arg, 0);
        parts.push(b);
      } else {
        tags += 'f';
        const b = Buffer.alloc(4);
        b.writeFloatBE(arg, 0);
        parts.push(b);
      }
    } else if (arg && typeof arg === 'object' && arg.type === 'f') {
      tags += 'f';
      const b = Buffer.alloc(4);
      b.writeFloatBE(arg.value, 0);
      parts.push(b);
    } else if (arg && typeof arg === 'object' && arg.type === 'i') {
      tags += 'i';
      const b = Buffer.alloc(4);
      b.writeInt32BE(arg.value, 0);
      parts.push(b);
    } else if (typeof arg === 'string') {
      tags += 's';
      parts.push(encodeOscString(arg));
    } else if (typeof arg === 'boolean') {
      tags += arg ? 'T' : 'F';
    }
  }
  return Buffer.concat([encodeOscString(address), encodeOscString(tags), ...parts]);
}

export async function createOscLoopbackListener() {
  const socket = dgram.createSocket('udp4');
  const messages = [];
  const waiters = [];

  socket.on('message', (msg) => {
    try {
      const parsed = parseOscPacket(Buffer.from(msg));
      messages.push(parsed);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].predicate(parsed)) {
          const w = waiters.splice(i, 1)[0];
          clearTimeout(w.timer);
          w.resolve(parsed);
        }
      }
    } catch {
      // Ignore malformed stray packets on loopback
    }
  });

  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', () => {
      socket.removeListener('error', reject);
      resolve();
    });
  });

  const addr = socket.address();
  return {
    host: '127.0.0.1',
    port: addr.port,
    messages,
    waitForMessage(predicate, timeoutMs = 3000) {
      const pred =
        typeof predicate === 'string'
          ? (m) => m.address === predicate || m.address.startsWith(predicate)
          : predicate;
      const existing = messages.find(pred);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === resolve);
          if (idx !== -1) waiters.splice(idx, 1);
          reject(
            new Error(
              `Timed out after ${timeoutMs}ms waiting for OSC packet. Received so far: ${JSON.stringify(messages)}`
            )
          );
        }, timeoutMs);
        waiters.push({ predicate: pred, resolve, reject, timer });
      });
    },
    close() {
      for (const w of waiters.splice(0)) clearTimeout(w.timer);
      return new Promise((resolve) => {
        try {
          socket.close(() => resolve());
        } catch {
          resolve();
        }
      });
    },
  };
}

// ============================================================================
// 8. Pure-JS YAML Frontmatter & Simple YAML Helper (Zero PyYAML)
// ============================================================================

/**
 * Pure-JS YAML frontmatter parser for SKILL.md (`---\nkey: value\n---`).
 */
export function parseYamlFrontmatter(markdown) {
  if (typeof markdown !== 'string') return { ok: false, error: 'Input is not a string' };
  const normalized = markdown.replace(/\r\n/g, '\n');
  const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (!match) return { ok: false, error: 'Missing YAML frontmatter delimiters (--- ... ---)' };
  const rawYaml = match[1];
  const data = {};
  let currentKey = null;

  for (const rawLine of rawYaml.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (/^\s+/.test(rawLine) && currentKey) {
      if (trimmed.startsWith('- ')) {
        if (!Array.isArray(data[currentKey])) data[currentKey] = [];
        data[currentKey].push(stripQuotes(trimmed.slice(2).trim()));
      } else {
        data[currentKey] = `${data[currentKey] ? `${data[currentKey]} ` : ''}${trimmed}`;
      }
      continue;
    }
    const kv = rawLine.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    let val = kv[2].trim();
    currentKey = key;
    if (val === '|' || val === '>' || val === '|-' || val === '>-') {
      data[key] = '';
    } else if (val.startsWith('[') && val.endsWith(']')) {
      data[key] = val
        .slice(1, -1)
        .split(',')
        .map((s) => stripQuotes(s.trim()))
        .filter(Boolean);
    } else if (val === 'true') {
      data[key] = true;
    } else if (val === 'false') {
      data[key] = false;
    } else {
      data[key] = stripQuotes(val);
    }
  }
  return { ok: true, data, body: normalized.slice(match[0].length) };
}

function stripQuotes(str) {
  if ((str.startsWith('"') && str.endsWith('"')) || (str.startsWith("'") && str.endsWith("'"))) {
    return str.slice(1, -1);
  }
  return str;
}

// ============================================================================
// 9. OpenAPI 3.1 & 5-Platform Plugin Manifest Validators
// ============================================================================

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);

export function checkOpenApi31(spec) {
  const errors = [];
  if (!spec || typeof spec !== 'object') {
    return { valid: false, errors: ['OpenAPI spec is not an object'] };
  }
  if (!/^3\.1\./.test(String(spec.openapi ?? ''))) {
    errors.push(`Expected openapi matching /^3\\.1\\./, got "${spec.openapi}"`);
  }
  if (!Array.isArray(spec.servers) || spec.servers.length === 0) {
    errors.push('OpenAPI spec must define a non-empty servers array');
  }
  const paths = spec.paths ?? {};
  const operationIds = [];
  const seenOpIds = new Set();
  const opMeta = new Map();

  for (const [pathKey, pathItem] of Object.entries(paths)) {
    if (!pathItem || typeof pathItem !== 'object') continue;
    for (const [method, op] of Object.entries(pathItem)) {
      if (!HTTP_METHODS.has(method.toLowerCase()) || !op || typeof op !== 'object') continue;
      if (!op.operationId || typeof op.operationId !== 'string') {
        errors.push(`Operation ${method.toUpperCase()} ${pathKey} missing string operationId`);
      } else {
        if (seenOpIds.has(op.operationId)) {
          errors.push(`Duplicate operationId "${op.operationId}"`);
        }
        seenOpIds.add(op.operationId);
        operationIds.push(op.operationId);
        opMeta.set(op.operationId, op);
      }
      if (typeof op['x-openai-isConsequential'] !== 'boolean') {
        errors.push(`Operation ${method.toUpperCase()} ${pathKey} (${op.operationId ?? '?'}) missing boolean x-openai-isConsequential`);
      }
    }
  }

  const operationCount = operationIds.length;
  if (operationCount < 1) errors.push('OpenAPI spec has 0 operations');
  if (operationCount > 30) errors.push(`OpenAPI spec has ${operationCount} operations (exceeds ChatGPT 30-operation cap)`);

  return { valid: errors.length === 0, errors, operationCount, operationIds, opMeta };
}

export function validateOpenApi31(spec) {
  return throwIfInvalid('OpenAPI 3.1', checkOpenApi31(spec));
}

export function checkSkillMd(markdown) {
  const errors = [];
  const parsed = parseYamlFrontmatter(markdown);
  if (!parsed.ok) return { valid: false, errors: [parsed.error] };
  const { name, description } = parsed.data;
  if (!name || typeof name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
    errors.push(`SKILL.md frontmatter name "${name}" must be lowercase-hyphenated`);
  }
  if (!description || typeof description !== 'string' || description.trim().length < 10) {
    errors.push('SKILL.md frontmatter must have a non-empty description (>= 10 chars)');
  }
  if (!parsed.body || parsed.body.trim().length < 20) {
    errors.push('SKILL.md body is empty or too short');
  }
  return { valid: errors.length === 0, errors, frontmatter: parsed.data };
}

export function validateSkillMd(markdown) {
  return throwIfInvalid('SKILL.md', checkSkillMd(markdown));
}

const GEMINI_BUILTIN_VARS = new Set(['extensionPath', 'workspacePath', '/']);

export function checkGeminiExtension(ext) {
  const errors = [];
  if (!ext || typeof ext !== 'object') return { valid: false, errors: ['gemini-extension.json is not an object'] };
  if (!ext.name || !/^[a-z0-9-]+$/.test(String(ext.name))) {
    errors.push(`gemini-extension.json name "${ext.name}" must match /^[a-z0-9-]+$/`);
  }
  if (ext.contextFileName && ext.contextFileName !== 'GEMINI.md') {
    errors.push(`Expected contextFileName "GEMINI.md", got "${ext.contextFileName}"`);
  }
  const declaredEnvVars = new Set(
    (Array.isArray(ext.settings) ? ext.settings : [])
      .map((s) => s?.envVar)
      .filter((v) => typeof v === 'string' && v.length > 0)
  );

  const scanVars = (node, loc) => {
    if (typeof node === 'string') {
      for (const m of node.matchAll(/\$\{([^}]+)\}/g)) {
        const varName = m[1];
        if (GEMINI_BUILTIN_VARS.has(varName)) continue;
        if (!declaredEnvVars.has(varName)) {
          errors.push(
            `${loc} references "\${${varName}}" which is not declared in settings[].envVar`
          );
        }
      }
      return;
    }
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((item, idx) => scanVars(item, `${loc}[${idx}]`));
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      scanVars(v, `${loc}.${k}`);
    }
  };

  if (ext.mcpServers && typeof ext.mcpServers === 'object') {
    scanVars(ext.mcpServers, 'mcpServers');
  }
  return { valid: errors.length === 0, errors, declaredEnvVars: [...declaredEnvVars] };
}

export function validateGeminiExtension(ext) {
  return throwIfInvalid('gemini-extension.json', checkGeminiExtension(ext));
}

export function checkGeminiTools(doc) {
  const errors = [];
  let declarations = [];
  if (Array.isArray(doc?.tools)) {
    for (const entry of doc.tools) {
      if (Array.isArray(entry?.functionDeclarations)) {
        declarations.push(...entry.functionDeclarations);
      }
    }
  } else if (Array.isArray(doc?.functionDeclarations)) {
    declarations = doc.functionDeclarations;
  } else if (Array.isArray(doc)) {
    declarations = doc;
  }

  if (!Array.isArray(declarations) || declarations.length === 0) {
    return { valid: false, errors: ['gemini-tools.json contains no functionDeclarations'] };
  }

  const walk = (node, loc) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((item, idx) => walk(item, `${loc}[${idx}]`));
      return;
    }
    if ('$schema' in node) errors.push(`Disallowed "$schema" key at ${loc}`);
    if ('additionalProperties' in node) errors.push(`Disallowed "additionalProperties" key at ${loc}`);
    if ('type' in node && Array.isArray(node.type)) {
      errors.push(`Disallowed union type array ${JSON.stringify(node.type)} at ${loc}.type`);
    }
    for (const [k, v] of Object.entries(node)) {
      walk(v, `${loc}.${k}`);
    }
  };

  walk(doc, 'root');
  const names = declarations.map((f) => f?.name).filter(Boolean);
  return { valid: errors.length === 0, errors, count: declarations.length, names };
}

export function validateGeminiTools(doc) {
  return throwIfInvalid('gemini-tools.json', checkGeminiTools(doc));
}

export function checkChatGptMcp(doc) {
  const errors = [];
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { valid: false, errors: ['ChatGPT mcp.json is not an object'] };
  }

  const hasMcpServers =
    doc.mcpServers && typeof doc.mcpServers === 'object' && !Array.isArray(doc.mcpServers) && Object.keys(doc.mcpServers).length > 0;
  const hasServers =
    doc.servers && typeof doc.servers === 'object' && !Array.isArray(doc.servers) && Object.keys(doc.servers).length > 0;
  const hasDirectUrl =
    (typeof doc.url === 'string' && doc.url.trim().length > 0) ||
    (typeof doc.endpoint === 'string' && doc.endpoint.trim().length > 0);
  if (!hasMcpServers && !hasServers && !hasDirectUrl) {
    errors.push('ChatGPT mcp.json must define at least one non-empty server/URL configuration (mcpServers, servers, url, or endpoint)');
  }

  const walk = (node, loc) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((item, idx) => walk(item, `${loc}[${idx}]`));
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      if (k.toLowerCase().replace(/[^a-z]/g, '') === 'clientsecret') {
        errors.push(`Forbidden "${k}" field present at ${loc}.${k}`);
      }
      walk(v, `${loc}.${k}`);
    }
  };
  walk(doc, 'root');
  return { valid: errors.length === 0, errors };
}

export function validateChatGptMcp(doc) {
  return throwIfInvalid('ChatGPT mcp.json', checkChatGptMcp(doc));
}

export function checkPwaManifest(doc) {
  const errors = [];
  if (!doc || typeof doc !== 'object') return { valid: false, errors: ['PWA manifest is not an object'] };
  if (!doc.name && !doc.short_name) errors.push('PWA manifest missing name/short_name');
  if (doc.display !== 'standalone') errors.push(`Expected PWA manifest display "standalone", got "${doc.display}"`);
  if (!Array.isArray(doc.icons) || doc.icons.length === 0) errors.push('PWA manifest missing icons array');
  if (!doc.share_target || typeof doc.share_target !== 'object') {
    errors.push('PWA manifest missing share_target');
  } else if (doc.share_target.action !== '/share-intake') {
    errors.push(`Expected share_target.action "/share-intake", got "${doc.share_target.action}"`);
  }
  return { valid: errors.length === 0, errors };
}

export function validatePwaManifest(doc) {
  return throwIfInvalid('PWA manifest', checkPwaManifest(doc));
}
