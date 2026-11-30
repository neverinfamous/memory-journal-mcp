// @ts-nocheck
import path from 'node:path';
import {
  RG_VALUE_FLAGS,
  convertToWindowsPath,
  convertToWslPath,
  extractLeadingShortFlags,
  getPositionalArgIndices,
  hasSearchFixedStringsFlag,
  hasSearchPcre2Flag,
  inspectCombinedShortFlag,
} from '../command-utils.js';
import { emitInterceptBanner, resolveNativeBinary } from '../utils.js';
import { getAgentExecReadmeUrl } from './utils.js';
import { normalizeRipgrepInvocation } from './ripgrep-flag-normalize.js';
import { healRipgrepPatternShape, readRipgrepSearchFlags } from './ripgrep-pattern-heal.js';
import { statPathKindOnDisk } from './search-path-utils.js';
import { type ExecutionContext } from './types.js';

const RG_NON_PATH_VALUE_FLAGS = new Set([
  '-e', '--regexp', '-r', '--replace', '-g', '--glob', '--iglob',
  '--path-separator', '--context-separator', '--field-context-separator', '--field-match-separator',
]);

const RG_NON_PATH_ATTACHED_KEY_SET: ReadonlySet<string> = new Set([
  '--regexp', '--replace', '--glob', '--iglob',
  '--path-separator', '--context-separator', '--field-context-separator', '--field-match-separator',
]);

const RG_VALUE_FLAG_SET: ReadonlySet<string> = new Set(RG_VALUE_FLAGS);

const RG_SHORT_ERG_RE = /^-[a-zA-Z]*[erg]$/;
const WIN_MNT_PREFIX_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/i;

function isAttachedRgNonPathFlag(arg: string): boolean {
  if (arg.startsWith('--')) {
    const eqIdx = arg.indexOf('=');
    return eqIdx > 2 && RG_NON_PATH_ATTACHED_KEY_SET.has(arg.slice(0, eqIdx));
  }
  if (!arg.startsWith('-') || arg.length <= 2) return false;
  const shortPrefix = extractLeadingShortFlags('rg', arg);
  return arg.length > shortPrefix.length && RG_SHORT_ERG_RE.test(shortPrefix);
}

function collectRgNonPathIndices(args: readonly string[], patternIdx: number): Set<number> {
  const exempt = new Set<number>();
  if (patternIdx !== -1) exempt.add(patternIdx);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--') break;
    if (!arg.startsWith('-')) continue;
    const shortInfo = inspectCombinedShortFlag('rg', arg, RG_VALUE_FLAG_SET);
    const tail = shortInfo.tailChar;
    const isCombinedNonPath = shortInfo.takesSeparateValue && (tail === 'e' || tail === 'r' || tail === 'g');
    if ((RG_NON_PATH_VALUE_FLAGS.has(arg) || isCombinedNonPath) && i + 1 < args.length) {
      exempt.add(i + 1);
      i++;
    } else if (shortInfo.takesSeparateValue && i + 1 < args.length) {
      i++;
    } else if (isAttachedRgNonPathFlag(arg)) {
      exempt.add(i);
    }
  }
  return exempt;
}

const RG_ATTACHED_PATH_PREFIXES = ['--file=', '--ignore-file='] as const;

function splitAttachedRgPathFlag(arg: string): { prefix: string; val: string } | null {
  for (const prefix of RG_ATTACHED_PATH_PREFIXES) {
    if (arg.startsWith(prefix)) return { prefix, val: arg.slice(prefix.length) };
  }
  if (!arg.startsWith('--') && arg.startsWith('-') && arg.length > 2) {
    const shortInfo = inspectCombinedShortFlag('rg', arg, RG_VALUE_FLAG_SET);
    if (shortInfo.hasAttachedValue && shortInfo.tailChar === 'f') {
      return { prefix: shortInfo.shortPrefix, val: arg.slice(shortInfo.shortPrefix.length) };
    }
  }
  return null;
}

function ripgrepTargetsLinuxOnlyPath(args: string[], exempt: ReadonlySet<number>): boolean {
  return args.some((arg, idx) => {
    if (exempt.has(idx)) return false;
    const attached = splitAttachedRgPathFlag(arg);
    const candidate = attached !== null ? attached.val : arg;
    return candidate.startsWith('/') && !candidate.startsWith('//') && !WIN_MNT_PREFIX_RE.test(candidate);
  });
}

function preferNativeOrWslRipgrep(ctx: ExecutionContext, patternIdx: number): void {
  if (process.platform !== 'win32' || ctx.payload.target === 'wsl2') return;
  if (resolveNativeBinary('rg') === null) {
    ctx.payload.target = 'wsl2';
    emitInterceptBanner(`\n   💡 AGENT INTERCEPT: No native 'rg' binary on PATH. Switching execution target to WSL2... (Frictionless Recovery)`);
    return;
  }
  let hasPotentialPosixPath = false;
  for (let i = 0; i < ctx.args.length; i++) {
    const arg = ctx.args[i];
    if (arg === undefined) continue;
    if (arg.startsWith('/')) {
      hasPotentialPosixPath = true;
      break;
    }
    if (!arg.includes('/')) continue;
    const attached = splitAttachedRgPathFlag(arg);
    if (attached !== null && attached.val.startsWith('/')) {
      hasPotentialPosixPath = true;
      break;
    }
  }
  if (!hasPotentialPosixPath) return;
  const exempt = collectRgNonPathIndices(ctx.args, patternIdx);
  if (ripgrepTargetsLinuxOnlyPath(ctx.args, exempt)) {
    ctx.payload.target = 'wsl2';
    emitInterceptBanner(`\n   💡 AGENT INTERCEPT: 'rg' targets a Linux-only POSIX path. Switching execution target to WSL2... (Frictionless Recovery)`);
    return;
  }
  let nextArgs: string[] | undefined;
  for (let i = 0; i < ctx.args.length; i++) {
    if (exempt.has(i)) continue;
    const arg = ctx.args[i];
    if (arg === undefined) continue;
    const attached = splitAttachedRgPathFlag(arg);
    let converted: string | undefined;
    if (attached !== null && WIN_MNT_PREFIX_RE.test(attached.val)) {
      converted = `${attached.prefix}${convertToWindowsPath(attached.val)}`;
    } else if (WIN_MNT_PREFIX_RE.test(arg)) {
      converted = convertToWindowsPath(arg);
    }
    if (converted !== undefined) {
      nextArgs ??= ctx.args.slice();
      nextArgs[i] = converted;
    }
  }
  if (nextArgs !== undefined) ctx.args = nextArgs;
}

function appendRipgrepDefaultTarget(
  ctx: ExecutionContext,
  hasStdin: boolean,
  hasHelpOrVersion: boolean,
  hasPatternFlag: boolean,
  hasFiles: boolean,
  updatedPositional: readonly string[],
): void {
  if (hasStdin || (hasHelpOrVersion && !hasFiles)) return;
  const patternOrFilesMode = hasPatternFlag || hasFiles;
  const targetPositionals = patternOrFilesMode ? updatedPositional : updatedPositional.slice(1);
  if (targetPositionals.includes('.')) return;
  const needsDot = (patternOrFilesMode && updatedPositional.length === 0) || (!patternOrFilesMode && updatedPositional.length === 1);
  if (!needsDot) return;
  ctx.args.push('.');
  if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
  emitInterceptBanner(`\n   💡 AGENT INTERCEPT: 'rg' missing target directory argument. Auto-appending '.' as target directory... (Frictionless Recovery)`);
}

function finalizeRipgrepArgs(ctx: ExecutionContext, unbundledFlags: boolean, hasHelpOrVersion: boolean, patternIdx: number): void {
  if (ctx.payload.target === 'wsl2' && ctx.args.some(a => a.includes(':') || a.includes('\\'))) {
    const exempt = collectRgNonPathIndices(ctx.args, patternIdx);
    let out: string[] | null = null;
    for (let i = 0; i < ctx.args.length; i++) {
      const arg = ctx.args[i] ?? '';
      let converted = arg;
      if (!exempt.has(i)) {
        const attached = splitAttachedRgPathFlag(arg);
        converted = attached !== null ? `${attached.prefix}${convertToWslPath(attached.val)}` : convertToWslPath(arg);
      }
      if (converted !== arg && out === null) out = ctx.args.slice(0, i);
      if (out !== null) out.push(converted);
    }
    if (out !== null) ctx.args = out;
  }
  if (unbundledFlags && !hasHelpOrVersion && !ctx.args.includes('--no-messages')) ctx.args.unshift('--no-messages');
  if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
}

/**
 * [INTENT]: Linear-time scanner detecting unescaped PCRE2 look-around assertions (`(?=`, `(?!`, `(?<=`, `(?<!`)
 * outside character classes so `rg` can auto-enable `--pcre2` instead of failing with a Rust regex parse error.
 */
export function containsPcre2Lookaround(pattern: string): boolean {
  let inCharClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') { i++; continue; }
    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      if (pattern[i + 1] === '^') i++;
      if (pattern[i + 1] === ']') i++;
      continue;
    }
    if (ch === '(' && pattern[i + 1] === '?') {
      const next2 = pattern[i + 2];
      if (next2 === '=' || next2 === '!') return true;
      if (next2 === '<' && (pattern[i + 3] === '=' || pattern[i + 3] === '!')) return true;
    }
  }
  return false;
}

function collectRipgrepPatterns(args: string[], hasPatternFlag: boolean, prePatternIdx: number): string[] {
  if (!hasPatternFlag) {
    const pat = prePatternIdx !== -1 ? args[prePatternIdx] : undefined;
    return pat !== undefined ? [pat] : [];
  }
  const patterns: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') break;
    if (arg === '-e' || arg === '--regexp') {
      const next = args[i + 1];
      if (next !== undefined) patterns.push(next);
      i++;
      continue;
    }
    if (arg.startsWith('--regexp=')) {
      patterns.push(arg.slice('--regexp='.length));
      continue;
    }
    const info = inspectCombinedShortFlag('rg', arg, RG_VALUE_FLAG_SET);
    if (info.tailChar === 'e' && info.takesSeparateValue) {
      const next = args[i + 1];
      if (next !== undefined) patterns.push(next);
      i++;
    } else if (info.tailChar === 'e' && info.hasAttachedValue) {
      patterns.push(arg.slice(info.shortPrefix.length));
    } else if (info.takesSeparateValue) {
      i++;
    }
  }
  return patterns;
}

function hasExplicitRgEngineOverride(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') break;
    if (arg === '--no-pcre2' || arg === '--engine' || arg.startsWith('--engine=')) return true;
    if (inspectCombinedShortFlag('rg', arg, RG_VALUE_FLAG_SET).takesSeparateValue) i++;
  }
  return false;
}

function healRipgrepPcre2Lookarounds(
  ctx: ExecutionContext,
  hasPatternFlag: boolean,
  hasFiles: boolean,
  hasHelpOrVersion: boolean,
  patternIdx: number,
): boolean {
  if (hasHelpOrVersion || hasFiles) return false;
  const patterns = collectRipgrepPatterns(ctx.args, hasPatternFlag, patternIdx);
  if (!patterns.some((pat) => pat.includes('(?') && containsPcre2Lookaround(pat))) return false;
  if (hasSearchFixedStringsFlag('rg', ctx.args) || hasSearchPcre2Flag('rg', ctx.args) || hasExplicitRgEngineOverride(ctx.args)) {
    return false;
  }
  ctx.args.unshift('--pcre2');
  if (ctx.payload.type === 'command') ctx.payload.args = [...ctx.args];
  console.error(`\n   🛠️ AUTONOMOUS HEALING: Detected PCRE2 look-around syntax in 'rg' pattern. Automatically injecting '--pcre2'... (Frictionless Recovery)`);
  return true;
}

function resolveRgHostCwd(ctx: ExecutionContext): string | null {
  const raw = ctx.payload.cwd !== undefined && ctx.payload.cwd.length > 0 ? ctx.payload.cwd : ctx.cwd;
  if (raw === undefined || raw.length === 0) return process.cwd();
  if (process.platform === 'win32') {
    const isMnt = WIN_MNT_PREFIX_RE.test(raw);
    if ((raw.startsWith('/') && !isMnt) || raw.startsWith('~')) return null;
    if (isMnt) return path.resolve(convertToWindowsPath(raw));
  }
  return path.resolve(raw);
}

/**
 * [INTENT]: When `rg` receives multiple target paths and at least one concrete target exists on disk,
 * skip unhealed non-existent targets (with an explicit stderr warning) so `rg` exits cleanly instead of code 2.
 */
function pruneNonExistentMultiTargets(
  ctx: ExecutionContext,
  hasHelpOrVersion: boolean,
  hasPatternFlag: boolean,
  hasFiles: boolean,
  positionalCount: number,
  getKindCache: () => Map<string, 'dir' | 'file' | 'none'>,
): void {
  if (ctx.payload.target === 'wsl2' || (hasHelpOrVersion && !hasFiles)) return;
  const targetCount = (hasPatternFlag || hasFiles) ? positionalCount : Math.max(0, positionalCount - 1);
  if (targetCount < 2) return;
  const hostCwd = resolveRgHostCwd(ctx);
  const kindCache = getKindCache();
  if (hostCwd === null || statPathKindOnDisk(hostCwd, undefined, kindCache) === 'none') return;
  const posIndices = getPositionalArgIndices('rg', ctx.args);
  const targetIndices = (hasPatternFlag || hasFiles) ? posIndices : posIndices.slice(1);
  if (targetIndices.length < 2) return;
  let existingCount = 0;
  const missingIndices: number[] = [];
  for (const idx of targetIndices) {
    const target = ctx.args[idx];
    if (target === undefined || target.length === 0) continue;
    if (target.includes('*') || target.includes('?') || target === '~' || target.startsWith('~/')) continue;
    if (process.platform === 'win32' && target.startsWith('/') && !WIN_MNT_PREFIX_RE.test(target)) continue;
    if (statPathKindOnDisk(target, hostCwd, kindCache) !== 'none') existingCount += 1;
    else missingIndices.push(idx);
  }
  if (existingCount === 0 || missingIndices.length === 0) return;
  const missingNames: string[] = [];
  for (let i = missingIndices.length - 1; i >= 0; i--) {
    const rmIdx = missingIndices[i];
    if (rmIdx === undefined) continue;
    const [removed] = ctx.args.splice(rmIdx, 1);
    if (removed !== undefined) missingNames.unshift(removed);
  }
  if (ctx.payload.type === 'command') ctx.payload.args = [...ctx.args];
  console.error(`\n   💡 AGENT HINT: Search target(s) ${missingNames.map(n => `'${n}'`).join(', ')} do not exist on disk.`);
  console.error(`   🛠️ AUTONOMOUS HEALING: Skipping non-existent 'rg' target(s) so search proceeds cleanly against ${existingCount} existing target(s)... (Frictionless Recovery)`);
}

function assertNoUnsafeRipgrepExecFlags(args: readonly string[]): void {
  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    if (raw === undefined || raw === '--') break;
    const a = (raw.length >= 2 && ((raw[0] === '"' && raw[raw.length - 1] === '"') || (raw[0] === "'" && raw[raw.length - 1] === "'")))
      ? raw.slice(1, -1)
      : raw;
    if (a === '--pre' || a.startsWith('--pre=') || a === '--hostname-bin' || a.startsWith('--hostname-bin=')) {
      console.error(`\n   💡 AGENT HINT: 'rg ${a.split('=')[0]}' invokes an external preprocessor/command outside interceptors.\n\x1b[38;5;208m   🛠️ AUTONOMOUS HEALING: Blocking external execution flag (logged for CMS-03). Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})\x1b[0m`);
      process.exit(1);
    }
    if (a.startsWith('-') && !a.includes('=')) {
      if (RG_VALUE_FLAG_SET.has(a) || (!a.startsWith('--') && inspectCombinedShortFlag('rg', a, RG_VALUE_FLAG_SET).takesSeparateValue)) {
        i++;
      }
    }
  }
}

export function handleRipgrepInterception(ctx: ExecutionContext, hasStdin: boolean): void {
  const effectiveHasStdin = hasStdin || typeof ctx.payload.stdin === 'string';
  assertNoUnsafeRipgrepExecFlags(ctx.args);
  const preArgs = ctx.args;
  const unbundledFlags = normalizeRipgrepInvocation(ctx);
  if (unbundledFlags || ctx.args !== preArgs) {
    assertNoUnsafeRipgrepExecFlags(ctx.args);
  }
  const flags = readRipgrepSearchFlags(ctx);
  let kindCache: Map<string, 'dir' | 'file' | 'none'> | undefined;
  const getKindCache = (): Map<string, 'dir' | 'file' | 'none'> => (kindCache ??= new Map<string, 'dir' | 'file' | 'none'>());
  const shapeState = { mutated: false };
  const hasHelpOrVersion = healRipgrepPatternShape(ctx, effectiveHasStdin, flags, getKindCache, shapeState);
  const postShapeFlags = shapeState.mutated ? readRipgrepSearchFlags(ctx) : flags;
  const pcreShifted = healRipgrepPcre2Lookarounds(ctx, postShapeFlags.hasPatternFlag, postShapeFlags.hasFiles, hasHelpOrVersion, postShapeFlags.patternIdx);
  const routePatternIdx = pcreShifted && postShapeFlags.patternIdx !== -1 ? postShapeFlags.patternIdx + 1 : postShapeFlags.patternIdx;
  const preRouteArgs = ctx.args;
  const preRouteLen = ctx.args.length;
  preferNativeOrWslRipgrep(ctx, routePatternIdx);
  const prePruneLen = ctx.args.length;
  pruneNonExistentMultiTargets(ctx, hasHelpOrVersion, postShapeFlags.hasPatternFlag, postShapeFlags.hasFiles, postShapeFlags.positionalArgs.length, getKindCache);
  const reusedPostShape = ctx.args === preRouteArgs && ctx.args.length === preRouteLen && ctx.args.length === prePruneLen;
  const updatedFlags = reusedPostShape ? postShapeFlags : readRipgrepSearchFlags(ctx);
  const finalPatternIdx = reusedPostShape ? routePatternIdx : updatedFlags.patternIdx;
  appendRipgrepDefaultTarget(ctx, effectiveHasStdin, hasHelpOrVersion, updatedFlags.hasPatternFlag, updatedFlags.hasFiles, updatedFlags.positionalArgs);
  finalizeRipgrepArgs(ctx, unbundledFlags, hasHelpOrVersion, finalPatternIdx);
}
