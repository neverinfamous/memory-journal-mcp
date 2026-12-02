// @ts-nocheck
import { DB_CLIENT_BASE_NAMES } from './repl-db-ssh-parsers.js';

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
export const POSIX_PRE_C_FLAGS = `(?:[ \\t]+(?:--(?:rcfile|init-file)[ \\t]+[^\\s;|&]+|--(?!(?:command|interactive|rcfile|init-file)\\b)[a-zA-Z0-9_.-]+(?:=[^\\s;|&]+)?|[+-][a-bd-np-zA-BD-NP-Z]*[oO][a-bd-zA-BD-Z]*[ \\t]+[^\\s;|&]+|[-+][a-bd-np-zA-BD-NP-Z]+))*`;
const SHELL_WRAPPER_PREFIX = `(?:${PATH_PREFIX}(?:(?:pwsh|powershell)(?:\\.exe)?${PWSH_PRE_C_FLAGS}\\s+(?:(?:-cwa|-command(?:withargs)?|-c|-command)(?:\\s+|:)|\\/[cr](?:\\s+|[=:]))|(?:bash|sh|zsh|ash|dash)(?:\\.exe)?${POSIX_PRE_C_FLAGS}\\s+(?:(?!-command\\b)(?:-[a-bd-np-zA-BD-NP-Z]*c[a-np-zA-NP-Z]*|-[a-bd-np-zA-BD-NP-Z]*(?:c[a-np-zA-NP-Z]*[oO]|[oO][a-bd-np-zA-BD-NP-Z]*c)[a-zA-Z]*[ \\t]+[^\\s;|&'"]+)(?:\\s+|(?=['"]))|--command(?:\\s+|=))|(?:cmd|wsl)(?:\\.exe)?\\s+\\/[cr](?:\\s+|[=:]))(?:['"]\\s*)?)?`;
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
const POSIX_LOOKBEHIND = `(?:bash|sh|zsh|ash|dash)(?:\\.exe)?`;
const SHELL_PY_INTERACTIVE = `(?:bash|sh|zsh|ash|dash|python3?|node)(?:\\.exe|\\.cmd)?`;
const OPT_PRE_FLAGS = `(?:[ \\t]+(?!(?:-c|-e|-m|--command|--eval)\\b)[-+][a-zA-Z0-9_.:-]+(?:=[^\\s;|&]+)?(?:[ \\t]+[^-+\\s;|&][^\\s;|&]*)?)*`;
const POSIX_OPT_PRE_FLAGS = `(?:[ \\t]+(?:--(?:rcfile|init-file)(?:[ \\t]+|=)[^\\s;|&]+|--(?!(?:command|interactive|rcfile|init-file)\\b)[a-zA-Z0-9_.-]+(?:=[^\\s;|&]+)?|[+-][a-np-zA-NP-Z]*[oO][a-zA-Z]*[ \\t]+[^\\s;|&]+|[-+][a-np-zA-NP-Z]+))*`;

export const INTERACTIVE_FLAG_REGEX = new RegExp(
  `(${CMD_PREFIX_SOURCE})(${PATH_PREFIX})(?:(${SHELL_PY_INTERACTIVE})(?:(?<=${POSIX_LOOKBEHIND})${POSIX_OPT_PRE_FLAGS}|(?<!${POSIX_LOOKBEHIND})${OPT_PRE_FLAGS})[ \\t]+(?:-(?:[a-zA-Z]*i[a-zA-Z]*)|--interactive)(?=\\s|$|[;)|&><])|(${REPL_PATTERN})${OPT_PRE_FLAGS}[ \\t]+${NON_FLAG_INTERACTIVE_PATTERN})`,
  'i',
);
let cachedGlobalInteractiveFlagRegex: RegExp | undefined;

const PY_SHORT_I_RE = /^-[a-bd-ln-zA-VY-Z]*i[a-zA-Z]*$/;
const NODE_SHORT_I_RE = /^-[a-df-oq-zA-Z]*i[a-zA-Z]*$/;
export const SH_SHORT_I_RE = /^-[a-zA-Z]*i[a-zA-Z]*$/;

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

export const NODE_INSPECT_SUBCMD_REGEX = new RegExp(`(${CMD_PREFIX_SOURCE})(${PATH_PREFIX})(node(?:\\.exe|\\.cmd)?)\\s+(?:(?!(?:-[a-qs-zABD-Z]*[ep][a-zA-Z]*|--(?:eval|print))\\b)--?\\S+\\s+)*inspect\\b`, 'i');
export const WATCH_REGEX = new RegExp(`${CMD_PREFIX_SOURCE}${PATH_PREFIX}watch(?:\\.exe)?\\s+`, 'i');
export const TAIL_F_REGEX = new RegExp(`(${CMD_PREFIX_SOURCE})(${PATH_PREFIX})tail(?:\\.exe)?[^\\n;|&]*\\s(?:(?:-(?:[a-zA-Z]*|\\d+[bckm]?)|\\+\\d+[bckm]?)[fF][a-zA-Z0-9]*|--f(?:o(?:l(?:l(?:o(?:w)?)?)?)?)?)(?=\\s|=|$|[;\\n&|)])`, 'i');
export const JOURNALCTL_FOLLOW_REGEX = /\b[jJ]ournalctl(?:\.[eE][xX][eE])?\b[^;\n|&]*(?:\s-(?:[exqrkaobml]*f\S*)|\s--[fF][oO][lL][lL][oO][wW]\b)/;
export const DOCKER_LOGS_REGEX = /\b(?:docker(?:-compose)?|podman(?:-compose)?|kubectl)(?:\.exe)?\b(?:[ \t]+(?!logs\b)[^\s;|&]+)*[ \t]+logs\b(?:[ \t]+(?!(?:-[a-zA-Z]*f[a-zA-Z]*\b|--follow\b)(?!=(?:false|0|no|off)\b))[^\s;|&]+)*[ \t]+(?:-[a-zA-Z]*f[a-zA-Z]*\b|--follow\b)(?!=(?:false|0|no|off)\b)/i;
export const NODE_WATCH_REGEX = /\b(?:node|bun|deno|tsx|npx|pnpx|bunx|yarn|pnpm|npm|vitest|jest)(?:\.exe|\.cmd)?\b[^\n;|&]*(?:--watch(?:[_-](?:path|hmr)|all)?|--hot)\b(?!=(?:false|0|no|off)\b)/i;
export const WATCH_TOOL_REGEX = new RegExp(`${CMD_PREFIX_SOURCE}${PATH_PREFIX}(?:nodemon|ts-node-dev)(?:\\.exe|\\.cmd)?\\b`, 'i');
export const TSX_WATCH_REGEX = /\b(?:tsx|vitest)(?:\.exe|\.cmd)?[ \t]+(?:--?[a-zA-Z0-9_.-]+(?:=[^\s;|&]+)?[ \t]+(?:[^-\s;|&`'"()][^\s;|&`'"()]*[ \t]+)?)*(?:watch|--watch)\b(?!=(?:false|0|no|off)\b)/i;
export const PM2_INTERACTIVE_REGEX = /\bpm2(?:\.exe|\.cmd)?(?:[ \t]+(?:--?[a-zA-Z0-9_.-]+(?:=[^\s;|&]+)?(?:[ \t]+(?!(?:logs|monit|dash)\b)[^-\s;|&`'"()][^\s;|&`'"()]*)?))*[ \t]+(?:logs|monit|dash)\b/i;
export const BUN_REPL_REGEX = /\b(?:bun|deno)(?:\.exe|\.cmd)?\s+repl\b/i;
export const CMD_PAUSE_REGEX = /(?:^|[;&|\n]\s*)pause\b/i;
export const PWSH_NO_EXIT_REGEX = /\b(?:pwsh|powershell)(?:\.exe)?\s+[^\n;|&]*-noe(?:x(?:it?)?)?\b(?!:(?:\$?false|0)\b)/i;
export const PWSH_UI_REGEX = /\b(?:Get-Credential|Show-Command|Out-GridView|Read-Host|PromptForChoice)\b/i;
export const INLINE_SHELL_REGEX = new RegExp(`${CMD_PREFIX_SOURCE}(?:[^\\s;|&\`'"]*[\\\\/])?(?:(?:pwsh(?:\\.exe)?|powershell(?:\\.exe)?)(?:['"]|\\b)${PWSH_PRE_C_FLAGS}\\s+(?:-c|-command|-cwa|-commandwithargs|-ec|-encodedcommand|-en)\\b|(?:bash(?:\\.exe)?|sh(?:\\.exe)?|zsh(?:\\.exe)?|ash(?:\\.exe)?|dash(?:\\.exe)?)(?:['"]|\\b)${POSIX_PRE_C_FLAGS}\\s+(?:(?!-command\\b)-[a-bd-zA-BD-Z]*c[a-zA-Z]*|--command)\\b|cmd(?:\\.exe)?(?:['"]|\\b)\\s+(?:\\/[^\\s;|&]+\\s+)*(?:\\/[^\\s;|&/]+)*\\/[cr](?:\\b|\\S)|wsl(?:\\.exe)?(?:['"]|\\b)\\s+(?:-c|-command|\\/[cr]|-e|--exec)\\b)`, 'i');
export const IMPLICIT_PWSH_REGEX = new RegExp(`${CMD_PREFIX_SOURCE}(?:[^\\s;|&\`'"]*[\\\\/])?(?:pwsh(?:\\.exe)?|powershell(?:\\.exe)?)(?:['"]|\\b)\\s+(?:-(?:nologo|noprofile|noninteractive|mta|sta|noexit|(?:executionpolicy|ep|workingdirectory|wd|inputformat|if|outputformat|of|configurationname|settingsfile|custompipename)\\s+\\S+|version\\s+\\d+(?:\\.\\d+)*)\\s+)*(?!-(?:nologo|noprofile|noninteractive|mta|sta|noexit|executionpolicy|ep|workingdirectory|wd|inputformat|if|outputformat|of|configurationname|settingsfile|custompipename|file|help|version|\\?|h|v)\\b|-(?:file|f)(?:\\s+\\S|:\\S)|--?(?:help|version)\\b)(?!\\/\\?)\\S+`, 'i');

export interface ShellBodyBlockRule {
  readonly re: RegExp;
  readonly fastRe?: RegExp;
  readonly hint: string;
  readonly detail?: string;
  readonly nonWslOnly?: boolean;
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
  { re: INLINE_SHELL_REGEX, fastRe: /\b(?:pwsh|powershell|bash|sh|zsh|ash|dash|cmd|wsl)\b/i, hint: 'You attempted to run an inline shell command inside an eval/script payload. This is an agent hallucination.', detail: 'Please use the proper execution payloads (type: "command" or type: "eval" with target: "wsl2") instead of nesting shell wrappers.', nonWslOnly: true },
  { re: IMPLICIT_PWSH_REGEX, fastRe: /\b(?:pwsh|powershell)\b/i, hint: 'You attempted to run an inline shell command implicitly via powershell.', detail: 'This bypasses the agent-exec robustness interceptors and risks hanging the process.', nonWslOnly: true },
];

export const WATCH_AND_SHELL_FAST_RE = new RegExp(
  SHELL_BODY_BLOCK_RULES.flatMap((rule) => (rule.fastRe !== undefined ? [rule.fastRe.source] : [])).join('|'),
  'i',
);

export function isAdbShellInteractive(restArgs: readonly string[]): boolean {
  let sawShell = false;
  for (let i = 0; i < restArgs.length; i++) {
    const a = restArgs[i] ?? '';
    if (a === '--') break;
    if (!sawShell) {
      if (a === '-s' || a === '-H' || a === '-P' || a === '-L' || a === '-t') { i++; continue; }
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

export const BODY_BATCH_REPLS: ReadonlySet<string> = new Set(['scala', 'clojure', 'sbcl', 'kdb', 'q', 'r']);
const BODY_BATCH_VALUE_FLAGS: ReadonlySet<string> = new Set(['--load', '-cp', '-classpath', '--classpath', '-encoding', '--encoding', '-i', '-T', '-A']);
const BODY_BATCH_EXEC_FLAGS: ReadonlySet<string> = new Set(['-e', '--eval', '-c', '-f', '--file', '--script', '--batch', '--slave', '-M', '-X']);

export function isBodyBatchReplInteractive(restArgs: readonly string[]): boolean {
  for (let i = 0; i < restArgs.length; i++) {
    const a = restArgs[i];
    if (a === undefined) continue;
    if (a === '--') return i + 1 >= restArgs.length;
    if (a.startsWith('-M:') || a.startsWith('-X:')) return false;
    const eq = a.indexOf('=');
    const key = eq === -1 ? a : a.slice(0, eq);
    if (BODY_BATCH_EXEC_FLAGS.has(key)) return false;
    if (eq === -1 && BODY_BATCH_VALUE_FLAGS.has(a)) { i++; continue; }
    if (!a.startsWith('-')) return false;
  }
  return true;
}
