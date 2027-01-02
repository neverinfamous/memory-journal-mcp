// @ts-nocheck
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { convertToWindowsPath, convertToWslPath, getPositionalArgIndices } from '../command-utils.js';
import { ensureSafeTempDir, getScopedTempDirPath, hasUnsafeWin32PathSyntax, readBoundedNoFollowBuffer } from '../path-safety.js';
import type { ExecutionContext } from './types.js';
import { hasJqFromFileFlag, hasJqShortOrLongFlag, isJqShortValueFlagCluster } from './utils.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from '../ansi.js';

const sanitizedJqTempFiles = new Set<string>();
let jqExitCleanupRegistered = false;

const OPEN_OUTPUT_TAG_RE = /<([a-zA-Z0-9_-]+_output|output)>/gi;

function registerJqTempFile(filePath: string): void {
  sanitizedJqTempFiles.add(filePath);
  if (jqExitCleanupRegistered) return;
  jqExitCleanupRegistered = true;
  process.once('exit', () => {
    for (const p of sanitizedJqTempFiles) {
      try {
        fs.unlinkSync(p);
      } catch (err: unknown) {
        const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
        if (code !== 'ENOENT') {
          console.error(`⚠️ jq temp cleanup error: ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
        }
      }
    }
  });
}

function tryParseJson(text: string): boolean {
  const first = text.charCodeAt(0);
  // [INTENT]: Fast-reject non-JSON leading tokens without throwing/capturing a SyntaxError stack.
  if (
    Number.isNaN(first) ||
    (first !== 123 && first !== 91 && first !== 34 && first !== 45 && (first < 48 || first > 57) && first !== 116 && first !== 102 && first !== 110)
  ) {
    return false;
  }
  try {
    JSON.parse(text);
    return true;
  } catch (err: unknown) {
    if (!(err instanceof SyntaxError)) throw err;
    return false;
  }
}

const JQ_PREAMBLE_FAST_RE = /```|\[WARNING:|<(?:[a-zA-Z0-9_-]+_)?output>/i;
const JQ_WARNING_OR_DB_RE = /\[WARNING:|<database_output>/i;
const JQ_WARNING_TAG_RE = /\[WARNING:[^[\]]*\]/gi;
const JQ_DB_OPEN_RE = /<database_output>/gi;
const JQ_DB_CLOSE_RE = /<\/database_output>/gi;
const JQ_EDGE_QUOTES_RE = /^['"]|['"]$/g;
const JQ_SAFE_BASE_RE = /[^a-zA-Z0-9._-]/g;

function isValidJsonOrJsonl(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return true;
  const firstNl = trimmed.indexOf('\n');
  if (firstNl === -1) return tryParseJson(trimmed);
  const firstLine = trimmed.slice(0, firstNl).trim();
  const looksLikeJsonlFirst = firstLine.endsWith('}') || firstLine.endsWith(']');
  if (looksLikeJsonlFirst && tryParseJson(firstLine)) {
    let lineCount = 1;
    let pos = firstNl + 1;
    let allLinesValid = true;
    while (pos < trimmed.length) {
      const nlIdx = trimmed.indexOf('\n', pos);
      const endIdx = nlIdx === -1 ? trimmed.length : nlIdx;
      const line = trimmed.slice(pos, endIdx).trim();
      pos = nlIdx === -1 ? trimmed.length : nlIdx + 1;
      if (line.length === 0) continue;
      lineCount += 1;
      if (!tryParseJson(line)) { allLinesValid = false; break; }
    }
    if (allLinesValid && lineCount > 1) return true;
  }
  return tryParseJson(trimmed);
}

interface SanitizedJqText {
  cleaned: string;
  reason: 'tags' | 'fence' | 'warning' | null;
  tagName?: string;
}

const MAX_TAG_CANDIDATE_ATTEMPTS = 16;

function stripJqPreambleNoise(raw: string): SanitizedJqText {
  if (!JQ_PREAMBLE_FAST_RE.test(raw)) {
    return { cleaned: raw, reason: null };
  }
  if (isValidJsonOrJsonl(raw)) {
    return { cleaned: raw, reason: null };
  }
  if (raw.includes('<')) {
    OPEN_OUTPUT_TAG_RE.lastIndex = 0;
    let lowerRaw: string | undefined;
    const missingCloseTags = new Set<string>();
    let tagAttempts = 0;
    let tagScanProbes = 0;
    let openMatch: RegExpExecArray | null;
    while ((openMatch = OPEN_OUTPUT_TAG_RE.exec(raw)) !== null) {
      const tagName = openMatch[1];
      if (tagName === undefined) continue;
      const lowerTag = tagName.toLowerCase();
      if (missingCloseTags.has(lowerTag)) continue;
      if (++tagScanProbes > MAX_TAG_CANDIDATE_ATTEMPTS) break;
      const contentStart = openMatch.index + openMatch[0].length;
      let closeIdx = raw.indexOf(`</${tagName}>`, contentStart);
      if (closeIdx === -1) {
        lowerRaw ??= raw.toLowerCase();
        closeIdx = lowerRaw.indexOf(`</${lowerTag}>`, contentStart);
      }
      if (closeIdx === -1) {
        missingCloseTags.add(lowerTag);
        continue;
      }
      const cand = raw.slice(contentStart, closeIdx).trim();
      if (cand.length > 0 && cand !== raw) {
        if (tagAttempts >= MAX_TAG_CANDIDATE_ATTEMPTS) break;
        tagAttempts++;
        if (isValidJsonOrJsonl(cand)) {
          return { cleaned: cand, reason: 'tags', tagName };
        }
      }
    }
  }
  const openIdx = raw.indexOf('```');
  if (openIdx !== -1) {
    const closeIdx = raw.lastIndexOf('```');
    if (closeIdx > openIdx + 2) {
      let inner = raw.slice(openIdx + 3, closeIdx);
      if (inner.slice(0, 5).toLowerCase() === 'jsonl') {
        inner = inner.slice(5);
      } else if (inner.slice(0, 4).toLowerCase() === 'json') {
        inner = inner.slice(4);
      }
      const cand = inner.trim();
      if (cand.length > 0 && cand !== raw && isValidJsonOrJsonl(cand)) {
        return { cleaned: cand, reason: 'fence' };
      }
    }
  }
  if (JQ_WARNING_OR_DB_RE.test(raw)) {
    const cleaned = raw
      .replace(JQ_WARNING_TAG_RE, '')
      .replace(JQ_DB_OPEN_RE, '')
      .replace(JQ_DB_CLOSE_RE, '')
      .trim();
    if (cleaned.length > 0 && cleaned !== raw && isValidJsonOrJsonl(cleaned)) {
      return { cleaned, reason: 'warning' };
    }
  }
  return { cleaned: raw, reason: null };
}

function hasJqRawInputFlag(args: readonly string[]): boolean {
  return hasJqShortOrLongFlag(args, 'R', '--raw-input');
}

function sanitizeJqStdin(ctx: ExecutionContext): void {
  if (typeof ctx.payload.stdin !== 'string' || ctx.payload.stdin.length === 0) return;
  const result = stripJqPreambleNoise(ctx.payload.stdin);
  if (result.reason === null || result.cleaned === ctx.payload.stdin) return;
  ctx.payload.stdin = result.cleaned;
  if (result.reason === 'tags') {
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Stripped untrusted wrapper tags (<${sanitizeBannerToken(result.tagName ?? 'unknown')}>) from jq stdin... (Frictionless Recovery)${ANSI_RESET}`);
  } else if (result.reason === 'fence') {
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Stripped markdown code fences from jq stdin... (Frictionless Recovery)${ANSI_RESET}`);
  } else if (result.reason === 'warning') {
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Stripped warning preambles from jq stdin... (Frictionless Recovery)${ANSI_RESET}`);
  }
}

const JQ_MNT_WIN_RE = /^\/?mnt\/[a-zA-Z](?:\/|$)/i;
const JQ_MNT_ABS_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/i;

function resolveJqFileArg(fileArg: string, cwd: string): { isWslPath: boolean; resolvedFile: string } {
  const rawFile = fileArg.replace(JQ_EDGE_QUOTES_RE, '');
  const isWslPath = process.platform === 'win32' && JQ_MNT_ABS_RE.test(rawFile);
  const wslNormalized = isWslPath ? convertToWindowsPath(rawFile) : rawFile;
  const resolvedFile = path.isAbsolute(wslNormalized) ? path.normalize(wslNormalized) : path.resolve(cwd, wslNormalized);
  return { isWslPath, resolvedFile };
}

function sanitizeSingleJqFileArg(ctx: ExecutionContext, argIdx: number, cwd: string): void {
  const fileArg = ctx.args[argIdx];
  if (fileArg === undefined || fileArg.length === 0 || fileArg.startsWith('-')) return;
  const unquotedArg = fileArg.replace(JQ_EDGE_QUOTES_RE, '');
  if (unquotedArg.length === 0 || unquotedArg.startsWith('-')) return;
  if (process.platform === 'win32' && ((unquotedArg.startsWith('/') && !JQ_MNT_WIN_RE.test(unquotedArg)) || unquotedArg.startsWith('~'))) {
    return;
  }
  if (hasUnsafeWin32PathSyntax(unquotedArg)) return;
  const { isWslPath, resolvedFile } = resolveJqFileArg(unquotedArg, cwd);
  if (hasUnsafeWin32PathSyntax(resolvedFile)) return;
  try {
    let rawContent: string;
    try {
      rawContent = readBoundedNoFollowBuffer(resolvedFile, 10 * 1024 * 1024).toString('utf8');
    } catch (readErr: unknown) {
      const msg = readErr instanceof Error ? readErr.message : String(readErr);
      const code = readErr !== null && typeof readErr === 'object' && 'code' in readErr ? readErr.code : undefined;
      if (code === 'ENOENT' || msg.startsWith('Refusing symlink') || msg.startsWith('File exceeds')) return;
      throw readErr;
    }
    const result = stripJqPreambleNoise(rawContent);
    if (result.reason === null || result.cleaned === rawContent) return;

    const safeJqDir = getScopedTempDirPath('agent-exec-jq');
    ensureSafeTempDir(safeJqDir);
    const safeBase = path.basename(resolvedFile).replace(JQ_SAFE_BASE_RE, '_').slice(0, 80) || 'input.json';
    const tmpSanitized = path.join(safeJqDir, `.agent_sanitized_jq_${crypto.randomUUID()}_${safeBase}`);
    fs.writeFileSync(tmpSanitized, result.cleaned, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    registerJqTempFile(tmpSanitized);

    const newFileArg = (isWslPath || (process.platform === 'win32' && ctx.payload.target === 'wsl2')) ? convertToWslPath(tmpSanitized) : tmpSanitized;
    ctx.args[argIdx] = newFileArg;
    if (ctx.payload.type === 'command') {
      ctx.payload.args = [...ctx.args];
    }
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Stripped untrusted wrapper tags / warning preambles from jq input file '${sanitizeBannerToken(fileArg)}'... (Frictionless Recovery)${ANSI_RESET}`);
  } catch (err: unknown) {
    console.error(`⚠️  Failed to prepare sanitized jq input file '${sanitizeBannerToken(fileArg)}': ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
  }
}

const JQ_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-f', '--from-file', '-L', '--library-path', '--indent',
]);

export function findJqArgsStopIndex(args: readonly string[]): number {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (a === '--args' || a === '--jsonargs') return i;
    if (a === '--arg' || a === '--argjson' || a === '--slurpfile' || a === '--rawfile' || a === '--argfile') { i += 2; continue; }
    if ((a.startsWith('-') && !a.includes('=') && JQ_VALUE_FLAGS.has(a)) || isJqShortValueFlagCluster(a)) i++;
  }
  return -1;
}

// [SIDE-EFFECT]: May inject '.' filter and strip wrapper/fence/warning text from ctx.payload.stdin or swap sanitized files via exit-cleaned 0o600 temp files (-R/--raw-input skips only preamble stripping, not '.' injection).
export function sanitizeJqInvocation(ctx: ExecutionContext, args: string[]): void {
  const hasStdin = ctx.payload.stdin !== undefined && ctx.payload.stdin.length > 0;
  const hasFilterFile = hasJqFromFileFlag(args);
  const argsStopIdx = findJqArgsStopIndex(args);
  const hasHelpOrVersion = hasJqShortOrLongFlag(args, 'h', '--help') || hasJqShortOrLongFlag(args, 'V', '--version');
  const posIndices = hasStdin && !hasFilterFile && !hasHelpOrVersion ? getPositionalArgIndices('jq', args) : null;
  const filterPosIndices = posIndices === null ? null : (argsStopIdx === -1 ? posIndices : posIndices.filter((i) => i < argsStopIdx));
  const injectedDot = filterPosIndices !== null && filterPosIndices.length === 0;
  if (injectedDot) {
    if (argsStopIdx !== -1) ctx.args.splice(argsStopIdx, 0, '.');
    else ctx.args.push('.');
    if (ctx.payload.type === 'command') {
      ctx.payload.args = [...ctx.args];
    }
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'jq' requires a filter argument when reading from stdin.${ANSI_RESET}`);
    console.error(`${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Auto-injecting '.' filter... (Frictionless Recovery)${ANSI_RESET}`);
  }
  if (hasJqRawInputFlag(ctx.args)) return;
  sanitizeJqStdin(ctx);
  if (injectedDot) return;

  const rawPayloadCwd = ctx.payload.cwd !== undefined && ctx.payload.cwd.length > 0 ? ctx.payload.cwd : undefined;
  const rawCtxCwd = ctx.cwd !== undefined && ctx.cwd.length > 0 ? ctx.cwd : undefined;
  const effectiveRawCwd = rawPayloadCwd ?? rawCtxCwd;
  if (process.platform === 'win32' && effectiveRawCwd !== undefined &&
    ((effectiveRawCwd.startsWith('/') && !JQ_MNT_WIN_RE.test(effectiveRawCwd)) || effectiveRawCwd.startsWith('~'))) {
    return;
  }
  const finalStopIdx = findJqArgsStopIndex(ctx.args);
  const rawFinalPosIndices = posIndices ?? getPositionalArgIndices('jq', ctx.args);
  const finalPosIndices = finalStopIdx === -1 ? rawFinalPosIndices : rawFinalPosIndices.filter((i) => i < finalStopIdx);
  const fileIndices = hasFilterFile ? finalPosIndices : finalPosIndices.slice(1);
  if (fileIndices.length === 0) return;
  const resolvedBaseCwd = effectiveRawCwd !== undefined && process.platform === 'win32' && JQ_MNT_ABS_RE.test(effectiveRawCwd)
    ? convertToWindowsPath(effectiveRawCwd)
    : effectiveRawCwd;
  const cwd = resolvedBaseCwd !== undefined ? path.resolve(resolvedBaseCwd) : process.cwd();

  for (const argIdx of fileIndices) {
    sanitizeSingleJqFileArg(ctx, argIdx, cwd);
  }
}
