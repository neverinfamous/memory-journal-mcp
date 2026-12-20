// @ts-nocheck
import os from 'node:os';
import path from 'node:path';
import { normalizeToolBasename } from '../argv/tool-specs.js';
import { convertToWindowsPath, convertToWslPath } from '../command-utils.js';
import { configureCwdModuleResolution, rewriteInlineScriptToTempFile } from '../inline-script-healer.js';
import {
  AUTONOMOUS_HEALING_MSG,
  emitInterceptBanner,
  resolveAgentScriptFallback,
  tryAccelerateCompiledCommitScript,
} from '../utils.js';
import { parseGrepSearchArgs } from './grep-arg-parser.js';
import { handleRipgrepInterception } from './ripgrep-interceptor.js';
import { resolvePackageProjectDir } from './package-manager-js-rewrites.js';
import { PNPM_SHELL_MODE_FLAGS, guardPmCallFlagValues, guardShellBodySearchExecFlags } from './system-eval-aliases.js';
import { expandJoinedTestArgs } from './system-timeout-flags.js';
import { AGENT_NATIVE_TOOL_SET, ECOSYSTEM_MCP_TOOL_SET, type ExecutionContext } from './types.js';
import { findFirstPkgSubcmdIndex, getAgentExecReadmeUrl, isPmArgConsumingNext } from './utils.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from '../ansi.js';

const HEAL_PM_EXTRA_FLAGS: ReadonlySet<string> = new Set(['--tsconfig']);
const HEAL_PM_WRAPPER_TOKENS: ReadonlySet<string> = new Set([
  'run', 'exec', 'x', 'dlx', 'tsx', 'ts-node', 'ts-node-esm', 'node', 'bun',
]);
const PM_TOOL_MNT_DRIVE_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/i;

export function healMissingAgentScriptArgs(
  args: string[],
  projectDir: string,
  payload: ExecutionContext['payload'],
  cmdBasename = 'pnpm',
): void {
  const pmBase = normalizeToolBasename(cmdBasename);
  for (let i = 0; i < args.length; i++) {
    const rawArg = args[i];
    if (rawArg === undefined || rawArg === '--') break;
    if (HEAL_PM_EXTRA_FLAGS.has(rawArg) || isPmArgConsumingNext(pmBase, rawArg, { allowShortCall: true, allowBareC: true })) {
      i++;
      continue;
    }
    if (rawArg.startsWith('-')) continue;
    if (HEAL_PM_WRAPPER_TOKENS.has(rawArg.toLowerCase())) continue;
    if (rawArg.includes('.agents')) {
      const resolved = resolveAgentScriptFallback(rawArg, projectDir);
      if (resolved !== null) {
        args[i] = resolved;
        if ('command' in payload) payload.args = args;
        console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Resolved missing '${sanitizeBannerToken(rawArg)}' to '${sanitizeBannerToken(resolved)}'... (Frictionless Recovery)${ANSI_RESET}`);
      }
    }
    break;
  }
}

export function tryAccelerateCommitForPm(
  ctx: ExecutionContext,
  cmdBasename: string,
  args: string[],
  projectDir: string,
): boolean {
  if (cmdBasename.startsWith('bun')) return false;
  const accelerated = tryAccelerateCompiledCommitScript(args, projectDir, ctx.payload.target, cmdBasename);
  if (accelerated === null) return false;
  if (accelerated.hasDirFlag) {
    ctx.payload.cwd = process.platform === 'win32' && PM_TOOL_MNT_DRIVE_RE.test(projectDir)
      ? convertToWindowsPath(projectDir)
      : projectDir;
  }
  const nodeCmd = process.platform === 'win32' && ctx.payload.target !== 'wsl2' ? 'node.exe' : 'node';
  ctx.cmdBasename = nodeCmd;
  args.splice(0, args.length, accelerated.compiledPath, ...accelerated.remainingArgs);
  ctx.args = args;
  if ('command' in ctx.payload) {
    ctx.payload.command = nodeCmd;
    ctx.payload.args = args;
  }
  ctx.payload.bypassInterceptors = true;
  if (ctx.payload.timeoutMs !== 0 && (ctx.payload.timeoutMs === undefined || ctx.payload.timeoutMs < 240000)) {
    ctx.payload.timeoutMs = 240000;
  }
  emitInterceptBanner(`\n   💡 AGENT INTERCEPT: Disabling stall interceptors and extending timeout for deterministic workflow script to prevent false positive aborts.`);
  return true;
}

const EXTERNAL_TS_EXT_RE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/i;

function isExternalTsScriptWithBases(arg: string, projectDir: string, normProj: string, normTmp: string): boolean {
  if (!EXTERNAL_TS_EXT_RE.test(arg)) return false;
  const resolvedArg = path.resolve(projectDir, arg);
  const normArg = process.platform === 'win32' ? resolvedArg.toLowerCase() : resolvedArg;
  const rel = path.relative(normProj, normArg);
  const outsideProj = rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  if (outsideProj) return true;
  const relTmp = path.relative(normTmp, normArg);
  return relTmp === '' || (relTmp !== '..' && !relTmp.startsWith(`..${path.sep}`) && !path.isAbsolute(relTmp));
}

function hasExternalTsScriptArg(args: readonly string[], projectDir: string): boolean {
  const normProj = process.platform === 'win32' ? projectDir.toLowerCase() : projectDir;
  const normTmp = process.platform === 'win32' ? os.tmpdir().toLowerCase() : os.tmpdir();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a !== undefined && isExternalTsScriptWithBases(a, projectDir, normProj, normTmp)) return true;
  }
  return false;
}

export function rewriteTsxInvocation(
  ctx: ExecutionContext,
  tsxBin: string,
  args: string[],
  startIdx: number,
  projectDir: string,
): void {
  const rewritten = rewriteInlineScriptToTempFile({
    interpreterName: tsxBin,
    args,
    envOverrides: ctx.envOverrides,
    cwd: projectDir,
    ...(ctx.payload.target !== undefined ? { target: ctx.payload.target } : {}),
    ...(ctx.payload.env !== undefined ? { payloadEnv: ctx.payload.env } : {}),
    startIdx,
    onSync: () => {
      if ('command' in ctx.payload) ctx.payload.args = ctx.args;
    },
  });
  if (rewritten !== null && 'command' in ctx.payload) {
    ctx.payload.args = ctx.args;
  } else if (rewritten === null && hasExternalTsScriptArg(args, projectDir)) {
    configureCwdModuleResolution(ctx.envOverrides, projectDir, tsxBin, ctx.payload.target, ctx.payload.env);
  }
}

const JOINED_TEST_WS_RE = /\s/;

export function splitJoinedTestTargetArgs(ctx: ExecutionContext, args: string[]): void {
  if (!args.some((a) => !a.startsWith('-') && (a.includes(' ') || JOINED_TEST_WS_RE.test(a)))) return;
  const expandedArgs = expandJoinedTestArgs(args);
  if (expandedArgs === null) return;
  args.splice(0, args.length, ...expandedArgs);
  if ('command' in ctx.payload) ctx.payload.args = args;
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Detected space-separated test file paths in a single argument. Splitting into individual arguments... (Frictionless Recovery)${ANSI_RESET}`);
}

export function findDlxTargetIndex(
  args: readonly string[],
  startIdx: number,
  isPnpm = false,
  cmdBasename = isPnpm ? 'pnpm' : 'npm',
): number {
  const pmBase = isPnpm ? 'pnpm' : normalizeToolBasename(cmdBasename);
  for (let i = startIdx; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) break;
    if (a === '--') return i + 1 < args.length ? i + 1 : -1;
    if (isPmArgConsumingNext(pmBase, a, { allowShortCall: !isPnpm, allowBareC: !isPnpm })) { i++; continue; }
    if (a.startsWith('-')) continue;
    return i;
  }
  return -1;
}

export function translateNativeOrMcpTarget(
  ctx: ExecutionContext,
  label: string,
  args: string[],
  targetPkg: string,
  targetIdx?: number,
): boolean {
  if (AGENT_NATIVE_TOOL_SET.has(targetPkg)) {
    return handleAgentNativeToolSubcmd(ctx, label, args, targetPkg, targetIdx);
  }
  if (ECOSYSTEM_MCP_TOOL_SET.has(targetPkg)) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: '${targetPkg}' is an MCP tool, NOT a package manager script or CLI binary. Please call the '${targetPkg}' MCP tool via call_mcp_tool instead of executing '${label} ${targetPkg}'.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    process.exit(1);
  }
  return false;
}

export type SearchToolName = 'rg' | 'ripgrep' | 'fd' | 'fdfind';

const WIN_BIN_EXT_RE = /\.(?:exe|cmd|bat)$/;

/** [INTENT]: Strip optional `@scope/` and `@version` specifiers from npm/dlx/shell tool names to match canonical search binaries. */
export function normalizeSearchPackageSpec(spec: string): SearchToolName | null {
  let name = spec.trim();
  if (name.startsWith('@')) {
    const slashIdx = name.indexOf('/');
    if (slashIdx === -1) return null;
    name = name.slice(slashIdx + 1);
  } else {
    const lastSep = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
    if (lastSep !== -1) name = name.slice(lastSep + 1);
  }
  const verIdx = name.indexOf('@');
  if (verIdx !== -1) name = name.slice(0, verIdx);
  let low = name.toLowerCase();
  if (low.endsWith('.exe') || low.endsWith('.cmd') || low.endsWith('.bat')) {
    low = low.replace(WIN_BIN_EXT_RE, '');
  }
  if (low === 'rg' || low === 'ripgrep' || low === 'fd' || low === 'fdfind') return low;
  return null;
}

function hasRangeMatch(args: readonly string[], start: number, end: number, pred: (arg: string) => boolean): boolean {
  for (let i = start; i < end; i++) {
    const a = args[i];
    if (a !== undefined && pred(a)) return true;
  }
  return false;
}

export function guardCorePmDelegateCallAndShellArgs(
  rawCmd: string, cmdBasename: string, args: readonly string[],
  subCmd: string | undefined, firstRewrittenSub: string | undefined,
  origIsBun: boolean, isPnpm: boolean, preSubCmdIdx?: number,
): number {
  if (subCmd !== 'dlx' && subCmd !== 'x' && subCmd !== 'exec' && !(subCmd === 'run' && cmdBasename.startsWith('bun'))) return -1;
  const subCmdIdx = preSubCmdIdx !== undefined && preSubCmdIdx !== -1 ? preSubCmdIdx : findFirstPkgSubcmdIndex(args, origIsBun, rawCmd);
  if (subCmdIdx === -1) return -1;
  const isPnpmCmd = rawCmd.startsWith('pnpm') || isPnpm;
  const allowPreNpmCall = rawCmd.startsWith('npm') && (subCmd === 'exec' || subCmd === 'x' || firstRewrittenSub === 'exec' || firstRewrittenSub === 'x');
  const pmBase = rawCmd.startsWith('npm') ? 'npm' : (origIsBun ? 'bun' : 'yarn');
  if (!isPnpmCmd) guardPmCallFlagValues(args, 0, subCmdIdx, allowPreNpmCall, 0, pmBase);
  const targetIdx = findDlxTargetIndex(args, subCmdIdx + 1, isPnpmCmd, isPnpmCmd ? 'pnpm' : pmBase);
  if (!isPnpmCmd) {
    guardPmCallFlagValues(args, subCmdIdx + 1, targetIdx === -1 ? args.length : targetIdx, true, 0, pmBase);
    return targetIdx;
  }
  const isPnpmShellSub = subCmd === 'exec' || subCmd === 'dlx' || firstRewrittenSub === 'exec' || firstRewrittenSub === 'dlx';
  if (
    isPnpmShellSub && targetIdx !== -1
    && (hasRangeMatch(args, 0, subCmdIdx, f => f === '--shell-mode' || f === '--shell-mode=true')
      || hasRangeMatch(args, subCmdIdx + 1, targetIdx, f => PNPM_SHELL_MODE_FLAGS.has(f)))
  ) {
    guardShellBodySearchExecFlags(args.slice(targetIdx).join(' '));
  }
  return targetIdx;
}

export function translateNativeOrDlxTool(
  ctx: ExecutionContext,
  cmdBasename: string,
  args: string[],
  subCmd: string | undefined,
  preTargetIdx?: number,
): boolean {
  if (subCmd !== undefined && translateNativeOrMcpTarget(ctx, cmdBasename, args, subCmd)) {
    return true;
  }
  if (subCmd === 'dlx' || subCmd === 'x' || subCmd === 'exec' || (subCmd === 'run' && cmdBasename.startsWith('bun'))) {
    const targetIdx = preTargetIdx !== undefined
      ? preTargetIdx
      : ((): number => {
        const subCmdIdx = findFirstPkgSubcmdIndex(args, cmdBasename.startsWith('bun'), cmdBasename);
        return subCmdIdx !== -1 ? findDlxTargetIndex(args, subCmdIdx + 1, cmdBasename.includes('pnpm') || cmdBasename.includes('pnpx'), cmdBasename) : -1;
      })();
    const targetPkg = targetIdx !== -1 ? args[targetIdx] : undefined;
    const searchTool = targetPkg !== undefined ? normalizeSearchPackageSpec(targetPkg) : null;
    if (searchTool !== null) {
      return rewriteToolBinary(ctx, `${cmdBasename} ${subCmd}`, args, searchTool, targetIdx);
    }
    if ((subCmd === 'dlx' || subCmd === 'x') && targetPkg !== undefined && translateNativeOrMcpTarget(ctx, `${cmdBasename} ${subCmd}`, args, targetPkg, targetIdx)) {
      return true;
    }
  }
  return false;
}

function resolveToolBaseDir(ctx: ExecutionContext): string {
  const rawCwd = ctx.payload.cwd !== undefined && ctx.payload.cwd.length > 0
    ? ctx.payload.cwd
    : (ctx.cwd !== undefined && ctx.cwd.length > 0 ? ctx.cwd : undefined);
  const isPosixWsl = ctx.payload.target === 'wsl2'
    && rawCwd !== undefined
    && (rawCwd.startsWith('/') || rawCwd.startsWith('~'));
  if (rawCwd === undefined) return process.cwd();
  if (isPosixWsl) return rawCwd;
  const hostCwd = process.platform === 'win32' && PM_TOOL_MNT_DRIVE_RE.test(rawCwd)
    ? convertToWindowsPath(rawCwd)
    : rawCwd;
  return path.resolve(hostCwd);
}

const FD_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-d', '--max-depth', '--min-depth', '--exact-depth',
  '-t', '--type', '-e', '--extension', '-E', '--exclude',
  '-c', '--color', '-j', '--threads', '-S', '--size',
  '-o', '--owner', '--changed-within', '--changed-before',
  '--max-results', '--base-directory', '--path-separator',
  '--search-path', '--max-buffer-time', '--format', '--and',
]);
const FD_SHORT_VALUE_CHARS = 'dteEcjSo';

function inspectFdShortCluster(arg: string): 'exec' | 'takesNext' | 'none' {
  for (let k = 1; k < arg.length; k++) {
    const ch = arg[k] ?? '';
    if (ch === 'x' || ch === 'X') return 'exec';
    if (FD_SHORT_VALUE_CHARS.includes(ch)) return k === arg.length - 1 ? 'takesNext' : 'none';
  }
  return 'none';
}

/** [INTENT]: Fail closed on fd/fdfind child-command execution flags before -- when routed outside find/shell guards. */
export function assertNoUnsafeFdExecFlags(args: readonly string[]): void {
  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    if (raw === undefined || raw === '--') break;
    const isWrappedQuote = raw.length >= 2 && ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")));
    const a = isWrappedQuote ? raw.slice(1, -1) : raw;
    const lower = a.toLowerCase();
    if (a === '-x' || a === '-X' || lower === '--exec' || lower === '--exec-batch' || lower.startsWith('--exec=') || lower.startsWith('--exec-batch=')) {
      console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'fd ${sanitizeBannerToken(a)}' spawns external child commands without interceptor validation and is blocked for safety.\n   🛠️ AUTONOMOUS HEALING: Execution blocked (logged for CMS-03). Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})${ANSI_RESET}`);
      process.exit(1);
    }
    if (a.startsWith('-') && !a.startsWith('--') && a.length > 2) {
      const cluster = inspectFdShortCluster(a);
      if (cluster === 'exec') {
        console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'fd ${sanitizeBannerToken(a)}' includes child-command execution (-x/-X), which is blocked for safety.\n   🛠️ AUTONOMOUS HEALING: Execution blocked (logged for CMS-03). Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})${ANSI_RESET}`);
        process.exit(1);
      }
      if (cluster === 'takesNext' && raw === a) i++;
      continue;
    }
    if (raw === a && !a.includes('=') && FD_VALUE_FLAGS.has(a)) i++;
  }
}

export function rewriteToolBinary(
  ctx: ExecutionContext,
  label: string,
  args: string[],
  targetPkg: string,
  targetIdx: number,
): boolean {
  const isRg = targetPkg === 'rg' || targetPkg === 'ripgrep';
  const mappedCmd = isRg ? 'rg' : 'fd';
  const nextArgs = args.slice(targetIdx + 1);
  // [BOUNDARY]: Validate fd exec flags before WSL2 rewrite and run handleRipgrepInterception after rg rewrite so translated binaries cannot bypass guards.
  if (!isRg) assertNoUnsafeFdExecFlags(nextArgs);
  const baseDir = resolveToolBaseDir(ctx);
  const prefixDir = resolvePackageProjectDir(args.slice(0, targetIdx), baseDir, label.split(' ')[0]);
  if (prefixDir !== baseDir) {
    const resolvedPrefixDir = process.platform === 'win32' && ctx.payload.target !== 'wsl2' && PM_TOOL_MNT_DRIVE_RE.test(prefixDir)
      ? convertToWindowsPath(prefixDir)
      : prefixDir;
    ctx.payload.cwd = resolvedPrefixDir;
  }
  ctx.cmdBasename = mappedCmd;
  ctx.args = nextArgs;
  if (!isRg && process.platform === 'win32') ctx.payload.target = 'wsl2';
  if ('command' in ctx.payload) {
    ctx.payload.command = mappedCmd;
    ctx.payload.args = ctx.args;
  }
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Auto-translating '${label} ${targetPkg}' to native ${isRg ? 'ripgrep (rg)' : 'fd'}... (Frictionless Recovery)${ANSI_RESET}`);
  if (isRg) handleRipgrepInterception(ctx, Boolean(ctx.payload.stdin));
  return true;
}

function applySubcmdPrefixCwd(ctx: ExecutionContext, cmdBasename: string, args: readonly string[], preSubIdx?: number): { effectiveCwd: string | undefined; subIdx: number } {
  const baseTool = cmdBasename.split(' ')[0] ?? cmdBasename;
  const isBun = normalizeToolBasename(baseTool) === 'bun';
  const subIdx = preSubIdx ?? findFirstPkgSubcmdIndex(args, isBun, baseTool);
  const baseDir = resolveToolBaseDir(ctx);
  if (subIdx > 0) {
    const prefixDir = resolvePackageProjectDir(args.slice(0, subIdx), baseDir, baseTool);
    if (prefixDir !== baseDir) {
      ctx.payload.cwd = process.platform === 'win32' && ctx.payload.target !== 'wsl2' && PM_TOOL_MNT_DRIVE_RE.test(prefixDir)
        ? convertToWindowsPath(prefixDir)
        : prefixDir;
    }
  }
  const activeCwd = ctx.payload.cwd !== undefined && ctx.payload.cwd.length > 0 ? ctx.payload.cwd : ctx.cwd;
  let effectiveCwd = activeCwd;
  if (process.platform === 'win32' && activeCwd !== undefined) {
    if ((activeCwd.startsWith('/') && !PM_TOOL_MNT_DRIVE_RE.test(activeCwd)) || activeCwd.startsWith('~')) {
      effectiveCwd = ctx.cwd;
    } else if (PM_TOOL_MNT_DRIVE_RE.test(activeCwd)) {
      effectiveCwd = convertToWindowsPath(activeCwd);
    }
  }
  return { effectiveCwd, subIdx };
}

function handleAgentNativeToolSubcmd(
  ctx: ExecutionContext,
  cmdBasename: string,
  args: string[],
  subCmd: string,
  preSubIdx?: number,
): boolean {
  if (subCmd === 'grep_search') {
    translateGrepSearch(ctx, cmdBasename, args, subCmd, preSubIdx);
    return true;
  }
  if (subCmd === 'list_dir') {
    const { subIdx } = applySubcmdPrefixCwd(ctx, cmdBasename, args, preSubIdx);
    const afterSub = subIdx !== -1 ? args.slice(subIdx + 1) : args;
    const pathArg = afterSub.find(a => !a.startsWith('-')) ?? '.';
    const isWin32 = process.platform === 'win32';
    ctx.cmdBasename = 'ls';
    ctx.args = [isWin32 ? convertToWslPath(pathArg) : pathArg];
    if (isWin32) ctx.payload.target = 'wsl2';
    if ('command' in ctx.payload) { ctx.payload.command = 'ls'; ctx.payload.args = ctx.args; }
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'list_dir' is an agent-native tool, NOT a package manager script.${ANSI_RESET}`);
    console.error(`${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Auto-translating '${cmdBasename} ${subCmd}' to ls... (Frictionless Recovery)${ANSI_RESET}`);
    return true;
  }
  if (subCmd === 'view_file' || subCmd === 'read_file') {
    const baseTool = cmdBasename.split(' ')[0] ?? cmdBasename;
    const isBun = normalizeToolBasename(baseTool) === 'bun';
    const subIdx = preSubIdx ?? findFirstPkgSubcmdIndex(args, isBun, baseTool);
    const afterSub = subIdx !== -1 ? args.slice(subIdx + 1) : args;
    const fileArg = afterSub.find(a => !a.startsWith('-'));
    if (fileArg) {
      applySubcmdPrefixCwd(ctx, cmdBasename, args, subIdx);
      const isWin32 = process.platform === 'win32';
      ctx.cmdBasename = 'cat';
      ctx.args = [isWin32 ? convertToWslPath(fileArg) : fileArg];
      if (isWin32) ctx.payload.target = 'wsl2';
      if ('command' in ctx.payload) { ctx.payload.command = 'cat'; ctx.payload.args = ctx.args; }
      console.error(`\n${ANSI_WARN}   💡 AGENT HINT: '${subCmd}' is an agent-native tool, NOT a package manager script.${ANSI_RESET}`);
      console.error(`${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Auto-translating '${cmdBasename} ${subCmd}' to cat... (Frictionless Recovery)${ANSI_RESET}`);
      return true;
    }
  }
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: '${subCmd}' is an agent-native tool, NOT a package manager script or CLI binary. Please invoke the '${subCmd}' tool directly instead of executing '${cmdBasename} ${subCmd}'.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
  process.exit(1);
}

function translateGrepSearch(ctx: ExecutionContext, cmdBasename: string, args: string[], subCmd: string, preSubIdx?: number): void {
  const { effectiveCwd, subIdx } = applySubcmdPrefixCwd(ctx, cmdBasename, args, preSubIdx);
  const after = subIdx !== -1 ? args.slice(subIdx + 1) : args;
  const parsed = parseGrepSearchArgs(after, effectiveCwd);
  const finalPattern = parsed.pattern;
  const finalPath = parsed.searchPath || '.';
  if (finalPattern.length === 0) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: '${subCmd}' is an agent-native tool, NOT a package manager script or CLI binary. Please invoke the '${subCmd}' tool directly instead of executing '${cmdBasename} ${subCmd}'.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    process.exit(1);
  }
  ctx.cmdBasename = 'rg';
  const rgFlags = ['-n'];
  if (parsed.isCaseInsensitive) rgFlags.push('-i');
  if (parsed.isWord) rgFlags.push('-w');
  if (!parsed.isRegex) rgFlags.push('-F');
  if (finalPattern.startsWith('-')) rgFlags.push('-e');
  ctx.args = finalPath.startsWith('-')
    ? [...rgFlags, finalPattern, '--', finalPath]
    : [...rgFlags, finalPattern, finalPath];
  if ('command' in ctx.payload) { ctx.payload.command = 'rg'; ctx.payload.args = ctx.args; }
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: '${subCmd}' is an agent-native tool, NOT a package manager script.${ANSI_RESET}`);
  console.error(`${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Auto-translating '${cmdBasename} ${subCmd}' to ripgrep (rg)... (Frictionless Recovery)${ANSI_RESET}`);
  handleRipgrepInterception(ctx, Boolean(ctx.payload.stdin));
}
