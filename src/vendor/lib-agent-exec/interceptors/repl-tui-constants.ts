// @ts-nocheck
import {
  DB_CLIENT_BASE_NAMES, ENV_ASSIGN_RE, NODE_VALUE_FLAGS, SHELL_BODY_WRAPPER_VALUE_FLAGS,
  expandAttachedWrapperTokens, findPwshCommandIndex, findUnwrappedBodyCmdIndex, hasLuaInteractiveFlag, isBodyScriptingReplInteractive, isBodyWinShellOrWslInteractive, isDoasInteractiveFlag,
  isSudoInteractiveFlag, isWrapperConsumingShortCluster, normalizeShellCmdToken, parseEnvSplitShortFlag, stripOutputRedirections,
} from './repl-body-parsers.js';
import { skipLeadingEnvOptionsAndAssigns, splitUnquotedShellSegments, tokenizeShellSegment, wrapperBase } from './repl-shell-quote-utils.js';
import { checkBodyPythonInteractiveArg, extractPosixHerestringTail } from './repl-runtime-parsers.js';
import { findPosixShellCAndBody } from './system-command-context.js';
export * from './repl-body-parsers.js';
export { splitUnquotedShellSegments, tokenizeShellSegment };

export const REPL_COMMANDS: readonly string[] = [
  'node', 'node.exe', 'node.cmd', 'python', 'python.exe', 'python.cmd', 'python3', 'python3.exe',
  'pwsh', 'pwsh.exe', 'powershell', 'powershell.exe', 'cmd', 'cmd.exe', 'wsl', 'wsl.exe', 'adb', 'adb.exe',
  'bash', 'bash.exe', 'sh', 'sh.exe', 'zsh', 'zsh.exe', 'ash', 'ash.exe', 'dash', 'dash.exe', 'bun', 'bun.exe', 'bun.cmd',
  'ruby', 'ruby.exe', 'ruby.cmd', 'perl', 'perl.exe', 'perl.cmd',
  'ts-node', 'tsx', 'tsx.exe', 'tsx.cmd', 'deno', 'deno.exe', 'irb', 'irb.exe', 'iex', 'iex.exe', 'php', 'php.exe', 'lua', 'lua.exe', 'irssi', 'irssi.exe', 'mysql', 'mysql.exe', 'psql', 'psql.exe', 'sqlite3', 'sqlite3.exe', 'sqlite', 'sqlite.exe',
  'redis-cli', 'redis-cli.exe', 'mongo', 'mongo.exe', 'mongosh', 'mongosh.exe', 'pry', 'pry.exe', 'tinker', 'tinker.exe', 'scala', 'scala.exe', 'clojure', 'clojure.exe', 'sbcl', 'sbcl.exe', 'ghci', 'ghci.exe', 'erl', 'erl.exe', 'hugs', 'hugs.exe', 'kdb', 'kdb.exe', 'q', 'q.exe', 'r', 'r.exe', 'R', 'R.exe',
  'ssh', 'ssh.exe', 'sftp', 'sftp.exe', 'ftp', 'ftp.exe', 'telnet', 'telnet.exe', 'openssl', 'openssl.exe',
];

const BASE_TUI_COMMANDS = [
  'less', 'more', 'vi', 'vim', 'nvim', 'nano', 'emacs', 'top', 'htop', 'tmux', 'screen',
  'lazygit', 'lazydocker', 'k9s', 'ncdu', 'fzf', 'mut', 'mc', 'micro', 'w3m', 'lynx',
  'links', 'btop', 'nmon', 'glances', 'vimdiff', 'joe', 'bat', 'glow', 'tig', 'nmtui',
  'minikube', 'k3d', 'alsamixer', 'cfdisk', 'cgdisk', 'parted', 'irssi',
];

export const TUI_COMMANDS: readonly string[] = [...BASE_TUI_COMMANDS, ...BASE_TUI_COMMANDS.map(c => `${c}.exe`)];
export const TUI_BASE_SET: ReadonlySet<string> = new Set(BASE_TUI_COMMANDS.map(c => c.toLowerCase()));
export const SHELL_CLI_BASE_SET: ReadonlySet<string> = new Set(['sh', 'bash', 'zsh', 'ash', 'dash', 'pwsh', 'powershell', 'cmd', 'wsl']);
export const REPL_BASE_SET: ReadonlySet<string> = new Set(REPL_COMMANDS.map(c => c.toLowerCase().replace(/\.(?:exe|cmd)$/i, '')).filter(base => !DB_CLIENT_BASE_NAMES.has(base)));

export const PWSH_UI_CMDLETS: readonly string[] = ['Get-Credential', 'Show-Command', 'Out-GridView', 'Read-Host', 'PromptForChoice'];

const PATH_PREFIX = `(?:[^\\s;|&\`'"]*[\\\\/])?`;
const PWSH_PRE_C_FLAGS = `(?:[ \\t]+-(?!c\\b|command\\b|cwa\\b|commandw[a-z]*\\b|ec\\b|en\\b|encodedcommand\\b)[a-zA-Z]+(?:[ \\t]+[^-\\s;|&'"][^\\s;|&'"]*)?)*`;
const POSIX_PRE_C_FLAGS = `(?:[ \\t]+(?:--(?:rcfile|init-file)[ \\t]+[^\\s;|&]+|--(?!(?:command|interactive)\\b)[a-zA-Z0-9_.-]+(?:=[^\\s;|&]+)?|[+-][oO][ \\t]+[^\\s;|&]+|[-+][a-bd-zA-Z]+))*`;
const SHELL_WRAPPER_PREFIX = `(?:${PATH_PREFIX}(?:(?:pwsh|powershell)(?:\\.exe)?${PWSH_PRE_C_FLAGS}\\s+(?:(?:-cwa|-command(?:withargs)?|-c|-command)(?:\\s+|:)|\\/[cr](?:\\s+|[=:]))|(?:bash|sh|zsh|ash|dash)(?:\\.exe)?${POSIX_PRE_C_FLAGS}\\s+(?:-[a-lnp-zA-NP-Z]*c(?:\\s+|(?=['"]))|--command(?:\\s+|=))|(?:cmd|wsl)(?:\\.exe)?\\s+\\/[cr](?:\\s+|[=:]))(?:['"]\\s*)?)?`;
const SU_WRAPPER_PREFIX = `(?:su[ \\t]+(?:-[^\\s]*[ \\t]+)*(?:[^\\s-][^\\s]*[ \\t]+)?(?:-[lmpt]*c[ \\t]*|--command(?:=[ \\t]*|[ \\t]+))(?:['"][ \\t]*)?)?`;
const ENV_SPLIT_PREFIX = `(?:env[ \\t]+(?:(?:-[i0v]*S[ \\t]*|--split-string(?:=[ \\t]*|[ \\t]+))(?:['"][ \\t]*)?)?)?`;
export const CMD_PREFIX_SOURCE = `(?:^|[;\\n&|{}\`]|\\$\\()\\s*(?:['"]\\s*)?${SHELL_WRAPPER_PREFIX}(?:(?:sudo|env|doas|time|timeout|stdbuf|nohup|exec)\\s+)*${ENV_SPLIT_PREFIX}${SU_WRAPPER_PREFIX}(?:su\\s+)?(?:['"]\\s*)?`;

const REPL_SHELL_CMD_LOOKAHEAD = `(?!\\s+(?:-c|-command|\\/[cr])\\b)`;
const REPL_PATTERN = (() => {
  const shellBases = new Set(['sh', 'bash', 'zsh', 'ash', 'dash', 'pwsh', 'powershell', 'cmd', 'wsl']);
  const suffixGroups = new Map<string, Set<string>>();
  for (const c of REPL_COMMANDS) {
    const base = c.replace(/\.(?:exe|cmd)$/i, '');
    const lowerBase = base.toLowerCase();
    if (DB_CLIENT_BASE_NAMES.has(lowerBase)) continue;
    let group = suffixGroups.get(base);
    if (group === undefined) { group = new Set(); suffixGroups.set(base, group); }
    const extMatch = /\.(exe|cmd)$/i.exec(c);
    group.add(extMatch !== null ? extMatch[0].toLowerCase() : '');
  }
  const parts: string[] = [];
  for (const [base, exts] of suffixGroups) {
    const escaped = base.replace(/\./g, '\\.');
    const hasExe = exts.has('.exe');
    const hasCmd = exts.has('.cmd');
    const suffix = hasExe && hasCmd ? '(?:\\.exe|\\.cmd)?' : (hasExe ? '(?:\\.exe)?' : (hasCmd ? '(?:\\.cmd)?' : ''));
    parts.push(shellBases.has(base.toLowerCase()) ? `${escaped}${suffix}${REPL_SHELL_CMD_LOOKAHEAD}` : `${escaped}${suffix}`);
  }
  return parts.join('|');
})();

export const TUI_FAST_REGEX = new RegExp(`\\b(?:${BASE_TUI_COMMANDS.map((c) => c.replace(/\./g, '\\.')).join('|')})\\b`, 'i');
const REPL_FAST_NAMES = REPL_COMMANDS.filter(c => !DB_CLIENT_BASE_NAMES.has(c.toLowerCase().replace(/\.exe$/, '')) && !c.includes('.') && c.length > 1).map(c => c.replace(/\./g, '\\.'));
export const REPL_FAST_REGEX = new RegExp(`(?:--inspect|--debug[_-]port|\\b(?:${REPL_FAST_NAMES.join('|')}|m?pdb|inspect)\\b|(?<![-/])\\b[qr]\\b)`, 'i');

const NON_FLAG_INTERACTIVE_PATTERN = `(?:--inspect(?:[_-](?:brk|wait|port))?(?:\\b(?![-_]))|--debug[_-]port(?:\\b(?![-_]))|-[a-zA-Z]*m\\s*pdb\\b)`;
const SHELL_PY_INTERACTIVE = `(?:bash|sh|zsh|ash|dash|python3?|node)(?:\\.exe|\\.cmd)?`;
const OPT_PRE_FLAGS = `(?:[ \\t]+(?!(?:-c|-e|-m|--command|--eval)\\b)[-+][a-zA-Z0-9_.:-]+(?:=[^\\s;|&]+)?(?:[ \\t]+[^-+\\s;|&][^\\s;|&]*)?)*`;

export const INTERACTIVE_FLAG_REGEX = new RegExp(
  `(${CMD_PREFIX_SOURCE})(${PATH_PREFIX})(?:(${SHELL_PY_INTERACTIVE})${OPT_PRE_FLAGS}[ \\t]+(?:-(?:[a-zA-Z]*i[a-zA-Z]*)|--interactive)(?=\\s|$|[;)|&><])|(${REPL_PATTERN})${OPT_PRE_FLAGS}[ \\t]+${NON_FLAG_INTERACTIVE_PATTERN})`,
  'i',
);
let cachedGlobalInteractiveFlagRegex: RegExp | undefined;

const PY_SHORT_I_RE = /^-[a-bd-ln-zA-VY-Z]*i[a-zA-Z]*$/;
const NODE_SHORT_I_RE = /^-[a-df-oq-zA-Z]*i[a-zA-Z]*$/;
const SH_SHORT_I_RE = /^-[a-zA-Z]*i[a-zA-Z]*$/;

const BUN_DENO_SUBCMD_INSPECT_RE = /(?:^|[;\n&|`]|\$\()\s*(?:[^\s;|`'"]*[\\/])?(?:bun|deno)(?:\.exe|\.cmd)?[ \t]+(?:(?:-[a-zA-Z0-9_.-]+(?:=[^\s;|&]+)?[ \t]+(?:[^-\s;|&`'"()][^\s;|&`'"()]*[ \t]+)?)*(?:run|test|bench|serve|task|eval|x|exec)[ \t]+)?(?:-[a-zA-Z0-9_.-]+(?:=[^\s;|&]+)?[ \t]+(?:[^-\s;|&`'"()][^\s;|&`'"()]*[ \t]+)?)*(?:--inspect(?:[_-](?:brk|wait|port))?(?:=[^\s;|&]+)?|--debug[_-]port(?:=[^\s;|&]+)?)(?=\s|$|[;)|&])/i;

export function matchInteractiveFlagInBody(body: string): RegExpExecArray | null {
  cachedGlobalInteractiveFlagRegex ??= new RegExp(INTERACTIVE_FLAG_REGEX.source, `${INTERACTIVE_FLAG_REGEX.flags.replace(/g/g, '')}g`);
  for (const m of body.matchAll(cachedGlobalInteractiveFlagRegex)) {
    if (m[3] !== undefined) {
      const cmdLow = m[3].toLowerCase();
      const flagRe = cmdLow.startsWith('python') ? PY_SHORT_I_RE : (cmdLow.startsWith('node') ? NODE_SHORT_I_RE : SH_SHORT_I_RE);
      const toks = m[0].trim().split(/\s+/);
      const hasLowerIOrInteractive = toks.some((t) => t.toLowerCase() === '--interactive' || (t.startsWith('-') && !t.startsWith('--') && flagRe.test(t)));
      if (!hasLowerIOrInteractive) continue;
    }
    return m;
  }
  const subInspectMatch = BUN_DENO_SUBCMD_INSPECT_RE.exec(body);
  return subInspectMatch !== null ? subInspectMatch : null;
}
export const NODE_INSPECT_SUBCMD_REGEX = new RegExp(`(${CMD_PREFIX_SOURCE})(${PATH_PREFIX})(node(?:\\.exe|\\.cmd)?)\\s+(?:--?\\S+\\s+)*inspect\\b`, 'i');

export const WATCH_REGEX = new RegExp(`${CMD_PREFIX_SOURCE}${PATH_PREFIX}watch(?:\\.exe)?\\s+`, 'i');
export const TAIL_F_REGEX = new RegExp(`(${CMD_PREFIX_SOURCE})(${PATH_PREFIX})tail(?:\\.exe)?[^\\n;|&]*\\s(?:(?:-(?:[a-zA-Z]*|\\d+[bckm]?)|\\+\\d+[bckm]?)[fF][a-zA-Z0-9]*|--f(?:o(?:l(?:l(?:o(?:w)?)?)?)?)?)(?=\\s|=|$|[;\\n&|)])`, 'i');
export const JOURNALCTL_FOLLOW_REGEX = /\b[jJ]ournalctl(?:\.[eE][xX][eE])?\b[^;\n|&]*(?:\s-(?:[exqrkaobml]*f\S*)|\s--[fF][oO][lL][lL][oO][wW]\b)/;
export const DOCKER_LOGS_REGEX = /\b(?:docker(?:-compose)?|podman(?:-compose)?|kubectl)(?:\.exe)?\b(?:[ \t]+(?!logs\b)[^\s;|&]+)*[ \t]+logs\b(?:[ \t]+(?!(?:-[a-zA-Z]*f[a-zA-Z]*\b|--follow\b(?!=(?:false|0|no|off)\b)))[^\s;|&]+)*[ \t]+(?:-[a-zA-Z]*f[a-zA-Z]*\b|--follow\b(?!=(?:false|0|no|off)\b))/i;
export const NODE_WATCH_REGEX = /\b(?:node|bun|deno|tsx|npx|pnpx|bunx|yarn|pnpm|npm|vitest|jest)(?:\.exe|\.cmd)?\b[^\n;|&]*(?:--watch(?:[_-](?:path|hmr)|all)?|--hot)\b(?!=(?:false|0|no|off)\b)/i;
export const WATCH_TOOL_REGEX = new RegExp(`${CMD_PREFIX_SOURCE}${PATH_PREFIX}(?:nodemon|ts-node-dev)(?:\\.exe|\\.cmd)?\\b`, 'i');
export const TSX_WATCH_REGEX = /\b(?:tsx|vitest)(?:\.exe|\.cmd)?[ \t]+(?:--?[a-zA-Z0-9_.-]+(?:=[^\s;|&]+)?[ \t]+(?:[^-\s;|&`'"()][^\s;|&`'"()]*[ \t]+)?)*(?:watch|--watch)\b/i;
export const PM2_INTERACTIVE_REGEX = /\bpm2(?:\.exe|\.cmd)?(?:[ \t]+(?:--?[a-zA-Z0-9_.-]+(?:=[^\s;|&]+)?(?:[ \t]+(?!(?:logs|monit|dash)\b)[^-\s;|&`'"()][^\s;|&`'"()]*)?))*[ \t]+(?:logs|monit|dash)\b/i;
export const BUN_REPL_REGEX = /\b(?:bun|deno)(?:\.exe|\.cmd)?\s+repl\b/i;
export const CMD_PAUSE_REGEX = /(?:^|[;&|\n]\s*)pause\b/i;
export const PWSH_NO_EXIT_REGEX = /\b(?:pwsh|powershell)(?:\.exe)?\s+[^\n;|&]*-noe(?:x(?:it?)?)?\b/i;
export const PWSH_UI_REGEX = /\b(?:Get-Credential|Show-Command|Out-GridView|Read-Host|PromptForChoice)\b/i;
export const INLINE_SHELL_REGEX = new RegExp(`${CMD_PREFIX_SOURCE}(?:[^\\s;|&\`'"]*[\\\\/])?(?:(?:pwsh(?:\\.exe)?|powershell(?:\\.exe)?)(?:['"]|\\b)${PWSH_PRE_C_FLAGS}\\s+(?:-c|-command|-cwa|-commandwithargs|-ec|-encodedcommand|-en)\\b|(?:bash(?:\\.exe)?|sh(?:\\.exe)?)(?:['"]|\\b)${POSIX_PRE_C_FLAGS}\\s+(?:-[a-lnp-zA-NP-Z]*c|-command)\\b|cmd(?:\\.exe)?(?:['"]|\\b)\\s+(?:\\/[^\\s;|&]+\\s+)*(?:\\/[^\\s;|&/]+)*\\/[cr](?:\\b|\\S)|wsl(?:\\.exe)?(?:['"]|\\b)\\s+(?:-c|-command|\\/[cr]|-e|--exec)\\b)`, 'i');
export const IMPLICIT_PWSH_REGEX = new RegExp(`${CMD_PREFIX_SOURCE}(?:[^\\s;|&\`'"]*[\\\\/])?(?:pwsh(?:\\.exe)?|powershell(?:\\.exe)?)(?:['"]|\\b)\\s+(?:-(?:nologo|noprofile|noninteractive|mta|sta|noexit|(?:executionpolicy|ep|workingdirectory|wd|inputformat|if|outputformat|of|configurationname|settingsfile|custompipename)\\s+\\S+|version\\s+\\d+(?:\\.\\d+)*)\\s+)*(?!-(?:nologo|noprofile|noninteractive|mta|sta|noexit|executionpolicy|ep|workingdirectory|wd|inputformat|if|outputformat|of|configurationname|settingsfile|custompipename|file|help|version|\\?|h|v)\\b|-(?:file|f)(?:\\s+\\S|:\\S)|--?(?:help|version)\\b)(?!\\/\\?)\\S+`, 'i');

export interface ShellBodyBlockRule {
  readonly re: RegExp;
  readonly fastRe?: RegExp;
  readonly hint: string;
  readonly detail?: string;
  readonly nonWslOnly?: boolean;
  readonly useUnwrappedDb?: boolean;
}

const SHELL_WRAPPER_SEG_RE = /^(?:[^\s;|&`'"]*[\\/])?(?:(?:pwsh|powershell|wsl)(?:\.exe)?\s+(?:(?:-c|-command)(?:\s+|:)|\/[cr](?:\s+|[=:]))|(?:bash|sh|zsh|ash|dash)(?:\.exe)?(?:[ \t]+(?:--(?:rcfile|init-file)[ \t]+[^\s;|&]+|--(?!(?:command|interactive)\b)[a-zA-Z0-9_.-]+(?:=[^\s;|&]+)?|[+-][oO][ \t]+[^\s;|&]+|[-+][a-bd-zA-Z]+))*\s+(?:-[a-lnp-zA-NP-Z]*c|--command(?:\s+|=))|cmd(?:\.exe)?\s+(?:\/[^\s;|&]+\s+)*(?:\/[^\s;|&/]+)*\/[cr](?:\s+|[=:]|(?=\S)))/i;
const TRAILING_CMD_DELIMS_RE = /['")]+$/;
const CMD_WIN_EXT_RE = /\.(?:exe|cmd)$/i;
export const BODY_PM_WRAPPERS: ReadonlySet<string> = new Set(['npx', 'pnpx', 'bunx', 'pnpm', 'npm', 'yarn', 'bun']);
const BODY_PM_DELEGATE_SUBS: ReadonlySet<string> = new Set(['exec', 'x', 'dlx', 'run']);
const BODY_PM_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-C', '-c', '-p', '--package', '--dir', '--cwd', '--prefix', '--filter', '-F', '--userconfig', '-w', '--workspace',
  '--registry', '--cache', '--loglevel', '--globalconfig', '--store-dir', '--reporter', '--mutex',
  '--network-timeout', '--tag', '--access', '--otp', '--scope', '--auth-type', '--config',
]);
const BODY_HELP_FLAGS: ReadonlySet<string> = new Set(['--version', '-version', '--help', '-help', '-V', '-h']);
const BODY_JS_REPLS: ReadonlySet<string> = new Set(['node', 'bun', 'deno', 'tsx', 'ts-node']);
const BODY_ALWAYS_INTERACTIVE_REPLS: ReadonlySet<string> = new Set(['irb', 'pry', 'iex', 'tinker', 'ghci', 'hugs', 'ftp', 'telnet']);

const CONTAINER_SHELL_VALUE_FLAGS: ReadonlySet<string> = new Set(['-o', '+o', '-O', '+O', '--rcfile', '--init-file']);
const CONTAINER_SHELL_COMBINED_O_RE = /^[-+][a-zA-Z]*[oO]$/;

export function isContainerShellNonInteractive(args: readonly string[]): boolean {
  let sawExec = false, sawShellStdin = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === '--') return !sawShellStdin && (sawExec || i + 1 < args.length);
    if (a === '--interactive' || (!a.startsWith('--') && SH_SHORT_I_RE.test(a))) return false;
    if (a === '--version' || a === '--help') return true;
    const isShort = !a.startsWith('--') && a.startsWith('-'), isCombinedO = isShort && CONTAINER_SHELL_COMBINED_O_RE.test(a);
    if (a === '-c' || a === '--command' || a.startsWith('--command=') || (isShort && /^-[a-lnp-zA-NP-Z]*c/.test(a))) sawExec = true;
    else if (isShort && !isCombinedO && a.slice(1).includes('s')) sawShellStdin = true;
    if (CONTAINER_SHELL_VALUE_FLAGS.has(a) || (isCombinedO && !a.slice(1).includes('c'))) { i++; continue; }
    if (a.startsWith('-') || a.startsWith('+')) continue;
    return sawShellStdin ? sawExec : true;
  }
  return sawExec;
}

const PM_CALL_SHORT_NEXT_RE = /^-[a-bd-oq-zA-Z]*c$/;
const PM_CALL_SHORT_ATTACHED_RE = /^-[a-bd-oq-zA-Z]*c(.+)$/;
const PM_PKG_SHORT_NEXT_RE = /^-[a-bd-oq-zA-Z]*p$/;

export function unwrapBodyPmWrapperTokens(tokens: readonly string[], allowRunSub = true): { base: string; args: string[] } | null {
  if (tokens.length === 0) return null;
  const first = tokens[0] ?? '';
  const firstSlash = Math.max(first.lastIndexOf('/'), first.lastIndexOf('\\'));
  const firstBase = (firstSlash >= 0 ? first.slice(firstSlash + 1) : first).replace(TRAILING_CMD_DELIMS_RE, '').replace(CMD_WIN_EXT_RE, '').toLowerCase();
  if (!BODY_PM_WRAPPERS.has(firstBase)) return null;
  let sawSub = firstBase === 'npx' || firstBase === 'pnpx' || firstBase === 'bunx';
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === undefined) return null;
    if (t === '--') {
      if (!sawSub || i + 1 >= tokens.length) return null;
      const inner = tokens[i + 1] ?? '';
      const slash = Math.max(inner.lastIndexOf('/'), inner.lastIndexOf('\\'));
      const innerBase = (slash >= 0 ? inner.slice(slash + 1) : inner).replace(TRAILING_CMD_DELIMS_RE, '').replace(CMD_WIN_EXT_RE, '').toLowerCase();
      return { base: innerBase, args: tokens.slice(i + 2) };
    }
    if (!sawSub && BODY_PM_DELEGATE_SUBS.has(t.toLowerCase()) && (allowRunSub || t.toLowerCase() !== 'run')) { sawSub = true; continue; }
    if (firstBase === 'npx' || firstBase === 'bunx' || (firstBase === 'npm' && sawSub)) {
      const isCallNext = t === '-c' || t === '--call' || t === '--call=' || t === '-c=' || (!t.startsWith('--') && PM_CALL_SHORT_NEXT_RE.test(t));
      const attachedCall = !isCallNext ? (t.startsWith('--call=') ? t.slice(7) : t.startsWith('-c=') ? t.slice(3) : (!t.startsWith('--') && PM_CALL_SHORT_ATTACHED_RE.test(t) ? t.slice(t.indexOf('c') + 1) : undefined)) : undefined;
      if (isCallNext || attachedCall !== undefined) {
        const callStr = isCallNext ? tokens[i + 1] : attachedCall;
        if (callStr === undefined) return null;
        const innerToks = tokenizeShellSegment(callStr);
        if (innerToks.length === 0) return null;
        const innerFirst = innerToks[0] ?? '';
        const slash = Math.max(innerFirst.lastIndexOf('/'), innerFirst.lastIndexOf('\\'));
        const innerBase = (slash >= 0 ? innerFirst.slice(slash + 1) : innerFirst).replace(TRAILING_CMD_DELIMS_RE, '').replace(CMD_WIN_EXT_RE, '').toLowerCase();
        return { base: innerBase, args: innerToks.slice(1) };
      }
    }
    if (BODY_PM_VALUE_FLAGS.has(t) || (sawSub && (t === '-p' || t === '--package' || (!t.startsWith('--') && PM_PKG_SHORT_NEXT_RE.test(t))))) { i++; continue; }
    if (t.startsWith('-')) continue;
    if (!sawSub) return null;
    const slash = Math.max(t.lastIndexOf('/'), t.lastIndexOf('\\'));
    const innerBase = (slash >= 0 ? t.slice(slash + 1) : t).replace(TRAILING_CMD_DELIMS_RE, '').replace(CMD_WIN_EXT_RE, '').toLowerCase();
    return { base: innerBase, args: tokens.slice(i + 1) };
  }
  return null;
}

const SHELL_WRAPPER_CHAIN_SET: ReadonlySet<string> = new Set([
  'sudo', 'sudo.exe', 'env', 'env.exe', 'timeout', 'timeout.exe', 'doas', 'nohup', 'stdbuf',
  'time', 'exec', 'wsl', 'wsl.exe', 'nice', 'nice.exe', 'ionice', 'ionice.exe', 'setsid', 'chrt', 'taskset',
]);

function unwrapEnvSplitStringArg(curArgs: readonly string[], idx: number): { cmdBasename: string; args: string[] } | null {
  const a = curArgs[idx] ?? '';
  const splitOpt = a === '--split-string' || a.startsWith('--split-string=') ? null : parseEnvSplitShortFlag(a);
  const splitVal = a.startsWith('--split-string=')
    ? a.slice('--split-string='.length)
    : (a === '--split-string' ? curArgs[idx + 1] : (splitOpt !== null ? (splitOpt.attached.length > 0 ? splitOpt.attached : curArgs[idx + 1]) : undefined));
  if (splitVal === undefined) return null;
  const consumesNext = a === '--split-string' || splitOpt?.attached.length === 0;
  const combined = [...tokenizeShellSegment(splitVal), ...curArgs.slice(idx + (consumesNext ? 2 : 1))];
  const k = skipLeadingEnvOptionsAndAssigns(combined);
  if (k >= combined.length) return null;
  return { cmdBasename: (combined[k] ?? '').replace(/^.*[/\\]/, '').toLowerCase(), args: combined.slice(k + 1) };
}

export function unwrapShellWrapperChain(cmdBasename: string, args: readonly string[], includePm: boolean | 'exec-only' = true): { cmdBasename: string; args: string[]; viaWsl: boolean } {
  let curBase = cmdBasename.replace(/^.*[/\\]/, '').toLowerCase(), curArgs = [...args], viaWsl = false;
  for (let depth = 0; depth < 16; depth++) {
    if (!SHELL_WRAPPER_CHAIN_SET.has(curBase)) {
      if (includePm === false) break;
      const pm = unwrapBodyPmWrapperTokens([curBase, ...curArgs], includePm !== 'exec-only');
      if (pm === null) break;
      curBase = pm.base;
      curArgs = pm.args;
      continue;
    }
    const noExt = curBase.replace(/\.(?:exe|cmd)$/i, '');
    if (noExt === 'wsl') viaWsl = true;
    const valFlags = SHELL_BODY_WRAPPER_VALUE_FLAGS[curBase] ?? SHELL_BODY_WRAPPER_VALUE_FLAGS[noExt];
    let skippedPosArg = false;
    let sawPidFlag = false;
    let nextIdx = -1;
    for (let i = 0; i < curArgs.length; i++) {
      const a = curArgs[i];
      if (a === undefined || a === '--') {
        const skipOffset = a === '--' && (noExt === 'timeout' || ((noExt === 'taskset' || noExt === 'chrt') && !sawPidFlag)) && !skippedPosArg ? 2 : 1;
        if (a === '--' && i + skipOffset < curArgs.length) nextIdx = i + skipOffset;
        break;
      }
      if ((noExt === 'sudo' && isSudoInteractiveFlag(a)) || (noExt === 'doas' && isDoasInteractiveFlag(a))) return { cmdBasename: 'bash', args: [], viaWsl };
      const flagKey = noExt === 'wsl' ? a.toLowerCase() : a;
      if (noExt === 'wsl' && (flagKey === '-e' || flagKey === '--exec')) { nextIdx = i + 1; break; }
      if (noExt === 'env') {
        const envSplit = unwrapEnvSplitStringArg(curArgs, i);
        if (envSplit !== null) { curBase = envSplit.cmdBasename; curArgs = envSplit.args; nextIdx = -2; break; }
      }
      if ((noExt === 'taskset' || noExt === 'chrt') && (a === '-p' || a === '--pid')) sawPidFlag = true;
      if ((valFlags !== undefined && valFlags.has(flagKey)) || isWrapperConsumingShortCluster(noExt, a)) { i++; continue; }
      if (a.startsWith('-')) continue;
      if ((noExt === 'env' || noExt === 'sudo') && ENV_ASSIGN_RE.test(a)) continue;
      if (!skippedPosArg && (noExt === 'timeout' || ((noExt === 'taskset' || noExt === 'chrt') && !sawPidFlag))) { skippedPosArg = true; continue; }
      nextIdx = i;
      break;
    }
    if (nextIdx === -2) continue;
    if (nextIdx === -1 || curArgs[nextIdx] === undefined) break;
    const innerCmd = curArgs[nextIdx] ?? '';
    curBase = innerCmd.replace(/^.*[/\\]/, '').toLowerCase();
    curArgs = curArgs.slice(nextIdx + 1);
  }
  return { cmdBasename: curBase, args: curArgs, viaWsl };
}

export function isAdbShellInteractive(restArgs: readonly string[]): boolean {
  let sawShell = false;
  for (let i = 0; i < restArgs.length; i++) {
    const a = restArgs[i] ?? '';
    if (a === '--') break;
    if (!sawShell) {
      if (a === '-s' || a === '-H' || a === '-P' || a === '-L') { i++; continue; }
      if (a.startsWith('-')) continue;
      if (a === 'shell') { sawShell = true; continue; }
      return false;
    }
    if (a === '-e') { i++; continue; }
    if (a.startsWith('-')) continue;
    return false;
  }
  return sawShell;
}

const BODY_JS_SUBCMDS: ReadonlySet<string> = new Set(['run', 'test', 'bench', 'serve', 'task', 'eval', 'x', 'exec']);
const BODY_FALSY_WATCH_VALS: ReadonlySet<string> = new Set(['false', '0', 'no', 'off']);
export const BODY_BATCH_REPLS: ReadonlySet<string> = new Set(['scala', 'clojure', 'sbcl', 'kdb', 'q', 'r']);
const BODY_BATCH_VALUE_FLAGS: ReadonlySet<string> = new Set(['-e', '--eval', '-f', '--file', '--script', '--load', '-cp', '-classpath', '--classpath', '-encoding', '--encoding', '-i', '-M', '-X', '-T', '-A']);
const BODY_BATCH_EXEC_FLAGS: ReadonlySet<string> = new Set(['-e', '--eval', '-c', '-f', '--file', '--script', '--batch', '--slave', '-M', '-X']);

export function isBodyBatchReplInteractive(restArgs: readonly string[]): boolean {
  for (let i = 0; i < restArgs.length; i++) {
    const a = restArgs[i];
    if (a === undefined) continue;
    if (a === '--') return i + 1 >= restArgs.length;
    const eq = a.indexOf('=');
    const key = eq === -1 ? a : a.slice(0, eq);
    if (BODY_BATCH_EXEC_FLAGS.has(key)) return false;
    if (eq === -1 && BODY_BATCH_VALUE_FLAGS.has(a)) { i++; continue; }
    if (!a.startsWith('-')) return false;
  }
  return true;
}

function isBodySegmentInteractiveRepl(base: string, restArgs: readonly string[]): boolean {
  if (restArgs.some(a => BODY_HELP_FLAGS.has(a))) return false;
  if (BODY_ALWAYS_INTERACTIVE_REPLS.has(base)) return true;
  if (base === 'cmd' || base === 'pwsh' || base === 'powershell' || base === 'wsl') return isBodyWinShellOrWslInteractive(base, restArgs);
  if (base === 'php' || base === 'perl' || base === 'ruby') return isBodyScriptingReplInteractive(base, restArgs);
  if (base === 'erl') return !restArgs.some(a => a === '-noshell' || a === '-eval' || a === '-s' || a === '-run');
  if (BODY_BATCH_REPLS.has(base)) return isBodyBatchReplInteractive(restArgs);
  if (base === 'adb') return isAdbShellInteractive(restArgs);
  if (base === 'lua' && hasLuaInteractiveFlag(restArgs)) return true;
  if (BODY_JS_REPLS.has(base) || base === 'python' || base === 'python3' || base === 'bash' || base === 'sh' || base === 'zsh' || base === 'ash' || base === 'dash' || base === 'lua') {
    const isJs = BODY_JS_REPLS.has(base), isPy = base === 'python' || base === 'python3';
    let skippedJsSubcmd = !(base === 'bun' || base === 'deno'), sawJsExec = false, sawShellStdin = false;
    for (let i = 0; i < restArgs.length; i++) {
      const a = restArgs[i] ?? '';
      if (a === '--') return (!isJs && !isPy && base !== 'lua' && sawShellStdin) ? true : (i + 1 < restArgs.length || sawJsExec ? false : true);
      const eq = a.indexOf('=');
      const rawKey = eq === -1 ? a : a.slice(0, eq), lowKey = rawKey.toLowerCase();
      const normKey = lowKey.startsWith('--') ? `--${lowKey.slice(2).replaceAll('_', '-')}` : lowKey;
      const watchEnabled = eq === -1 || !BODY_FALSY_WATCH_VALS.has(a.slice(eq + 1).toLowerCase());
      if (isJs && (rawKey === '-i' || normKey === '--interactive' || normKey === '--inspect' || normKey === '--inspect-brk' || normKey === '--inspect-wait' || normKey === '--inspect-port' || normKey === '--debug-port' || (watchEnabled && (normKey === '--hot' || normKey === '--watch' || normKey === '--watch-path' || normKey === '--watch-hmr' || normKey === '--watchall')))) return true;
      if (isJs && (rawKey === '-e' || normKey === '--eval' || rawKey === '-p' || normKey === '--print')) { sawJsExec = true; if (eq === -1) i++; continue; }
      if (isPy) { const pyRes = checkBodyPythonInteractiveArg(rawKey, normKey, a, eq, restArgs[i + 1]); if (pyRes !== null) return pyRes; }
      if (base === 'lua' && (rawKey === '-e' || rawKey.startsWith('-e'))) return false;
      if (!isJs && !isPy && base !== 'lua') {
        if (normKey === '--interactive' || (!rawKey.startsWith('--') && SH_SHORT_I_RE.test(rawKey))) return true;
        if (rawKey === '-c' || normKey === '--command' || (rawKey.startsWith('-') && !rawKey.startsWith('--') && rawKey.slice(1).includes('c'))) return false;
        if (!rawKey.startsWith('--') && rawKey.startsWith('-') && !CONTAINER_SHELL_COMBINED_O_RE.test(rawKey) && rawKey.slice(1).includes('s')) sawShellStdin = true;
      }
      if (eq === -1 && ((isJs && (NODE_VALUE_FLAGS.has(rawKey) || NODE_VALUE_FLAGS.has(normKey) || ((base === 'bun' || base === 'deno') && rawKey === '-c'))) || (base === 'lua' && rawKey === '-l') || (!isJs && !isPy && base !== 'lua' && (CONTAINER_SHELL_VALUE_FLAGS.has(rawKey) || (CONTAINER_SHELL_COMBINED_O_RE.test(rawKey) && !rawKey.slice(1).includes('c')))))) { i++; continue; }
      if (a.startsWith('-') || a.startsWith('+')) continue;
      if (isJs && (((base === 'bun' || base === 'deno') && a === 'repl') || (base === 'tsx' && a === 'watch') || (base === 'node' && a === 'inspect'))) return true;
      if (isJs && !skippedJsSubcmd && BODY_JS_SUBCMDS.has(a)) { skippedJsSubcmd = true; sawJsExec = true; continue; }
      if (!isJs && !isPy && base !== 'lua' && sawShellStdin) return true;
      return false;
    }
    return !sawJsExec;
  }
  return false;
}

function startsWithShellCliBase(seg: string): boolean {
  let end = 0;
  while (end < seg.length) {
    const c = seg.charCodeAt(end);
    if (c === 32 || c === 9 || c === 13 || c === 10 || c === 58 || c === 60 || c === 62) break;
    end++;
  }
  const tok = seg.slice(0, end).toLowerCase();
  const slash = Math.max(tok.lastIndexOf('/'), tok.lastIndexOf('\\'));
  const file = slash >= 0 ? tok.slice(slash + 1) : tok;
  const base = file.endsWith('.exe') ? file.slice(0, -4) : file;
  return SHELL_CLI_BASE_SET.has(base);
}

function extractFallbackShellTail(seg: string): string {
  const segToks = tokenizeShellSegment(seg);
  const head = wrapperBase(segToks[0] ?? '').replace(CMD_WIN_EXT_RE, '').toLowerCase();
  if (head === 'pwsh' || head === 'powershell') {
    const { cmdIdx } = findPwshCommandIndex(segToks.slice(1));
    if (cmdIdx === -1) return seg;
    const tok = segToks[1 + cmdIdx] ?? '', colonIdx = tok.indexOf(':');
    const tail = colonIdx !== -1 ? [tok.slice(colonIdx + 1), ...segToks.slice(2 + cmdIdx)] : segToks.slice(2 + cmdIdx);
    return tail.length > 0 ? tail.join(' ').trimStart() : seg;
  }
  const { bodyIdx } = findPosixShellCAndBody(segToks.slice(1));
  return bodyIdx !== -1 ? segToks.slice(1 + bodyIdx).join(' ').trimStart() : (extractPosixHerestringTail(seg, head, false) ?? seg);
}

function matchSegmentHeadCmd(body: string, segStart: number, segEnd: number, mode: 'tui' | 'repl'): string | null {
  let prevIsPipeOrRedir = false;
  if (mode === 'repl') {
    let prevIdx = segStart - 1;
    while (prevIdx >= 0 && (body.charCodeAt(prevIdx) === 32 || body.charCodeAt(prevIdx) === 9 || body.charCodeAt(prevIdx) === 13)) prevIdx--;
    const prevCh = prevIdx >= 0 ? body[prevIdx] : '';
    prevIsPipeOrRedir = (prevCh === '|' && (prevIdx === 0 || body[prevIdx - 1] !== '|')) || prevCh === '<';
  }
  let seg = body.slice(segStart, segEnd).trim();
  if (seg.length === 0) return null;
  if (startsWithShellCliBase(seg)) {
    const wrapMatch = SHELL_WRAPPER_SEG_RE.exec(seg);
    seg = wrapMatch !== null ? seg.slice(wrapMatch[0].length).trimStart() : extractFallbackShellTail(seg);
  }
  while (seg.length > 0 && (seg[0] === "'" || seg[0] === '"' || seg[0] === '(')) seg = seg.slice(1).trimStart();
  if (seg.length === 0) return null;
  let wsIdx = 0;
  while (wsIdx < seg.length) {
    const c = seg.charCodeAt(wsIdx);
    if (c === 32 || c === 9 || c === 13 || c === 10 || c === 62 || c === 60) break;
    wsIdx++;
  }
  const rawTok = seg.slice(0, wsIdx), lastCh = rawTok.length > 0 ? rawTok.charCodeAt(rawTok.length - 1) : 0;
  const cleanTok = normalizeShellCmdToken((lastCh === 39 || lastCh === 34 || lastCh === 41) ? rawTok.replace(TRAILING_CMD_DELIMS_RE, '') : rawTok);
  const slash = Math.max(cleanTok.lastIndexOf('/'), cleanTok.lastIndexOf('\\')), rawBase = slash >= 0 ? cleanTok.slice(slash + 1) : cleanTok;
  let base = (rawBase.includes('.') ? rawBase.replace(CMD_WIN_EXT_RE, '') : rawBase).toLowerCase(), segRest = seg.slice(wsIdx).trim();
  const hadInputRedir = segRest.includes('<');
  let pmUnwrapped = false, unwrappedArgs: string[] | undefined;
  if (BODY_PM_WRAPPERS.has(base) && segRest.length > 0) {
    const tokens = stripOutputRedirections(seg.split(/\s+/).filter(tok => tok.length > 0 && !ENV_ASSIGN_RE.test(tok)));
    if (mode === 'repl' && !hadInputRedir && !prevIsPipeOrRedir && base === 'bun' && isBodySegmentInteractiveRepl('bun', tokens.slice(1))) return 'bun';
    const pm = unwrapBodyPmWrapperTokens(tokens);
    if (pm !== null) { pmUnwrapped = true; base = pm.base; unwrappedArgs = pm.args; segRest = pm.args.join(' '); }
  }
  if (mode === 'tui') return TUI_BASE_SET.has(base) ? base : null;
  if (!REPL_BASE_SET.has(base)) return null;
  if (prevIsPipeOrRedir || hadInputRedir || segRest.includes('<')) {
    if (!pmUnwrapped) return null;
    const restTokens = stripOutputRedirections(unwrappedArgs ?? []), rebuilt = `${base} ${restTokens.join(' ')}`;
    return (matchInteractiveFlagInBody(rebuilt) !== null || NODE_INSPECT_SUBCMD_REGEX.test(rebuilt) || (base === 'lua' && hasLuaInteractiveFlag(restTokens)) || ((base === 'bun' || base === 'deno') && restTokens[0] === 'repl')) ? base : null;
  }
  if (segRest.length === 0 || segRest === "'" || segRest === '"' || segRest === ')') return base;
  const restTokens = stripOutputRedirections(unwrappedArgs ?? segRest.replace(TRAILING_CMD_DELIMS_RE, '').split(/\s+/).filter(Boolean));
  return restTokens.length === 0 || isBodySegmentInteractiveRepl(base, restTokens) ? base : null;
}

export function findBlockedTuiOrReplInBody(body: string, mode: 'tui' | 'repl'): string | null {
  const res = findBlockedTuiAndReplInBody(body, mode === 'tui', mode === 'repl');
  return mode === 'tui' ? res.tuiCmd : res.replCmd;
}

export function findBlockedTuiAndReplInBody(
  body: string,
  checkTui: boolean,
  checkRepl: boolean,
): { tuiCmd: string | null; replCmd: string | null } {
  const len = body.length;
  let segStart = 0;
  let replCmd: string | null = null;
  for (let i = 0; i <= len; i++) {
    const ch = i < len ? body[i] : ';';
    if (ch !== ';' && ch !== '\n' && ch !== '&' && ch !== '|' && ch !== '{' && ch !== '}' && ch !== '(' && ch !== ')' && ch !== '`' && !(ch === '$' && body[i + 1] === '(')) {
      continue;
    }
    if (i > segStart) {
      if (checkTui) {
        const tuiHit = matchSegmentHeadCmd(body, segStart, i, 'tui');
        if (tuiHit !== null) return { tuiCmd: tuiHit, replCmd };
      }
      if (checkRepl && replCmd === null) {
        replCmd = matchSegmentHeadCmd(body, segStart, i, 'repl');
        if (!checkTui && replCmd !== null) return { tuiCmd: null, replCmd };
      }
    }
    if (ch === '$' && body[i + 1] === '(') i++;
    segStart = i + 1;
  }
  return { tuiCmd: null, replCmd };
}

const PM_WATCH_FAST_RE = /\b(?:nodemon|ts-node-dev|watch)\b/i;

export function findPmWrappedWatchInBody(body: string): string | null {
  if (!PM_WATCH_FAST_RE.test(body)) return null;
  for (const seg of splitUnquotedShellSegments(body)) {
    if (!PM_WATCH_FAST_RE.test(seg)) continue;
    const tokens = expandAttachedWrapperTokens(tokenizeShellSegment(seg));
    const cmdIdx = findUnwrappedBodyCmdIndex(tokens);
    const rawCmd = tokens[cmdIdx];
    if (rawCmd === undefined) continue;
    const slash = Math.max(rawCmd.lastIndexOf('/'), rawCmd.lastIndexOf('\\'));
    const base = (slash >= 0 ? rawCmd.slice(slash + 1) : rawCmd).replace(TRAILING_CMD_DELIMS_RE, '').replace(CMD_WIN_EXT_RE, '').toLowerCase();
    if (!BODY_PM_WRAPPERS.has(base)) continue;
    const pm = unwrapBodyPmWrapperTokens(tokens.slice(cmdIdx));
    if (pm === null) continue;
    if (pm.base === 'nodemon' || pm.base === 'ts-node-dev') return pm.base;
    if (pm.base === 'watch' && pm.args.length > 0 && !pm.args.includes('--help') && !pm.args.includes('--version')) return 'watch';
  }
  return null;
}

export const SHELL_BODY_BLOCK_RULES: readonly ShellBodyBlockRule[] = [
  { re: WATCH_REGEX, fastRe: /\bwatch\b/i, hint: "You passed 'watch' inside {label}.", detail: 'Continuous watch commands will hang indefinitely.' },
  { re: TAIL_F_REGEX, fastRe: /\btail\b/i, hint: "You passed 'tail -f' inside {label}." },
  { re: JOURNALCTL_FOLLOW_REGEX, fastRe: /journalctl/i, hint: "'journalctl -f' runs indefinitely. Blocking execution." },
  { re: DOCKER_LOGS_REGEX, fastRe: /\blogs\b/i, hint: "'docker logs -f' runs indefinitely. Blocking execution." },
  { re: NODE_WATCH_REGEX, fastRe: /--(?:watch|hot)/i, hint: 'Node watch mode runs indefinitely. Blocking execution.' },
  { re: WATCH_TOOL_REGEX, fastRe: /\b(?:nodemon|ts-node-dev)\b/i, hint: 'Node watch mode runs indefinitely. Blocking execution.' },
  { re: TSX_WATCH_REGEX, fastRe: /\b(?:tsx|vitest)\b/i, hint: 'Node watch mode runs indefinitely. Blocking execution.' },
  { re: PM2_INTERACTIVE_REGEX, fastRe: /\bpm2\b/i, hint: "'pm2' is interactive/runs indefinitely. Blocking execution." },
  { re: BUN_REPL_REGEX, fastRe: /\brepl\b/i, hint: "'bun repl' is interactive and will hang indefinitely. Blocking execution." },
  { re: CMD_PAUSE_REGEX, fastRe: /\bpause\b/i, hint: "'pause' in cmd waits for a keypress and will hang indefinitely. Blocking execution." },
  { re: PWSH_NO_EXIT_REGEX, fastRe: /-noe(?:x(?:it?)?)?\b/i, hint: 'PowerShell -NoExit or UI cmdlets will hang headlessly. Blocking execution.' },
  { re: PWSH_UI_REGEX, fastRe: /(?:get-credential|show-command|out-gridview|read-host|promptforchoice)/i, hint: 'PowerShell -NoExit or UI cmdlets will hang headlessly. Blocking execution.' },
  { re: INLINE_SHELL_REGEX, fastRe: /\b(?:pwsh|powershell|bash|sh|cmd|wsl)\b/i, hint: 'You attempted to run an inline shell command inside an eval/script payload. This is an agent hallucination.', detail: 'Please use the proper execution payloads (type: "command" or type: "eval" with target: "wsl2") instead of nesting shell wrappers.', nonWslOnly: true },
  { re: IMPLICIT_PWSH_REGEX, fastRe: /\b(?:pwsh|powershell)\b/i, hint: 'You attempted to run an inline shell command implicitly via powershell.', detail: 'This bypasses the agent-exec robustness interceptors and risks hanging the process.', nonWslOnly: true, useUnwrappedDb: true },
];

