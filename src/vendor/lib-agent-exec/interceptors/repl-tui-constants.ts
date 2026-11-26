// @ts-nocheck
import { DB_CLIENT_BASE_NAMES } from './repl-body-parsers.js';

export * from './repl-body-parsers.js';

export const REPL_COMMANDS: readonly string[] = [
  'node', 'node.exe', 'node.cmd', 'python', 'python.exe', 'python.cmd', 'python3', 'python3.exe',
  'pwsh', 'pwsh.exe', 'powershell', 'powershell.exe', 'cmd', 'cmd.exe', 'wsl', 'wsl.exe', 'adb', 'adb.exe',
  'bash', 'bash.exe', 'sh', 'sh.exe', 'zsh', 'zsh.exe', 'ash', 'ash.exe', 'dash', 'dash.exe', 'bun', 'bun.exe', 'bun.cmd',
  'ruby', 'ruby.exe', 'ruby.cmd', 'perl', 'perl.exe', 'perl.cmd',
  'ts-node', 'tsx', 'tsx.exe', 'tsx.cmd', 'deno', 'deno.exe', 'irb', 'iex', 'php', 'php.exe', 'lua', 'irssi', 'mysql', 'mysql.exe', 'psql', 'psql.exe', 'sqlite3', 'sqlite3.exe', 'sqlite', 'sqlite.exe',
  'redis-cli', 'redis-cli.exe', 'mongo', 'mongo.exe', 'mongosh', 'mongosh.exe', 'pry', 'tinker', 'scala', 'clojure', 'sbcl', 'ghci', 'erl', 'hugs', 'kdb', 'q', 'r', 'R',
  'ssh', 'ssh.exe', 'sftp', 'sftp.exe', 'ftp', 'ftp.exe', 'telnet', 'telnet.exe', 'openssl', 'openssl.exe',
];

const BASE_TUI_COMMANDS = [
  'less', 'more', 'vi', 'vim', 'nvim', 'nano', 'emacs', 'top', 'htop', 'tmux', 'screen',
  'lazygit', 'lazydocker', 'k9s', 'ncdu', 'fzf', 'mut', 'mc', 'micro', 'w3m', 'lynx',
  'links', 'btop', 'nmon', 'glances', 'vimdiff', 'joe', 'bat', 'glow', 'tig', 'nmtui',
  'minikube', 'k3d', 'alsamixer', 'cfdisk', 'cgdisk', 'parted',
];

export const TUI_COMMANDS: readonly string[] = [...BASE_TUI_COMMANDS, ...BASE_TUI_COMMANDS.map(c => `${c}.exe`)];
export const TUI_BASE_SET: ReadonlySet<string> = new Set(BASE_TUI_COMMANDS.map(c => c.toLowerCase()));
export const SHELL_CLI_BASE_SET: ReadonlySet<string> = new Set(['sh', 'bash', 'zsh', 'ash', 'dash', 'pwsh', 'powershell', 'cmd', 'wsl']);
export const REPL_BASE_SET: ReadonlySet<string> = new Set(
  REPL_COMMANDS
    .map(c => c.toLowerCase().replace(/\.(?:exe|cmd)$/i, ''))
    .filter(base => !DB_CLIENT_BASE_NAMES.has(base)),
);

export const PWSH_UI_CMDLETS: readonly string[] = ['Get-Credential', 'Show-Command', 'Out-GridView', 'Read-Host', 'PromptForChoice'];

const PATH_PREFIX = `(?:[^\\s;|&\`'"]*[\\\\/])?`;
const SHELL_WRAPPER_PREFIX = `(?:(?:pwsh|powershell|bash|sh|zsh|ash|dash|cmd|wsl)(?:\\.exe)?\\s+(?:(?:-c|-command)(?:\\s+|:)|/c(?:\\s+|[=:]))(?:['"]\\s*)?)?`;
const SU_WRAPPER_PREFIX = `(?:su[ \\t]+(?:-[^\\s]*[ \\t]+)*(?:[^\\s-][^\\s]*[ \\t]+)?(?:-[lmpt]*c[ \\t]*|--command(?:=[ \\t]*|[ \\t]+))(?:['"][ \\t]*)?)?`;
const ENV_SPLIT_PREFIX = `(?:env[ \\t]+(?:(?:-[i0v]*S[ \\t]*|--split-string(?:=[ \\t]*|[ \\t]+))(?:['"][ \\t]*)?)?)?`;
export const CMD_PREFIX_SOURCE = `(?:^|[;\\n&|{\`]|\\$\\()\\s*(?:['"]\\s*)?${SHELL_WRAPPER_PREFIX}(?:(?:sudo|env|doas|time|timeout|stdbuf|nohup|exec)\\s+)*${ENV_SPLIT_PREFIX}${SU_WRAPPER_PREFIX}(?:su\\s+)?(?:['"]\\s*)?`;

const REPL_SHELL_CMD_LOOKAHEAD = `(?!\\s+(?:-c|-command|/c)\\b)`;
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
const REPL_FAST_NAMES = REPL_COMMANDS
  .filter(c => !DB_CLIENT_BASE_NAMES.has(c.toLowerCase().replace(/\.exe$/, '')) && !c.includes('.') && c.length > 1)
  .map(c => c.replace(/\./g, '\\.'));
export const REPL_FAST_REGEX = new RegExp(`(?:--inspect|\\b(?:${REPL_FAST_NAMES.join('|')}|m?pdb|inspect)\\b|(?<![-/])\\b[qr]\\b)`, 'i');

const NON_FLAG_INTERACTIVE_PATTERN = `(?:--inspect(?:\\b(?![-_]))|--inspect-brk(?:\\b(?![-_]))|--inspect-wait(?:\\b(?![-_]))|-[a-zA-Z]*m\\s*pdb\\b)`;
const SHELL_PY_INTERACTIVE = `(?:bash|sh|zsh|ash|dash|python3?)(?:\\.exe|\\.cmd)?`;
const OPT_PRE_FLAGS = `(?:[ \\t]+(?!(?:-c|-e|-m|--command|--eval)\\b)-[a-zA-Z0-9_.-]+(?:=[^\\s;|&]+)?(?:[ \\t]+[^-\\s;|&][^\\s;|&]*)?)*`;

export const INTERACTIVE_FLAG_REGEX = new RegExp(
  `(${CMD_PREFIX_SOURCE})(${PATH_PREFIX})(?:(${SHELL_PY_INTERACTIVE})${OPT_PRE_FLAGS}[ \\t]+(?:-(?:[a-bd-ln-z]*i[a-zA-Z]*)|--interactive)(?=\\s|$|[;)|&])|(${REPL_PATTERN})${OPT_PRE_FLAGS}[ \\t]+${NON_FLAG_INTERACTIVE_PATTERN})`,
  'i',
);
let cachedGlobalInteractiveFlagRegex: RegExp | undefined;

const PY_SHORT_I_RE = /^-[a-bd-ln-zA-VY-Z]*i[a-zA-Z]*$/;
const SH_SHORT_I_RE = /^-[a-bd-lnp-zA-NP-Z]*i[a-zA-Z]*$/;

export function matchInteractiveFlagInBody(body: string): RegExpExecArray | null {
  cachedGlobalInteractiveFlagRegex ??= new RegExp(INTERACTIVE_FLAG_REGEX.source, `${INTERACTIVE_FLAG_REGEX.flags.replace(/g/g, '')}g`);
  for (const m of body.matchAll(cachedGlobalInteractiveFlagRegex)) {
    if (m[3] !== undefined) {
      const flagRe = m[3].toLowerCase().startsWith('python') ? PY_SHORT_I_RE : SH_SHORT_I_RE;
      const toks = m[0].trim().split(/\s+/);
      const hasLowerIOrInteractive = toks.some((t) => t.toLowerCase() === '--interactive' || (t.startsWith('-') && !t.startsWith('--') && flagRe.test(t)));
      if (!hasLowerIOrInteractive) continue;
    }
    return m;
  }
  return null;
}
export const NODE_INSPECT_SUBCMD_REGEX = new RegExp(`(${CMD_PREFIX_SOURCE})(${PATH_PREFIX})(node(?:\\.exe|\\.cmd)?)\\s+(?:--?\\S+\\s+)*inspect\\b`, 'i');

export const WATCH_REGEX = new RegExp(`${CMD_PREFIX_SOURCE}${PATH_PREFIX}watch(?:\\.exe)?\\s+`, 'i');
export const TAIL_F_REGEX = new RegExp(`(${CMD_PREFIX_SOURCE})(${PATH_PREFIX})tail(?:\\.exe)?[^\\n;|&]*\\s(?:(?:-(?:[a-zA-Z]*|\\d+[bckm]?)|\\+\\d+[bckm]?)[fF][a-zA-Z0-9]*|--follow)(?=\\s|=|$|[;\\n&|)])`, 'i');
export const JOURNALCTL_FOLLOW_REGEX = /\b[jJ]ournalctl(?:\.[eE][xX][eE])?\b[^;\n|&]*(?:\s-(?:[exqrkaobml]*f\S*)|\s--[fF][oO][lL][lL][oO][wW]\b)/;
export const DOCKER_LOGS_REGEX = /\bdocker(?:-compose)?(?:\.exe)?\b(?:[ \t]+(?!logs\b)[^\s;|&]+)*[ \t]+logs\b(?:[ \t]+(?!(?:-[a-zA-Z]*f[a-zA-Z]*\b|--follow\b(?!=(?:false|0|no|off)\b)))[^\s;|&]+)*[ \t]+(?:-[a-zA-Z]*f[a-zA-Z]*\b|--follow\b(?!=(?:false|0|no|off)\b))/i;
export const NODE_WATCH_REGEX = /\b(?:node|bun|deno|tsx|npx|pnpx|bunx|yarn|pnpm|npm|vitest|jest)(?:\.exe|\.cmd)?\b[^\n;|&]*--watch(?:-path)?\b(?!=(?:false|0|no|off)\b)/i;
export const WATCH_TOOL_REGEX = new RegExp(`${CMD_PREFIX_SOURCE}${PATH_PREFIX}(?:nodemon|ts-node-dev)(?:\\.exe|\\.cmd)?\\b`, 'i');
export const TSX_WATCH_REGEX = /\btsx(?:\.exe|\.cmd)?\s+(?:watch|--watch)\b/i;
export const PM2_INTERACTIVE_REGEX = /\bpm2(?:\.exe|\.cmd)?\s+(?:logs|monit|dash)\b/i;
export const BUN_REPL_REGEX = /\b(?:bun|deno)(?:\.exe|\.cmd)?\s+repl\b/i;
export const CMD_PAUSE_REGEX = /(?:^|[;&|\n]\s*)pause\b/i;
export const PWSH_NO_EXIT_REGEX = /\b(?:pwsh|powershell)(?:\.exe)?\s+[^\n;|&]*-noexit\b/i;
export const PWSH_UI_REGEX = /\b(?:Get-Credential|Show-Command|Out-GridView|Read-Host|PromptForChoice)\b/i;
export const INLINE_SHELL_REGEX = new RegExp(`${CMD_PREFIX_SOURCE}(?:[^\\s;|&\`'"]*[\\\\/])?(?:(?:pwsh(?:\\.exe)?|powershell(?:\\.exe)?|bash(?:\\.exe)?|sh(?:\\.exe)?|cmd(?:\\.exe)?)(?:['"]|\\b)\\s+(?:-c|-command|/c|-ec|-encodedcommand|-en)|wsl(?:\\.exe)?(?:['"]|\\b)\\s+(?:-c|-command|/c|-e|--exec))\\b`, 'i');
export const IMPLICIT_PWSH_REGEX = new RegExp(`${CMD_PREFIX_SOURCE}(?:[^\\s;|&\`'"]*[\\\\/])?(?:pwsh(?:\\.exe)?|powershell(?:\\.exe)?)(?:['"]|\\b)\\s+(?:-(?:nologo|noprofile|noninteractive|mta|sta|noexit|(?:executionpolicy|ep|workingdirectory|wd|inputformat|if|outputformat|of|configurationname|settingsfile|custompipename)\\s+\\S+|version\\s+\\d+(?:\\.\\d+)*)\\s+)*(?!-(?:nologo|noprofile|noninteractive|mta|sta|noexit|executionpolicy|ep|workingdirectory|wd|inputformat|if|outputformat|of|configurationname|settingsfile|custompipename|file|help|version|\\?|h|v)\\b|-(?:file|f)(?:\\s+\\S|:\\S)|--?(?:help|version)\\b)(?!\\/\\?)\\S+`, 'i');

export interface ShellBodyBlockRule {
  readonly re: RegExp;
  readonly fastRe?: RegExp;
  readonly hint: string;
  readonly detail?: string;
  readonly nonWslOnly?: boolean;
  readonly useUnwrappedDb?: boolean;
}

const SHELL_WRAPPER_SEG_RE = /^(?:pwsh|powershell|bash|sh|zsh|ash|dash|cmd|wsl)(?:\.exe)?\s+(?:(?:-c|-command)(?:\s+|:)|\/c(?:\s+|[=:]))/i;
const TRAILING_CMD_DELIMS_RE = /['")]+$/;
const CMD_WIN_EXT_RE = /\.(?:exe|cmd)$/i;

function startsWithShellCliBase(seg: string): boolean {
  let end = 0;
  while (end < seg.length) {
    const c = seg.charCodeAt(end);
    if (c === 32 || c === 9 || c === 13 || c === 10 || c === 58) break;
    end++;
  }
  const tok = seg.slice(0, end).toLowerCase();
  const base = tok.endsWith('.exe') ? tok.slice(0, -4) : tok;
  return SHELL_CLI_BASE_SET.has(base);
}

function matchSegmentHeadCmd(body: string, segStart: number, segEnd: number, mode: 'tui' | 'repl'): string | null {
  if (mode === 'repl') {
    let prevIdx = segStart - 1;
    while (prevIdx >= 0 && (body.charCodeAt(prevIdx) === 32 || body.charCodeAt(prevIdx) === 9 || body.charCodeAt(prevIdx) === 13)) prevIdx--;
    const prevCh = prevIdx >= 0 ? body[prevIdx] : '';
    if ((prevCh === '|' && (prevIdx === 0 || body[prevIdx - 1] !== '|')) || prevCh === '<') return null;
  }
  let seg = body.slice(segStart, segEnd).trim();
  if (seg.length === 0) return null;
  if (startsWithShellCliBase(seg)) {
    const wrapMatch = SHELL_WRAPPER_SEG_RE.exec(seg);
    if (wrapMatch !== null) seg = seg.slice(wrapMatch[0].length).trimStart();
  }
  while (seg.length > 0 && (seg[0] === "'" || seg[0] === '"')) seg = seg.slice(1).trimStart();
  if (seg.length === 0) return null;
  let wsIdx = 0;
  while (wsIdx < seg.length) {
    const c = seg.charCodeAt(wsIdx);
    if (c === 32 || c === 9 || c === 13 || c === 10) break;
    wsIdx++;
  }
  const rawTok = seg.slice(0, wsIdx);
  const lastCh = rawTok.length > 0 ? rawTok.charCodeAt(rawTok.length - 1) : 0;
  const cleanTok = (lastCh === 39 || lastCh === 34 || lastCh === 41) ? rawTok.replace(TRAILING_CMD_DELIMS_RE, '') : rawTok;
  const slash = Math.max(cleanTok.lastIndexOf('/'), cleanTok.lastIndexOf('\\'));
  const rawBase = slash >= 0 ? cleanTok.slice(slash + 1) : cleanTok;
  const base = (rawBase.includes('.') ? rawBase.replace(CMD_WIN_EXT_RE, '') : rawBase).toLowerCase();
  if (mode === 'tui') return TUI_BASE_SET.has(base) ? base : null;
  if (!REPL_BASE_SET.has(base)) return null;
  const rest = seg.slice(wsIdx).trim();
  return (rest.length === 0 || rest === "'" || rest === '"' || rest === ')') ? base : null;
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
    if (ch !== ';' && ch !== '\n' && ch !== '&' && ch !== '|' && ch !== '{' && ch !== '`' && !(ch === '$' && body[i + 1] === '(')) {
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

export const SHELL_BODY_BLOCK_RULES: readonly ShellBodyBlockRule[] = [
  { re: WATCH_REGEX, fastRe: /\bwatch\b/i, hint: "You passed 'watch' inside {label}.", detail: 'Continuous watch commands will hang indefinitely.' },
  { re: TAIL_F_REGEX, fastRe: /\btail\b/i, hint: "You passed 'tail -f' inside {label}." },
  { re: JOURNALCTL_FOLLOW_REGEX, fastRe: /journalctl/i, hint: "'journalctl -f' runs indefinitely. Blocking execution." },
  { re: DOCKER_LOGS_REGEX, fastRe: /\blogs\b/i, hint: "'docker logs -f' runs indefinitely. Blocking execution." },
  { re: NODE_WATCH_REGEX, fastRe: /--watch/i, hint: 'Node watch mode runs indefinitely. Blocking execution.' },
  { re: WATCH_TOOL_REGEX, fastRe: /\b(?:nodemon|ts-node-dev)\b/i, hint: 'Node watch mode runs indefinitely. Blocking execution.' },
  { re: TSX_WATCH_REGEX, fastRe: /\btsx\b/i, hint: 'Node watch mode runs indefinitely. Blocking execution.' },
  { re: PM2_INTERACTIVE_REGEX, fastRe: /\bpm2\b/i, hint: "'pm2' is interactive/runs indefinitely. Blocking execution." },
  { re: BUN_REPL_REGEX, fastRe: /\brepl\b/i, hint: "'bun repl' is interactive and will hang indefinitely. Blocking execution." },
  { re: CMD_PAUSE_REGEX, fastRe: /\bpause\b/i, hint: "'pause' in cmd waits for a keypress and will hang indefinitely. Blocking execution." },
  { re: PWSH_NO_EXIT_REGEX, fastRe: /-noexit\b/i, hint: 'PowerShell -NoExit or UI cmdlets will hang headlessly. Blocking execution.', nonWslOnly: true },
  { re: PWSH_UI_REGEX, fastRe: /(?:get-credential|show-command|out-gridview|read-host|promptforchoice)/i, hint: 'PowerShell -NoExit or UI cmdlets will hang headlessly. Blocking execution.', nonWslOnly: true },
  { re: INLINE_SHELL_REGEX, fastRe: /\b(?:pwsh|powershell|bash|sh|cmd|wsl)\b/i, hint: 'You attempted to run an inline shell command inside an eval/script payload. This is an agent hallucination.', detail: 'Please use the proper execution payloads (type: "command" or type: "eval" with target: "wsl2") instead of nesting shell wrappers.', nonWslOnly: true },
  { re: IMPLICIT_PWSH_REGEX, fastRe: /\b(?:pwsh|powershell)\b/i, hint: 'You attempted to run an inline shell command implicitly via powershell.', detail: 'This bypasses the agent-exec robustness interceptors and risks hanging the process.', nonWslOnly: true, useUnwrappedDb: true },
];


