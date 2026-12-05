#!/usr/bin/env node
/**
 * Seedance Director Studio — Multi-Platform Plugin, Skill & Workflow Validator
 *
 * Pure Node 22 ESM validator with ZERO new npm dependencies.
 * Validates:
 *   1. All 5 platform plugin packs (Antigravity, Claude, ChatGPT, Gemini, Kimi K Mobile)
 *   2. Exact 18-tool canonical parity across all 5 static tool JSON files
 *   3. Cleaned OpenAPI-subset schema compliance for Gemini & Antigravity (zero forbidden keywords)
 *   4. ChatGPT OpenAPI 3.1.0 specs (<=30 ops, unique operationIds, boolean x-openai-isConsequential,
 *      zero GET requestBody, valid path params, JSON/YAML parity, zero clientSecret anywhere)
 *   5. Gemini CLI extension manifest (settings[].envVar coverage, no trust key) + strict pure-JS TOML parser
 *   6. Antigravity, Claude, ChatGPT & Kimi MCP/manifest structural & file reference checks
 *   7. YAML frontmatter validation across all workspace & plugin SKILL.md files
 *   8. Recursive workflow DAG, schema, canonical-tool & fail-closed permission validation for workflows/**
 *
 * Usage:
 *   node scripts/validate-plugins.mjs [--root <workspace-dir>]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';

import {
  CANONICAL_TOOLS,
  BUILTIN_WORKFLOWS,
  parseWorkflowManifest,
  validateWorkflowDag,
  getRequiredStepPermission,
  exportAntigravityTools,
  exportAnthropicTools,
  exportOpenAiTools,
  exportGeminiTools,
  exportKimiTools,
} from '../packages/core/dist/index.js';
import {
  countOpenApiOperations,
  buildOpenApiDocument,
} from '../packages/server/dist/openapi/generator.js';

const requireFromCore = createRequire(new URL('../packages/core/package.json', import.meta.url));
const YAML = requireFromCore('yaml');

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

function parseCliArgs(argv) {
  let rootDir = DEFAULT_REPO_ROOT;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/validate-plugins.mjs [--root <workspace-dir>]');
      process.exit(0);
    }
    if (arg === '--root') {
      const next = argv[i + 1];
      if (!next) {
        console.error('Error: --root requires a directory path');
        process.exit(1);
      }
      rootDir = path.resolve(next);
      i += 1;
    } else if (arg.startsWith('--root=')) {
      rootDir = path.resolve(arg.slice('--root='.length));
    } else {
      console.error(`Error: Unknown argument "${arg}"`);
      process.exit(1);
    }
  }
  return { rootDir };
}

const { rootDir } = parseCliArgs(process.argv.slice(2));
const isDefaultRoot = path.resolve(rootDir) === DEFAULT_REPO_ROOT;

const errors = [];
const passedChecks = [];

function addError(category, message) {
  errors.push(`[${category}] ${message}`);
}

function recordPass(label) {
  passedChecks.push(label);
}

function relPath(absPath) {
  return path.relative(rootDir, absPath) || '.';
}

function existsFile(rel) {
  const full = path.join(rootDir, rel);
  return fs.existsSync(full) && fs.statSync(full).isFile();
}

function readText(rel, category) {
  const full = path.join(rootDir, rel);
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
    addError(category, `Missing required file: ${rel}`);
    return null;
  }
  try {
    return fs.readFileSync(full, 'utf8');
  } catch (err) {
    addError(category, `Failed to read ${rel}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

function readJson(rel, category) {
  const raw = readText(rel, category);
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch (err) {
    addError(category, `Invalid JSON in ${rel}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

function walkFiles(dirAbs, predicate, out = []) {
  if (!fs.existsSync(dirAbs) || !fs.statSync(dirAbs).isDirectory()) return out;
  const entries = fs.readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(dirAbs, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, predicate, out);
    } else if (entry.isFile() && predicate(full, entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function isContainedWithin(baseDir, targetPath) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (rel === '') return true;
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !rel.startsWith('../');
}

function canonicalizeJson(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    const v = value[key];
    if (v !== undefined) {
      out[key] = canonicalizeJson(v);
    }
  }
  return out;
}

function jsonDeepEqual(a, b) {
  return isDeepStrictEqual(canonicalizeJson(a), canonicalizeJson(b));
}

function findFirstJsonDiff(actual, expected, jsonPath = '$') {
  const a = canonicalizeJson(actual);
  const b = canonicalizeJson(expected);
  if (isDeepStrictEqual(a, b)) return null;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) {
    return `${jsonPath}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`;
  }
  if (Array.isArray(a)) {
    const maxLen = Math.max(a.length, b.length);
    for (let i = 0; i < maxLen; i += 1) {
      if (i >= a.length) return `${jsonPath}[${i}]: missing expected array item`;
      if (i >= b.length) return `${jsonPath}[${i}]: unexpected extra array item`;
      const diff = findFirstJsonDiff(a[i], b[i], `${jsonPath}[${i}]`);
      if (diff) return diff;
    }
    return `${jsonPath}: array mismatch`;
  }
  const keys = Array.from(new Set([...Object.keys(b), ...Object.keys(a)])).sort();
  for (const key of keys) {
    const inA = Object.prototype.hasOwnProperty.call(a, key);
    const inB = Object.prototype.hasOwnProperty.call(b, key);
    if (!inA) return `${jsonPath}.${key}: missing expected property`;
    if (!inB) return `${jsonPath}.${key}: unexpected extra property`;
    const diff = findFirstJsonDiff(a[key], b[key], `${jsonPath}.${key}`);
    if (diff) return diff;
  }
  return `${jsonPath}: object mismatch`;
}

/**
 * Strict pure-JS TOML parser for Gemini CLI command manifests (*.toml).
 * Supports comments, [table], [[array_of_tables]], bare/quoted keys, basic strings ("..."),
 * literal strings ('...'), multiline basic strings ("""..."""), multiline literal strings ('''...'''),
 * booleans, numbers, arrays, and inline tables. Rejects syntax errors, duplicate keys,
 * unterminated quotes/multiline strings, and trailing garbage.
 */
function parseStrictToml(source, fileLabel) {
  const text = source.replace(/\r\n/g, '\n');
  let pos = 0;
  const len = text.length;

  function lineCol(index = pos) {
    let line = 1;
    let col = 1;
    for (let i = 0; i < index; i += 1) {
      if (text[i] === '\n') {
        line += 1;
        col = 1;
      } else {
        col += 1;
      }
    }
    return `${line}:${col}`;
  }

  function fail(msg, index = pos) {
    throw new Error(`${fileLabel} (${lineCol(index)}): ${msg}`);
  }

  function skipHorizontalWhitespace() {
    while (pos < len && (text[pos] === ' ' || text[pos] === '\t')) pos += 1;
  }

  function skipCommentToEol() {
    if (pos < len && text[pos] === '#') {
      while (pos < len && text[pos] !== '\n') pos += 1;
    }
  }

  function skipWhitespaceAndComments() {
    while (pos < len) {
      const ch = text[pos];
      if (ch === ' ' || ch === '\t' || ch === '\n') {
        pos += 1;
      } else if (ch === '#') {
        skipCommentToEol();
      } else {
        break;
      }
    }
  }

  function parseBasicEscape() {
    if (pos >= len) fail('Unterminated escape sequence');
    const esc = text[pos++];
    switch (esc) {
      case 'b': return '\b';
      case 't': return '\t';
      case 'n': return '\n';
      case 'f': return '\f';
      case 'r': return '\r';
      case '"': return '"';
      case '\\': return '\\';
      case 'u': {
        const hex = text.slice(pos, pos + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail(`Invalid \\u escape "\\u${hex}"`);
        pos += 4;
        return String.fromCodePoint(parseInt(hex, 16));
      }
      case 'U': {
        const hex = text.slice(pos, pos + 8);
        if (!/^[0-9a-fA-F]{8}$/.test(hex)) fail(`Invalid \\U escape "\\U${hex}"`);
        pos += 8;
        return String.fromCodePoint(parseInt(hex, 16));
      }
      default:
        fail(`Invalid escape sequence "\\${esc}"`);
    }
  }

  function parseBasicString() {
    const start = pos;
    if (text.startsWith('"""', pos)) {
      pos += 3;
      if (text[pos] === '\n') pos += 1;
      let out = '';
      while (pos < len) {
        if (text.startsWith('"""', pos)) {
          let quoteCount = 0;
          while (pos + quoteCount < len && text[pos + quoteCount] === '"') quoteCount += 1;
          if (quoteCount > 5) fail('Too many consecutive quotes in multiline basic string');
          const extra = quoteCount - 3;
          out += '"'.repeat(extra);
          pos += quoteCount;
          return out;
        }
        const ch = text[pos++];
        if (ch === '\\') {
          if (text[pos] === ' ' || text[pos] === '\t' || text[pos] === '\n') {
            while (pos < len && (text[pos] === ' ' || text[pos] === '\t')) pos += 1;
            if (text[pos] !== '\n') fail('Invalid line-ending backslash in multiline basic string');
            while (pos < len && (text[pos] === ' ' || text[pos] === '\t' || text[pos] === '\n')) pos += 1;
          } else {
            out += parseBasicEscape();
          }
        } else {
          out += ch;
        }
      }
      fail('Unterminated multiline basic string (""")', start);
    }

    pos += 1; // opening "
    let out = '';
    while (pos < len) {
      const ch = text[pos++];
      if (ch === '"') return out;
      if (ch === '\n') fail('Unescaped newline in basic string', start);
      if (ch === '\\') {
        out += parseBasicEscape();
      } else {
        out += ch;
      }
    }
    fail('Unterminated basic string (")', start);
  }

  function parseLiteralString() {
    const start = pos;
    if (text.startsWith("'''", pos)) {
      pos += 3;
      if (text[pos] === '\n') pos += 1;
      let out = '';
      while (pos < len) {
        if (text.startsWith("'''", pos)) {
          let quoteCount = 0;
          while (pos + quoteCount < len && text[pos + quoteCount] === "'") quoteCount += 1;
          if (quoteCount > 5) fail("Too many consecutive quotes in multiline literal string");
          const extra = quoteCount - 3;
          out += "'".repeat(extra);
          pos += quoteCount;
          return out;
        }
        out += text[pos++];
      }
      fail("Unterminated multiline literal string (''')", start);
    }

    pos += 1; // opening '
    let out = '';
    while (pos < len) {
      const ch = text[pos++];
      if (ch === "'") return out;
      if (ch === '\n') fail('Newline not allowed in single-line literal string', start);
      out += ch;
    }
    fail("Unterminated literal string (')", start);
  }

  function parseKeySegment() {
    skipHorizontalWhitespace();
    if (pos >= len) fail('Expected key');
    const ch = text[pos];
    if (ch === '"') {
      if (text.startsWith('"""', pos)) fail('Multiline strings cannot be used as keys');
      return parseBasicString();
    }
    if (ch === "'") {
      if (text.startsWith("'''", pos)) fail('Multiline strings cannot be used as keys');
      return parseLiteralString();
    }
    const start = pos;
    while (pos < len && /[A-Za-z0-9_-]/.test(text[pos])) pos += 1;
    if (pos === start) fail(`Unexpected character "${text[pos]}" in key`);
    return text.slice(start, pos);
  }

  function parseKeyPath() {
    const segments = [parseKeySegment()];
    while (true) {
      skipHorizontalWhitespace();
      if (pos < len && text[pos] === '.') {
        pos += 1;
        segments.push(parseKeySegment());
      } else {
        break;
      }
    }
    return segments;
  }

  function parseArray() {
    const start = pos;
    pos += 1; // [
    const arr = [];
    while (true) {
      skipWhitespaceAndComments();
      if (pos >= len) fail('Unterminated array', start);
      if (text[pos] === ']') {
        pos += 1;
        return arr;
      }
      arr.push(parseValue());
      skipWhitespaceAndComments();
      if (pos >= len) fail('Unterminated array', start);
      if (text[pos] === ',') {
        pos += 1;
      } else if (text[pos] === ']') {
        pos += 1;
        return arr;
      } else {
        fail(`Expected "," or "]" in array, got "${text[pos]}"`);
      }
    }
  }

  const FORBIDDEN_TOML_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
  const explicitTables = new WeakSet();
  const dottedTables = new WeakSet();
  const inlineTables = new WeakSet();
  const arrayTables = new WeakSet();

  function assertSafeKey(k) {
    if (FORBIDDEN_TOML_KEYS.has(k)) {
      fail(`Unsafe key "${k}"`);
    }
  }

  function parseInlineTable() {
    const start = pos;
    pos += 1; // {
    const obj = {};
    inlineTables.add(obj);
    skipHorizontalWhitespace();
    if (pos < len && text[pos] === '}') {
      pos += 1;
      return obj;
    }
    while (true) {
      skipHorizontalWhitespace();
      const keyPath = parseKeyPath();
      skipHorizontalWhitespace();
      if (text[pos] !== '=') fail('Expected "=" in inline table');
      pos += 1;
      skipHorizontalWhitespace();
      const val = parseValue();
      setNestedKey(obj, keyPath, val);
      skipHorizontalWhitespace();
      if (pos >= len) fail('Unterminated inline table', start);
      if (text[pos] === ',') {
        pos += 1;
      } else if (text[pos] === '}') {
        pos += 1;
        return obj;
      } else {
        fail(`Expected "," or "}" in inline table, got "${text[pos]}"`);
      }
    }
  }

  function parseValue() {
    skipHorizontalWhitespace();
    if (pos >= len) fail('Expected value');
    const ch = text[pos];
    if (ch === '"') return parseBasicString();
    if (ch === "'") return parseLiteralString();
    if (ch === '[') return parseArray();
    if (ch === '{') return parseInlineTable();

    const start = pos;
    while (pos < len && !/[\s,#\]{}]/.test(text[pos])) pos += 1;
    const token = text.slice(start, pos);
    if (!token) fail(`Unexpected character "${ch}" when parsing value`);
    if (token === 'true') return true;
    if (token === 'false') return false;
    // TOML 1.0 strict numbers: decimal, hex, octal, binary integers & floats (+ inf/nan)
    if (/^[+-]?(?:0|[1-9](?:_?\d)*)$/.test(token)) {
      return Number.parseInt(token.replace(/_/g, ''), 10);
    }
    if (/^0x[0-9a-fA-F](?:_?[0-9a-fA-F])*$/.test(token)) {
      return Number.parseInt(token.slice(2).replace(/_/g, ''), 16);
    }
    if (/^0o[0-7](?:_?[0-7])*$/.test(token)) {
      return Number.parseInt(token.slice(2).replace(/_/g, ''), 8);
    }
    if (/^0b[01](?:_?[01])*$/.test(token)) {
      return Number.parseInt(token.slice(2).replace(/_/g, ''), 2);
    }
    if (/^[+-]?(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*(?:[eE][+-]?\d(?:_?\d)*)?|[eE][+-]?\d(?:_?\d)*)$/.test(token)) {
      return Number.parseFloat(token.replace(/_/g, ''));
    }
    if (/^[+-]?(?:inf|nan)$/.test(token)) {
      if (token.endsWith('nan')) return Number.NaN;
      return token.startsWith('-') ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
    }
    fail(`Invalid TOML value "${token}"`, start);
  }

  function setNestedKey(target, keyPath, value) {
    let cur = target;
    for (let i = 0; i < keyPath.length - 1; i += 1) {
      const k = keyPath[i];
      assertSafeKey(k);
      if (!Object.prototype.hasOwnProperty.call(cur, k)) {
        const nextTbl = {};
        dottedTables.add(nextTbl);
        cur[k] = nextTbl;
      } else {
        const existing = cur[k];
        if (typeof existing !== 'object' || existing === null || Array.isArray(existing)) {
          fail(`Key "${keyPath.slice(0, i + 1).join('.')}" collides with non-table value`);
        }
        if (inlineTables.has(existing)) {
          fail(`Cannot add keys to inline table "${keyPath.slice(0, i + 1).join('.')}"`);
        }
        if (explicitTables.has(existing)) {
          fail(`Cannot reopen explicitly defined table "${keyPath.slice(0, i + 1).join('.')}" via dotted key`);
        }
      }
      cur = cur[k];
    }
    const last = keyPath[keyPath.length - 1];
    assertSafeKey(last);
    if (Object.prototype.hasOwnProperty.call(cur, last)) {
      fail(`Duplicate TOML key "${keyPath.join('.')}"`);
    }
    cur[last] = value;
  }

  function resolveTable(rootObj, keyPath, isArrayTable) {
    for (const seg of keyPath) {
      assertSafeKey(seg);
    }
    let cur = rootObj;
    for (let i = 0; i < keyPath.length - 1; i += 1) {
      const k = keyPath[i];
      if (!Object.prototype.hasOwnProperty.call(cur, k)) {
        cur[k] = {};
      }
      const next = cur[k];
      if (Array.isArray(next)) {
        if (!arrayTables.has(next) || next.length === 0) {
          fail(`Table path "${keyPath.join('.')}" collides with static array`);
        }
        cur = next[next.length - 1];
      } else {
        if (typeof next !== 'object' || next === null) {
          fail(`Table path "${keyPath.join('.')}" collides with scalar value`);
        }
        if (inlineTables.has(next)) {
          fail(`Table path "${keyPath.join('.')}" cannot extend inline table`);
        }
        cur = next;
      }
    }
    const last = keyPath[keyPath.length - 1];
    if (isArrayTable) {
      if (!Object.prototype.hasOwnProperty.call(cur, last)) {
        const arr = [];
        arrayTables.add(arr);
        cur[last] = arr;
      } else if (!Array.isArray(cur[last]) || !arrayTables.has(cur[last])) {
        fail(`Array table [[${keyPath.join('.')}]] collides with non-array-table`);
      }
      const nextObj = {};
      explicitTables.add(nextObj);
      cur[last].push(nextObj);
      return nextObj;
    }
    if (!Object.prototype.hasOwnProperty.call(cur, last)) {
      const nextTbl = {};
      explicitTables.add(nextTbl);
      cur[last] = nextTbl;
      return nextTbl;
    }
    const existing = cur[last];
    if (typeof existing !== 'object' || existing === null || Array.isArray(existing)) {
      fail(`Table [${keyPath.join('.')}] collides with existing non-table`);
    }
    if (explicitTables.has(existing)) {
      fail(`Duplicate TOML table header [${keyPath.join('.')}]`);
    }
    if (dottedTables.has(existing) || inlineTables.has(existing)) {
      fail(`Table [${keyPath.join('.')}] was already defined via dotted key or inline table`);
    }
    explicitTables.add(existing);
    return existing;
  }

  const root = {};
  let currentTable = root;

  while (pos < len) {
    skipWhitespaceAndComments();
    if (pos >= len) break;

    if (text[pos] === '[') {
      const isArrayTable = text.startsWith('[[', pos);
      pos += isArrayTable ? 2 : 1;
      const keyPath = parseKeyPath();
      skipHorizontalWhitespace();
      if (isArrayTable) {
        if (!text.startsWith(']]', pos)) fail('Expected "]]" to close array table header');
        pos += 2;
      } else {
        if (text[pos] !== ']') fail('Expected "]" to close table header');
        pos += 1;
      }
      skipHorizontalWhitespace();
      skipCommentToEol();
      if (pos < len && text[pos] !== '\n') {
        fail(`Unexpected trailing content after table header: "${text[pos]}"`);
      }
      currentTable = resolveTable(root, keyPath, isArrayTable);
      continue;
    }

    const keyPath = parseKeyPath();
    skipHorizontalWhitespace();
    if (text[pos] !== '=') fail(`Expected "=" after key "${keyPath.join('.')}"`);
    pos += 1;
    skipHorizontalWhitespace();
    const val = parseValue();
    setNestedKey(currentTable, keyPath, val);
    skipHorizontalWhitespace();
    skipCommentToEol();
    if (pos < len && text[pos] !== '\n') {
      fail(`Unexpected trailing content after value for "${keyPath.join('.')}"`);
    }
  }

  return root;
}

// ============================================================================
// 1. Required File Presence Across All 5 Platforms + Workspace .agents/
// ============================================================================
const REQUIRED_FILES = [
  // Workspace Antigravity discovery
  '.agents/skills/seedance-director/SKILL.md',
  '.agents/skills/seedance-director/references/seedance-best-practices.md',
  '.agents/mcp_config.json',
  // Platform 1: Antigravity
  'plugins/antigravity/.antigravity-plugin/plugin.json',
  'plugins/antigravity/mcp_config.json',
  'plugins/antigravity/antigravity-tools.json',
  'plugins/antigravity/agents/seedance-director.md',
  'plugins/antigravity/rules/seedance-best-practices.md',
  'plugins/antigravity/hooks/hooks.json',
  'plugins/antigravity/README.md',
  // Platform 2: Claude
  'plugins/claude/.claude-plugin/plugin.json',
  'plugins/claude/.mcp.json',
  'plugins/claude/claude_desktop_config.json',
  'plugins/claude/anthropic-tools.json',
  'plugins/claude/CLAUDE.md',
  'plugins/claude/skills/seedance-director/SKILL.md',
  // Platform 3: ChatGPT
  'plugins/chatgpt/openapi.json',
  'plugins/chatgpt/openapi.yaml',
  'plugins/chatgpt/openapi-3.1.json',
  'plugins/chatgpt/openapi-3.1.yaml',
  'plugins/chatgpt/gpt-instructions.md',
  'plugins/chatgpt/mcp.json',
  'plugins/chatgpt/openai-tools.json',
  // Platform 4: Gemini
  'plugins/gemini/gemini-extension.json',
  'plugins/gemini/GEMINI.md',
  'plugins/gemini/commands/shotlist.toml',
  'plugins/gemini/commands/screenplay.toml',
  'plugins/gemini/commands/compile.toml',
  'plugins/gemini/commands/sound-spot.toml',
  'plugins/gemini/commands/workflow.toml',
  'plugins/gemini/gemini-tools.json',
  'plugins/gemini/gem-instructions.md',
  'plugins/gemini/skills/seedance-director/SKILL.md',
  // Platform 5: Kimi K Mobile
  'plugins/kimi-mobile/kimi-tools.json',
  'plugins/kimi-mobile/kimi-mcp.json',
  'plugins/kimi-mobile/kimi-plus-prompt.md',
  'plugins/kimi-mobile/mobile-setup.md',
  'plugins/kimi-mobile/skills/seedance-director/SKILL.md',
];

let missingRequired = 0;
for (const rel of REQUIRED_FILES) {
  if (!existsFile(rel)) {
    addError('files', `Missing required plugin/skill file: ${rel}`);
    missingRequired += 1;
  }
}
if (missingRequired === 0) {
  recordPass(`Required platform plugin & workspace files (${REQUIRED_FILES.length}/${REQUIRED_FILES.length} present)`);
}

// ============================================================================
// 2. Strict 18-Tool Canonical Parity Across All 5 Tool Exports
// ============================================================================
const canonicalNames = CANONICAL_TOOLS.map((t) => t.name);
const canonicalNameSet = new Set(canonicalNames);
const canonicalToolByName = new Map(CANONICAL_TOOLS.map((t) => [t.name, t]));

function assertExactToolParity(label, extractedNames) {
  const seen = new Set();
  const dupes = [];
  for (const name of extractedNames) {
    if (seen.has(name)) dupes.push(name);
    seen.add(name);
  }
  const missing = canonicalNames.filter((n) => !seen.has(n));
  const extra = extractedNames.filter((n) => !canonicalNameSet.has(n));

  if (dupes.length > 0) addError('tools', `${label}: duplicate tool names: ${dupes.join(', ')}`);
  if (missing.length > 0) addError('tools', `${label}: missing canonical tools: ${missing.join(', ')}`);
  if (extra.length > 0) addError('tools', `${label}: unexpected non-canonical tools: ${extra.join(', ')}`);
  if (extractedNames.length !== canonicalNames.length) {
    addError('tools', `${label}: expected ${canonicalNames.length} tools, found ${extractedNames.length}`);
  }
  return dupes.length === 0 && missing.length === 0 && extra.length === 0 && extractedNames.length === canonicalNames.length;
}

function assertToolExportDeepEqual(label, actualDoc, expectedDoc, extractEntries) {
  if (!actualDoc || jsonDeepEqual(actualDoc, expectedDoc)) return true;

  let reportedToolDiff = false;
  const actualEntries = extractEntries(actualDoc);
  const expectedEntries = extractEntries(expectedDoc);
  const actualByName = new Map();
  for (const entry of actualEntries) {
    if (entry && typeof entry.name === 'string' && !actualByName.has(entry.name)) {
      actualByName.set(entry.name, entry.value);
    }
  }
  for (const exp of expectedEntries) {
    if (!actualByName.has(exp.name)) continue;
    const actVal = actualByName.get(exp.name);
    if (!jsonDeepEqual(actVal, exp.value)) {
      const diff = findFirstJsonDiff(actVal, exp.value, `$[${exp.name}]`);
      addError('tools', `${label}: tool "${exp.name}" schema/definition drifted from @seedance/core exporter (${diff})`);
      reportedToolDiff = true;
    }
  }
  if (!reportedToolDiff) {
    const diff = findFirstJsonDiff(actualDoc, expectedDoc, '$');
    addError('tools', `${label}: static export drifted from @seedance/core exporter (${diff})`);
  }
  return false;
}

const antigravityTools = readJson('plugins/antigravity/antigravity-tools.json', 'tools');
const anthropicTools = readJson('plugins/claude/anthropic-tools.json', 'tools');
const openaiTools = readJson('plugins/chatgpt/openai-tools.json', 'tools');
const geminiTools = readJson('plugins/gemini/gemini-tools.json', 'tools');
const kimiTools = readJson('plugins/kimi-mobile/kimi-tools.json', 'tools');

const expectedAntigravityTools = exportAntigravityTools();
const expectedAnthropicTools = exportAnthropicTools();
const expectedOpenAiTools = exportOpenAiTools();
const expectedGeminiTools = exportGeminiTools();
const expectedKimiTools = exportKimiTools();

let toolParityOk = true;

// Antigravity & Gemini format: { tools: [{ functionDeclarations: [...] }] } (strictly 1 bucket)
for (const [label, doc, expectedDoc] of [
  ['plugins/antigravity/antigravity-tools.json', antigravityTools, expectedAntigravityTools],
  ['plugins/gemini/gemini-tools.json', geminiTools, expectedGeminiTools],
]) {
  if (!doc || !Array.isArray(doc.tools) || doc.tools.length === 0) {
    addError('tools', `${label}: expected { tools: [{ functionDeclarations: [...] }] }`);
    toolParityOk = false;
  } else {
    if (doc.tools.length !== 1) {
      addError('tools', `${label}: expected doc.tools to contain exactly 1 bucket (length === 1), found ${doc.tools.length}`);
      toolParityOk = false;
    }
    const allToolNames = [];
    for (const [bucketIdx, bucket] of doc.tools.entries()) {
      if (!bucket || !Array.isArray(bucket.functionDeclarations)) {
        addError('tools', `${label}: tools[${bucketIdx}] missing functionDeclarations array`);
        toolParityOk = false;
        continue;
      }
      for (const [idx, fn] of bucket.functionDeclarations.entries()) {
        if (!fn || typeof fn.name !== 'string' || typeof fn.description !== 'string' || !fn.parameters || typeof fn.parameters !== 'object') {
          addError('tools', `${label}: tools[${bucketIdx}].functionDeclarations[${idx}] missing name/description/parameters`);
          toolParityOk = false;
        }
        if (fn && 'parametersJsonSchema' in fn) {
          addError('tools', `${label}: tools[${bucketIdx}].functionDeclarations[${idx}] (${fn.name}) must use "parameters", NOT "parametersJsonSchema"`);
          toolParityOk = false;
        }
        allToolNames.push(fn?.name);
      }
    }
    if (!assertExactToolParity(label, allToolNames)) toolParityOk = false;
    const extractGeminiEntries = (d) =>
      Array.isArray(d?.tools)
        ? d.tools.flatMap((b) =>
            Array.isArray(b?.functionDeclarations)
              ? b.functionDeclarations.map((fn) => ({ name: fn?.name, value: fn }))
              : [],
          )
        : [];
    if (!assertToolExportDeepEqual(label, doc, expectedDoc, extractGeminiEntries)) {
      toolParityOk = false;
    }
  }
}

// Anthropic format: Array<{ name, description, input_schema }>
if (!Array.isArray(anthropicTools)) {
  addError('tools', 'plugins/claude/anthropic-tools.json: expected top-level array');
  toolParityOk = false;
} else {
  for (const [idx, tool] of anthropicTools.entries()) {
    if (!tool || typeof tool.name !== 'string' || typeof tool.description !== 'string' || !tool.input_schema || typeof tool.input_schema !== 'object') {
      addError('tools', `plugins/claude/anthropic-tools.json[${idx}] missing name/description/input_schema`);
      toolParityOk = false;
    }
  }
  if (!assertExactToolParity('plugins/claude/anthropic-tools.json', anthropicTools.map((t) => t?.name))) {
    toolParityOk = false;
  }
  if (
    !assertToolExportDeepEqual(
      'plugins/claude/anthropic-tools.json',
      anthropicTools,
      expectedAnthropicTools,
      (arr) => (Array.isArray(arr) ? arr.map((t) => ({ name: t?.name, value: t })) : []),
    )
  ) {
    toolParityOk = false;
  }
}

// OpenAI & Kimi format: Array<{ type: 'function', function: { name, description, parameters } }>
for (const [label, arr, expectedArr] of [
  ['plugins/chatgpt/openai-tools.json', openaiTools, expectedOpenAiTools],
  ['plugins/kimi-mobile/kimi-tools.json', kimiTools, expectedKimiTools],
]) {
  if (!Array.isArray(arr)) {
    addError('tools', `${label}: expected top-level array`);
    toolParityOk = false;
  } else {
    for (const [idx, entry] of arr.entries()) {
      if (
        !entry ||
        entry.type !== 'function' ||
        !entry.function ||
        typeof entry.function.name !== 'string' ||
        typeof entry.function.description !== 'string' ||
        !entry.function.parameters ||
        typeof entry.function.parameters !== 'object'
      ) {
        addError('tools', `${label}[${idx}] must have { type: "function", function: { name, description, parameters } }`);
        toolParityOk = false;
      }
    }
    if (!assertExactToolParity(label, arr.map((e) => e?.function?.name))) toolParityOk = false;
    if (
      !assertToolExportDeepEqual(label, arr, expectedArr, (list) =>
        Array.isArray(list) ? list.map((e) => ({ name: e?.function?.name, value: e })) : [],
      )
    ) {
      toolParityOk = false;
    }
  }
}

if (toolParityOk) {
  recordPass('18-tool canonical parity & deep equality against @seedance/core exporters across all 5 platforms');
}

// ============================================================================
// 3. Gemini & Antigravity Cleaned OpenAPI-Subset Schema Validation
// ============================================================================
const FORBIDDEN_OPENAPI_SUBSET_KEYS = new Set([
  '$schema',
  '$id',
  '$ref',
  '$comment',
  '$defs',
  'definitions',
  'additionalProperties',
  'propertyNames',
  'patternProperties',
  'dependentRequired',
  'dependentSchemas',
  'if',
  'then',
  'else',
  'not',
  'examples',
  'minContains',
  'maxContains',
  'uniqueItems',
  'contentEncoding',
  'contentMediaType',
  'const',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'oneOf',
  'anyOf',
  'allOf',
  'default',
  'parametersJsonSchema',
]);

function checkCleanOpenApiSubsetSchema(schemaNode, fileLabel, jsonPath) {
  if (!schemaNode || typeof schemaNode !== 'object') return 0;
  if (Array.isArray(schemaNode)) {
    let issues = 0;
    schemaNode.forEach((item, idx) => {
      issues += checkCleanOpenApiSubsetSchema(item, fileLabel, `${jsonPath}[${idx}]`);
    });
    return issues;
  }

  let issues = 0;
  for (const [key, value] of Object.entries(schemaNode)) {
    if (FORBIDDEN_OPENAPI_SUBSET_KEYS.has(key)) {
      addError('schema-clean', `${fileLabel} at ${jsonPath}.${key}: forbidden OpenAPI-subset keyword "${key}"`);
      issues += 1;
    }
    if (key === 'type' && Array.isArray(value)) {
      addError('schema-clean', `${fileLabel} at ${jsonPath}.type: array type ${JSON.stringify(value)} is forbidden (use scalar type + nullable)`);
      issues += 1;
    }
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [propName, propSchema] of Object.entries(value)) {
        issues += checkCleanOpenApiSubsetSchema(propSchema, fileLabel, `${jsonPath}.properties.${propName}`);
      }
    } else if (key === 'items') {
      issues += checkCleanOpenApiSubsetSchema(value, fileLabel, `${jsonPath}.items`);
    }
  }
  return issues;
}

let cleanSchemaIssues = 0;
for (const [label, doc] of [
  ['plugins/gemini/gemini-tools.json', geminiTools],
  ['plugins/antigravity/antigravity-tools.json', antigravityTools],
]) {
  const buckets = Array.isArray(doc?.tools) ? doc.tools : [];
  for (const [bucketIdx, bucket] of buckets.entries()) {
    const decls = Array.isArray(bucket?.functionDeclarations) ? bucket.functionDeclarations : [];
    for (const [fnIdx, fn] of decls.entries()) {
      if (fn?.parameters) {
        cleanSchemaIssues += checkCleanOpenApiSubsetSchema(
          fn.parameters,
          label,
          `tools[${bucketIdx}].functionDeclarations[${fnIdx}](${fn.name ?? 'unnamed'}).parameters`,
        );
      }
    }
  }
}
if (cleanSchemaIssues === 0 && geminiTools && antigravityTools) {
  recordPass('Gemini & Antigravity OpenAPI-subset schema cleanliness across all buckets (0 forbidden keywords, 0 array types)');
}

// ============================================================================
// 4. ChatGPT OpenAPI 3.1.0 & Global Secret Sweep
// ============================================================================
const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'head', 'trace']);

function validateOpenApiDoc(doc, label) {
  let ok = true;
  if (!doc || typeof doc !== 'object') {
    addError('openapi', `${label}: document is not an object`);
    return false;
  }
  if (doc.openapi !== '3.1.0') {
    addError('openapi', `${label}: expected openapi === "3.1.0", got ${JSON.stringify(doc.openapi)}`);
    ok = false;
  }
  if (!doc.info || typeof doc.info.title !== 'string' || !doc.info.title.trim() || typeof doc.info.version !== 'string' || !doc.info.version.trim()) {
    addError('openapi', `${label}: missing valid info.title or info.version`);
    ok = false;
  }
  if (!Array.isArray(doc.servers) || doc.servers.length === 0 || typeof doc.servers[0]?.url !== 'string' || !/^https?:\/\//.test(doc.servers[0].url)) {
    addError('openapi', `${label}: servers[0].url must be a valid http(s) URL`);
    ok = false;
  }
  if (!doc.paths || typeof doc.paths !== 'object') {
    addError('openapi', `${label}: missing paths object`);
    return false;
  }

  const opCount = countOpenApiOperations(doc);
  if (opCount < 18 || opCount > 30) {
    addError('openapi', `${label}: operation count must be between 18 and 30 (ChatGPT cap), got ${opCount}`);
    ok = false;
  }

  const seenOpIds = new Set();
  for (const [routePath, pathItem] of Object.entries(doc.paths)) {
    if (!pathItem || typeof pathItem !== 'object') continue;
    const pathParams = Array.isArray(pathItem.parameters) ? pathItem.parameters : [];
    const expectedPathParams = [...routePath.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);

    for (const [methodKey, op] of Object.entries(pathItem)) {
      const method = methodKey.toLowerCase();
      if (!HTTP_METHODS.has(method) || !op || typeof op !== 'object') continue;

      if (typeof op.operationId !== 'string' || !op.operationId.trim()) {
        addError('openapi', `${label}: ${method.toUpperCase()} ${routePath} missing operationId`);
        ok = false;
      } else if (seenOpIds.has(op.operationId)) {
        addError('openapi', `${label}: duplicate operationId "${op.operationId}"`);
        ok = false;
      } else {
        seenOpIds.add(op.operationId);
      }

      if (typeof op['x-openai-isConsequential'] !== 'boolean') {
        addError('openapi', `${label}: ${method.toUpperCase()} ${routePath} (${op.operationId}) missing boolean x-openai-isConsequential`);
        ok = false;
      }

      if (typeof op.operationId === 'string' && canonicalToolByName.has(op.operationId)) {
        const canonicalTool = canonicalToolByName.get(op.operationId);
        if (op['x-openai-isConsequential'] !== canonicalTool.consequential) {
          addError(
            'openapi',
            `${label}: canonical operation "${op.operationId}" x-openai-isConsequential must be ${canonicalTool.consequential}, got ${JSON.stringify(op['x-openai-isConsequential'])}`,
          );
          ok = false;
        }
        if (method !== canonicalTool.httpMethod.toLowerCase()) {
          addError(
            'openapi',
            `${label}: canonical operation "${op.operationId}" HTTP method must be ${canonicalTool.httpMethod}, got ${method.toUpperCase()}`,
          );
          ok = false;
        }
        if (routePath !== canonicalTool.httpPath) {
          addError(
            'openapi',
            `${label}: canonical operation "${op.operationId}" HTTP path must be "${canonicalTool.httpPath}", got "${routePath}"`,
          );
          ok = false;
        }
      }

      if (method === 'get' && 'requestBody' in op && op.requestBody !== undefined) {
        addError('openapi', `${label}: GET ${routePath} must not declare requestBody`);
        ok = false;
      }

      const combinedParams = [...pathParams, ...(Array.isArray(op.parameters) ? op.parameters : [])];
      for (const pName of expectedPathParams) {
        const declared = combinedParams.find((p) => p && p.name === pName && p.in === 'path' && p.required === true);
        if (!declared) {
          addError('openapi', `${label}: ${method.toUpperCase()} ${routePath} missing required path parameter "{${pName}}"`);
          ok = false;
        }
      }
    }
  }

  for (const toolName of canonicalNames) {
    if (!seenOpIds.has(toolName)) {
      addError('openapi', `${label}: missing canonical tool operationId "${toolName}"`);
      ok = false;
    }
  }

  return ok;
}

const openApiJson = readJson('plugins/chatgpt/openapi.json', 'openapi');
const openApi31Json = readJson('plugins/chatgpt/openapi-3.1.json', 'openapi');
const openApiYamlRaw = readText('plugins/chatgpt/openapi.yaml', 'openapi');
const openApi31YamlRaw = readText('plugins/chatgpt/openapi-3.1.yaml', 'openapi');

let openApiYamlParsed = null;
let openApi31YamlParsed = null;
if (openApiYamlRaw !== null) {
  try {
    openApiYamlParsed = YAML.parse(openApiYamlRaw);
  } catch (err) {
    addError('openapi', `Invalid YAML in plugins/chatgpt/openapi.yaml: ${err instanceof Error ? err.message : String(err)}`);
  }
}
if (openApi31YamlRaw !== null) {
  try {
    openApi31YamlParsed = YAML.parse(openApi31YamlRaw);
  } catch (err) {
    addError('openapi', `Invalid YAML in plugins/chatgpt/openapi-3.1.yaml: ${err instanceof Error ? err.message : String(err)}`);
  }
}

let openApiAllOk = true;
if (!validateOpenApiDoc(openApiJson, 'plugins/chatgpt/openapi.json')) openApiAllOk = false;
if (!validateOpenApiDoc(openApiYamlParsed, 'plugins/chatgpt/openapi.yaml')) openApiAllOk = false;
if (!validateOpenApiDoc(openApi31Json, 'plugins/chatgpt/openapi-3.1.json')) openApiAllOk = false;
if (!validateOpenApiDoc(openApi31YamlParsed, 'plugins/chatgpt/openapi-3.1.yaml')) openApiAllOk = false;

if (openApiJson) {
  const expectedOpenApi = buildOpenApiDocument({
    serverUrl: openApiJson.servers?.[0]?.url ?? 'http://127.0.0.1:4173',
    version: openApiJson.info?.version ?? '0.1.0',
  });
  if (!jsonDeepEqual(openApiJson, expectedOpenApi)) {
    const diff = findFirstJsonDiff(openApiJson, expectedOpenApi, '$');
    addError('openapi', `plugins/chatgpt/openapi.json drifted from live @seedance/server buildOpenApiDocument() (${diff})`);
    openApiAllOk = false;
  }
}

if (openApiJson && openApiYamlParsed && !jsonDeepEqual(openApiJson, openApiYamlParsed)) {
  addError('openapi', 'plugins/chatgpt/openapi.json and plugins/chatgpt/openapi.yaml do not deeply match');
  openApiAllOk = false;
}
if (openApiJson && openApi31Json && !jsonDeepEqual(openApiJson, openApi31Json)) {
  addError('openapi', 'plugins/chatgpt/openapi.json and plugins/chatgpt/openapi-3.1.json do not deeply match');
  openApiAllOk = false;
}
if (openApi31Json && openApi31YamlParsed && !jsonDeepEqual(openApi31Json, openApi31YamlParsed)) {
  addError('openapi', 'plugins/chatgpt/openapi-3.1.json and plugins/chatgpt/openapi-3.1.yaml do not deeply match');
  openApiAllOk = false;
}

if (openApiAllOk) {
  recordPass(`ChatGPT OpenAPI 3.1.0 (${countOpenApiOperations(openApiJson)} ops <= 30, 18 canonical opIds, canonical consequential/route parity & live buildOpenApiDocument() equality)`);
}

// Global secret sweep: zero clientSecret / client_secret across all plugin JSON/YAML/TOML files
function walkForSecretKeys(node, label, jsonPath = '$') {
  let found = 0;
  if (!node || typeof node !== 'object') return 0;
  if (Array.isArray(node)) {
    node.forEach((v, i) => {
      found += walkForSecretKeys(v, label, `${jsonPath}[${i}]`);
    });
    return found;
  }
  for (const [k, v] of Object.entries(node)) {
    if (/^client_?secret$/i.test(k)) {
      addError('security', `${label} at ${jsonPath}.${k}: forbidden secret key "${k}"`);
      found += 1;
    }
    found += walkForSecretKeys(v, label, `${jsonPath}.${k}`);
  }
  return found;
}

let secretViolations = 0;
const manifestSweepFiles = Array.from(
  new Set([
    ...walkFiles(path.join(rootDir, 'plugins'), (_full, name) => /\.(json|ya?ml|toml)$/i.test(name)),
    ...walkFiles(path.join(rootDir, 'workflows'), (_full, name) => /\.(ya?ml|json)$/i.test(name)),
    ...walkFiles(path.join(rootDir, '.agents/skills'), () => true),
    ...(existsFile('.agents/mcp_config.json') ? [path.join(rootDir, '.agents/mcp_config.json')] : []),
  ]),
);
for (const absFile of manifestSweepFiles) {
  const rel = relPath(absFile);
  const content = fs.readFileSync(absFile, 'utf8');
  if (/\bclient_?secret\b/i.test(content)) {
    addError('security', `${rel}: forbidden reference to clientSecret/client_secret detected`);
    secretViolations += 1;
  }
  if (/\.json$/i.test(rel)) {
    try {
      const parsed = JSON.parse(content);
      secretViolations += walkForSecretKeys(parsed, rel);
    } catch {
      // JSON syntax errors are reported by the dedicated JSON checks.
    }
  } else if (/\.ya?ml$/i.test(rel)) {
    try {
      const parsed = YAML.parse(content);
      secretViolations += walkForSecretKeys(parsed, rel);
    } catch {
      // YAML syntax errors are reported elsewhere.
    }
  } else if (/\.toml$/i.test(rel)) {
    try {
      const parsed = parseStrictToml(content, rel);
      secretViolations += walkForSecretKeys(parsed, rel);
    } catch {
      // TOML syntax errors are reported by the dedicated TOML checks.
    }
  } else if (/\.md$/i.test(rel)) {
    const fmMatch = content.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---\n/);
    if (fmMatch) {
      try {
        const parsedFm = YAML.parse(fmMatch[1]);
        secretViolations += walkForSecretKeys(parsedFm, `${rel}#frontmatter`);
      } catch {
        // Frontmatter syntax errors are reported by the SKILL.md check.
      }
    }
  }
}
if (secretViolations === 0) {
  recordPass(`Zero clientSecret/client_secret across all ${manifestSweepFiles.length} plugin, workflow & skill files`);
}

// ============================================================================
// 5. Gemini Extension Manifest & Strict Pure-JS TOML Command Validation
// ============================================================================
const geminiExt = readJson('plugins/gemini/gemini-extension.json', 'gemini');
let geminiOk = true;

if (geminiExt) {
  if (typeof geminiExt.name !== 'string' || !/^[a-z0-9-]+$/.test(geminiExt.name)) {
    addError('gemini', `gemini-extension.json: "name" must match /^[a-z0-9-]+$/, got ${JSON.stringify(geminiExt.name)}`);
    geminiOk = false;
  }
  if (typeof geminiExt.version !== 'string' || !geminiExt.version.trim()) {
    addError('gemini', 'gemini-extension.json: missing non-empty "version"');
    geminiOk = false;
  }
  if (typeof geminiExt.contextFileName !== 'string' || !geminiExt.contextFileName.trim()) {
    addError('gemini', 'gemini-extension.json: missing "contextFileName"');
    geminiOk = false;
  } else {
    const geminiBase = path.resolve(rootDir, 'plugins/gemini');
    const resolvedContext = path.resolve(geminiBase, geminiExt.contextFileName);
    if (path.isAbsolute(geminiExt.contextFileName) || !isContainedWithin(geminiBase, resolvedContext)) {
      addError('gemini', `gemini-extension.json: contextFileName "${geminiExt.contextFileName}" escapes plugins/gemini/ directory`);
      geminiOk = false;
    } else if (!fs.existsSync(resolvedContext) || !fs.statSync(resolvedContext).isFile()) {
      addError('gemini', `gemini-extension.json: contextFileName "${geminiExt.contextFileName}" not found under plugins/gemini/`);
      geminiOk = false;
    }
  }

  const declaredEnvVars = new Set();
  if (!Array.isArray(geminiExt.settings)) {
    addError('gemini', 'gemini-extension.json: missing "settings" array');
    geminiOk = false;
  } else {
    for (const [idx, s] of geminiExt.settings.entries()) {
      if (
        !s ||
        typeof s.name !== 'string' || !s.name.trim() ||
        typeof s.description !== 'string' || !s.description.trim() ||
        typeof s.envVar !== 'string' || !s.envVar.trim() ||
        typeof s.sensitive !== 'boolean'
      ) {
        addError('gemini', `gemini-extension.json: settings[${idx}] must have non-empty name, description, envVar and boolean sensitive`);
        geminiOk = false;
      } else {
        declaredEnvVars.add(s.envVar);
      }
    }
  }

  const BUILTIN_GEMINI_PLACEHOLDERS = new Set(['extensionPath', 'workspacePath', '/']);
  if (!geminiExt.mcpServers || typeof geminiExt.mcpServers !== 'object' || Object.keys(geminiExt.mcpServers).length === 0) {
    addError('gemini', 'gemini-extension.json: missing mcpServers');
    geminiOk = false;
  } else {
    for (const [srvName, srv] of Object.entries(geminiExt.mcpServers)) {
      if (!srv || typeof srv !== 'object') {
        addError('gemini', `gemini-extension.json: mcpServers.${srvName} must be an object`);
        geminiOk = false;
        continue;
      }
      if ('trust' in srv) {
        addError('gemini', `gemini-extension.json: mcpServers.${srvName} must NOT set forbidden "trust" field`);
        geminiOk = false;
      }
      if (Array.isArray(srv.args) && srv.args.some((a) => typeof a === 'string' && a.includes('bin/seedance-studio-mcp.js'))) {
        addError('gemini', `gemini-extension.json: mcpServers.${srvName} must reference packages/mcp/dist/cli.js, not bin/seedance-studio-mcp.js`);
        geminiOk = false;
      }
      if (srv.env && typeof srv.env === 'object') {
        for (const [envKey, envVal] of Object.entries(srv.env)) {
          if (typeof envVal !== 'string') continue;
          for (const match of envVal.matchAll(/\$\{([^}]+)\}/g)) {
            const varName = match[1];
            if (!BUILTIN_GEMINI_PLACEHOLDERS.has(varName) && !declaredEnvVars.has(varName)) {
              addError('gemini', `gemini-extension.json: mcpServers.${srvName}.env.${envKey} uses "\${${varName}}" which is NOT declared in settings[].envVar`);
              geminiOk = false;
            }
          }
        }
      }
    }
  }
} else {
  geminiOk = false;
}

const geminiTomlFiles = walkFiles(path.join(rootDir, 'plugins/gemini/commands'), (_f, name) => name.endsWith('.toml'));
if (geminiTomlFiles.length === 0) {
  addError('gemini', 'No .toml command files found under plugins/gemini/commands/');
  geminiOk = false;
}
if (!geminiTomlFiles.some((f) => path.basename(f) === 'shotlist.toml')) {
  addError('gemini', 'Required command file plugins/gemini/commands/shotlist.toml is missing');
  geminiOk = false;
}
for (const tomlAbs of geminiTomlFiles) {
  const rel = relPath(tomlAbs);
  try {
    const parsed = parseStrictToml(fs.readFileSync(tomlAbs, 'utf8'), rel);
    if (typeof parsed.description !== 'string' || !parsed.description.trim()) {
      addError('gemini', `${rel}: missing non-empty string "description"`);
      geminiOk = false;
    }
    if (typeof parsed.prompt !== 'string' || !parsed.prompt.trim()) {
      addError('gemini', `${rel}: missing non-empty string "prompt"`);
      geminiOk = false;
    }
  } catch (err) {
    addError('gemini', `TOML parse error: ${err instanceof Error ? err.message : String(err)}`);
    geminiOk = false;
  }
}

if (geminiOk) {
  recordPass(`Gemini extension manifest (settings[].envVar verified, no trust key) & ${geminiTomlFiles.length} TOML commands`);
}

// ============================================================================
// 6. Antigravity, Claude, ChatGPT MCP & Kimi Manifest Checks
// ============================================================================
function checkMcpCliArgs(mcpServers, fileLabel, category) {
  let ok = true;
  if (!mcpServers || typeof mcpServers !== 'object' || Object.keys(mcpServers).length === 0) {
    addError(category, `${fileLabel}: missing or empty mcpServers object`);
    return false;
  }
  for (const [name, cfg] of Object.entries(mcpServers)) {
    if (!cfg || typeof cfg !== 'object') {
      addError(category, `${fileLabel}: mcpServers.${name} must be an object`);
      ok = false;
      continue;
    }
    if (Array.isArray(cfg.args)) {
      for (const arg of cfg.args) {
        if (typeof arg === 'string' && arg.includes('bin/seedance-studio-mcp.js')) {
          addError(category, `${fileLabel}: mcpServers.${name} uses deprecated bin/seedance-studio-mcp.js (use packages/mcp/dist/cli.js)`);
          ok = false;
        }
      }
      if (cfg.command === 'node' && isDefaultRoot) {
        const cliArg = cfg.args.find((a) => typeof a === 'string' && a.endsWith('packages/mcp/dist/cli.js'));
        if (cliArg && !cliArg.includes('${') && !existsFile(cliArg)) {
          addError(category, `${fileLabel}: mcpServers.${name} references missing CLI "${cliArg}"`);
          ok = false;
        }
      }
    }
  }
  return ok;
}

let platformConfigsOk = true;

// Antigravity
const wsMcp = readJson('.agents/mcp_config.json', 'antigravity');
const agPlugin = readJson('plugins/antigravity/.antigravity-plugin/plugin.json', 'antigravity');
const agMcp = readJson('plugins/antigravity/mcp_config.json', 'antigravity');
const agHooks = readJson('plugins/antigravity/hooks/hooks.json', 'antigravity');

if (!wsMcp || !checkMcpCliArgs(wsMcp.mcpServers, '.agents/mcp_config.json', 'antigravity')) platformConfigsOk = false;
if (!agMcp || !checkMcpCliArgs(agMcp.mcpServers, 'plugins/antigravity/mcp_config.json', 'antigravity')) platformConfigsOk = false;
if (agPlugin) {
  for (const reqField of ['name', 'version', 'description']) {
    if (typeof agPlugin[reqField] !== 'string' || !agPlugin[reqField].trim()) {
      addError('antigravity', `plugins/antigravity/.antigravity-plugin/plugin.json: missing "${reqField}"`);
      platformConfigsOk = false;
    }
  }
  const agBase = path.resolve(rootDir, 'plugins/antigravity');
  const agRefs = [
    agPlugin.mcpConfig,
    agPlugin.workspaceMcpConfig,
    agPlugin.tools,
    agPlugin.hooks,
    ...(Array.isArray(agPlugin.skills) ? agPlugin.skills : []),
    ...(Array.isArray(agPlugin.agents) ? agPlugin.agents : []),
    ...(Array.isArray(agPlugin.rules) ? agPlugin.rules : []),
  ].filter((x) => typeof x === 'string');
  for (const ref of agRefs) {
    const resolved = path.resolve(agBase, ref);
    if (path.isAbsolute(ref) || !isContainedWithin(rootDir, resolved)) {
      addError('antigravity', `plugins/antigravity/.antigravity-plugin/plugin.json: referenced path "${ref}" escapes workspace root`);
      platformConfigsOk = false;
    } else if (!fs.existsSync(resolved)) {
      addError('antigravity', `plugins/antigravity/.antigravity-plugin/plugin.json: referenced path "${ref}" does not exist`);
      platformConfigsOk = false;
    }
  }
} else {
  platformConfigsOk = false;
}
if (!agHooks || !agHooks.hooks || typeof agHooks.hooks !== 'object') {
  addError('antigravity', 'plugins/antigravity/hooks/hooks.json: missing "hooks" object');
  platformConfigsOk = false;
}

// Claude
const claudePlugin = readJson('plugins/claude/.claude-plugin/plugin.json', 'claude');
const claudeMcp = readJson('plugins/claude/.mcp.json', 'claude');
const claudeDesktop = readJson('plugins/claude/claude_desktop_config.json', 'claude');

if (claudePlugin) {
  for (const reqField of ['name', 'version', 'description']) {
    if (typeof claudePlugin[reqField] !== 'string' || !claudePlugin[reqField].trim()) {
      addError('claude', `plugins/claude/.claude-plugin/plugin.json: missing "${reqField}"`);
      platformConfigsOk = false;
    }
  }
  const claudeBase = path.resolve(rootDir, 'plugins/claude');
  if (typeof claudePlugin.mcpServers === 'string') {
    const resolvedMcp = path.resolve(claudeBase, claudePlugin.mcpServers);
    if (path.isAbsolute(claudePlugin.mcpServers) || !isContainedWithin(claudeBase, resolvedMcp)) {
      addError('claude', `plugins/claude/.claude-plugin/plugin.json: mcpServers path "${claudePlugin.mcpServers}" escapes plugins/claude/ directory`);
      platformConfigsOk = false;
    } else if (!fs.existsSync(resolvedMcp)) {
      addError('claude', `plugins/claude/.claude-plugin/plugin.json: mcpServers path "${claudePlugin.mcpServers}" not found`);
      platformConfigsOk = false;
    }
  }
  if (Array.isArray(claudePlugin.skills)) {
    for (const sDir of claudePlugin.skills) {
      if (typeof sDir !== 'string' || !sDir.trim()) {
        addError('claude', 'plugins/claude/.claude-plugin/plugin.json: skills entry must be a non-empty string');
        platformConfigsOk = false;
        continue;
      }
      const resolvedSkill = path.resolve(claudeBase, sDir);
      if (path.isAbsolute(sDir) || !isContainedWithin(claudeBase, resolvedSkill)) {
        addError('claude', `plugins/claude/.claude-plugin/plugin.json: skills path "${sDir}" escapes plugins/claude/ directory`);
        platformConfigsOk = false;
      } else if (!fs.existsSync(resolvedSkill)) {
        addError('claude', `plugins/claude/.claude-plugin/plugin.json: skills path "${sDir}" not found`);
        platformConfigsOk = false;
      }
    }
  } else {
    addError('claude', 'plugins/claude/.claude-plugin/plugin.json: missing "skills" array');
    platformConfigsOk = false;
  }
  if (!claudePlugin.userConfig || typeof claudePlugin.userConfig !== 'object') {
    addError('claude', 'plugins/claude/.claude-plugin/plugin.json: missing "userConfig" object');
    platformConfigsOk = false;
  }
} else {
  platformConfigsOk = false;
}
if (!claudeMcp || !checkMcpCliArgs(claudeMcp.mcpServers, 'plugins/claude/.mcp.json', 'claude')) platformConfigsOk = false;
if (!claudeDesktop || !checkMcpCliArgs(claudeDesktop.mcpServers, 'plugins/claude/claude_desktop_config.json', 'claude')) platformConfigsOk = false;

// ChatGPT MCP
const chatgptMcp = readJson('plugins/chatgpt/mcp.json', 'chatgpt');
if (!chatgptMcp || !chatgptMcp.mcpServers || !chatgptMcp.mcpServers['seedance-director-studio']?.url?.endsWith('/mcp')) {
  addError('chatgpt', 'plugins/chatgpt/mcp.json: expected mcpServers["seedance-director-studio"].url ending with "/mcp"');
  platformConfigsOk = false;
}

// Kimi Mobile MCP
const kimiMcp = readJson('plugins/kimi-mobile/kimi-mcp.json', 'kimi-mobile');
if (!kimiMcp || !checkMcpCliArgs(kimiMcp.mcpServers, 'plugins/kimi-mobile/kimi-mcp.json', 'kimi-mobile')) {
  platformConfigsOk = false;
} else {
  const endpoints = kimiMcp.moonshot?.endpoints;
  if (!endpoints || !String(endpoints.intl || '').includes('api.moonshot.ai') || !String(endpoints.cn || '').includes('api.moonshot.cn')) {
    addError('kimi-mobile', 'plugins/kimi-mobile/kimi-mcp.json: must declare both api.moonshot.ai and api.moonshot.cn endpoints');
    platformConfigsOk = false;
  }
}

if (platformConfigsOk) {
  recordPass('Antigravity, Claude, ChatGPT & Kimi K Mobile manifests and MCP configs valid');
}

// ============================================================================
// 7. All SKILL.md YAML Frontmatter Validation
// ============================================================================
const skillFiles = [
  ...walkFiles(path.join(rootDir, '.agents/skills'), (_f, name) => name === 'SKILL.md'),
  ...walkFiles(path.join(rootDir, 'plugins'), (_f, name) => name === 'SKILL.md'),
];

let skillsOk = true;
if (skillFiles.length < 4) {
  addError('skills', `Expected at least 4 SKILL.md files (workspace + claude + gemini + kimi-mobile), found ${skillFiles.length}`);
  skillsOk = false;
}

for (const skillAbs of skillFiles) {
  const rel = relPath(skillAbs);
  const raw = fs.readFileSync(skillAbs, 'utf8').replace(/\r\n/g, '\n');
  const match = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!match) {
    addError('skills', `${rel}: missing valid YAML frontmatter delimited by "---"`);
    skillsOk = false;
    continue;
  }
  const [, frontmatterRaw, body] = match;
  let fm;
  try {
    fm = YAML.parse(frontmatterRaw);
  } catch (err) {
    addError('skills', `${rel}: invalid YAML frontmatter: ${err instanceof Error ? err.message : String(err)}`);
    skillsOk = false;
    continue;
  }
  const parentDir = path.basename(path.dirname(skillAbs));
  if (!fm || typeof fm.name !== 'string' || !/^[a-z0-9-]+$/.test(fm.name)) {
    addError('skills', `${rel}: frontmatter "name" must match /^[a-z0-9-]+$/, got ${JSON.stringify(fm?.name)}`);
    skillsOk = false;
  } else if (fm.name !== parentDir) {
    addError('skills', `${rel}: frontmatter name "${fm.name}" does not match parent folder "${parentDir}"`);
    skillsOk = false;
  }
  if (!fm || typeof fm.description !== 'string' || !fm.description.trim()) {
    addError('skills', `${rel}: frontmatter missing non-empty "description"`);
    skillsOk = false;
  }
  if (!body || !body.trim()) {
    addError('skills', `${rel}: Markdown body after frontmatter is empty`);
    skillsOk = false;
  }
}

if (skillsOk) {
  recordPass(`All ${skillFiles.length} SKILL.md files pass YAML frontmatter & body validation`);
}

// ============================================================================
// 8. Recursive Workflows Discovery, Schema, DAG, Canonical Tool & Permission Validation
// ============================================================================
const workflowsRoot = path.join(rootDir, 'workflows');
const workflowFiles = walkFiles(workflowsRoot, (_f, name) => /\.sdworkflow\.(ya?ml|json)$/i.test(name));

let workflowsOk = true;
const expectedBuiltinIds = BUILTIN_WORKFLOWS.map((w) => w.metadata.id);
const seenWorkflowIds = new Map();

function collectNestedSteps(step, out = []) {
  if (!step || typeof step !== 'object') return out;
  out.push(step);
  if (step.type === 'parallel_map' && step.step) {
    collectNestedSteps(step.step, out);
  } else if (step.type === 'branch') {
    if (Array.isArray(step.cases)) {
      for (const c of step.cases) {
        if (c && c.step) collectNestedSteps(c.step, out);
      }
    }
    if (step.default) collectNestedSteps(step.default, out);
  }
  return out;
}

if (workflowFiles.length < 11) {
  addError('workflows', `Expected at least 11 workflow files (10 built-ins + >=1 custom), found ${workflowFiles.length}`);
  workflowsOk = false;
}

for (const wfAbs of workflowFiles) {
  const rel = relPath(wfAbs);
  const raw = fs.readFileSync(wfAbs, 'utf8');
  const parsed = parseWorkflowManifest(raw);
  if (!parsed.valid || !parsed.definition) {
    for (const se of parsed.schemaErrors) {
      addError('workflows', `${rel}: schema error at "${se.path}": ${se.message}`);
    }
    for (const dd of parsed.dagDiagnostics) {
      addError('workflows', `${rel}: DAG diagnostic [${dd.code}]: ${dd.message}`);
    }
    workflowsOk = false;
    continue;
  }

  const def = parsed.definition;
  const dag = validateWorkflowDag(def);
  if (!dag.valid || dag.diagnostics.length > 0) {
    for (const dd of dag.diagnostics) {
      addError('workflows', `${rel}: DAG error [${dd.code}]: ${dd.message}`);
    }
    workflowsOk = false;
  }

  const wfId = def.metadata.id;
  if (seenWorkflowIds.has(wfId)) {
    addError('workflows', `${rel}: duplicate workflow metadata.id "${wfId}" (already defined in ${seenWorkflowIds.get(wfId)})`);
    workflowsOk = false;
  } else {
    seenWorkflowIds.set(wfId, rel);
  }

  const permSet = new Set(def.permissions);
  for (const topStep of def.steps) {
    const allSteps = collectNestedSteps(topStep);
    for (const s of allSteps) {
      if (s.type === 'builtin_tool') {
        if (!s.tool || !canonicalNameSet.has(s.tool)) {
          addError('workflows', `${rel}: step "${s.id}" references unknown builtin_tool "${s.tool}" (must be one of the 18 canonical tools)`);
          workflowsOk = false;
        }
      }
      const reqPerm = getRequiredStepPermission(s);
      if (reqPerm) {
        const satisfied =
          permSet.has(reqPerm) || (s.type === 'llm_step' && permSet.has('project:write'));
        if (!satisfied) {
          addError('workflows', `${rel}: step "${s.id}" (${s.type}) requires permission "${reqPerm}" which is missing from permissions`);
          workflowsOk = false;
        }
      }
    }
  }

  if (def.hooks && Object.values(def.hooks).some((v) => v !== undefined && v !== null)) {
    if (!permSet.has('hooks:prompt_transform')) {
      addError('workflows', `${rel}: workflow declares hooks but is missing required permission "hooks:prompt_transform"`);
      workflowsOk = false;
    }
  }
}

// Verify all 10 built-in workflows exist at top-level workflows/<id>.sdworkflow.yaml with builtIn: true
for (const builtinId of expectedBuiltinIds) {
  const expectedRel = `workflows/${builtinId}.sdworkflow.yaml`;
  if (!existsFile(expectedRel)) {
    addError('workflows', `Missing required top-level built-in workflow file: ${expectedRel}`);
    workflowsOk = false;
  } else {
    const parsed = parseWorkflowManifest(fs.readFileSync(path.join(rootDir, expectedRel), 'utf8'));
    if (parsed.valid && parsed.definition) {
      if (parsed.definition.metadata.id !== builtinId) {
        addError('workflows', `${expectedRel}: metadata.id must be "${builtinId}", got "${parsed.definition.metadata.id}"`);
        workflowsOk = false;
      }
      if (parsed.definition.metadata.builtIn !== true) {
        addError('workflows', `${expectedRel}: built-in workflow MUST set metadata.builtIn: true`);
        workflowsOk = false;
      }
    }
  }
}

// Verify sample custom workflow exists with builtIn: false
const customSampleRel = 'workflows/custom/music-video-director.sdworkflow.yaml';
if (!existsFile(customSampleRel)) {
  addError('workflows', `Missing required sample custom workflow: ${customSampleRel}`);
  workflowsOk = false;
} else {
  const parsed = parseWorkflowManifest(fs.readFileSync(path.join(rootDir, customSampleRel), 'utf8'));
  if (parsed.valid && parsed.definition && parsed.definition.metadata.builtIn !== false) {
    addError('workflows', `${customSampleRel}: custom workflow MUST set metadata.builtIn: false`);
    workflowsOk = false;
  }
}

if (workflowsOk) {
  recordPass(`All ${workflowFiles.length} workflows (10 built-ins + ${workflowFiles.length - 10} custom) pass schema, DAG, canonical-tool & permission checks`);
}

// ============================================================================
// Final Report & Exit Code
// ============================================================================
console.log(`Seedance Director Studio — Plugin, Skill & Workflow Validation`);
console.log(`Root: ${rootDir}`);
console.log('');

for (const pass of passedChecks) {
  console.log(`  PASS  ${pass}`);
}

if (errors.length > 0) {
  console.error('');
  console.error(`Validation FAILED with ${errors.length} error(s):`);
  for (const err of errors) {
    console.error(`  FAIL  ${err}`);
  }
  process.exit(1);
}

console.log('');
console.log(`Validation PASSED (${passedChecks.length} check groups, 0 errors).`);
process.exit(0);
