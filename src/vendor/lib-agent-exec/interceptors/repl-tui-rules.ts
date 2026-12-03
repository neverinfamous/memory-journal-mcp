// @ts-nocheck
import {
  type ShellBodyMatchExecResult,
  type ShellBodyMatcher,
  type ShellBodyRuleId,
  createInteractiveMatcher,
  createNodeInspectSubcmdMatcher,
  createRuleMatcher,
} from './repl-command-evaluators.js';
import { DB_CLIENT_BASE_NAMES } from './repl-db-ssh-parsers.js';

export type { ShellBodyMatchExecResult, ShellBodyMatcher, ShellBodyRuleId };

export const REPL_COMMANDS: readonly string[] = [
  'node', 'node.exe', 'node.cmd', 'python', 'python.exe', 'python.cmd', 'python3', 'python3.exe',
  'pwsh', 'pwsh.exe', 'powershell', 'powershell.exe', 'cmd', 'cmd.exe', 'wsl', 'wsl.exe', 'adb', 'adb.exe',
  'bash', 'bash.exe', 'sh', 'sh.exe', 'zsh', 'zsh.exe', 'ash', 'ash.exe', 'dash', 'dash.exe', 'bun', 'bun.exe', 'bun.cmd',
  'ruby', 'ruby.exe', 'ruby.cmd', 'perl', 'perl.exe', 'perl.cmd',
  'ts-node', 'ts-node.exe', 'ts-node.cmd', 'tsx', 'tsx.exe', 'tsx.cmd', 'deno', 'deno.exe', 'irb', 'irb.exe', 'iex', 'iex.exe', 'php', 'php.exe', 'lua', 'lua.exe', 'irssi', 'irssi.exe', 'mysql', 'mysql.exe', 'psql', 'psql.exe', 'sqlite3', 'sqlite3.exe', 'sqlite', 'sqlite.exe',
  'redis-cli', 'redis-cli.exe', 'mongo', 'mongo.exe', 'mongosh', 'mongosh.exe', 'pry', 'pry.exe', 'tinker', 'tinker.exe', 'scala', 'scala.exe', 'clojure', 'clojure.exe', 'sbcl', 'sbcl.exe', 'ghci', 'ghci.exe', 'erl', 'erl.exe', 'hugs', 'hugs.exe', 'kdb', 'kdb.exe', 'q', 'q.exe', 'r', 'r.exe', 'R', 'R.exe',
  'ssh', 'ssh.exe', 'sftp', 'sftp.exe', 'ftp', 'ftp.exe', 'telnet', 'telnet.exe', 'openssl', 'openssl.exe',
];

const BASE_TUI_COMMANDS = [
  'less', 'more', 'vi', 'vim', 'nvim', 'nano', 'emacs', 'top', 'htop', 'tmux', 'screen',
  'lazygit', 'lazydocker', 'k9s', 'ncdu', 'fzf', 'mut', 'mc', 'micro', 'w3m', 'lynx',
  'links', 'btop', 'nmon', 'glances', 'vimdiff', 'joe', 'bat', 'glow', 'tig', 'nmtui',
  'minikube', 'k3d', 'alsamixer', 'cfdisk', 'cgdisk', 'parted', 'irssi',
];

export const TUI_COMMANDS: readonly string[] = [...BASE_TUI_COMMANDS, ...BASE_TUI_COMMANDS.map((c) => `${c}.exe`)];
export const TUI_BASE_SET: ReadonlySet<string> = new Set(BASE_TUI_COMMANDS.map((c) => c.toLowerCase()));
export const SHELL_CLI_BASE_SET: ReadonlySet<string> = new Set(['sh', 'bash', 'zsh', 'ash', 'dash', 'pwsh', 'powershell', 'cmd', 'wsl']);
export const REPL_BASE_SET: ReadonlySet<string> = new Set(
  REPL_COMMANDS.map((c) => c.toLowerCase().replace(/\.(?:exe|cmd)$/i, '')).filter((base) => !DB_CLIENT_BASE_NAMES.has(base)),
);

export const PWSH_UI_CMDLETS: readonly string[] = ['Get-Credential', 'Show-Command', 'Out-GridView', 'Read-Host', 'PromptForChoice'];

/** [INTENT]: Preserved linear POSIX pre-`-c` option pattern export for regression-suite compatibility; runtime scanning uses `parsePosixShellInvocation`. */
export const POSIX_PRE_C_FLAGS = `(?:[ \\t]+(?:--(?:rcfile|init-file)[ \\t]+[^\\s;|&]+|--(?!(?:command|interactive|rcfile|init-file)\\b)[a-zA-Z0-9_.-]+(?:=[^\\s;|&]+)?|[+-][a-bd-np-zA-BD-NP-Z]*[oO][a-bd-zA-BD-Z]*[ \\t]+[^\\s;|&]+|[-+][a-bd-np-zA-BD-NP-Z]+))*`;

export const TUI_FAST_REGEX = new RegExp(`\\b(?:${BASE_TUI_COMMANDS.map((c) => c.replace(/\./g, '\\.')).join('|')})\\b`, 'i');
const REPL_FAST_NAMES = REPL_COMMANDS
  .filter((c) => !DB_CLIENT_BASE_NAMES.has(c.toLowerCase().replace(/\.exe$/, '')) && !c.includes('.') && c.length > 1)
  .map((c) => c.replace(/\./g, '\\.'));
export const REPL_FAST_REGEX = new RegExp(`(?:--inspect|--debug[_-]port|\\b(?:${REPL_FAST_NAMES.join('|')}|m?pdb|inspect)\\b|(?:(?<![-/])|(?<=\\S/))\\b[qr]\\b)`, 'i');

export const SH_SHORT_I_RE = /^-[a-hj-zA-Z]*i[a-zA-Z]*$/;

export const INTERACTIVE_FLAG_REGEX: ShellBodyMatcher = createInteractiveMatcher(REPL_BASE_SET);
export const NODE_INSPECT_SUBCMD_REGEX: ShellBodyMatcher = createNodeInspectSubcmdMatcher();

export function matchInteractiveFlagInBody(body: string): ShellBodyMatchExecResult | null {
  return INTERACTIVE_FLAG_REGEX.exec(body);
}

export const WATCH_REGEX: ShellBodyMatcher = createRuleMatcher('watch');
export const TAIL_F_REGEX: ShellBodyMatcher = createRuleMatcher('tail-follow');
export const JOURNALCTL_FOLLOW_REGEX: ShellBodyMatcher = createRuleMatcher('journalctl-follow');
export const DOCKER_LOGS_REGEX: ShellBodyMatcher = createRuleMatcher('docker-logs-follow');
export const NODE_WATCH_REGEX: ShellBodyMatcher = createRuleMatcher('node-watch');
export const WATCH_TOOL_REGEX: ShellBodyMatcher = createRuleMatcher('watch-tool');
export const TSX_WATCH_REGEX: ShellBodyMatcher = createRuleMatcher('tsx-watch');
export const PM2_INTERACTIVE_REGEX: ShellBodyMatcher = createRuleMatcher('pm2-interactive');
export const BUN_REPL_REGEX: ShellBodyMatcher = createRuleMatcher('bun-repl');
export const CMD_PAUSE_REGEX: ShellBodyMatcher = createRuleMatcher('cmd-pause');
export const PWSH_NO_EXIT_REGEX: ShellBodyMatcher = createRuleMatcher('pwsh-no-exit');
export const PWSH_UI_REGEX = /\b(?:Get-Credential|Show-Command|Out-GridView|Read-Host|PromptForChoice)\b/i;
export const INLINE_SHELL_REGEX: ShellBodyMatcher = createRuleMatcher('inline-shell');
export const IMPLICIT_PWSH_REGEX: ShellBodyMatcher = createRuleMatcher('implicit-pwsh');

export interface ShellBodyBlockRule {
  readonly ruleId: ShellBodyRuleId;
  readonly re: ShellBodyMatcher | RegExp;
  readonly fastRe?: RegExp;
  readonly secondFastRe?: RegExp;
  readonly hint: string;
  readonly detail?: string;
  readonly nonWslOnly?: boolean;
}

export const SHELL_BODY_BLOCK_RULES: readonly ShellBodyBlockRule[] = [
  { ruleId: 'watch', re: WATCH_REGEX, fastRe: /\bwatch\b/i, hint: "You passed 'watch' inside {label}.", detail: 'Continuous watch commands will hang indefinitely.' },
  { ruleId: 'tail-follow', re: TAIL_F_REGEX, fastRe: /\btail\b/i, hint: "You passed 'tail -f' inside {label}." },
  { ruleId: 'journalctl-follow', re: JOURNALCTL_FOLLOW_REGEX, fastRe: /journalctl/i, hint: "'journalctl -f' runs indefinitely. Blocking execution." },
  { ruleId: 'docker-logs-follow', re: DOCKER_LOGS_REGEX, fastRe: /\b(?:docker|docker-compose|podman|podman-compose|kubectl)\b/i, secondFastRe: /\blogs\b/i, hint: "'docker logs -f' runs indefinitely. Blocking execution." },
  { ruleId: 'node-watch', re: NODE_WATCH_REGEX, fastRe: /--(?:watch|hot)/i, hint: 'Node watch mode runs indefinitely. Blocking execution.' },
  { ruleId: 'watch-tool', re: WATCH_TOOL_REGEX, fastRe: /\b(?:nodemon|ts-node-dev)\b/i, hint: 'Node watch mode runs indefinitely. Blocking execution.' },
  { ruleId: 'tsx-watch', re: TSX_WATCH_REGEX, fastRe: /(?:watch|--hot)/i, secondFastRe: /\b(?:tsx|vitest)\b/i, hint: 'Node watch mode runs indefinitely. Blocking execution.' },
  { ruleId: 'pm2-interactive', re: PM2_INTERACTIVE_REGEX, fastRe: /\bpm2\b/i, hint: "'pm2' is interactive/runs indefinitely. Blocking execution." },
  { ruleId: 'bun-repl', re: BUN_REPL_REGEX, fastRe: /\brepl\b/i, secondFastRe: /\b(?:bun|deno)\b/i, hint: "'bun repl' is interactive and will hang indefinitely. Blocking execution." },
  { ruleId: 'cmd-pause', re: CMD_PAUSE_REGEX, fastRe: /\bpause\b/i, hint: "'pause' in cmd waits for a keypress and will hang indefinitely. Blocking execution." },
  { ruleId: 'pwsh-no-exit', re: PWSH_NO_EXIT_REGEX, fastRe: /-noe(?:x(?:it?)?)?\b/i, hint: 'PowerShell -NoExit or UI cmdlets will hang headlessly. Blocking execution.' },
  { ruleId: 'pwsh-ui', re: PWSH_UI_REGEX, fastRe: /(?:get-credential|show-command|out-gridview|read-host|promptforchoice)/i, hint: 'PowerShell -NoExit or UI cmdlets will hang headlessly. Blocking execution.' },
  { ruleId: 'inline-shell', re: INLINE_SHELL_REGEX, fastRe: /\b(?:pwsh|powershell|bash|sh|zsh|ash|dash|cmd|wsl)\b/i, hint: 'You attempted to run an inline shell command inside an eval/script payload. This is an agent hallucination.', detail: 'Please use the proper execution payloads (type: "command" or type: "eval" with target: "wsl2") instead of nesting shell wrappers.', nonWslOnly: true },
  { ruleId: 'implicit-pwsh', re: IMPLICIT_PWSH_REGEX, fastRe: /\b(?:pwsh|powershell)\b/i, hint: 'You attempted to run an inline shell command implicitly via powershell.', detail: 'This bypasses the agent-exec robustness interceptors and risks hanging the process.', nonWslOnly: true },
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
