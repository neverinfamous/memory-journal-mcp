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
  'ts-node', 'ts-node.exe', 'ts-node.cmd', 'tsx', 'tsx.exe', 'tsx.cmd', 'deno', 'deno.exe', 'irb', 'irb.exe', 'iex', 'iex.exe', 'php', 'php.exe', 'lua', 'lua.exe', 'irssi', 'irssi.exe',
  'mysql', 'mysql.exe', 'mysql.cmd', 'psql', 'psql.exe', 'psql.cmd', 'sqlite3', 'sqlite3.exe', 'sqlite3.cmd', 'sqlite', 'sqlite.exe', 'sqlite.cmd',
  'redis-cli', 'redis-cli.exe', 'redis-cli.cmd', 'mongo', 'mongo.exe', 'mongo.cmd', 'mongosh', 'mongosh.exe', 'mongosh.cmd',
  'pry', 'pry.exe', 'tinker', 'tinker.exe', 'scala', 'scala.exe', 'clojure', 'clojure.exe', 'sbcl', 'sbcl.exe', 'ghci', 'ghci.exe', 'erl', 'erl.exe', 'hugs', 'hugs.exe', 'kdb', 'kdb.exe', 'q', 'q.exe', 'r', 'r.exe', 'R', 'R.exe',
  'ssh', 'ssh.exe', 'ssh.cmd', 'sftp', 'sftp.exe', 'ftp', 'ftp.exe', 'telnet', 'telnet.exe', 'openssl', 'openssl.exe',
];

const BASE_TUI_COMMANDS = [
  'less', 'more', 'vi', 'vim', 'nvim', 'nano', 'emacs', 'top', 'htop', 'tmux', 'screen',
  'lazygit', 'lazydocker', 'k9s', 'ncdu', 'fzf', 'mutt', 'mc', 'micro', 'w3m', 'lynx',
  'links', 'btop', 'nmon', 'glances', 'vimdiff', 'joe', 'bat', 'glow', 'tig', 'nmtui',
  'alsamixer', 'cfdisk', 'cgdisk', 'parted', 'irssi',
];

const TMUX_BATCH_SUBCMDS: ReadonlySet<string> = new Set([
  'ls', 'list-sessions', 'list-windows', 'list-panes', 'list-keys', 'list-clients', 'has-session', 'has', 'kill-session',
  'kill-server', 'kill-window', 'send-keys', 'send', 'capture-pane', 'display-message', 'show-options', 'show', 'set-option', 'set',
  'source-file', 'source', 'rename-session', 'rename-window', 'select-window', 'select-pane',
]);

const TMUX_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set(['-L', '-S', '-f', '-c', '-T']);
const TMUX_NEW_VALUE_CHARS: ReadonlySet<string> = new Set(['c', 'e', 'f', 'F', 'n', 's', 't', 'x', 'y']);
const SCREEN_VALUE_FLAGS: ReadonlySet<string> = new Set(['-c', '-e', '-h', '-p', '-r', '-R', '-s', '-S', '-t', '-T']);
const SCREEN_VALUE_FLAG_CHARS: ReadonlySet<string> = new Set(['c', 'e', 'h', 'p', 'r', 'R', 's', 'S', 't', 'T']);
const PARTED_VALUE_FLAGS: ReadonlySet<string> = new Set(['-a', '--align']);
const FZF_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--query', '-q', '--prompt', '--header', '--preview', '--bind', '--delimiter', '-d',
  '--nth', '-n', '--with-nth', '--color', '--layout', '--height', '--margin', '--padding',
  '--border', '--info', '--tiebreak', '--algo', '--scheme',
]);
const BAT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-l', '--language', '--theme', '--style', '--color', '--paging', '--pager',
  '-r', '--line-range', '-H', '--highlight-line', '--tabs', '--wrap', '--terminal-width',
  '--map-syntax', '--file-name', '--decorations', '--italic-text', '--config-file',
]);

function isTmuxNonInteractive(args: readonly string[]): boolean {
  let sub = '';
  let subIdx = -1;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--') break;
    if (a === '-V') return true;
    if (TMUX_GLOBAL_VALUE_FLAGS.has(a)) { i++; continue; }
    if (!a.startsWith('-')) { sub = a; subIdx = i; break; }
  }
  if (TMUX_BATCH_SUBCMDS.has(sub)) return true;
  if (sub !== 'new' && sub !== 'new-session' && sub !== 'new-window') return false;
  for (let i = subIdx + 1; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--' || !a.startsWith('-') || a === '-') return false;
    if (a.startsWith('--')) continue;
    for (let k = 1; k < a.length; k++) {
      const ch = a[k] ?? '';
      if (ch === 'd') return true;
      if (TMUX_NEW_VALUE_CHARS.has(ch)) {
        if (k === a.length - 1) i++;
        break;
      }
    }
  }
  return false;
}

function scanScreenShortFlags(a: string): { hasD: boolean; hasM: boolean; consumesNext: boolean } {
  let hasD = false;
  let hasM = false;
  for (let k = 1; k < a.length; k++) {
    const code = a.charCodeAt(k);
    if (!((code >= 65 && code <= 90) || (code >= 97 && code <= 122))) break;
    const ch = a[k] ?? '';
    if (code === 68 || code === 100) hasD = true;
    else if (code === 77 || code === 109) hasM = true;
    if (SCREEN_VALUE_FLAG_CHARS.has(ch)) {
      return { hasD, hasM, consumesNext: k === a.length - 1 };
    }
  }
  return { hasD, hasM, consumesNext: false };
}

function isScreenNonInteractive(args: readonly string[]): boolean {
  let hasD = false;
  let hasM = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--' || !a.startsWith('-') || a === '-') return false;
    if (a === '-ls' || a === '-list' || a === '-X' || a === '-v' || a === '--version') return true;
    if (SCREEN_VALUE_FLAGS.has(a)) { i++; continue; }
    if (!a.startsWith('--') && a.length >= 2) {
      const scanned = scanScreenShortFlags(a);
      if (scanned.hasD) hasD = true;
      if (scanned.hasM) hasM = true;
      if (scanned.consumesNext) i++;
      if (hasD && hasM) return true;
    }
  }
  return false;
}

function isPartedNonInteractive(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--') return false;
    if (a === '-s' || a === '--script' || a === '-l' || a === '--list' || a === '-h' || a === '--help' || a === '-v' || a === '--version') return true;
    if (PARTED_VALUE_FLAGS.has(a)) i++;
  }
  return false;
}

function isFzfNonInteractive(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--') return false;
    if (a === '-f' || a === '--filter' || a.startsWith('--filter=') || a === '--version' || a === '--help' || a === '-h') return true;
    if (FZF_VALUE_FLAGS.has(a)) i++;
  }
  return false;
}

function isBatNonInteractive(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--') return i + 1 < args.length;
    if (a === '--list-themes' || a === '--list-languages' || a === '-L' || a === '--version' || a === '-V' || a === '--help' || a === '-h') return true;
    if (a.startsWith('-')) {
      if (BAT_VALUE_FLAGS.has(a)) i++;
      continue;
    }
    return true;
  }
  return false;
}

/**
 * [INTENT]: Detached/query/batch invocations of multiplexers, partitioners, fuzzy finders and pagers never attach a TTY, so blocking them is a false positive.
 * [INVARIANT]: Only exempts forms that are provably non-interactive; stops at `--` and skips value-flag operands so bare `tmux`, `screen`, `fzf`, `bat -l json`, `parted /dev/x` stay blocked.
 */
export function isTuiNonInteractiveForm(cmd: string, args: readonly string[]): boolean {
  switch (cmd) {
    case 'tmux': return isTmuxNonInteractive(args);
    case 'screen': return isScreenNonInteractive(args);
    case 'parted': return isPartedNonInteractive(args);
    case 'fzf': return isFzfNonInteractive(args);
    case 'bat': return isBatNonInteractive(args);
    default: return false;
  }
}

export const TUI_COMMANDS: readonly string[] = [...BASE_TUI_COMMANDS, ...BASE_TUI_COMMANDS.map((c) => `${c}.exe`)];
export const TUI_BASE_SET: ReadonlySet<string> = new Set(BASE_TUI_COMMANDS.map((c) => c.toLowerCase()));
export const SHELL_CLI_BASE_SET: ReadonlySet<string> = new Set(['sh', 'bash', 'zsh', 'ash', 'dash', 'pwsh', 'powershell', 'cmd', 'wsl']);
export const REPL_BASE_SET: ReadonlySet<string> = new Set(
  REPL_COMMANDS.map((c) => c.toLowerCase().replace(/\.(?:exe|cmd)$/i, '')).filter((base) => !DB_CLIENT_BASE_NAMES.has(base)),
);

export const PWSH_UI_CMDLETS: readonly string[] = ['Get-Credential', 'Show-Command', 'Out-GridView', 'Read-Host', 'PromptForChoice'];

/** [INTENT]: Preserved linear POSIX pre-`-c` option pattern export for regression-suite compatibility; runtime scanning uses `parsePosixShellInvocation`. */
export const POSIX_PRE_C_FLAGS = `(?:[ \\t]+(?:--(?:rcfile|init-file)[ \\t]+[^\\s;|&]+|--(?!(?:command|interactive|rcfile|init-file)\\b)[a-zA-Z0-9_.-]+(?:=[^\\s;|&]+)?|[+-][a-bd-np-zA-BD-NP-Z]*[oO][a-bd-zA-BD-Z]*[ \\t]+[^\\s;|&]+|[-+][a-bd-np-zA-BD-NP-Z]+))*`;

const REPL_FAST_NAMES = REPL_COMMANDS
  .filter((c) => !DB_CLIENT_BASE_NAMES.has(c.toLowerCase().replace(/\.exe$/, '')) && !c.includes('.') && c.length > 1)
  .map((c) => c.replace(/\./g, '\\.'));
export const REPL_FAST_REGEX = new RegExp(`(?:--inspect|--debug[_-]port|\\b(?:${REPL_FAST_NAMES.join('|')}|m?pdb|inspect)\\b|(?:(?<![-/])|(?<=\\S/))\\b[qr]\\b)`, 'i');

export const BODY_FAST_BIT_TUI = 1;
export const BODY_FAST_BIT_REPL = 2;
export const BODY_FAST_BIT_DB_SSH = 4;
export const BODY_FAST_BIT_PM_WATCH = 8;
export const BODY_FAST_BIT_WATCH_SHELL = 16;
export const BODY_FAST_BIT_SSH = 32;

const FAST_BODY_TOKEN_BITS: ReadonlyMap<string, number> = (() => {
  const map = new Map<string, number>();
  const add = (tok: string, bit: number): void => { map.set(tok, (map.get(tok) ?? 0) | bit); };
  for (const c of BASE_TUI_COMMANDS) add(c.toLowerCase(), BODY_FAST_BIT_TUI);
  for (const c of REPL_FAST_NAMES) add(c.toLowerCase(), BODY_FAST_BIT_REPL);
  for (const c of ['pdb', 'mpdb', 'inspect']) add(c, BODY_FAST_BIT_REPL);
  for (const c of ['sudo', 'doas', 'su', 'mysql', 'psql', 'sqlite', 'sqlite3', 'mongo', 'mongosh', 'ssh', 'sftp', 'ftp', 'telnet']) add(c, BODY_FAST_BIT_DB_SSH);
  for (const c of ['nodemon', 'watch']) add(c, BODY_FAST_BIT_PM_WATCH);
  for (const c of ['watch', 'tail', 'journalctl', 'logs', 'hot', 'nodemon', 'pm2', 'repl', 'pause', 'pwsh', 'powershell', 'bash', 'sh', 'zsh', 'ash', 'dash', 'cmd', 'wsl']) add(c, BODY_FAST_BIT_WATCH_SHELL);
  add('ssh', BODY_FAST_BIT_SSH);
  return map;
})();

function isWordCode(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57) || code === 95;
}

const FAST_SSH_HINT_RE = /ssh/i;
const FAST_WATCH_HINT_RE = /watch|journalctl/i;

/** [INVARIANT]: Fast-path prefilter; new command tokens must mirror `FAST_BODY_TOKEN_BITS` or prefix checks to avoid silent bypass. */
export function scanBodyFastFlags(text: string): number {
  let bits = 0;
  let i = 0;
  const len = text.length;
  const hasSshHint = FAST_SSH_HINT_RE.test(text);
  const hasWatchHint = FAST_WATCH_HINT_RE.test(text);
  while (i < len) {
    if (!isWordCode(text.charCodeAt(i))) { i++; continue; }
    const start = i;
    let hasUpper = false;
    let allDigits = true;
    while (i < len) {
      const code = text.charCodeAt(i);
      if (!isWordCode(code)) break;
      if (code >= 65 && code <= 90) { hasUpper = true; allDigits = false; }
      else if (code < 48 || code > 57) allDigits = false;
      i++;
    }
    if (allDigits) continue;
    const rawWord = text.slice(start, i);
    const word = hasUpper ? rawWord.toLowerCase() : rawWord;
    const hit = FAST_BODY_TOKEN_BITS.get(word);
    if (hit !== undefined) bits |= hit;
    if (word.length === 1 && (word === 'q' || word === 'r')) {
      const prev = start > 0 ? text.charCodeAt(start - 1) : 0;
      if ((prev !== 45 && prev !== 47) || (prev === 47 && start > 1 && text.charCodeAt(start - 2) > 32)) bits |= BODY_FAST_BIT_REPL;
    }
    if (hasSshHint && (bits & BODY_FAST_BIT_SSH) === 0 && word.length > 3 && word.includes('ssh')) bits |= BODY_FAST_BIT_SSH;
    if (hasWatchHint && (bits & BODY_FAST_BIT_WATCH_SHELL) === 0 && word.length >= 5 && (word.includes('watch') || (word.length >= 10 && word.includes('journalctl')))) {
      bits |= BODY_FAST_BIT_WATCH_SHELL;
    }
    const prevCode = start > 0 ? text.charCodeAt(start - 1) : 0;
    if (prevCode === 45 || prevCode === 47) {
      if (word.startsWith('noe') && 'noexit'.startsWith(word)) bits |= BODY_FAST_BIT_WATCH_SHELL;
      if (prevCode === 45 && (word === 'inspect' || word === 'debug_port' || (word === 'port' && start >= 6 && text.slice(start - 6, start).toLowerCase() === 'debug-'))) bits |= BODY_FAST_BIT_REPL;
    }
    if (word === 'credential' || word === 'gridview' || word === 'promptforchoice' || (word === 'command' && start >= 5 && text.slice(start - 5, start).toLowerCase() === 'show-') || (word === 'host' && start >= 5 && text.slice(start - 5, start).toLowerCase() === 'read-')) bits |= BODY_FAST_BIT_WATCH_SHELL;
    if (word === 'dev' && start >= 8 && text.slice(start - 8, start).toLowerCase() === 'ts-node-') bits |= BODY_FAST_BIT_WATCH_SHELL | BODY_FAST_BIT_PM_WATCH;
    if (word === 'cli' && start >= 6 && text.slice(start - 6, start).toLowerCase() === 'redis-') bits |= BODY_FAST_BIT_DB_SSH;
  }
  return bits;
}

export interface BodyFastFlagSummary {
  readonly bodyBits: number;
  readonly dbBits: number;
  readonly checkTui: boolean;
  readonly checkRepl: boolean;
  readonly watchBits: number;
}

const UNWRAPPED_DB_MASK = BODY_FAST_BIT_TUI | BODY_FAST_BIT_REPL | BODY_FAST_BIT_WATCH_SHELL;

export function summarizeBodyFastFlags(
  body: string,
  sanitized: string,
  dbSanitized: string,
  getUnwrappedDb: () => string,
  isPwsh: boolean,
  hasBslash: boolean,
  hasBackslashWinExe: boolean,
  hasAttachedSwitch: boolean,
): BodyFastFlagSummary {
  const bodyBits = scanBodyFastFlags(body);
  // [INVARIANT]: `dbSanitized` only replaces quoted spans in `sanitized` with `__arg__`, which cannot set any fast-flag bit.
  const dbBits = (dbSanitized === body || (body === sanitized && !hasBslash)) ? bodyBits : scanBodyFastFlags(dbSanitized);
  const unwrappedDbBits = (dbBits & UNWRAPPED_DB_MASK) === UNWRAPPED_DB_MASK || !hasBslash
    ? dbBits
    : (getUnwrappedDb() === dbSanitized ? dbBits : scanBodyFastFlags(getUnwrappedDb()));
  const checkTui = ((bodyBits | dbBits | unwrappedDbBits) & BODY_FAST_BIT_TUI) !== 0
    || (!isPwsh && hasBslash && (body !== sanitized || getUnwrappedDb() !== dbSanitized))
    || hasAttachedSwitch
    || hasBackslashWinExe;
  const checkRepl = ((dbBits | unwrappedDbBits) & BODY_FAST_BIT_REPL) !== 0 || hasBackslashWinExe;
  const watchBits = (dbSanitized !== sanitized || hasBslash) ? unwrappedDbBits : bodyBits;
  return { bodyBits, dbBits, checkTui, checkRepl, watchBits };
}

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
  { ruleId: 'tail-follow', re: TAIL_F_REGEX, fastRe: /\btail\b/i, secondFastRe: /(?:^|[\s;|&(])(?:[-+][a-zA-Z0-9]*[fF]|--f)/i, hint: "You passed 'tail -f' inside {label}." },
  { ruleId: 'journalctl-follow', re: JOURNALCTL_FOLLOW_REGEX, fastRe: /journalctl/i, secondFastRe: /(?:^|[\s;|&(])(?:-[a-zA-Z]*f|--follow\b)/i, hint: "'journalctl -f' runs indefinitely. Blocking execution." },
  { ruleId: 'docker-logs-follow', re: DOCKER_LOGS_REGEX, fastRe: /\b(?:docker|docker-compose|podman|podman-compose|kubectl)\b/i, secondFastRe: /\blogs\b/i, hint: "'docker logs -f' runs indefinitely. Blocking execution." },
  { ruleId: 'node-watch', re: NODE_WATCH_REGEX, fastRe: /--(?:watch|hot)/i, hint: 'Node watch mode runs indefinitely. Blocking execution.' },
  { ruleId: 'watch-tool', re: WATCH_TOOL_REGEX, fastRe: /\b(?:nodemon|ts-node-dev)\b/i, hint: 'Node watch mode runs indefinitely. Blocking execution.' },
  { ruleId: 'tsx-watch', re: TSX_WATCH_REGEX, fastRe: /(?:watch|--hot)/i, secondFastRe: /\b(?:tsx|vitest)\b/i, hint: 'Node watch mode runs indefinitely. Blocking execution.' },
  { ruleId: 'pm2-interactive', re: PM2_INTERACTIVE_REGEX, fastRe: /\bpm2\b/i, secondFastRe: /\b(?:logs|monit|dash)\b/i, hint: "'pm2' is interactive/runs indefinitely. Blocking execution." },
  { ruleId: 'bun-repl', re: BUN_REPL_REGEX, fastRe: /\brepl\b/i, secondFastRe: /\b(?:bun|deno)\b/i, hint: "'bun repl' is interactive and will hang indefinitely. Blocking execution." },
  { ruleId: 'cmd-pause', re: CMD_PAUSE_REGEX, fastRe: /\bpause\b/i, hint: "'pause' in cmd waits for a keypress and will hang indefinitely. Blocking execution." },
  { ruleId: 'pwsh-no-exit', re: PWSH_NO_EXIT_REGEX, fastRe: /[-/]noe(?:x(?:it?)?)?\b/i, hint: 'PowerShell -NoExit or UI cmdlets will hang headlessly. Blocking execution.' },
  { ruleId: 'pwsh-ui', re: PWSH_UI_REGEX, fastRe: /(?:get-credential|show-command|out-gridview|read-host|promptforchoice)/i, hint: 'PowerShell -NoExit or UI cmdlets will hang headlessly. Blocking execution.' },
  { ruleId: 'inline-shell', re: INLINE_SHELL_REGEX, fastRe: /\b(?:pwsh|powershell|bash|sh|zsh|ash|dash|cmd|wsl)\b/i, hint: 'You attempted to run an inline shell command inside an eval/script payload. This is an agent hallucination.', detail: 'Please use the proper execution payloads (type: "command" or type: "eval" with target: "wsl2") instead of nesting shell wrappers.', nonWslOnly: true },
  { ruleId: 'implicit-pwsh', re: IMPLICIT_PWSH_REGEX, fastRe: /\b(?:pwsh|powershell)\b/i, hint: 'You attempted to run an inline shell command implicitly via powershell.', detail: 'This bypasses the agent-exec robustness interceptors and risks hanging the process.', nonWslOnly: true },
];

export function isAdbShellInteractive(restArgs: readonly string[]): boolean {
  let sawShell = false;
  for (let i = 0; i < restArgs.length; i++) {
    const a = restArgs[i] ?? '';
    if (a === '--') return sawShell && i + 1 >= restArgs.length;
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
const BODY_BATCH_EXEC_FLAGS: ReadonlySet<string> = new Set(['-e', '--eval', '-c', '-f', '--file', '--script', '--batch', '--slave', '--non-interactive', '--quit', '-M', '-X']);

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
