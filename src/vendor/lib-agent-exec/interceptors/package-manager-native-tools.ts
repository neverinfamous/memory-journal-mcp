// @ts-nocheck
/** [INTENT]: Translate supported agent-native tools (`grep_search`, `list_dir`, `view_file`/`read_file`) and block unsupported agent-native or MCP tool targets. */
import path from 'node:path';
import { normalizeToolBasename } from '../argv/tool-specs.js';
import { WSL_MNT_DRIVE_RE, convertToWindowsPath, convertToWslPath } from '../command-utils.js';
import { AUTONOMOUS_HEALING_MSG } from '../utils.js';
import { parseGrepSearchArgs } from './grep-arg-parser.js';
import { handleRipgrepInterception } from './ripgrep-interceptor.js';
import { resolvePackageProjectDir } from './package-manager-js-rewrites.js';
import { AGENT_NATIVE_TOOL_SET, ECOSYSTEM_MCP_TOOL_SET, type ExecutionContext } from './types.js';
import { exitBlockedInterceptor, findFirstPkgSubcmdIndex } from './utils.js';
import { ANSI_RESET, ANSI_WARN } from '../ansi.js';

export function resolveToolBaseDir(ctx: ExecutionContext): string {
  const rawCwd = ctx.payload.cwd !== undefined && ctx.payload.cwd.length > 0
    ? ctx.payload.cwd
    : (ctx.cwd !== undefined && ctx.cwd.length > 0 ? ctx.cwd : undefined);
  const isPosixWsl = ctx.payload.target === 'wsl2'
    && rawCwd !== undefined
    && (rawCwd.startsWith('/') || rawCwd.startsWith('~'));
  if (rawCwd === undefined) return process.cwd();
  if (isPosixWsl) return rawCwd;
  const hostCwd = process.platform === 'win32' && WSL_MNT_DRIVE_RE.test(rawCwd)
    ? convertToWindowsPath(rawCwd)
    : rawCwd;
  return path.resolve(hostCwd);
}

function applySubcmdPrefixCwd(ctx: ExecutionContext, cmdBasename: string, args: readonly string[], preSubIdx?: number): { effectiveCwd: string | undefined; subIdx: number } {
  const baseTool = cmdBasename.split(' ')[0] ?? cmdBasename;
  const isBun = normalizeToolBasename(baseTool) === 'bun';
  const subIdx = preSubIdx ?? findFirstPkgSubcmdIndex(args, isBun, baseTool);
  const baseDir = resolveToolBaseDir(ctx);
  if (subIdx > 0) {
    const prefixDir = resolvePackageProjectDir(args.slice(0, subIdx), baseDir, baseTool);
    if (prefixDir !== baseDir) {
      ctx.payload.cwd = process.platform === 'win32' && ctx.payload.target !== 'wsl2' && WSL_MNT_DRIVE_RE.test(prefixDir)
        ? convertToWindowsPath(prefixDir)
        : prefixDir;
    }
  }
  const activeCwd = ctx.payload.cwd !== undefined && ctx.payload.cwd.length > 0 ? ctx.payload.cwd : ctx.cwd;
  let effectiveCwd = activeCwd;
  if (process.platform === 'win32' && activeCwd !== undefined) {
    if ((activeCwd.startsWith('/') && !WSL_MNT_DRIVE_RE.test(activeCwd)) || activeCwd.startsWith('~')) {
      effectiveCwd = ctx.cwd;
    } else if (WSL_MNT_DRIVE_RE.test(activeCwd)) {
      effectiveCwd = convertToWindowsPath(activeCwd);
    }
  }
  return { effectiveCwd, subIdx };
}

function translateGrepSearch(ctx: ExecutionContext, cmdBasename: string, args: string[], subCmd: string, preSubIdx?: number): void {
  const { effectiveCwd, subIdx } = applySubcmdPrefixCwd(ctx, cmdBasename, args, preSubIdx);
  const after = subIdx !== -1 ? args.slice(subIdx + 1) : args;
  const parsed = parseGrepSearchArgs(after, effectiveCwd);
  const finalPattern = parsed.pattern;
  const finalPath = parsed.searchPath || '.';
  if (finalPattern.length === 0) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: '${subCmd}' is an agent-native tool, NOT a package manager script or CLI binary. Please invoke the '${subCmd}' tool directly instead of executing '${cmdBasename} ${subCmd}'.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    exitBlockedInterceptor(1);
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
  exitBlockedInterceptor(1);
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
    exitBlockedInterceptor(1);
  }
  return false;
}
