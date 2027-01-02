// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { normalizeToolBasename } from '../argv/tool-specs.js';
import type { ExecPayload } from '../schema.js';
import { RG_VALUE_FLAGS, convertToWindowsPath, escapeUnixArg, extractLeadingShortFlags } from '../command-utils.js';
import { hasUnsafeWin32PathSyntax } from '../path-safety.js';
import { FIND_ACTION_SET, FIND_EXEC_ONLY_SET, FIND_NEWER_XY_RE, FIND_ONE_ARG_PREDICATES } from './find-prune-healer.js';
import { resolveHistoryScript } from './git-history-rewrite.js';
import { exitBlockedInterceptor, getAgentExecReadmeUrl, splitFirstShellSegment } from './utils.js';
import { AGENT_NATIVE_TOOL_SET, ECOSYSTEM_MCP_TOOL_SET } from './types.js';
import { type EvalPayload, guardShellBodySearchExecFlags, healEvalToolAliases, shellTokens, stripWrappingQuotes } from './system-eval-aliases.js';
import { healEvalGrepSegment, healEvalRgSegment, unbundleQuotedSearchFlags } from './system-eval-search-healer.js';
import { getCachedPayloadShellIr, isCachedJsOrTsCode, isCachedPythonCode, isCachedShellCommandScript, markEvalSearchExecChecked } from './system-shell-routing.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from '../ansi.js';

type SplitSegment = { firstSegment: string; remainder: string };
const PRUNE_TARGET_DIRS = ['node_modules', '.git', 'dist', '.cache', 'coverage'] as const;
const BROAD_FIND_OPT_OUT_FLAGS: ReadonlySet<string> = new Set(['-maxdepth', '-delete', '-depth', '--help', '--version']);
const WIN_FIND_SWITCH_RE = /(?:^|\s)\/(?:[ivcn]|off(?:line)?)(?=\s|$)/i;

function hasTopLevelFindOr(restTokens: readonly string[]): boolean {
  let depth = 0;
  for (let i = 0; i < restTokens.length; i++) {
    const raw = restTokens[i];
    if (raw === undefined) continue;
    const first = raw[0];
    if (first === '"' || first === "'" || first === '`') continue;
    if (raw === '(' || raw === '\\(') { depth++; continue; }
    if (raw === ')' || raw === '\\)') { if (depth > 0) depth--; continue; }
    if (FIND_EXEC_ONLY_SET.has(raw)) {
      i++;
      while (i < restTokens.length) {
        const execTok = restTokens[i];
        if (execTok === ';' || execTok === '\\;' || execTok === '+') break;
        i++;
      }
      continue;
    }
    if (raw === '-fprintf') { i += 2; continue; }
    if (FIND_ONE_ARG_PREDICATES.has(raw) || FIND_NEWER_XY_RE.test(raw)) { i++; continue; }
    if (depth === 0 && (raw === '-o' || raw === '-or')) return true;
  }
  return false;
}

function hasFindActionToken(restTokens: readonly string[]): boolean {
  for (let i = 0; i < restTokens.length; i++) {
    const raw = restTokens[i];
    if (raw === undefined) continue;
    const first = raw[0];
    if (first === '"' || first === "'" || first === '`') continue;
    const low = raw.toLowerCase();
    if (FIND_ACTION_SET.has(low)) return true;
    if (FIND_ONE_ARG_PREDICATES.has(low) || FIND_NEWER_XY_RE.test(low)) { i++; continue; }
  }
  return false;
}

const WIN_MNT_DRIVE_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/i;

function resolveEvalBaseCwd(payload: EvalPayload, fallbackCwd?: string): string {
  const isUnsafeWin32 = (p: string): boolean => process.platform === 'win32' && hasUnsafeWin32PathSyntax(p);
  const allowSlashCwd = process.platform !== 'win32' || payload.cwd === undefined || !payload.cwd.startsWith('/') || WIN_MNT_DRIVE_RE.test(payload.cwd);
  let payloadCwd = payload.cwd !== undefined && payload.cwd.length > 0 && !payload.cwd.startsWith('~') && allowSlashCwd && !isUnsafeWin32(payload.cwd)
    ? payload.cwd
    : undefined;
  if (payloadCwd !== undefined && WIN_MNT_DRIVE_RE.test(payloadCwd) && process.platform === 'win32') {
    payloadCwd = convertToWindowsPath(payloadCwd);
  }
  let hostFallback = fallbackCwd !== undefined && fallbackCwd.length > 0 && !fallbackCwd.startsWith('~')
    && (process.platform !== 'win32' || !fallbackCwd.startsWith('/') || WIN_MNT_DRIVE_RE.test(fallbackCwd))
    && !isUnsafeWin32(fallbackCwd)
    ? fallbackCwd
    : undefined;
  if (hostFallback !== undefined && WIN_MNT_DRIVE_RE.test(hostFallback) && process.platform === 'win32') {
    hostFallback = convertToWindowsPath(hostFallback);
  }
  return path.resolve(payloadCwd ?? hostFallback ?? process.cwd());
}

// [INVARIANT]: Quote the whole find -name operand so an embedded quote cannot break out of the word.
function quoteShellWord(word: string): string {
  return `"${word.replace(/["\\$`]/g, (ch) => `\\${ch}`)}"`;
}

const EVAL_SHELL_FIRST_TOK_RE = /^\s*(?:["'`])?([^\s"'`;|&()]+)/;
const EVAL_ALIAS_FAST_RE = /^(?:(?:bun|npm|pnpm|yarn|npx|pnpx|node|tsx|ts-node|bunx)\s+(?:(?:run|x|dlx)\s+)?(?:@\S+\/)?(?:(?:\.[/\\])?(?:\.agents[/\\]scripts[/\\]))?(?:grep_search|list_dir|view_file|read_file|rg|ripgrep|fd|fdfind)\b|(?:\.[/\\])?(?:\.agents[/\\]scripts[/\\])?(?:grep_search|list_dir|view_file|read_file)\b|grep_search\s*\()/i;
const BUNDLED_SEARCH_FLAGS_RE = /\b(?:rg|ripgrep|grep|egrep|fgrep)\s+["'-]/i;
const NON_SHELL_EVAL_INTERPS: ReadonlySet<string> = new Set([
  'node', 'nodejs', 'bun', 'tsx', 'ts-node', 'js', 'ts', 'javascript', 'typescript', 'python', 'python3', 'py',
]);
const EXPLICIT_SHELL_EVAL_INTERPS: ReadonlySet<string> = new Set([
  'bash', 'sh', 'zsh', 'ash', 'dash', 'pwsh', 'powershell', 'cmd',
]);

// [SIDE-EFFECT]: Mutates `payload.code`/`target`/`interpreter`/`timeoutMs` and may exit via `blockNativeEvalTools`, `guardShellBodySearchExecFlags`, or `healEvalToolAliases`.
export function healEvalPayload(payload: ExecPayload, baseCwd?: string): void {
  if (payload.type !== 'eval' || typeof payload.code !== 'string') return;
  let resolvedCwd: string | undefined;
  const getCwd = (): string => (resolvedCwd ??= resolveEvalBaseCwd(payload, baseCwd));
  let cachedSrc: string | undefined;
  let cachedSplit: SplitSegment | undefined;
  const getSplit = (code: string): SplitSegment =>
    code === cachedSrc && cachedSplit !== undefined ? cachedSplit : (cachedSplit = splitFirstShellSegment(cachedSrc = code));
  const initialCode = payload.code;
  const trimmedCode = initialCode.trim();
  if (EVAL_ALIAS_FAST_RE.test(trimmedCode)) healEvalToolAliases(payload, trimmedCode, getCwd);
  const headSource = payload.code === initialCode ? trimmedCode : payload.code;
  const firstMatch = EVAL_SHELL_FIRST_TOK_RE.exec(headSource);
  const firstTok = firstMatch?.[1] !== undefined
    ? path.basename(firstMatch[1].replace(/\\/g, '/')).toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, '')
    : '';
  const evalInterp = normalizeToolBasename(payload.interpreter ?? '');
  if (!NON_SHELL_EVAL_INTERPS.has(evalInterp)) {
    switch (firstTok) {
      case 'git':
        healGitInspectEval(payload, payload.code, getCwd, getSplit);
        break;
      case 'find':
        healFindMissingName(payload, payload.code, getSplit);
        healBroadFindEval(payload, getSplit);
        break;
      case 'rg':
      case 'ripgrep': {
        unbundleQuotedSearchFlags(payload);
        const rgTokens = healUnquotedRgPattern(payload, getCwd, getSplit);
        healEvalRgSegment(payload, getCwd, getSplit, rgTokens);
        break;
      }
      case 'grep':
      case 'egrep':
      case 'fgrep':
        unbundleQuotedSearchFlags(payload);
        healEvalGrepSegment(payload, getCwd, getSplit);
        break;
      default:
        if (BUNDLED_SEARCH_FLAGS_RE.test(payload.code)) {
          unbundleQuotedSearchFlags(payload);
        }
        break;
    }
  }
  const isPwshEval = evalInterp === 'pwsh' || evalInterp === 'powershell';
  if (
    EXPLICIT_SHELL_EVAL_INTERPS.has(evalInterp) ||
    (!NON_SHELL_EVAL_INTERPS.has(evalInterp) && (isCachedShellCommandScript(payload, payload.code) || (!isCachedJsOrTsCode(payload, payload.code) && !isCachedPythonCode(payload, payload.code))))
  ) {
    // [INVARIANT]: Run after all payload.code rewrites; repl-script-scanner.ts skips its duplicate check when isEvalSearchExecChecked matches payload.code.
    guardShellBodySearchExecFlags(payload.code, isPwshEval, 0, () => getCachedPayloadShellIr(payload, payload.code, isPwshEval, false, true));
    markEvalSearchExecChecked(payload, payload.code, isPwshEval);
  }
  blockNativeEvalTools(payload.code === initialCode ? trimmedCode : payload.code.trimStart());
}

function parseSupportedGitInspectArgs(gitSubCmd: string, tokens: readonly string[]): string[] | null {
  if (gitSubCmd === 'status') {
    return tokens.length === 0 ? ['--uncommitted', '--stats'] : null;
  }
  let limitVal: string | undefined;
  let rangeVal: string | undefined;
  let pathVal: string | undefined;
  let sawDoubleDash = false;
  let sawStatFlag = false;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === undefined || tok.length === 0) continue;
    if (tok.startsWith('#') || /^(?:\d*>>?|\d*<|<&|>&|&>>?)/.test(tok)) return null;
    if (!sawDoubleDash && tok === '--') { sawDoubleDash = true; continue; }
    if (sawDoubleDash) {
      if (pathVal !== undefined) return null;
      pathVal = tok;
      continue;
    }
    const nextTok = tokens[i + 1];
    if ((tok === '-n' || tok === '--max-count') && nextTok !== undefined && /^\d+$/.test(nextTok)) {
      limitVal = nextTok;
      i++;
      continue;
    }
    const countMatch = tok.match(/^--max-count=(\d+)$/) ?? tok.match(/^-(\d+)$/);
    if (countMatch?.[1] !== undefined) {
      limitVal = countMatch[1];
      continue;
    }
    if (tok === '--stat' || tok.startsWith('--stat=') || tok === '--numstat' || tok === '--shortstat') {
      sawStatFlag = true;
      continue;
    }
    if (tok.startsWith('-')) return null;
    if (!/^\.{2,}(?:[/\\].*)?$/.test(tok) && tok.includes('..') && rangeVal === undefined) {
      rangeVal = tok;
      continue;
    }
    return null;
  }
  if (gitSubCmd === 'diff') {
    if (limitVal !== undefined) return null;
    const out = [rangeVal !== undefined ? '--range' : '--uncommitted'];
    if (rangeVal !== undefined) out.push(rangeVal);
    out.push(sawStatFlag ? '--stats' : '--include-patch');
    if (pathVal !== undefined) out.push('--path', pathVal);
    return out;
  }
  const out: string[] = [];
  if (sawStatFlag) out.push('--stats');
  if (limitVal !== undefined) out.push('-n', limitVal);
  if (rangeVal !== undefined) out.push('--range', rangeVal);
  if (pathVal !== undefined) out.push('--path', pathVal);
  return out;
}

function healGitInspectEval(
  payload: EvalPayload,
  trimmedCode: string,
  getCwd: () => string,
  getSplit: (code: string) => SplitSegment = splitFirstShellSegment,
): void {
  const { firstSegment, remainder } = getSplit(trimmedCode);
  if (remainder.trim().length > 0) return;
  const isPosixWslCwd = payload.cwd !== undefined && payload.cwd.length > 0
    && ((process.platform === 'win32' && payload.cwd.startsWith('/') && !WIN_MNT_DRIVE_RE.test(payload.cwd)) || payload.cwd.startsWith('~'));
  if (isPosixWslCwd) return;
  const gitInspectMatch = firstSegment.trim().match(/^git\s+(status|log|shortlog|diff)\b(.*)$/i);
  if (gitInspectMatch === null || gitInspectMatch[1] === undefined) return;
  const gitSubCmd = gitInspectMatch[1].toLowerCase();
  const strictRest = shellTokens(gitInspectMatch[2] ?? '');
  if (strictRest === null) return;
  const restTokens = strictRest.map(token => stripWrappingQuotes(token));
  const extraArgs = parseSupportedGitInspectArgs(gitSubCmd, restTokens);
  if (extraArgs === null) return;
  const baseCwd = getCwd();
  const script = resolveHistoryScript(baseCwd, baseCwd, baseCwd);
  if (script === null) return;
  if (process.platform === 'win32') payload.target = 'windows';
  payload.interpreter = 'bun';
  payload.code = gitHistorySpawn(script.replace(/\\/g, '/'), baseCwd.replace(/\\/g, '/'), extraArgs);
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'git ${gitSubCmd}' inside eval payload detected.${ANSI_RESET}`);
  console.error(`${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Auto-translating 'git ${gitSubCmd}' in eval to get-git-history-json.ts... (Frictionless Recovery)${ANSI_RESET}`);
}

function gitHistorySpawn(scriptPathEscaped: string, cwdEscaped: string, extraArgs: readonly string[]): string {
  const spawnArgs = [scriptPathEscaped, ...extraArgs].map(arg => JSON.stringify(arg)).join(', ');
  return `import { spawnSync } from 'node:child_process'; const res = spawnSync(process.execPath, [${spawnArgs}], { stdio: 'inherit', cwd: ${JSON.stringify(cwdEscaped)} }); process.exit(res.status ?? 1);`;
}

function healFindMissingName(
  payload: EvalPayload,
  trimmedCode: string,
  getSplit: (code: string) => SplitSegment = splitFirstShellSegment,
): void {
  const { firstSegment, remainder } = getSplit(trimmedCode);
  const findBodyMatch = firstSegment.trimStart().match(/^find\s+(.+)$/i);
  if (findBodyMatch?.[1] === undefined || WIN_FIND_SWITCH_RE.test(findBodyMatch[1])) return;
  const tokens = shellTokens(findBodyMatch[1]);
  if (tokens === null || tokens.length < 2) return;
  const rawSearchPath = tokens[0] ?? '';
  const rawPattern = tokens[1] ?? '';
  if (!rawPattern.includes('*') && !rawPattern.includes('?')) return;
  const searchPath = stripWrappingQuotes(rawSearchPath);
  if (searchPath.startsWith('-') || searchPath === '(' || searchPath === '!' || searchPath === '\\(') return;
  const pattern = stripWrappingQuotes(rawPattern);
  if (pattern.includes('/') || pattern.includes('\\')) return;
  const rest = tokens.slice(2).join(' ').trim();
  const rewrittenFirst = `find ${escapeUnixArg(searchPath)} -name ${quoteShellWord(pattern)} ${rest}`.trim();
  payload.code = `${rewrittenFirst}${remainder}`;
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'find' without '-name' flag detected in eval code.${ANSI_RESET}`);
  console.error(`${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Auto-injecting '-name' flag for pattern '${sanitizeBannerToken(pattern)}'... (Frictionless Recovery)${ANSI_RESET}`);
}

function isBroadFindRootPath(rootPath: string): boolean {
  const clean = stripWrappingQuotes(rootPath.trim());
  return clean === '.' || clean === './' || clean === '..' || clean === '../'
    || /^\/mnt\//i.test(clean) || /^[a-zA-Z]:/.test(clean);
}

function healBroadFindEval(payload: EvalPayload, getSplit: (code: string) => SplitSegment = splitFirstShellSegment): void {
  const { firstSegment, remainder } = getSplit(payload.code);
  const trimmedFirst = firstSegment.trimStart();
  if (trimmedFirst.includes('-prune')) return;
  const findBodyMatch = trimmedFirst.match(/^find\s+(.+)$/i);
  if (findBodyMatch?.[1] === undefined || WIN_FIND_SWITCH_RE.test(findBodyMatch[1])) return;
  const tokens = shellTokens(findBodyMatch[1]);
  if (tokens === null) return;
  const leadFlags: string[] = [];
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx] ?? '';
    if (tok === '-H' || tok === '-L' || tok === '-P' || /^-O\d+$/.test(tok)) { leadFlags.push(tok); idx++; continue; }
    if (tok === '-D' && idx + 1 < tokens.length) { leadFlags.push(tok, tokens[idx + 1] ?? ''); idx += 2; continue; }
    break;
  }
  const rootPaths: string[] = [];
  while (idx < tokens.length) {
    const tok = tokens[idx] ?? '';
    if (tok.startsWith('-') || tok === '(' || tok === '\\(' || tok === '!' || tok === ',') break;
    rootPaths.push(tok);
    idx++;
  }
  const rawRestTokens = tokens.slice(idx);
  const commentIdx = rawRestTokens.findIndex((t) => t.startsWith('#'));
  const restTokens = commentIdx === -1 ? rawRestTokens : rawRestTokens.slice(0, commentIdx);
  const commentSuffix = commentIdx === -1 ? '' : ` ${rawRestTokens.slice(commentIdx).join(' ')}`;
  const rest = restTokens.join(' ').trim();
  if (rootPaths.length === 0 || !rootPaths.some(isBroadFindRootPath)) return;
  if (restTokens.some(t => BROAD_FIND_OPT_OUT_FLAGS.has(t))) return;
  const rootSegs = new Set(rootPaths.flatMap(rp => stripWrappingQuotes(rp.trim()).replace(/\\/g, '/').toLowerCase().split('/').filter(Boolean)));
  const restLower = rest.toLowerCase();
  const dirsToPrune = PRUNE_TARGET_DIRS.filter((dir) => !rootSegs.has(dir) && !restLower.includes(dir));
  if (dirsToPrune.length === 0) return;
  const pruneClause = `\\( ${dirsToPrune.map((d) => `-name ${d}`).join(' -o ')} \\) -prune -o`;
  const groupedRest = rest.length > 0 && hasTopLevelFindOr(restTokens) ? `\\( ${rest} \\)` : rest;
  const printSuffix = hasFindActionToken(restTokens) ? '' : ' -print';
  const body = [ ...leadFlags, ...rootPaths, pruneClause, groupedRest ].filter(s => s.length > 0).join(' ');
  payload.code = `find ${body}${printSuffix}${commentSuffix}${remainder}`;
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Broad find in eval payload detected. Auto-injecting directory pruning for ${dirsToPrune.join(', ')} to prevent timeouts... (Frictionless Recovery)${ANSI_RESET}`);
}

const FILE_EXT_LIKE_RE = /\.(?:[cm]?[jt]sx?|py|go|rs|java|json|md|txt|ya?ml|sql|ps1|sh|css|html|xml|log|toml|ini|lock)$/i;
const SHELL_PIPE_OP_RE = /[|><&;]/;
const RG_SHORT_EF_ATTACHED_RE = /^-[ef]./;
const RG_TARGET_PATH_LIKE_RE = /^(\/[^\s]+|[a-zA-Z]:[^\s]+|\.[^\s]+|[^\s]+\.[a-zA-Z0-9]+)$/;
const RG_PLAIN_WORD_RE = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/;

function probeSearchWordExists(word: string, baseCwd: string): boolean {
  if (word.includes('\0') || baseCwd.includes('\0')) return false;
  if (process.platform === 'win32' && (hasUnsafeWin32PathSyntax(word) || hasUnsafeWin32PathSyntax(baseCwd))) return false;
  try {
    return fs.statSync(path.resolve(baseCwd, word), { throwIfNoEntry: false }) !== undefined;
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ENAMETOOLONG' && code !== 'EINVAL') {
      console.error(`⚠️ Search word stat error (${sanitizeBannerToken(word)}): ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
    }
    return false;
  }
}

function hasFileOrPathLikeWord(words: readonly string[], getCwd: string | (() => string)): boolean {
  for (const word of words) {
    if (word.includes('/') || word.includes('\\') || FILE_EXT_LIKE_RE.test(word)) return true;
  }
  let baseCwd: string | undefined;
  const statCache = new Map<string, boolean>();
  for (const word of words) {
    const hit = statCache.get(word);
    if (hit !== undefined) { if (hit) return true; continue; }
    if (baseCwd === undefined) {
      const resolved = typeof getCwd === 'function' ? getCwd() : getCwd;
      baseCwd = resolved.length > 0 ? path.resolve(resolved) : process.cwd();
    }
    const exists = probeSearchWordExists(word, baseCwd);
    statCache.set(word, exists);
    if (exists) return true;
  }
  return false;
}

const RG_EVAL_VALUE_FLAGS = new Set(RG_VALUE_FLAGS);
const RG_EXPLICIT_PATTERN_FLAGS = new Set(['-e', '--regexp', '-f', '--file']);

function healUnquotedRgPattern(
  payload: EvalPayload,
  getCwd: string | (() => string),
  getSplit: (code: string) => SplitSegment = splitFirstShellSegment,
): string[] | undefined {
  const { firstSegment, remainder } = getSplit(payload.code);
  const rgHead = firstSegment.trimStart().match(/^(?:rg|ripgrep)\s+(.*)$/i);
  if (rgHead?.[1] === undefined) return undefined;
  const tokens = shellTokens(rgHead[1]);
  if (tokens === null) return undefined;
  const flagTokens: string[] = [];
  const posTokens: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === undefined || tok.length === 0) continue;
    if (tok === '--' || SHELL_PIPE_OP_RE.test(tok)) return tokens;
    const shortPrefix = tok.startsWith('-') && !tok.startsWith('--') ? extractLeadingShortFlags('rg', tok) : '';
    const tailChar = shortPrefix.length > 1 ? shortPrefix[shortPrefix.length - 1] : '';
    if (
      tok === '--files' ||
      RG_EXPLICIT_PATTERN_FLAGS.has(tok) ||
      tailChar === 'e' ||
      tailChar === 'f' ||
      RG_SHORT_EF_ATTACHED_RE.test(tok) ||
      tok.startsWith('--regexp=') ||
      tok.startsWith('--file=')
    ) {
      return tokens;
    }
    if (tok.startsWith('-')) {
      if (posTokens.length > 0) return tokens;
      flagTokens.push(tok);
      const takesSeparateVal = RG_EVAL_VALUE_FLAGS.has(tok)
        || (tok.length === shortPrefix.length && tailChar !== '' && RG_EVAL_VALUE_FLAGS.has(`-${tailChar}`));
      if (takesSeparateVal && i + 1 < tokens.length) {
        const val = tokens[i + 1];
        if (val !== undefined) flagTokens.push(val);
        i += 1;
      }
      continue;
    }
    posTokens.push(tok);
  }
  if (posTokens.length < 3) return tokens;
  const targetPath = posTokens[posTokens.length - 1];
  const wordTokens = posTokens.slice(0, -1);
  if (targetPath === undefined || !RG_TARGET_PATH_LIKE_RE.test(targetPath)) return tokens;
  if (!wordTokens.every((w) => RG_PLAIN_WORD_RE.test(w)) || hasFileOrPathLikeWord(wordTokens, getCwd)) return tokens;
  const flags = flagTokens.length > 0 ? `${flagTokens.join(' ')} ` : '';
  payload.code = `rg ${flags}"${wordTokens.join(' ')}" ${targetPath}${remainder}`;
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Unquoted search pattern in eval 'rg' detected. Recombining into single quoted pattern... (Frictionless Recovery)${ANSI_RESET}`);
  return undefined;
}

function blockNativeEvalTools(trimmedCode: string): void {
  const headMatch = /^([a-zA-Z_][a-zA-Z0-9_]*)(?=$|\s|\()/.exec(trimmedCode);
  const headIdent = headMatch?.[1];
  if (headIdent !== undefined && AGENT_NATIVE_TOOL_SET.has(headIdent)) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: '${headIdent}' is an agent-native tool, NOT executable code or a shell script. Please invoke the '${headIdent}' tool directly.\n   🛠️ AUTONOMOUS HEALING: Execution blocked. Fix parameters or invoke the appropriate native tool (logged for diagnostics). Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})${ANSI_RESET}`);
    exitBlockedInterceptor(1);
  }
  if (headIdent !== undefined && ECOSYSTEM_MCP_TOOL_SET.has(headIdent)) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: '${headIdent}' is an MCP tool, NOT executable code or a shell script. Please call the '${headIdent}' MCP tool via call_mcp_tool.\n   🛠️ AUTONOMOUS HEALING: Execution blocked. Call MCP tool. Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})${ANSI_RESET}`);
    exitBlockedInterceptor(1);
  }
}
