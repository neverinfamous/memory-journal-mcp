// @ts-nocheck
import { AGENT_NATIVE_TOOL_SET, ECOSYSTEM_MCP_TOOL_SET, type ExecutionContext } from './types.js';
import { SYSTEM_WRAPPER_CHAIN_SET, SYSTEM_WRAPPER_VALUE_FLAGS, isPwshValueFlag, normalizePwshFlagToken } from '../argv/tool-specs.js';
import { FLAGS_WITH_ARG_SET_BY_TOOL, JQ_TWO_ARG_FLAGS, convertToWslPath, findPatternExprIndex, inspectCombinedShortFlag } from '../command-utils.js';
import { getAgentExecReadmeUrl, getUnquoted, hasJournalctlFollowFlag, hasJqShortOrLongFlag, hasPreDoubleDashHelpOrVersion, hasSshKeygenNonInteractiveFlags, hasTailFollowFlag, hasXargsArgFile, hasXargsHelpOrVersionFlag } from './utils.js';
import { isGrepMissingInputTarget, parseGrepSearchArgs } from './grep-arg-parser.js';
import { handleRipgrepInterception } from './ripgrep-interceptor.js';
import { isPwshEncodedCommandFlag, isPwshFileFlag, isPwshInlineStopFlag, stripExeForWsl } from './system-command-context.js';
import { tryUnwrapDirectWslExec, unwrapWslExecToInnerCommand } from './wsl-exec-unwrap.js';
import { ANSI_RESET, ANSI_WARN, logWarn } from '../ansi.js';

const EMBEDDED_WIN_SHELL_CMDS = new Set(['pwsh', 'pwsh.exe', 'powershell', 'powershell.exe', 'cmd', 'cmd.exe']);

function rewriteInlineShellToBashIfNeeded(ctx: ExecutionContext, originalCmd: string, inlineFlag: string, innerCmdStr: string): boolean {
  const isWinShell = EMBEDDED_WIN_SHELL_CMDS.has(originalCmd.toLowerCase());
  if (!isWinShell || ctx.payload.type !== 'command') return false;
  if (isPwshEncodedCommandFlag(normalizePwshFlagToken(inlineFlag.toLowerCase()))) return false;
  ctx.cmdBasename = 'bash';
  ctx.args = ['-c', innerCmdStr];
  ctx.payload.command = 'bash';
  ctx.payload.args = ctx.args;
  return true;
}

function tryRewriteWslPwshToBash(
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

const PWSH_HELP_VERSION_FLAGS: ReadonlySet<string> = new Set(['-help', '-h', '--help', '--version', '-?', '/?']);
const NETWORK_HEADS_BASE: ReadonlySet<string> = new Set(['curl', 'wget']);
const NETWORK_HEADS_WIN: ReadonlySet<string> = new Set(['curl', 'wget', 'invoke-webrequest', 'iwr']);
const SEARCH_HEADS_BASE: ReadonlySet<string> = new Set(['grep', 'grep.exe', 'egrep', 'egrep.exe', 'fgrep', 'fgrep.exe']);
const SEARCH_HEADS_WIN: ReadonlySet<string> = new Set([
  'grep', 'grep.exe', 'egrep', 'egrep.exe', 'fgrep', 'fgrep.exe', 'select-string', 'select-string.exe',
]);
const VIEW_CLAUSE_HEADS: ReadonlySet<string> = new Set(['cat', 'cat.exe', 'head', 'head.exe', 'tail', 'tail.exe', 'wc', 'wc.exe', 'more']);
const FILE_OP_HEADS: ReadonlySet<string> = new Set(['rm', 'rm.exe', 'cp', 'cp.exe', 'mv', 'mv.exe', 'mkdir', 'touch', 'chmod', 'diff']);
const DIR_HEADS_BASE: ReadonlySet<string> = new Set(['ls', 'ls.exe', 'dir', 'dir.exe', 'tree', 'tree.com']);
const DIR_HEADS_WIN: ReadonlySet<string> = new Set([
  'ls', 'ls.exe', 'dir', 'dir.exe', 'get-childitem', 'get-childitem.exe', 'gci', 'tree', 'tree.com',
]);
const WRAPPED_SHELL_BASES: ReadonlySet<string> = new Set(['bash', 'sh', 'pwsh', 'powershell']);

function isAwkSedJqSafeWithoutMorePositionals(cmd: string, args: readonly string[], positionalArgs: readonly string[]): boolean {
  const base = cmd.toLowerCase().replace(/\.exe$/, '');
  const isSedOrAwk = base === 'sed' || base === 'awk' || base === 'gawk';
  const toolFlags = Object.hasOwn(FLAGS_WITH_ARG_SET_BY_TOOL, base) ? FLAGS_WITH_ARG_SET_BY_TOOL[base] : undefined;
  let hasHelpOrVersion = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === '--') break;
    if ((base === 'jq' || base === 'yq') && JQ_TWO_ARG_FLAGS.has(a)) { i += 2; continue; }
    if ((base === 'jq' || base === 'yq' || base === 'sed') && (a === '-h' || a === '--help' || a === '--version' || a === '-V')) {
      hasHelpOrVersion = true;
    } else if (
      (base === 'awk' || base === 'gawk')
      && (
        a === '-V' || a === '--version' || a === '--help'
        || a === '-Wversion' || a === '-Whelp'
        || (a === '-W' && (args[i + 1] === 'version' || args[i + 1] === 'help'))
      )
    ) {
      hasHelpOrVersion = true;
    }
    const shortInfo = inspectCombinedShortFlag(base, a, toolFlags);
    if (
      (shortInfo.shortPrefix.length > 1 && (shortInfo.shortPrefix.includes('f') || (isSedOrAwk && shortInfo.shortPrefix.includes('e')))) ||
      (isSedOrAwk && (a === '-e' || (a.startsWith('-e') && !a.startsWith('--')) || a === '--expression' || a.startsWith('--expression='))) ||
      a === '-f' || (a.startsWith('-f') && !a.startsWith('--')) ||
      a === '--file' || a.startsWith('--file=') ||
      a === '--from-file' || a.startsWith('--from-file=') ||
      a === '--source' || a.startsWith('--source=')
    ) {
      if (positionalArgs.length >= 1) return true;
    }
    if (shortInfo.takesSeparateValue || (toolFlags !== undefined && toolFlags.has(a))) i++;
  }
  if (hasHelpOrVersion) return true;
  if (base === 'jq' || base === 'yq') return hasJqShortOrLongFlag(args, 'n', '--null-input');
  if (base === 'awk' || base === 'gawk') return args.some(a => a.includes('BEGIN'));
  return false;
}

const CLAUSE_WRAPPER_CMDS = new Set([
  ...SYSTEM_WRAPPER_CHAIN_SET,
  'if', 'then', 'elif', 'else', 'do', 'while', 'until', 'command', 'builtin',
]);
const CLAUSE_POS_OPERAND_WRAPPERS = new Set(['timeout', 'chrt', 'taskset']);

const CLAUSE_SPLIT_RE = /[;\n|&]+/;
const CLAUSE_LEAD_STRIP_RE = /^[\s({!]+/;
const CLAUSE_WS_RE = /\s+/;
const CLAUSE_ENV_ASSIGN_RE = /^[a-z_][a-z0-9_]*=/;
const CLAUSE_PATH_DIR_RE = /^.*[/\\]/;
const CLAUSE_REDIR_RE = /[><]/;
const PWSH_VERSION_TOKEN_RE = /^\d+(?:\.\d+)*$/;

function parseClauseHeads(stripped: string): Array<{ head: string; argCount: number }> {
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
    const head = rawHead.replace(CLAUSE_PATH_DIR_RE, '');
    let argCount = 0;
    if (head === 'cat' || head === 'cat.exe') {
      for (let j = idx + 1; j < parts.length; j++) { const t = parts[j] ?? ''; if (!t.startsWith('-') && !CLAUSE_REDIR_RE.test(t)) argCount++; }
    }
    results.push({ head, argCount });
  }
  return results;
}

function switchEmbeddedShellToWsl(
  ctx: ExecutionContext, originalCmd: string, inlineFlag: string, innerCmdStr: string, reason: string, args: readonly string[],
): boolean {
  const lowerOrig = originalCmd.toLowerCase();
  if ((lowerOrig === 'wsl' || lowerOrig === 'wsl.exe') && (inlineFlag === '-e' || inlineFlag === '--exec')) {
    if (!unwrapWslExecToInnerCommand(ctx, args)) return false;
    ctx.payload.target = 'wsl2';
  } else {
    ctx.payload.target = 'wsl2';
    rewriteInlineShellToBashIfNeeded(ctx, originalCmd, inlineFlag, innerCmdStr);
  }
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: ${reason} Switching execution target to WSL2... (Frictionless Recovery)${ANSI_RESET}`);
  return true;
}

function rewriteEmbeddedShellTargetToWsl(
  ctx: ExecutionContext,
  originalCmd: string,
  args: readonly string[],
  innerCmdStr: string,
  inlineFlag: string,
  cmdBasename: string,
  preStripped?: string,
): void {
  const payload = ctx.payload;
  if (payload.target === 'wsl2') return;
  const lowerOrig = originalCmd.toLowerCase();
  const isPwshOrigin = STRUCTURAL_PWSH_SET.has(lowerOrig);
  const dialect = isPwshOrigin ? 'pwsh' : (lowerOrig === 'cmd' || lowerOrig === 'cmd.exe' ? 'cmd' : 'posix');
  const stripped = (preStripped ?? getUnquoted(innerCmdStr, dialect)).toLowerCase();
  const clauses = parseClauseHeads(stripped);

  const networkHeads = isPwshOrigin ? NETWORK_HEADS_BASE : NETWORK_HEADS_WIN;
  if (clauses.some(c => networkHeads.has(c.head))) {
    if (switchEmbeddedShellToWsl(ctx, originalCmd, inlineFlag, innerCmdStr, 'Network request command in shell string detected.', args)) return;
  }
  const searchHeads = isPwshOrigin ? SEARCH_HEADS_BASE : SEARCH_HEADS_WIN;
  if (clauses.some(c => searchHeads.has(c.head))) {
    if (switchEmbeddedShellToWsl(ctx, originalCmd, inlineFlag, innerCmdStr, 'Search command in shell string detected.', args)) return;
  }
  const viewClause = clauses.find(c => VIEW_CLAUSE_HEADS.has(c.head));
  const isMultiFilePwshCat = viewClause !== undefined &&
    (viewClause.head === 'cat' || viewClause.head === 'cat.exe') &&
    isPwshOrigin &&
    viewClause.argCount > 1;
  if (viewClause !== undefined && !isMultiFilePwshCat) {
    if (switchEmbeddedShellToWsl(ctx, originalCmd, inlineFlag, innerCmdStr, 'File view command in shell string detected.', args)) return;
  }
  if (clauses.some(c => FILE_OP_HEADS.has(c.head))) {
    if (switchEmbeddedShellToWsl(ctx, originalCmd, inlineFlag, innerCmdStr, 'File operation command in shell string detected.', args)) return;
  }
  const dirHeads = isPwshOrigin ? DIR_HEADS_BASE : DIR_HEADS_WIN;
  if (clauses.some(c => dirHeads.has(c.head))) {
    if (switchEmbeddedShellToWsl(ctx, originalCmd, inlineFlag, innerCmdStr, 'Directory list command in shell string detected.', args)) return;
  }

  if (tryUnwrapDirectWslExec(ctx, originalCmd, inlineFlag, args, STRUCTURAL_SHELL_SET)) return;

  const wrappedShell = (cmdBasename === 'wsl.exe' || cmdBasename === 'wsl') ? (args.find((a: string) => WRAPPED_SHELL_BASES.has(a.toLowerCase())) || cmdBasename) : cmdBasename;
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: You attempted to run an inline shell command (${wrappedShell} ${inlineFlag}). This is an agent hallucination.\n   🛠️ AUTONOMOUS HEALING: Execution blocked. Fix parameters or invoke the appropriate native tool (logged for CMS-03). Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})${ANSI_RESET}`);
  logWarn(`   This bypasses the agent-exec robustness interceptors and risks hanging the process.`);
  logWarn(`   Please use the proper execution payloads ('command', 'eval', or 'script') or native tools.`);
  logWarn(`   If you need shell pipes/redirects, write a script file to the scratch directory and use a 'script' payload.`);
  process.exit(1);
}

function translateNativeToolInvocation(ctx: ExecutionContext, originalCmd: string, cmdBasename: string, args: string[]): void {
  const isWin32 = process.platform === 'win32';
  const toolName = originalCmd.toLowerCase().replace(/\.exe$/, '');
  if (toolName === 'grep_search') {
    const { pattern, searchPath, isCaseInsensitive, isWord, isRegex } = parseGrepSearchArgs(args, ctx.payload.cwd ?? ctx.cwd);
    if (pattern.length > 0) {
      ctx.cmdBasename = 'rg';
      const rgFlags = ['-n'];
      if (isCaseInsensitive) rgFlags.push('-i');
      if (isWord) rgFlags.push('-w');
      if (!isRegex) rgFlags.push('-F');
      if (pattern.startsWith('-')) rgFlags.push('-e');
      ctx.args = [...rgFlags, pattern, ...(searchPath.startsWith('-') ? ['--', searchPath] : [searchPath])];
      if ('command' in ctx.payload) { ctx.payload.command = 'rg'; ctx.payload.args = ctx.args; }
      console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'grep_search' executed directly as CLI command.${ANSI_RESET}`);
      console.error(`${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Auto-translating 'grep_search' to ripgrep (rg)... (Frictionless Recovery)${ANSI_RESET}`);
      handleRipgrepInterception(ctx, false);
      return;
    }
    if (searchPath.length > 0) {
      ctx.cmdBasename = 'rg';
      ctx.args = ['--files', ...(searchPath.startsWith('-') ? ['--', searchPath] : [searchPath])];
      if ('command' in ctx.payload) { ctx.payload.command = 'rg'; ctx.payload.args = ctx.args; }
      console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'grep_search' executed directly as CLI command without search pattern.${ANSI_RESET}`);
      console.error(`${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Auto-translating 'grep_search' to ripgrep (rg) --files... (Frictionless Recovery)${ANSI_RESET}`);
      handleRipgrepInterception(ctx, false);
      return;
    }
  }
  if (toolName === 'list_dir') {
    const pathArg = args.find(a => !a.startsWith('-')) ?? '.';
    ctx.cmdBasename = 'ls';
    ctx.args = [isWin32 ? convertToWslPath(pathArg) : pathArg];
    if (isWin32) ctx.payload.target = 'wsl2';
    if ('command' in ctx.payload) { ctx.payload.command = 'ls'; ctx.payload.args = ctx.args; }
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'list_dir' executed directly as CLI command.${ANSI_RESET}`);
    console.error(`${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Auto-translating 'list_dir' to ls... (Frictionless Recovery)${ANSI_RESET}`);
    return;
  }
  if (toolName === 'view_file' || toolName === 'read_file') {
    const fileArg = args.find(a => !a.startsWith('-'));
    if (fileArg !== undefined && fileArg.length > 0) {
      ctx.cmdBasename = 'cat';
      ctx.args = [isWin32 ? convertToWslPath(fileArg) : fileArg];
      if (isWin32) ctx.payload.target = 'wsl2';
      if ('command' in ctx.payload) { ctx.payload.command = 'cat'; ctx.payload.args = ctx.args; }
      console.error(`\n${ANSI_WARN}   💡 AGENT HINT: '${toolName}' executed directly as CLI command.${ANSI_RESET}`);
      console.error(`${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Auto-translating '${toolName}' to cat... (Frictionless Recovery)${ANSI_RESET}`);
      return;
    }
  }
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: '${cmdBasename}' is an agent-native tool, NOT a terminal CLI binary. Please invoke the '${cmdBasename}' tool directly instead of executing it via the terminal.\n   🛠️ AUTONOMOUS HEALING: Execution blocked. Fix parameters or invoke the appropriate native tool (logged for CMS-03). Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})${ANSI_RESET}`);
  process.exit(1);
}

interface StructuralDerived {
  cmd: string;
  cmdBasename: string;
  originalCmd: string;
  args: string[];
  isCommand: boolean;
  hasInlineCmd?: boolean;
  inlineFlag?: string;
  innerCmdStr?: string;
  positionalArgs: string[];
  hasStdin: boolean;
  grepValidated?: boolean;
}

function hasPwshNonImplicitFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    const lower = normalizePwshFlagToken(arg.toLowerCase());
    const colonIdx = lower.indexOf(':');
    const head = colonIdx !== -1 ? lower.slice(0, colonIdx) : lower;
    if (head === '--' || isPwshInlineStopFlag(head)) return false;
    if (!lower.startsWith('-') && lower !== '/?') return false;
    if (head.length >= 2 && '-version'.startsWith(head)) {
      const next = colonIdx !== -1 ? lower.slice(colonIdx + 1) : args[i + 1];
      if (next !== undefined && PWSH_VERSION_TOKEN_RE.test(next)) { if (colonIdx === -1) i++; continue; }
      if ((head === '-v' || head === '-version') && colonIdx === -1 && i === args.length - 1) return true;
      continue;
    }
    if (colonIdx === -1 && isPwshValueFlag(head)) { i++; continue; }
    if ((head !== '-f' && isPwshFileFlag(head)) || PWSH_HELP_VERSION_FLAGS.has(head)) return true;
    if (head === '-f' && (colonIdx !== -1 || i + 1 < args.length)) return true;
  }
  return false;
}

function exitBlockedStructural(hint: string, ...details: string[]): never {
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: ${hint}\n   🛠️ AUTONOMOUS HEALING: Execution blocked. Fix parameters or invoke the appropriate native tool (logged for CMS-03). Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})${ANSI_RESET}`);
  for (const line of details) logWarn(`   ${line}`);
  process.exit(1);
}

function routeWslWithMap(ctx: ExecutionContext, msg: string, mapArg: (arg: string, idx: number) => string = convertToWslPath): void {
  ctx.payload.target = 'wsl2';
  stripExeForWsl(ctx, true);
  let out: string[] | null = null;
  for (let i = 0; i < ctx.args.length; i++) {
    const a = ctx.args[i] ?? ''; const m = mapArg(a, i);
    if (m !== a && out === null) out = ctx.args.slice(0, i);
    if (out !== null) out.push(m);
  }
  if (out !== null) { ctx.args = out; if (ctx.payload.type === 'command') ctx.payload.args = out; }
  console.error(msg);
}

const STRUCTURAL_PWSH_SET: ReadonlySet<string> = new Set(['pwsh', 'pwsh.exe', 'powershell', 'powershell.exe']);
const STRUCTURAL_SHELL_SET: ReadonlySet<string> = new Set([
  'pwsh', 'pwsh.exe', 'powershell', 'powershell.exe', 'cmd', 'cmd.exe',
  'bash', 'bash.exe', 'sh', 'sh.exe', 'zsh', 'zsh.exe', 'ash', 'ash.exe', 'dash', 'dash.exe',
  'wsl', 'wsl.exe',
]);
const STRUCTURAL_PROMPT_AUTH_SET: ReadonlySet<string> = new Set(['su', 'su.exe', 'passwd', 'passwd.exe', 'chsh', 'chsh.exe', 'runas', 'runas.exe', 'watch', 'watch.exe']);
const STRUCTURAL_STDIN_TOOLS_SET: ReadonlySet<string> = new Set(['cat', 'cat.exe', 'wc', 'wc.exe', 'head', 'head.exe', 'tail', 'tail.exe', 'sort', 'sort.exe', 'uniq', 'uniq.exe', 'tee', 'tee.exe', 'find', 'find.exe', 'findstr', 'findstr.exe', 'gpg', 'gpg.exe']);
const STRUCTURAL_AWK_SED_JQ_SET: ReadonlySet<string> = new Set(['awk', 'gawk', 'sed', 'sed.exe', 'jq', 'jq.exe', 'yq', 'yq.exe']);
const STRUCTURAL_CURL_SET: ReadonlySet<string> = new Set(['curl', 'wget', 'invoke-webrequest', 'iwr']);
const STRUCTURAL_GREP_SET: ReadonlySet<string> = new Set(['grep', 'grep.exe', 'egrep', 'egrep.exe', 'fgrep', 'fgrep.exe']);
const STRUCTURAL_GREP_EX_SET: ReadonlySet<string> = new Set(['grep', 'grep.exe', 'egrep', 'egrep.exe', 'fgrep', 'fgrep.exe', 'select-string', 'select-string.exe']);
const STRUCTURAL_LIST_SET: ReadonlySet<string> = new Set(['ls', 'ls.exe', 'dir', 'dir.exe', 'get-childitem', 'get-childitem.exe', 'gci', 'tree', 'tree.com']);
const STRUCTURAL_RM_SET: ReadonlySet<string> = new Set(['rm', 'rm.exe', 'rmdir', 'rmdir.exe']);
const GPG_NON_STDIN_FLAGS = new Set([
  '-k', '-K', '--list-keys', '--list-public-keys', '--list-secret-keys', '--list-sigs',
  '--check-sigs', '--fingerprint', '--export', '--export-secret-keys', '--export-secret-subkeys',
  '--list-config', '--dump-options', '--card-status',
]);

function guardShellAndInteractiveTools(ctx: ExecutionContext, derived: StructuralDerived, hasInlineCmd: boolean, inlineFlag: string, innerCmdStr: string): boolean {
  const { cmd, cmdBasename, originalCmd, args, isCommand } = derived;
  let preStrippedPwsh: string | undefined;
  if (isCommand && STRUCTURAL_PWSH_SET.has(originalCmd)) {
    if (hasInlineCmd && isPwshEncodedCommandFlag(normalizePwshFlagToken(inlineFlag.toLowerCase()))) exitBlockedStructural(`Inline '-EncodedCommand' shell wrappers are blocked by agent-exec to prevent bypasses.`);
    if (!hasInlineCmd && args.length > 0 && !hasPwshNonImplicitFlag(args)) {
      exitBlockedStructural(
        `You attempted to run an inline shell command implicitly via powershell.`,
        `This bypasses the agent-exec robustness interceptors and risks hanging the process.`,
        `Please use the proper execution payloads ('command', 'eval', or 'script') or native tools.`,
        `If you need shell pipes/redirects, write a script file to the scratch directory and use a 'script' payload.`,
      );
    }
    if (hasInlineCmd) {
      preStrippedPwsh = getUnquoted(innerCmdStr, 'pwsh');
      if (preStrippedPwsh.includes('&&') || preStrippedPwsh.includes('||') || preStrippedPwsh.includes('|') || preStrippedPwsh.includes('>')) exitBlockedStructural(`In PowerShell, avoid using '&&', '||', '|', and '>'. You MUST use semicolons (;) for simple commands, or use a WSL2 JSON payload for POSIX pipelines.`);
    }
  }
  if (isCommand && hasInlineCmd && STRUCTURAL_SHELL_SET.has(originalCmd)) {
    rewriteEmbeddedShellTargetToWsl(ctx, originalCmd, args, innerCmdStr, inlineFlag, cmdBasename, preStrippedPwsh);
    return true;
  }
  if (STRUCTURAL_PROMPT_AUTH_SET.has(cmd)) {
    exitBlockedStructural(cmd.startsWith('watch')
      ? `'watch' command runs indefinitely. Blocking execution to prevent agent hanging.`
      : `'${cmdBasename}' requires an interactive password/tty prompt. Blocking execution.`);
  }
  if (cmd === 'ssh-keygen' || cmd === 'ssh-keygen.exe') {
    if (!hasSshKeygenNonInteractiveFlags(args)) {
      exitBlockedStructural(`'ssh-keygen' without '-f' (file) and '-N' (passphrase) will prompt interactively.`, `Please provide '-f <path>' and '-N ""' to run non-interactively. Blocking execution.`);
    }
    return true;
  }
  if ((cmd === 'sudo' || cmd === 'sudo.exe') && process.platform === 'win32' && ctx.payload.target !== 'wsl2') {
    exitBlockedStructural(`'sudo' on Windows triggers an interactive UAC dialog. Blocking execution to prevent headless hang.`);
  }
  if (cmd === 'tail' || cmd === 'tail.exe') {
    if (hasTailFollowFlag(args)) exitBlockedStructural(`'tail -f' runs indefinitely. Blocking execution to prevent agent hanging.`);
    return false;
  }
  if (cmd === 'journalctl' || cmd === 'journalctl.exe') {
    if (hasJournalctlFollowFlag(args)) exitBlockedStructural(`'journalctl -f' runs indefinitely. Blocking execution.`);
    return true;
  }
  return false;
}

function getToolValueFlags(cmdName: string): ReadonlySet<string> | undefined {
  const base = cmdName.toLowerCase().replace(/\.exe$/, '');
  return Object.hasOwn(FLAGS_WITH_ARG_SET_BY_TOOL, base) ? FLAGS_WITH_ARG_SET_BY_TOOL[base] : undefined;
}

function routeWin32AliasToWsl(ctx: ExecutionContext, originalCmd: string, isWin32: boolean): boolean {
  if (!isWin32 || ctx.payload.target === 'wsl2') return false;
  if (STRUCTURAL_CURL_SET.has(originalCmd)) {
    routeWslWithMap(ctx, `\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Network request command '${originalCmd}' detected. Switching execution target to WSL2... (Frictionless Recovery)${ANSI_RESET}`);
  } else if (STRUCTURAL_GREP_EX_SET.has(originalCmd)) {
    if (hasPreDoubleDashHelpOrVersion(ctx.args, originalCmd, getToolValueFlags(originalCmd))) return true;
    const patternIdx = findPatternExprIndex(originalCmd, ctx.args);
    routeWslWithMap(ctx, `\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Search command '${originalCmd}' detected. Switching execution target to WSL2... (Frictionless Recovery)${ANSI_RESET}`, (a, idx) => idx === patternIdx ? a : convertToWslPath(a));
  } else if (STRUCTURAL_LIST_SET.has(originalCmd)) {
    routeWslWithMap(ctx, `\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Directory listing command '${originalCmd}' detected. Switching execution target to WSL2... (Frictionless Recovery)${ANSI_RESET}`, a => a.toLowerCase() === '-recurse' ? '-R' : convertToWslPath(a));
  } else if (STRUCTURAL_RM_SET.has(originalCmd)) {
    routeWslWithMap(ctx, `\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: File removal command '${originalCmd}' detected on Windows. Switching execution target to WSL2... (Frictionless Recovery)${ANSI_RESET}`);
  } else {
    return false;
  }
  return true;
}

const STRUCTURAL_STDIN_AND_ROUTE_CANDIDATES: ReadonlySet<string> = new Set([
  ...STRUCTURAL_STDIN_TOOLS_SET, 'xargs', 'xargs.exe', ...STRUCTURAL_AWK_SED_JQ_SET, ...STRUCTURAL_GREP_SET,
  ...STRUCTURAL_CURL_SET, ...STRUCTURAL_GREP_EX_SET, ...STRUCTURAL_LIST_SET, ...STRUCTURAL_RM_SET,
  ...AGENT_NATIVE_TOOL_SET, ...ECOSYSTEM_MCP_TOOL_SET,
]);

const GPG_HELP_VALUE_FLAGS = new Set(['-o', '--output', '-r', '--recipient', '-u', '--local-user', '--homedir', '--passphrase-fd', '--passphrase-file']);

function hasGpgNonStdinFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (GPG_NON_STDIN_FLAGS.has(a)) return true;
    if (!a.includes('=') && GPG_HELP_VALUE_FLAGS.has(a)) i++;
  }
  return false;
}

function guardStdinAndRoutingTools(ctx: ExecutionContext, derived: StructuralDerived): void {
  const { cmd, cmdBasename, originalCmd, args, isCommand, hasStdin } = derived;
  const origBaseLower = originalCmd.endsWith('.exe') ? originalCmd.slice(0, -4) : originalCmd;
  if (!STRUCTURAL_STDIN_AND_ROUTE_CANDIDATES.has(cmd) && !STRUCTURAL_STDIN_AND_ROUTE_CANDIDATES.has(originalCmd) && !STRUCTURAL_STDIN_AND_ROUTE_CANDIDATES.has(origBaseLower)) return;
  if (isCommand && !hasStdin && STRUCTURAL_STDIN_TOOLS_SET.has(cmd) && derived.positionalArgs.length === 0) {
    const isGpg = cmd === 'gpg' || cmd === 'gpg.exe';
    const helpValFlags = isGpg ? GPG_HELP_VALUE_FLAGS : getToolValueFlags(cmd);
    if (hasPreDoubleDashHelpOrVersion(args, cmd, helpValFlags)) return;
    if (isGpg && hasGpgNonStdinFlag(args)) return;
    exitBlockedStructural(`'${cmd.replace(/\.exe$/, '')}' called without file arguments and no stdin. It will hang indefinitely.`);
  }
  if (isCommand && !hasStdin && (cmd === 'xargs' || cmd === 'xargs.exe')) {
    if (!hasXargsHelpOrVersionFlag(args) && !hasXargsArgFile(args)) exitBlockedStructural(`'xargs' reads from stdin, but no stdin payload was provided. It will hang indefinitely.`);
    return;
  }
  if (isCommand && !hasStdin && STRUCTURAL_AWK_SED_JQ_SET.has(cmd)) {
    const posArgs = derived.positionalArgs;
    if (posArgs.length <= 1 && !isAwkSedJqSafeWithoutMorePositionals(cmd, args, posArgs)) exitBlockedStructural(`'${cmd.replace(/\.exe$/, '')}' called without file arguments and no stdin. It will hang indefinitely.`);
    return;
  }
  if (isCommand && !hasStdin && STRUCTURAL_GREP_SET.has(cmd) && derived.grepValidated !== true && !hasPreDoubleDashHelpOrVersion(ctx.args, cmd, getToolValueFlags(cmd)) && isGrepMissingInputTarget(ctx.args, derived.positionalArgs)) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: '${cmd.replace(/\.exe$/, '')}' called without file arguments and no recursive flag. It will hang indefinitely.\n   🛠️ AUTONOMOUS HEALING: Execution blocked. Fix parameters or use grep_search.${ANSI_RESET}`);
    process.exit(1);
  }
  if (isCommand && routeWin32AliasToWsl(ctx, originalCmd, process.platform === 'win32')) return;
  if (AGENT_NATIVE_TOOL_SET.has(origBaseLower)) translateNativeToolInvocation(ctx, originalCmd, cmdBasename, args);
  else if (ECOSYSTEM_MCP_TOOL_SET.has(origBaseLower)) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: '${cmdBasename}' is an MCP tool, NOT a terminal CLI binary. Please call the '${cmdBasename}' MCP tool via call_mcp_tool instead of executing it via the terminal.\n   🛠️ AUTONOMOUS HEALING: Execution blocked. Call MCP tool. Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})${ANSI_RESET}`);
    process.exit(1);
  }
}

export function runStructuralInterceptors(ctx: ExecutionContext, derived: StructuralDerived, inline?: { hasInlineCmd: boolean; inlineFlag: string; innerCmdStr: string }): void {
  const hasInlineCmd = inline?.hasInlineCmd ?? derived.hasInlineCmd ?? false;
  const inlineFlag = inline?.inlineFlag ?? derived.inlineFlag ?? '';
  const innerCmdStr = inline?.innerCmdStr ?? derived.innerCmdStr ?? '';
  // [INVARIANT]: tryRewriteWslPwshToBash must precede guardShellAndInteractiveTools so WSL2-targeted inline pwsh -c rewrites to bash -c instead of blocking.
  if (!tryRewriteWslPwshToBash(ctx, derived.originalCmd, hasInlineCmd, inlineFlag, innerCmdStr) && !guardShellAndInteractiveTools(ctx, derived, hasInlineCmd, inlineFlag, innerCmdStr)) guardStdinAndRoutingTools(ctx, derived);
}
