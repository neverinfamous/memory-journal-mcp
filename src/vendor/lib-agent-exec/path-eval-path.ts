// @ts-nocheck
import path from 'node:path';
import { convertToWslPath } from './command-utils.js';
import { hasUnsafeWin32PathSyntax, isPathContained, isRealPathContained } from './path-safety.js';
import {
  BARREL_CANDIDATES,
  CANDIDATE_EXTENSIONS,
  CANDIDATE_EXTENSION_SET,
  JS_MODULE_EXTS,
  TS_MODULE_EXTS,
  altModuleExtensions,
  cachedDirentMap,
  createPathProbeCache,
  formatHealedPath,
  isDirectoryPath,
  isFilePath,
  normalizeMntPathForHost,
  statPathKind,
  type PathProbeCache,
} from './path-healer.js';
import { findNeighborFilePath } from './path-neighbor.js';
import { resolveBuildSrcSwap, resolvePathWithDirectorySynonyms } from './path-synonym.js';

type HealTarget = 'windows' | 'wsl2';

interface EvalPathContext {
  rawFilePath: string;
  resolvedPath: string;
  isWslPath: boolean;
  isWindowsDrivePath: boolean;
  target: HealTarget | undefined;
  allowDirs: boolean;
  cwd: string;
  cache: PathProbeCache;
}

const EVAL_POSIX_MNT_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/i;
const EVAL_WIN_DRIVE_RE = /^[a-zA-Z]:[/\\]/;
const EVAL_TRAIL_SEP_RE = /[\\/]+$/;
const EVAL_CODE_EXT_RE = /\.(?:ts|js|tsx|jsx|mjs|cjs)$/i;
const EVAL_TRAIL_CHAR_RE = /[\\/]$/;
const EVAL_SHELL_META_RE = /[$`{}|;&<>\n\r]|\\[$()*?&!`]/;

export function isPosixSystemPath(rawPath: string): boolean {
  return rawPath.startsWith('/') && !EVAL_POSIX_MNT_RE.test(rawPath);
}

function cleanRaw(raw: string): string {
  return raw.replace(EVAL_TRAIL_SEP_RE, '');
}

function buildEvalPathContext(
  rawFilePath: string,
  cwd: string,
  target: HealTarget | undefined,
  allowDirs: boolean,
  cache: PathProbeCache,
): EvalPathContext {
  const hostCwd = normalizeMntPathForHost(cwd);
  const isWslPath = target === 'wsl2' || EVAL_POSIX_MNT_RE.test(rawFilePath);
  const isWindowsDrivePath = EVAL_WIN_DRIVE_RE.test(rawFilePath);
  const wslNormalized = isWslPath ? normalizeMntPathForHost(rawFilePath) : rawFilePath;
  const resolvedPath = path.isAbsolute(wslNormalized) ? path.normalize(wslNormalized) : path.resolve(hostCwd, wslNormalized);
  return { rawFilePath, resolvedPath, isWslPath, isWindowsDrivePath, target, allowDirs, cwd: hostCwd, cache };
}

function toWslOrDisplay(absPath: string, display: string, ctx: EvalPathContext, slashSource: string): string {
  if (ctx.target === 'wsl2' && (ctx.isWindowsDrivePath || slashSource.includes('\\'))) return convertToWslPath(absPath);
  return display;
}

function healExistingEvalPath(ctx: EvalPathContext): string | null | undefined {
  if (statPathKind(ctx.resolvedPath, ctx.cache) === null) return undefined;
  if (ctx.target === 'wsl2' && (ctx.isWindowsDrivePath || ctx.rawFilePath.includes('\\'))) {
    const converted = convertToWslPath(ctx.resolvedPath);
    return converted === ctx.rawFilePath ? null : converted;
  }
  return null;
}

function firstBarrelDisplay(ctx: EvalPathContext, resolvedWithoutExt: string, withoutExt: string): string | null {
  cachedDirentMap(resolvedWithoutExt, ctx.cache);
  for (const barrel of BARREL_CANDIDATES) {
    const barrelFile = path.join(resolvedWithoutExt, barrel);
    if (!isFilePath(barrelFile, ctx.cache) || !isRealPathContained(barrelFile, ctx.cwd, ctx.cache.realpaths, ctx.cache)) continue;
    const sep = withoutExt.includes('\\') ? '\\' : '/';
    return toWslOrDisplay(barrelFile, `${withoutExt}${sep}${barrel}`, ctx, withoutExt);
  }
  return null;
}

function healEvalBarrel(ctx: EvalPathContext): string | null {
  const extMatch = ctx.rawFilePath.match(EVAL_CODE_EXT_RE);
  if (extMatch === null) return null;
  const withoutExt = ctx.rawFilePath.slice(0, -extMatch[0].length);
  if (withoutExt.length === 0 || EVAL_TRAIL_CHAR_RE.test(withoutExt)) return null;
  const resolvedWithoutExt = ctx.resolvedPath.slice(0, -extMatch[0].length);
  if (!isPathContained(resolvedWithoutExt, ctx.cwd) || !isDirectoryPath(resolvedWithoutExt, ctx.cache) || !isRealPathContained(resolvedWithoutExt, ctx.cwd, ctx.cache.realpaths, ctx.cache)) return null;
  if (ctx.allowDirs) return toWslOrDisplay(resolvedWithoutExt, withoutExt, ctx, withoutExt);
  const barrelHit = firstBarrelDisplay(ctx, resolvedWithoutExt, withoutExt);
  return barrelHit;
}

function healEvalAddedExtension(ctx: EvalPathContext): string | null {
  if (ctx.allowDirs && EVAL_TRAIL_CHAR_RE.test(ctx.rawFilePath)) return null;
  const clean = cleanRaw(ctx.rawFilePath);
  const cleanResolved = ctx.resolvedPath.replace(EVAL_TRAIL_SEP_RE, '');
  if (!isPathContained(cleanResolved, ctx.cwd)) return null;
  const existingExt = path.extname(cleanResolved).toLowerCase();
  if (existingExt.length > 0 && (CANDIDATE_EXTENSION_SET.has(existingExt) || JS_MODULE_EXTS.has(existingExt) || TS_MODULE_EXTS.has(existingExt))) {
    return null;
  }
  cachedDirentMap(path.dirname(cleanResolved), ctx.cache);
  for (const ext of CANDIDATE_EXTENSIONS) {
    const candidate = cleanResolved + ext;
    if (!isFilePath(candidate, ctx.cache) || !isRealPathContained(candidate, ctx.cwd, ctx.cache.realpaths, ctx.cache)) continue;
    return toWslOrDisplay(candidate, `${clean}${ext}`, ctx, clean);
  }
  return null;
}

function healEvalSwappedExtension(ctx: EvalPathContext): string | null {
  if (EVAL_TRAIL_CHAR_RE.test(ctx.rawFilePath) || !isPathContained(ctx.resolvedPath, ctx.cwd)) return null;
  const clean = cleanRaw(ctx.rawFilePath);
  const baseExt = path.extname(ctx.rawFilePath).toLowerCase();
  const alts = altModuleExtensions(baseExt);
  if (alts === null) return null;
  const stem = ctx.resolvedPath.slice(0, -baseExt.length);
  const firstAlt = alts[0];
  if (firstAlt !== undefined && isFilePath(stem + firstAlt, ctx.cache) && isRealPathContained(stem + firstAlt, ctx.cwd, ctx.cache.realpaths, ctx.cache)) {
    return toWslOrDisplay(stem + firstAlt, clean.slice(0, -baseExt.length) + firstAlt, ctx, clean);
  }
  if (alts.length <= 1) return null;
  for (let i = 1; i < alts.length; i++) {
    const altExt = alts[i];
    if (altExt === undefined) continue;
    const candidate = stem + altExt;
    if (!isFilePath(candidate, ctx.cache) || !isRealPathContained(candidate, ctx.cwd, ctx.cache.realpaths, ctx.cache)) continue;
    return toWslOrDisplay(candidate, clean.slice(0, -baseExt.length) + altExt, ctx, clean);
  }
  return null;
}

function healEvalNeighbor(ctx: EvalPathContext): string | null {
  const clean = cleanRaw(ctx.rawFilePath);
  if (!clean.includes('/') && !clean.includes('\\')) return null;
  const neighborFile = resolvePathWithDirectorySynonyms(ctx.resolvedPath, ctx.allowDirs, ctx.cache, 0, ctx.cwd)
    ?? resolveBuildSrcSwap(ctx.resolvedPath, ctx.allowDirs, ctx.cache, ctx.cwd)
    ?? findNeighborFilePath(ctx.resolvedPath, ctx.allowDirs, ctx.cache, ctx.cwd);
  if (neighborFile === null) return null;
  if (EVAL_TRAIL_CHAR_RE.test(ctx.rawFilePath) && !isDirectoryPath(neighborFile, ctx.cache)) return null;
  const asWsl = EVAL_POSIX_MNT_RE.test(ctx.rawFilePath)
    || (ctx.target === 'wsl2' && (ctx.isWindowsDrivePath || ctx.rawFilePath.includes('\\')));
  return formatHealedPath(ctx.rawFilePath, neighborFile, ctx.cwd, asWsl);
}

function healEvalWslFallback(ctx: EvalPathContext): string | null {
  if (ctx.target === 'wsl2' && ctx.isWindowsDrivePath && !EVAL_SHELL_META_RE.test(ctx.rawFilePath)) {
    return convertToWslPath(ctx.resolvedPath);
  }
  return null;
}

// [INVARIANT]: `normalizedOnly: true` marks existing-path/WSL fallbacks (skipping `isDisallowedNodeEvalHeal`).
export interface EvalPathHealResult {
  healed: string;
  normalizedOnly: boolean;
}

function stripSingleEdgeQuote(raw: string): string {
  let start = 0;
  let end = raw.length;
  if (end > 0) {
    const first = raw.charCodeAt(0);
    if (first === 39 || first === 34) start = 1;
  }
  if (end > start) {
    const last = raw.charCodeAt(end - 1);
    if (last === 39 || last === 34) end -= 1;
  }
  return start === 0 && end === raw.length ? raw : raw.slice(start, end);
}

export function healSingleEvalPathResult(filePath: string, allowDirs: boolean, cwd: string, target?: HealTarget, preCache?: PathProbeCache): EvalPathHealResult | null {
  const rawFilePath = stripSingleEdgeQuote(filePath);
  if (
    rawFilePath.length === 0 ||
    rawFilePath.startsWith('-') ||
    rawFilePath.startsWith('~') ||
    rawFilePath.includes('://') ||
    rawFilePath.includes('$') ||
    rawFilePath.includes('*') ||
    rawFilePath.includes('?') ||
    (process.platform === 'win32' && isPosixSystemPath(rawFilePath)) ||
    hasUnsafeWin32PathSyntax(rawFilePath)
  ) {
    return null;
  }
  const cache = preCache ?? createPathProbeCache();
  const ctx = buildEvalPathContext(rawFilePath, cwd, target, allowDirs, cache);
  if (hasUnsafeWin32PathSyntax(ctx.resolvedPath)) return null;
  const existing = healExistingEvalPath(ctx);
  if (existing !== undefined) {
    return existing === null ? null : { healed: existing, normalizedOnly: true };
  }
  if (isPathContained(ctx.resolvedPath, ctx.cwd)) cachedDirentMap(path.dirname(ctx.resolvedPath), cache);
  const healed = healEvalBarrel(ctx)
    ?? healEvalAddedExtension(ctx)
    ?? healEvalSwappedExtension(ctx)
    ?? healEvalNeighbor(ctx);
  if (healed !== null) return { healed, normalizedOnly: false };
  const fallback = healEvalWslFallback(ctx);
  return fallback === null ? null : { healed: fallback, normalizedOnly: true };
}

export function healSingleEvalPath(filePath: string, allowDirs: boolean, cwd: string, target?: HealTarget, preCache?: PathProbeCache): string | null {
  return healSingleEvalPathResult(filePath, allowDirs, cwd, target, preCache)?.healed ?? null;
}
