// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { endsWithUnescapedBackslash } from '../quote-fragment-match.js';
import {
  FLAGS_WITH_ARG_SET_BY_TOOL,
  convertToWindowsPath,
  findPatternExprIndex,
  inspectCombinedShortFlag,
} from '../command-utils.js';
import { hasUnsafeWin32PathSyntax } from '../path-safety.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from '../ansi.js';

const EXTENSIONLESS_FILENAMES_REGEX = /^(?:Makefile|Dockerfile|Containerfile|Procfile|Gemfile|Rakefile|Brewfile|Vagrantfile|Jenkinsfile|Justfile|LICENSE|README|CHANGELOG|AUTHORS|CODEOWNERS|OWNERS)$/i;

export const KNOWN_POSIX_ROOT_DIRS_REGEX = /^\/(?:etc|var|var\/log|tmp|usr|usr\/local|opt|home|root|srv|bin|sbin|lib|lib64|dev|proc|sys|run)$/;
const UNAMBIGUOUS_REGEX_META_RE = /[()*+?[\]^$|{}]/;
const NON_GLOB_REGEX_META_RE = /[()+[\]^$|{}]/;
const STRUCTURED_PATH_PREFIX_RE = /^(?:\.{1,2}[/\\]|node_modules[/\\]|\.pnpm[/\\]|\/mnt\/[a-zA-Z][/\\]|[a-zA-Z]:[/\\])/i;
const BACKSLASH_REGEX_ESC_RE = /\\[bBwWdDsSnrtv0()[\]{}.*+?^$|\-.]/;
const WIN_DRIVE_OR_DOT_PATH_RE = /^[a-zA-Z]:[/\\]|^\.{1,2}[/\\]/;
const WIN_DRIVE_SLASH_RE = /^[a-zA-Z]:[/\\]/;
const REL_DOT_SLASH_RE = /^\.{1,2}[/\\]/;
const MULTI_BSLASH_SEG_RE = /^[a-zA-Z0-9_.-]+(?:\\[a-zA-Z0-9_*?-][a-zA-Z0-9_.*?-]*){2,}\\?$/;
const SINGLE_BSLASH_SEG_RE = /^[a-zA-Z0-9_.-]+\\[a-zA-Z0-9_*?-][a-zA-Z0-9_.*?-]*\\?$/;
const KNOWN_ROOT_SEG_RE = /^(?:src|tests?|docs?|scripts?|packages?|apps?|lib|dist|build|config|examples?|tools?|skills?|vendor|\.agents|\.github)$/i;
const URI_OR_DRIVE_COLON_RE = /^[a-zA-Z]:(?:[/\\]|$)/;
const FILE_EXT_SHORT_RE = /\.[a-zA-Z0-9_-]{1,6}$/;
const FILE_EXT_ALNUM_RE = /\.[a-zA-Z0-9]{1,6}$/;
const MNT_PREFIX_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/i;
const DOT_STAR_NO_SLASH_RE = /(?<![/\\])\.\*/;
const MULTI_DOT_EXT_GLOB_RE = /^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)+\.\*$/;
const GLOB_SIMPLE_TOKEN_RE = /^[*?a-zA-Z0-9_.-]+$/;
const WS_ANY_RE = /\s/;

function normalizeSearchHostPath(val: string): string {
  return process.platform === 'win32' && MNT_PREFIX_RE.test(val) ? convertToWindowsPath(val) : val;
}

export function hasUnambiguousRegexMeta(arg: string): boolean {
  return UNAMBIGUOUS_REGEX_META_RE.test(arg);
}

function hasNonGlobRegexMeta(arg: string): boolean {
  return NON_GLOB_REGEX_META_RE.test(arg);
}

// [INTENT]: Recognize real filesystem paths/globs that legally contain `+` (e.g. `.pnpm/@scope+pkg*`) or `[id]` segments before regex-meta rejection.
export function hasUnmistakableStructuredPathPrefix(arg: string): boolean {
  if (WS_ANY_RE.test(arg) || /[()^{}$|]/.test(arg)) return false;
  if (STRUCTURED_PATH_PREFIX_RE.test(arg)) {
    return true;
  }
  return arg.includes('/.pnpm/') || arg.includes('\\.pnpm\\') || arg.includes('/node_modules/') || arg.includes('\\node_modules\\');
}

function isIgnorableSearchFsError(err: unknown): boolean {
  const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ENAMETOOLONG' || code === 'EINVAL' || code === 'EACCES';
}

function hasUnsafeSearchFsPath(rawPath: string): boolean {
  return rawPath.includes('\0') || hasUnsafeWin32PathSyntax(rawPath);
}

function isWin32NonHostPosixPath(rawPath: string): boolean {
  return process.platform === 'win32'
    && ((rawPath.startsWith('/') && !MNT_PREFIX_RE.test(rawPath)) || rawPath === '~' || rawPath.startsWith('~/'));
}

function resolveSafeSearchTarget(arg: string, cwd?: string): string | undefined {
  if (isWin32NonHostPosixPath(arg) || hasUnsafeSearchFsPath(arg)) return undefined;
  const normArg = normalizeSearchHostPath(arg);
  if (hasUnsafeSearchFsPath(normArg)) return undefined;
  let baseDir: string;
  if (cwd !== undefined && cwd.length > 0) {
    if (isWin32NonHostPosixPath(cwd) || hasUnsafeSearchFsPath(cwd)) return undefined;
    const normCwd = normalizeSearchHostPath(cwd);
    if (hasUnsafeSearchFsPath(normCwd)) return undefined;
    baseDir = path.resolve(normCwd);
  } else {
    baseDir = process.cwd();
  }
  if (hasUnsafeSearchFsPath(baseDir)) return undefined;
  const resolved = path.resolve(baseDir, normArg);
  return hasUnsafeSearchFsPath(resolved) ? undefined : resolved;
}

export function existsOnDisk(arg: string, cwd?: string): boolean {
  try {
    const resolved = resolveSafeSearchTarget(arg, cwd);
    if (resolved === undefined) return false;
    return fs.existsSync(resolved);
  } catch (err: unknown) {
    if (!isIgnorableSearchFsError(err)) console.error(`⚠️ Path exists check warning (${sanitizeBannerToken(arg)}): ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
    return false;
  }
}

export function hasBackslashRegexEscape(arg: string, cwd?: string, cache?: Map<string, 'dir' | 'file' | 'none'>): boolean {
  if (isWindowsBackslashPath(arg, cwd, cache)) return false;
  return BACKSLASH_REGEX_ESC_RE.test(arg);
}

// [INTENT]: Recognizes relative and absolute Windows backslash paths (e.g., 'src\adapters\sqlite\schemas\vector\')
// so path segments starting with regex-escape letters (\s, \d, \w, \b, \t, \n, \r, \v) are not misclassified as regex escapes.
function isWindowsBackslashPath(arg: string, cwd?: string, cache?: Map<string, 'dir' | 'file' | 'none'>): boolean {
  if (!arg.includes('\\')) return false;
  if (WIN_DRIVE_OR_DOT_PATH_RE.test(arg)) return true;
  if (hasNonGlobRegexMeta(arg) || hasUriOrNonDriveColon(arg) || WS_ANY_RE.test(arg)) return false;
  if (arg.endsWith('\\') && !arg.endsWith('\\\\')) return true;
  if (MULTI_BSLASH_SEG_RE.test(arg)) return true;
  if (SINGLE_BSLASH_SEG_RE.test(arg)) {
    return windowsBackslashSegmentExists(arg, cwd, cache);
  }
  return false;
}

function windowsBackslashSegmentExists(arg: string, cwd?: string, cache?: Map<string, 'dir' | 'file' | 'none'>): boolean {
  const firstSeg = arg.split('\\')[0] ?? '';
  if (KNOWN_ROOT_SEG_RE.test(firstSeg)) {
    return true;
  }
  if (statPathKindOnDisk(arg, cwd, cache) !== 'none') return true;
  return firstSeg.length > 0 && statPathKindOnDisk(firstSeg, cwd, cache) !== 'none';
}

// [INTENT]: Recognizes file/directory glob paths (e.g., 'tests/adapters/sqlite/tools/stats*', 'tests/**/*.test.ts', '*.ts') so multi-target rg/grep invocations do not misclassify intermediate glob paths as unquoted multi-word search patterns.
export function isGlobPathArg(arg: string, cwd?: string, cache?: Map<string, 'dir' | 'file' | 'none'>): boolean {
  if (!arg.includes('*') && !arg.includes('?')) return false;
  if (hasUriOrNonDriveColon(arg) || WS_ANY_RE.test(arg)) return false;
  if (!hasUnmistakableStructuredPathPrefix(arg) && hasNonGlobRegexMeta(arg)) return false;
  if (!WIN_DRIVE_OR_DOT_PATH_RE.test(arg) && hasBackslashRegexEscape(arg, cwd, cache)) {
    return false;
  }
  if (DOT_STAR_NO_SLASH_RE.test(arg) && !MULTI_DOT_EXT_GLOB_RE.test(arg)) return false;
  return arg.includes('/') || arg.includes('\\') || FILE_EXT_SHORT_RE.test(arg) || MULTI_DOT_EXT_GLOB_RE.test(arg) || GLOB_SIMPLE_TOKEN_RE.test(arg);
}

export function hasUriOrNonDriveColon(value: string): boolean {
  return value.includes('://') || (value.includes(':') && !URI_OR_DRIVE_COLON_RE.test(value));
}

function cachedStatByPath(resolvedTarget: string, cache?: Map<string, 'dir' | 'file' | 'none'>): 'dir' | 'file' | 'none' {
  if (hasUnsafeSearchFsPath(resolvedTarget)) return 'none';
  if (cache !== undefined) {
    const hit = cache.get(resolvedTarget);
    if (hit !== undefined) return hit;
  }
  const st = fs.statSync(resolvedTarget, { throwIfNoEntry: false });
  const kind: 'dir' | 'file' | 'none' = st === undefined ? 'none' : (st.isDirectory() ? 'dir' : 'file');
  cache?.set(resolvedTarget, kind);
  return kind;
}

export function isSecondExistingTargetOnly(
  first: string, second: string, cwd?: string, cache?: Map<string, 'dir' | 'file' | 'none'>,
): boolean {
  try {
    if (
      !hasUnsafeSearchFsPath(second)
      && isGlobPathArg(second, cwd, cache)
      && (second.includes('/') || second.includes('\\') || FILE_EXT_SHORT_RE.test(second))
    ) {
      return true;
    }
    const resolvedSecond = resolveSafeSearchTarget(second, cwd);
    if (resolvedSecond === undefined) return false;
    const secondKind = cachedStatByPath(resolvedSecond, cache);
    if (secondKind === 'none') return false;
    const resolvedFirst = resolveSafeSearchTarget(first, cwd);
    if (resolvedFirst === undefined) return true;
    if (cachedStatByPath(resolvedFirst, cache) === 'none') return true;
    return first !== '.' && first !== '..' && secondKind === 'file';
  } catch (err: unknown) {
    if (!isIgnorableSearchFsError(err)) console.error(`⚠️ Search target probe warning: ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
    return false;
  }
}

function statIsDirectory(target: string, cache?: Map<string, 'dir' | 'file' | 'none'>, alreadyResolved = false): boolean | undefined {
  if (hasUnsafeSearchFsPath(target)) return undefined;
  try {
    const resolved = alreadyResolved ? target : path.resolve(target);
    const kind = cachedStatByPath(resolved, cache);
    return kind === 'none' ? undefined : kind === 'dir';
  } catch (err: unknown) {
    if (!isIgnorableSearchFsError(err)) console.error(`⚠️ Dir stat warning (${sanitizeBannerToken(target)}): ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
    return undefined;
  }
}

function resolveExistingDirectory(arg: string, cwd?: string, cache?: Map<string, 'dir' | 'file' | 'none'>): boolean | undefined {
  const resolved = resolveSafeSearchTarget(arg, cwd);
  if (resolved === undefined) return undefined;
  return statIsDirectory(resolved, cache, true);
}

function structuredTrailingSepDirectory(arg: string): boolean {
  return hasUnmistakableStructuredPathPrefix(arg)
    && (arg.endsWith('/') || arg.endsWith('\\'))
    && !UNAMBIGUOUS_REGEX_META_RE.test(arg.replace(/[+[\]]/g, ''));
}

function isRelativeOrTrailingSepDirectory(arg: string): boolean {
  return arg === '.' || arg === '..' || arg.endsWith('/') || arg.endsWith('\\') || WIN_DRIVE_SLASH_RE.test(arg) && arg.length <= 3;
}

export function isObviousDirectoryArg(arg: string): boolean {
  return !rejectsDirectoryCandidate(arg) && !hasUnambiguousRegexMeta(arg) && isRelativeOrTrailingSepDirectory(arg);
}

function lacksFileExtension(arg: string): boolean {
  return !FILE_EXT_ALNUM_RE.test(arg) && path.posix.extname(arg.replace(/\\/g, '/')).length === 0;
}

function isWin32MntDirectory(arg: string, cache?: Map<string, 'dir' | 'file' | 'none'>): boolean {
  if (hasUnsafeSearchFsPath(arg)) return false;
  const winMapped = convertToWindowsPath(arg);
  if (hasUnsafeSearchFsPath(winMapped)) return false;
  const existing = statIsDirectory(winMapped, cache);
  if (existing !== undefined) return existing;
  return !isExtensionlessKnownFile(arg) && lacksFileExtension(arg);
}

function hasNonRelativeBackslashEscape(arg: string, cwd?: string, cache?: Map<string, 'dir' | 'file' | 'none'>): boolean {
  return !REL_DOT_SLASH_RE.test(arg) && hasBackslashRegexEscape(arg, cwd, cache);
}

function isExtensionlessKnownFile(arg: string): boolean {
  const baseName = path.posix.basename(arg.replace(/\\/g, '/'));
  return EXTENSIONLESS_FILENAMES_REGEX.test(baseName);
}

function rejectsDirectoryCandidate(arg: string): boolean {
  return arg.length === 0
    || arg.startsWith('-')
    || arg.startsWith('\\-')
    || hasUriOrNonDriveColon(arg)
    || WS_ANY_RE.test(arg)
    || arg.includes('|');
}

export function statPathKindOnDisk(arg: string, cwd?: string, cache?: Map<string, 'dir' | 'file' | 'none'>): 'dir' | 'file' | 'none' {
  try {
    const resolved = resolveSafeSearchTarget(arg, cwd);
    if (resolved === undefined) return 'none';
    return cachedStatByPath(resolved, cache);
  } catch (err: unknown) {
    if (!isIgnorableSearchFsError(err)) console.error(`⚠️ Path stat check warning (${sanitizeBannerToken(arg)}): ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
    return 'none';
  }
}

// [INTENT]: Distinguishes directory targets from patterns and single-file paths in rg/grep interceptors.
// [INVARIANT]: Must NOT assume arbitrary POSIX paths without trailing '/' (e.g., '/var/log/syslog', '/etc/os-release', '/proc/cpuinfo') are directories on Windows hosts, and must NOT misclassify Windows backslash paths (e.g., 'D:\Docs\project\src' containing '\D' and '\s') as regex escapes.
export function isLikelyDirectoryArg(arg: string, cwd?: string, cache?: Map<string, 'dir' | 'file' | 'none'>): boolean {
  if (rejectsDirectoryCandidate(arg)) return false;
  if (process.platform === 'win32' && MNT_PREFIX_RE.test(arg)) return isWin32MntDirectory(arg, cache);
  const hasMeta = hasUnambiguousRegexMeta(arg);
  if (hasMeta && !hasUnmistakableStructuredPathPrefix(arg)) return false;

  if (!hasMeta && isRelativeOrTrailingSepDirectory(arg)) return true;
  if (process.platform === 'win32' && arg.startsWith('/')) return KNOWN_POSIX_ROOT_DIRS_REGEX.test(arg);
  const existing = resolveExistingDirectory(arg, cwd, cache);
  if (existing !== undefined) return existing;
  if (hasMeta) return structuredTrailingSepDirectory(arg);
  if (arg.startsWith('/')) return KNOWN_POSIX_ROOT_DIRS_REGEX.test(arg);
  if (WIN_DRIVE_SLASH_RE.test(arg)) return !isExtensionlessKnownFile(arg) && lacksFileExtension(arg);
  if (hasNonRelativeBackslashEscape(arg, cwd, cache)) return false;
  if (FILE_EXT_ALNUM_RE.test(arg)) return false;
  if (isExtensionlessKnownFile(arg)) return false;
  return arg.includes('/') || arg.includes('\\');
}

/**
 * [INTENT]: Detect unhealed PowerShell quote-fragmentation artifacts in multi-token search patterns
 * (e.g. `["from [\\", "][^\\\"", "]", "+[\\']"]`) where a non-final token ends with an unescaped
 * trailing backslash. Joining such fragments with spaces turns `\` into `\ ` and silently corrupts
 * the search regex into false negatives.
 */
export function hasFragmentedBackslashPatternParts(parts: readonly string[]): boolean {
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (part !== undefined && endsWithUnescapedBackslash(part)) return true;
  }
  return false;
}

export function formatFragmentedSearchPatternError(toolName: string): string {
  const safeTool = sanitizeBannerToken(toolName);
  return (
    `\n${ANSI_WARN}   💡 AGENT HINT: '${safeTool}' received unhealed PowerShell quote-fragmented pattern tokens (a non-final token ends with an unescaped '\\'). Joining with spaces would silently corrupt the regex (e.g., '[\\ ]').\n` +
    `   🛠️ AUTONOMOUS HEALING: Blocking fragmented pattern to prevent silent false negatives. Wrap the regex in single quotes ('...') or use \\x22 / \\x27 escapes instead of \\" / \\' inside double quotes.${ANSI_RESET}`
  );
}

/**
 * [INTENT]: Recombine multi-token search pattern fragments with single spaces normally, while omitting
 * inter-token spaces inside unclosed `[...]` character classes split by PowerShell quote tokenization
 * (e.g. `["workspace_id\\s*:\\s*[\"", "'", "]test-ws[\"", "'", "]"]` -> `"workspace_id\\s*:\\s*[\"']test-ws[\"']"`).
 */
export function joinRecombinedSearchPatternParts(parts: readonly string[]): string {
  if (parts.length <= 1) return parts[0] ?? '';
  let out = '';
  let inCharClass = false;
  let charClassStart = false;
  let negatedStart = false;
  let posixDelim = '';
  for (let p = 0; p < parts.length; p++) {
    const part = parts[p] ?? '';
    if (p > 0) out += inCharClass ? '' : ' ';
    out += part;
    if (p === parts.length - 1 || (!inCharClass && !part.includes('['))) continue;
    let escaped = false;
    for (let i = 0; i < part.length; i++) {
      const ch = part[i];
      if (escaped) {
        escaped = false;
        charClassStart = false;
        negatedStart = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        charClassStart = false;
        negatedStart = false;
        continue;
      }
      if (!inCharClass) {
        if (ch === '[') {
          inCharClass = true;
          charClassStart = true;
          negatedStart = false;
        }
      } else if (posixDelim.length > 0) {
        if (ch === posixDelim && part[i + 1] === ']') {
          posixDelim = '';
          i++;
        }
      } else if (ch === '[' && (part[i + 1] === ':' || part[i + 1] === '.' || part[i + 1] === '=')) {
        posixDelim = part[i + 1] ?? '';
        charClassStart = false;
        negatedStart = false;
        i++;
      } else if (charClassStart && ch === '^') {
        charClassStart = false;
        negatedStart = true;
      } else if (ch === ']' && !charClassStart && !negatedStart) {
        inCharClass = false;
      } else {
        charClassStart = false;
        negatedStart = false;
      }
    }
  }
  return out;
}

const RG_NO_PRUNE_META_FLAGS = new Set(['-h', '--help', '-V', '--version', '--type-list', '--pcre2-version']);

/**
 * [INTENT]: After in-process Win32 `rg` glob expansion or unmatched-glob `-g` rewrites materialize concrete target paths,
 * prune sibling non-existent path-like targets when at least one concrete target exists so `rg` does not fail with exit code 2.
 */
export function pruneMissingRgTargetsAfterGlob(
  args: string[],
  globCwd: string,
  knownExisting?: ReadonlySet<string>,
  onPruned?: (kept: string[]) => void,
): string[] | null {
  const toolFlags = FLAGS_WITH_ARG_SET_BY_TOOL['rg'];
  let hasFilesFlag = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === '--') break;
    if (!a.startsWith('-')) continue;
    if (RG_NO_PRUNE_META_FLAGS.has(a)) return null;
    if (a === '--files') hasFilesFlag = true;
    if (inspectCombinedShortFlag('rg', a, toolFlags).takesSeparateValue) i++;
  }
  const patternIdx = hasFilesFlag ? -1 : findPatternExprIndex('rg', args);
  let kindCache: Map<string, 'dir' | 'file' | 'none'> | undefined;
  let existingCount = 0;
  let missingSet: Set<number> | undefined;
  let missingNames: string[] | undefined;
  let seenDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a.length === 0) continue;
    if (!seenDoubleDash && a === '--') { seenDoubleDash = true; continue; }
    if (!seenDoubleDash && inspectCombinedShortFlag('rg', a, toolFlags).takesSeparateValue) { i++; continue; }
    if (!seenDoubleDash && a.startsWith('-')) continue;
    if (i === patternIdx) continue;
    if (knownExisting !== undefined && knownExisting.has(a)) { existingCount += 1; continue; }
    if (a.includes('*') || a.includes('?') || a === '~' || a.startsWith('~/')) continue;
    if (hasFilesFlag && hasUnambiguousRegexMeta(a)) continue;
    if (process.platform === 'win32' && a.startsWith('/') && !MNT_PREFIX_RE.test(a)) continue;
    const hasSep = a.includes('/') || a.includes('\\');
    const isPathLike = hasSep || ((!hasFilesFlag && patternIdx !== -1 && i < patternIdx) ? false : FILE_EXT_ALNUM_RE.test(a));
    if (!isPathLike) continue;
    const cache = (kindCache ??= new Map<string, 'dir' | 'file' | 'none'>());
    if (statPathKindOnDisk(a, globCwd, cache) !== 'none') existingCount += 1;
    else {
      (missingSet ??= new Set<number>()).add(i);
      (missingNames ??= []).push(a);
    }
  }
  if (existingCount === 0 || missingSet === undefined || missingNames === undefined) return null;
  if (statPathKindOnDisk(globCwd, undefined, kindCache) === 'none') return null;
  const kept = args.filter((_a, idx) => !missingSet.has(idx));
  // [INVARIANT]: Must run before healing banners so callers (e.g. `payload.args`) update before console-error telemetry captures the payload.
  onPruned?.(kept);
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: Search target(s) ${missingNames.map(n => `'${sanitizeBannerToken(n)}'`).join(', ')} do not exist on disk.${ANSI_RESET}`);
  console.error(`${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Skipping non-existent 'rg' target(s) so search proceeds cleanly against ${existingCount} existing target(s)... (Frictionless Recovery)${ANSI_RESET}`);
  return kept;
}
