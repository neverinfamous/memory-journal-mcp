// @ts-nocheck
/**
 * [INTENT]: Embedded shell clause-head parsing and WSL2 target-routing helpers.
 */
import type { ExecutionContext } from './types.js';
import { SYSTEM_WRAPPER_CHAIN_SET, SYSTEM_WRAPPER_VALUE_FLAGS, normalizePwshFlagToken } from '../argv/tool-specs.js';
import { exitBlockedInterceptor, getAgentExecReadmeUrl, getUnquoted } from './utils.js';
import { isPwshEncodedCommandFlag, stripExeForWsl } from './system-command-context.js';
import { inspectWslExecPrefix, isNestedInlineShellTarget, tryUnwrapDirectWslExec, unwrapWslExecToInnerCommand } from './wsl-exec-unwrap.js';
import { ANSI_RESET, ANSI_WARN, logWarn } from '../ansi.js';

const EMBEDDED_WIN_SHELL_CMDS = new Set(['pwsh', 'pwsh.exe', 'powershell', 'powershell.exe', 'cmd', 'cmd.exe']);
const NETWORK_HEADS_BASE: ReadonlySet<string> = new Set(['curl', 'wget']);
const SEARCH_HEADS_BASE: ReadonlySet<string> = new Set(['grep', 'grep.exe', 'egrep', 'egrep.exe', 'fgrep', 'fgrep.exe']);
const VIEW_CLAUSE_HEADS: ReadonlySet<string> = new Set(['cat', 'cat.exe', 'head', 'head.exe', 'tail', 'tail.exe', 'wc', 'wc.exe', 'more']);
const FILE_OP_HEADS: ReadonlySet<string> = new Set(['rm', 'rm.exe', 'cp', 'cp.exe', 'mv', 'mv.exe', 'mkdir', 'touch', 'chmod', 'diff']);
const DIR_HEADS_BASE: ReadonlySet<string> = new Set(['ls', 'ls.exe', 'dir', 'dir.exe', 'tree', 'tree.com']);
const WRAPPED_SHELL_BASES: ReadonlySet<string> = new Set(['bash', 'sh', 'pwsh', 'powershell']);
const CLAUSE_WRAPPER_CMDS = new Set([
  ...SYSTEM_WRAPPER_CHAIN_SET,
  'if', 'then', 'elif', 'else', 'do', 'while', 'until', 'command', 'builtin',
]);
const CLAUSE_POS_OPERAND_WRAPPERS = new Set(['timeout', 'chrt', 'taskset']);
const CLAUSE_SPLIT_RE = /[;\n|&]+/;
const CLAUSE_LEAD_STRIP_RE = /^[\s({!]+/;
const CLAUSE_WS_RE = /\s+/;
const CLAUSE_ENV_ASSIGN_RE = /^[a-z_][a-z0-9_]*=/i;
const CLAUSE_PATH_DIR_RE = /^.*[/\\]/;
const CLAUSE_REDIR_RE = /[><]/;

export function rewriteInlineShellToBashIfNeeded(ctx: ExecutionContext, originalCmd: string, inlineFlag: string, innerCmdStr: string): boolean {
  const isWinShell = EMBEDDED_WIN_SHELL_CMDS.has(originalCmd.toLowerCase());
  if (!isWinShell || ctx.payload.type !== 'command') return false;
  if (isPwshEncodedCommandFlag(normalizePwshFlagToken(inlineFlag.toLowerCase()))) return false;
  ctx.cmdBasename = 'bash';
  ctx.args = ['-c', innerCmdStr];
  ctx.payload.command = 'bash';
  ctx.payload.args = ctx.args;
  return true;
}

export function tryRewriteWslPwshToBash(
  ctx: ExecutionContext,
  originalCmd: string,
  hasInlineCmd: boolean,
  inlineFlag: string,
  innerCmdStr: string,
): boolean {
  if (ctx.payload.target !== 'wsl2' || !hasInlineCmd) return false;
  if (!rewriteInlineShellToBashIfNeeded(ctx, originalCmd, inlineFlag, innerCmdStr)) return false;
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Rewriting WSL2-targeted '${originalCmd}' inline command to 'bash -c'... (Frictionless Recovery)${ANSI_RESET}`);
  return true;
}

export function parseClauseHeads(stripped: string): Array<{ head: string; argCount: number }> {
  const results: Array<{ head: string; argCount: number }> = [];
  for (const rawClause of stripped.split(CLAUSE_SPLIT_RE)) {
    const cleaned = rawClause.replace(CLAUSE_LEAD_STRIP_RE, '').trim();
    if (cleaned.length === 0) continue;
    const parts = cleaned.split(CLAUSE_WS_RE).filter(Boolean);
    let idx = 0;
    let activeWrap = '';
    let skippedWrapPos = false;
    while (idx < parts.length) {
      const tok = parts[idx] ?? '';
      if (tok === '--') { idx++; activeWrap = ''; skippedWrapPos = false; continue; }
      if (activeWrap.length > 0 && tok.startsWith('-')) {
        const valFlags = SYSTEM_WRAPPER_VALUE_FLAGS[activeWrap] ?? SYSTEM_WRAPPER_VALUE_FLAGS[activeWrap.replace(/\.exe$/i, '')];
        if (!tok.includes('=') && valFlags?.has(tok) === true) { idx += 2; continue; }
        idx++; continue;
      }
      if (activeWrap.length > 0 && !skippedWrapPos && CLAUSE_POS_OPERAND_WRAPPERS.has(activeWrap.replace(/\.exe$/i, ''))) {
        skippedWrapPos = true; idx++; continue;
      }
      if (CLAUSE_ENV_ASSIGN_RE.test(tok)) { idx++; continue; }
      const tokBase = tok.replace(CLAUSE_PATH_DIR_RE, '').toLowerCase();
      if (CLAUSE_WRAPPER_CMDS.has(tokBase)) { activeWrap = tokBase; skippedWrapPos = false; idx++; continue; }
      break;
    }
    const rawHead = parts[idx];
    if (rawHead === undefined || rawHead.length === 0) continue;
    const head = rawHead.replace(CLAUSE_PATH_DIR_RE, '').toLowerCase();
    let argCount = 0;
    if (head === 'cat' || head === 'cat.exe') {
      for (let j = idx + 1; j < parts.length; j++) { const t = parts[j] ?? ''; if (!t.startsWith('-') && !CLAUSE_REDIR_RE.test(t)) argCount++; }
    }
    results.push({ head, argCount });
  }
  return results;
}

export function switchEmbeddedShellToWsl(
  ctx: ExecutionContext,
  originalCmd: string,
  inlineFlag: string,
  innerCmdStr: string,
  reason: string,
  args: readonly string[],
  shellSet?: ReadonlySet<string>,
): boolean {
  if (process.platform !== 'win32') return false;
  const lowerOrig = originalCmd.toLowerCase();
  if ((lowerOrig === 'wsl' || lowerOrig === 'wsl.exe') && (inlineFlag === '-e' || inlineFlag === '--exec')) {
    const prefixInfo = inspectWslExecPrefix(args);
    if (prefixInfo.hasPrefixOverride || prefixInfo.execIdx === -1 || prefixInfo.execIdx + 1 >= args.length) {
      return false;
    }
    const innerRaw = args[prefixInfo.execIdx + 1];
    if (innerRaw === undefined || innerRaw.length === 0) return false;
    const innerBase = innerRaw.replace(CLAUSE_PATH_DIR_RE, '').toLowerCase();
    const innerArgs = args.slice(prefixInfo.execIdx + 2);
    if (shellSet !== undefined && innerBase.length > 0 && isNestedInlineShellTarget(innerBase, innerArgs, shellSet)) {
      return false;
    }
    if (!unwrapWslExecToInnerCommand(ctx, args, prefixInfo, innerArgs)) return false;
    ctx.payload.target = 'wsl2';
  } else {
    ctx.payload.target = 'wsl2';
    // [INVARIANT]: Strip `.exe` for POSIX shells (`bash.exe`, `sh.exe`, `zsh.exe`) when not rewritten from a Windows shell.
    if (!rewriteInlineShellToBashIfNeeded(ctx, originalCmd, inlineFlag, innerCmdStr)) {
      stripExeForWsl(ctx);
    }
  }
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: ${reason} Switching execution target to WSL2... (Frictionless Recovery)${ANSI_RESET}`);
  return true;
}

// [SIDE-EFFECT]: Routes recognized shell clauses to `wsl2`, unwraps direct `wsl -e`, or fails closed with `exitBlockedInterceptor(1)`.
export function rewriteEmbeddedShellTargetToWsl(
  ctx: ExecutionContext,
  originalCmd: string,
  args: readonly string[],
  innerCmdStr: string,
  inlineFlag: string,
  cmdBasename: string,
  pwshSet: ReadonlySet<string>,
  shellSet: ReadonlySet<string>,
  preStripped?: string,
): void {
  const payload = ctx.payload;
  if (payload.target === 'wsl2') return;
  const lowerOrig = originalCmd.toLowerCase();
  const isPwshOrigin = pwshSet.has(lowerOrig);
  const dialect = isPwshOrigin ? 'pwsh' : (lowerOrig === 'cmd' || lowerOrig === 'cmd.exe' ? 'cmd' : 'posix');
  const stripped = preStripped ?? getUnquoted(innerCmdStr, dialect);
  const clauses = parseClauseHeads(stripped);
  // [INVARIANT]: Exclude PowerShell-only cmdlets unconditionally because inline shell clauses routed here execute under WSL2 bash -c, never PowerShell.
  if (clauses.some(c => NETWORK_HEADS_BASE.has(c.head))) {
    if (switchEmbeddedShellToWsl(ctx, originalCmd, inlineFlag, innerCmdStr, 'Network request command in shell string detected.', args, shellSet)) return;
  }
  if (clauses.some(c => SEARCH_HEADS_BASE.has(c.head))) {
    if (switchEmbeddedShellToWsl(ctx, originalCmd, inlineFlag, innerCmdStr, 'Search command in shell string detected.', args, shellSet)) return;
  }
  const viewClause = clauses.find(c => VIEW_CLAUSE_HEADS.has(c.head));
  // [INVARIANT]: Multi-file `cat` from PowerShell intentionally skips WSL2 routing and falls through to the inline-shell block.
  const isMultiFilePwshCat = viewClause !== undefined &&
    (viewClause.head === 'cat' || viewClause.head === 'cat.exe') &&
    isPwshOrigin &&
    viewClause.argCount > 1;
  if (viewClause !== undefined && !isMultiFilePwshCat) {
    if (switchEmbeddedShellToWsl(ctx, originalCmd, inlineFlag, innerCmdStr, 'File view command in shell string detected.', args, shellSet)) return;
  }
  if (clauses.some(c => FILE_OP_HEADS.has(c.head))) {
    if (switchEmbeddedShellToWsl(ctx, originalCmd, inlineFlag, innerCmdStr, 'File operation command in shell string detected.', args, shellSet)) return;
  }
  if (clauses.some(c => DIR_HEADS_BASE.has(c.head))) {
    if (switchEmbeddedShellToWsl(ctx, originalCmd, inlineFlag, innerCmdStr, 'Directory list command in shell string detected.', args, shellSet)) return;
  }

  if (tryUnwrapDirectWslExec(ctx, originalCmd, inlineFlag, args, shellSet)) return;

  const wrappedShell = (lowerOrig === 'wsl.exe' || lowerOrig === 'wsl') ? (args.find((a: string) => WRAPPED_SHELL_BASES.has(a.toLowerCase())) || cmdBasename) : cmdBasename;
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: You attempted to run an inline shell command (${wrappedShell} ${inlineFlag}). This is an agent hallucination.\n   🛠️ AUTONOMOUS HEALING: Execution blocked. Fix parameters or invoke the appropriate native tool (logged for diagnostics). Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})${ANSI_RESET}`);
  logWarn(`   This bypasses the agent-exec robustness interceptors and risks hanging the process.`);
  logWarn(`   Please use the proper execution payloads ('command', 'eval', or 'script') or native tools.`);
  logWarn(`   If you need shell pipes/redirects, write a script file to the scratch directory and use a 'script' payload.`);
  exitBlockedInterceptor(1);
}
