// @ts-nocheck
import path from 'node:path';
import { buildNonCodeSpans } from '../quote-spans.js';
import { absorbsNextDockerShortValue, DOCKER_VALUE_FLAGS } from './docker-tty-repl-guard.js';
import {
  ENV_ASSIGN_RE, NODE_INSPECT_SUBCMD_REGEX, REPL_FAST_REGEX, SHELL_BODY_BLOCK_RULES,
  SHELL_BODY_WRAPPERS, SHELL_BODY_WRAPPER_VALUE_FLAGS, TUI_FAST_REGEX,
  appendSegmentChunk, expandAttachedWrapperTokens, findBlockedTuiAndReplInBody, findBlockedTuiOrReplInBody, findInteractiveDbOrSshInBody, findPwshCommandIndex,
  findUnwrappedBodyCmdIndex, hasPreDashSuCommand, isAsciiWs, isSuOrEnvCommandPrefix, isSudoConsumingShortCluster,
  isSudoInteractiveFlag, matchInteractiveFlagInBody, parseEnvSplitShortFlag, parseSuCommandShortFlag, wrapperBase,
} from './repl-tui-constants.js';
import { findPosixShellCAndBody, isPwshCommandFlag } from './system-command-context.js';
import { isCachedJsOrTsCode, isCachedPythonCode, isCachedShellCommandScript, readCachedScriptFile } from './system-shell-routing.js';
import type { ExecutionContext } from './types.js';
import { getAgentExecReadmeUrl } from './utils.js';

const DOCKER_VALUE_FLAG_SET: ReadonlySet<string> = new Set(DOCKER_VALUE_FLAGS);
const CODE_INTERPRETERS = new Set(['node', 'nodejs', 'bun', 'tsx', 'ts-node', 'js', 'ts', 'javascript', 'typescript', 'python', 'python3', 'py']);
const CODE_FILE_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.py']);
const PWSH_LAST_TOK_RE = /^(?:pwsh|powershell)(?:\.exe)?$/i;
const SHELL_ARG_META_RE = /[\s"'`|&;<>()$]/;
const DQ_ESCAPE_META_RE = /([\\"$`])/g;
const QUOTE_SINGLE_ESC_RE = /'/g;
const SPACES_256 = ' '.repeat(256);
type CodeSpan = { start: number; end: number };
function makeSpaces(n: number): string { return n <= 256 ? SPACES_256.slice(0, n) : ' '.repeat(n); }

function isShellHeadWrapperPrefixTokens(tokens: readonly string[], endsWithWs: boolean, cachedCmdIdx: number): boolean {
  if (tokens.length > 0 && !endsWithWs) return false;
  if (tokens.length === 0) return true;
  if (cachedCmdIdx >= 0 && cachedCmdIdx < tokens.length) return false;
  return findUnwrappedBodyCmdIndex(tokens, '__CMD__') === tokens.length;
}

function isNestedPosixShellCPrefixTokens(tokens: readonly string[], cachedCmdIdx: number): boolean {
  if (tokens.length === 0) return false;
  const cmdIdx = cachedCmdIdx >= 0 ? cachedCmdIdx : findUnwrappedBodyCmdIndex(tokens);
  const rawCmd = tokens[cmdIdx];
  if (rawCmd === undefined) return isSuOrEnvCommandPrefix(tokens, tokens[tokens.length - 1]);
  const cleanCmd = rawCmd.replace(/^['"]|['"]$/g, '');
  const base = path.posix.basename(cleanCmd.replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '');
  if (base === 'docker' || base === 'docker-compose') return extractDockerContainerBody([...tokens.slice(cmdIdx + 1), '__BODY__']) === '__BODY__';
  if (base !== 'bash' && base !== 'sh' && base !== 'zsh' && base !== 'ash' && base !== 'dash') return false;
  const remaining = tokens.slice(cmdIdx + 1);
  const { flagIdx, bodyIdx } = findPosixShellCAndBody([...remaining, '__BODY__']);
  return flagIdx !== -1 && bodyIdx === remaining.length;
}

function unescapeDoubleQuotedInner(raw: string): string {
  return raw.replace(/\\(["\\$`])/g, '$1');
}

function scanLastPlainSegmentDelim(body: string, start: number, end: number): number {
  for (let i = end - 1; i >= start; i--) {
    const ch = body[i];
    if (ch === '\n' || ch === ';' || ch === '&' || ch === '|' || ch === '{' || ch === '`' || ch === '(') return i;
  }
  return -1;
}
const innerHasNewline = (s: string, a: number, b: number): boolean => { const i = s.indexOf('\n', a); return i !== -1 && i < b; };

function inspectShellQuoteSpans(body: string, sanitizedOnly = false, precomputedSpans?: readonly CodeSpan[]): { sanitized: string; dbSanitized: string; nestedBodies: string[]; spans: readonly CodeSpan[] } {
  const spans = precomputedSpans ?? buildNonCodeSpans(body, { includeHashComments: true, includeSlashComments: false, includeRegexLiterals: false });
  if (spans.length === 0) return { sanitized: body, dbSanitized: sanitizedOnly ? '' : body, nestedBodies: [], spans };
  const sanitizedParts: string[] = [];
  let dbParts: string[] | null = null;
  const segTokens: string[] = [];
  let segEndsWithWs = true;
  let segActive = true;
  let segCmdIdx = -1;
  let last = 0;
  const nestedBodies: string[] = [];
  const trackSeg = (chunk: string): void => {
    if (!segActive) return;
    ({ endsWithWs: segEndsWithWs, active: segActive, cmdIdx: segCmdIdx } = appendSegmentChunk(chunk, segTokens, segEndsWithWs, segActive));
  };
  for (const span of spans) {
    const plainChunk = body.slice(last, span.start);
    sanitizedParts.push(plainChunk);
    if (dbParts !== null) dbParts.push(plainChunk);
    const quote = body[span.start];
    if (quote === '#') {
      const blank = makeSpaces(span.end - span.start);
      sanitizedParts.push(blank); if (dbParts !== null) dbParts.push(blank);
      segTokens.length = 0; segEndsWithWs = true; segActive = true; segCmdIdx = -1; last = span.end; continue;
    }
    const delimIdx = scanLastPlainSegmentDelim(body, last, span.start);
    if (delimIdx !== -1) { segTokens.length = 0; segEndsWithWs = true; segActive = true; segCmdIdx = -1; }
    if (delimIdx !== span.start - 1) trackSeg(delimIdx !== -1 ? body.slice(delimIdx + 1, span.start) : plainChunk);
    const hasClosed = span.end - span.start >= 2 && body[span.end - 1] === quote;
    const innerStart = span.start + 1;
    const innerEnd = hasClosed ? span.end - 1 : body.length;
    if ((quote === '"' || quote === "'") && segActive && (!sanitizedOnly || segEndsWithWs) && isNestedPosixShellCPrefixTokens(segTokens, segCmdIdx)) {
      const blank = makeSpaces(span.end - span.start);
      if (!sanitizedOnly) {
        const inner = body.slice(innerStart, innerEnd);
        nestedBodies.push(quote === '"' ? unescapeDoubleQuotedInner(inner) : inner);
        if (dbParts !== null) dbParts.push(blank);
      }
      sanitizedParts.push(blank); segEndsWithWs = true;
    } else if (quote === '`') {
      if (!sanitizedOnly) {
        const inner = body.slice(innerStart, innerEnd);
        if (inner.trim().length > 0) nestedBodies.push(inner);
        const glue = span.start > 0 && body[span.start - 1] !== undefined && !isAsciiWs(body.charCodeAt(span.start - 1)) ? '__arg__' : ' __arg__ ';
        dbParts ??= sanitizedParts.slice();
        dbParts.push(glue); trackSeg(glue);
      }
      sanitizedParts.push(makeSpaces(span.end - span.start));
    } else if ((quote === '"' || quote === "'") && segActive && isShellHeadWrapperPrefixTokens(segTokens, segEndsWithWs, segCmdIdx) && !innerHasNewline(body, innerStart, innerEnd)) {
      const unwrapped = ` ${body.slice(innerStart, innerEnd)} `;
      sanitizedParts.push(unwrapped); if (dbParts !== null) dbParts.push(unwrapped);
      trackSeg(unwrapped);
    } else {
      const blank = makeSpaces(span.end - span.start);
      if (!sanitizedOnly) {
        const isPwshLast = segEndsWithWs && PWSH_LAST_TOK_RE.test(segTokens[segTokens.length - 1] ?? '');
        if ((quote === '"' || quote === "'") && !isPwshLast) {
          const glue = span.start > 0 && body[span.start - 1] !== undefined && !isAsciiWs(body.charCodeAt(span.start - 1)) ? '__arg__' : ' __arg__ ';
          dbParts ??= sanitizedParts.slice();
          dbParts.push(glue); trackSeg(glue);
        } else if (dbParts !== null) {
          dbParts.push(blank);
        }
      }
      sanitizedParts.push(blank);
    }
    last = span.end;
  }
  const rest = body.slice(last);
  sanitizedParts.push(rest); if (dbParts !== null) dbParts.push(rest);
  const sanitized = sanitizedParts.join('');
  return { sanitized, dbSanitized: sanitizedOnly ? '' : (dbParts === null ? sanitized : dbParts.join('')), nestedBodies, spans };
}

export function stripCommentAndQuoteSpansForShellScan(body: string): string { return inspectShellQuoteSpans(body, true).sanitized; }

const SHELL_INTERPRETER_SET: ReadonlySet<string> = new Set(['bash', 'sh', 'zsh', 'ash', 'dash', 'pwsh', 'powershell', 'cmd', 'ps1', 'bat']);
const SHELL_SCRIPT_EXTS: ReadonlySet<string> = new Set(['.sh', '.bash', '.zsh', '.ash', '.dash', '.ps1', '.bat', '.cmd']);

function resolvePayloadInterpAndExt(payload: ExecutionContext['payload']): { baseInterp: string; scriptExt: string } {
  if (payload.type !== 'eval' && payload.type !== 'script') return { baseInterp: '', scriptExt: '' };
  return {
    baseInterp: path.basename((payload.interpreter ?? '').toLowerCase()).replace(/\.(?:exe|cmd|bat)$/i, ''),
    scriptExt: payload.type === 'script' ? path.extname(payload.scriptPath).toLowerCase() : '',
  };
}

function isKnownNonShellPayload(payload: ExecutionContext['payload'], evalInterpreterDefaulted = false, meta?: { baseInterp: string; scriptExt: string }): boolean {
  if (payload.type === 'eval' && evalInterpreterDefaulted) return false;
  if (payload.type === 'eval' || payload.type === 'script') {
    const { baseInterp, scriptExt } = meta ?? resolvePayloadInterpAndExt(payload);
    if (baseInterp.length > 0 && CODE_INTERPRETERS.has(baseInterp)) return true;
    return payload.type === 'script' && CODE_FILE_EXTS.has(scriptExt);
  }
  return false;
}

function isNonShellCodeBody(
  payload: ExecutionContext['payload'],
  rawBody: string,
  evalInterpreterDefaulted = false,
  precomputedSpans?: readonly CodeSpan[],
  meta?: { baseInterp: string; scriptExt: string },
): boolean {
  if (payload.type !== 'eval' && payload.type !== 'script') return false;
  if (!(payload.type === 'eval' && evalInterpreterDefaulted)) {
    const { baseInterp, scriptExt } = meta ?? resolvePayloadInterpAndExt(payload);
    if (SHELL_INTERPRETER_SET.has(baseInterp)) return false;
    if (payload.type === 'script' && SHELL_SCRIPT_EXTS.has(scriptExt)) return false;
  }
  return !isCachedShellCommandScript(payload, rawBody) && (isCachedJsOrTsCode(payload, rawBody, precomputedSpans) || isCachedPythonCode(payload, rawBody));
}

function unwrapBalancedOuterQuotes(text: string): string {
  const q = text[0];
  if (text.length < 2 || (q !== '"' && q !== "'") || text[text.length - 1] !== q) return text;
  let escape = false;
  for (let i = 1; i < text.length; i++) {
    const ch = text[i];
    if (escape) { escape = false; continue; }
    if (q === '"' && ch === '\\') { escape = true; continue; }
    if (ch === q) return i === text.length - 1 ? text.slice(1, -1).trim() : text;
  }
  return text;
}

const WIN_SHELL_BASE_SET: ReadonlySet<string> = new Set(['pwsh', 'powershell', 'cmd']);
const WATCH_AND_SHELL_FAST_RE = /(?:--watch|\b(?:watch|tail|journalctl|logs|nodemon|ts-node-dev|pm2|repl|pause|deno|pwsh|powershell|bash|sh|cmd|wsl|get-credential|show-command|out-gridview|read-host|promptforchoice)\b)/i;

function extractDockerContainerBody(cmdArgs: readonly string[]): string | null {
  const runExecIdx = cmdArgs.findIndex(a => a === 'run' || a === 'exec');
  if (runExecIdx === -1) return null;
  let skipNextValue = false;
  let capturedEntrypoint: string | null = null;
  let expectingEntrypointVal = false;
  let containerName: string | null = null;
  let containerCmd: string | null = null;
  const containerCmdArgs: string[] = [];

  for (let i = runExecIdx + 1; i < cmdArgs.length; i++) {
    const arg = cmdArgs[i];
    if (arg === undefined) continue;
    if (expectingEntrypointVal) { expectingEntrypointVal = false; if (arg.trim().length > 0) capturedEntrypoint = arg; continue; }
    if (skipNextValue) { skipNextValue = false; continue; }
    if (arg === '-T' || arg === '--no-TTY') continue;
    if (containerName === null && arg.startsWith('-')) {
      if (arg === '--entrypoint') expectingEntrypointVal = true;
      else if (arg.startsWith('--entrypoint=')) { const v = arg.slice('--entrypoint='.length); if (v.trim().length > 0) capturedEntrypoint = v; }
      else if (!arg.includes('=') && (DOCKER_VALUE_FLAG_SET.has(arg) || absorbsNextDockerShortValue(arg))) skipNextValue = true;
      continue;
    }
    if (containerName === null) {
      containerName = arg;
      if (capturedEntrypoint !== null) containerCmd = capturedEntrypoint;
      continue;
    }
    if (containerCmd === null) { containerCmd = arg; continue; }
    containerCmdArgs.push(arg);
  }

  if (containerCmd === null) return null;
  const baseCmd = path.posix.basename(containerCmd.replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '');
  if (POSIX_SHELL_BASE_SET.has(baseCmd)) {
    const { bodyIdx } = findPosixShellCAndBody(containerCmdArgs);
    return bodyIdx !== -1 ? (containerCmdArgs[bodyIdx] ?? null) : null;
  }
  if (WIN_SHELL_BASE_SET.has(baseCmd)) {
    const cIdx = containerCmdArgs.findIndex(a => (baseCmd === 'cmd' ? /^\/c(?:$|[=:])/i.test(a) : isPwshCommandFlag((a.toLowerCase().split(':')[0] ?? a.toLowerCase()))));
    if (cIdx !== -1) {
      const first = containerCmdArgs[cIdx] ?? '';
      const tail = baseCmd !== 'cmd' && first.includes(':') ? [first.slice(first.indexOf(':') + 1), ...containerCmdArgs.slice(cIdx + 1)] : containerCmdArgs.slice(cIdx + 1);
      if (tail.length > 0) return unwrapBalancedOuterQuotes(tail.join(' ').trim());
    }
  }
  return [containerCmd, ...containerCmdArgs].join(' ');
}

const PM_WRAPPER_VALUE_FLAGS = new Set(['-C', '--dir', '--cwd', '--prefix', '--filter', '-F', '-p', '--package', '-c', '--call', '--userconfig', '-w', '--workspace']);

const POSIX_SHELL_EXT_RE = /\.(?:exe|cmd|bat)$/;
const CMD_SLASH_C_RE = /^\/c(?:$|[=:])/i;
const UNWRAP_SEG_RE = /(^|[;\n&|{}()`])([^;\n&|{}()`]+)/g;
const LEADING_WS_RE = /^[ \t]*/;

function quoteArgvToken(token: string): string {
  if (token.length === 0) return "''";
  return SHELL_ARG_META_RE.test(token) ? `'${token.replace(QUOTE_SINGLE_ESC_RE, "'\\''")}'` : token;
}

const WSL_WRAPPER_VALUE_FLAGS: ReadonlySet<string> = new Set(['-d', '--distribution', '-u', '--user', '--cd', '--shell-type']);
const POSIX_SHELL_BASE_SET: ReadonlySet<string> = new Set(['bash', 'sh', 'zsh', 'ash', 'dash']);
const PM_WRAPPER_BASE_SET: ReadonlySet<string> = new Set(['npx', 'pnpx', 'bunx', 'yarn', 'pnpm', 'npm', 'bun']);
const PM_DELEGATE_SUBS: ReadonlySet<string> = new Set(['exec', 'x', 'dlx', 'run']);
const DOCKER_CONTAINER_CMDS: ReadonlySet<string> = new Set(['docker', 'docker-compose']);

function joinArgvPreservingQuotes(rawTokens: readonly string[]): string {
  const tokens = expandAttachedWrapperTokens(rawTokens);
  const out: string[] = [];
  const shellStartIdx = findUnwrappedBodyCmdIndex(tokens);
  let posixBodyIdx = shellStartIdx > 0 && isSuOrEnvCommandPrefix(tokens.slice(0, shellStartIdx), tokens[shellStartIdx - 1]) ? shellStartIdx : -1;
  let winBodyStartIdx = -1;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i] ?? '';
    if (i === posixBodyIdx) {
      out.push(tok.includes("'") ? `"${tok.replace(DQ_ESCAPE_META_RE, '\\$1')}"` : `'${tok}'`);
      posixBodyIdx = -1;
      continue;
    }
    if (winBodyStartIdx !== -1 && i >= winBodyStartIdx) { out.push(tok); continue; }
    if (i === shellStartIdx && posixBodyIdx === -1 && winBodyStartIdx === -1) {
      const base = path.basename(tok).toLowerCase().replace(POSIX_SHELL_EXT_RE, '');
      if (POSIX_SHELL_BASE_SET.has(base)) {
        const { bodyIdx } = findPosixShellCAndBody(tokens.slice(i + 1));
        if (bodyIdx !== -1) posixBodyIdx = i + 1 + bodyIdx;
      } else if (base === 'pwsh' || base === 'powershell') {
        const { cmdIdx } = findPwshCommandIndex(tokens.slice(i + 1));
        if (cmdIdx !== -1) winBodyStartIdx = (tokens[i + 1 + cmdIdx] ?? '').includes(':') ? i + 1 + cmdIdx : i + 2 + cmdIdx;
      } else if (base === 'cmd') {
        const cOff = tokens.slice(i + 1).findIndex(a => CMD_SLASH_C_RE.test(a));
        if (cOff !== -1 && tokens.slice(i + 1, i + 1 + cOff).every(a => a.startsWith('/'))) {
          winBodyStartIdx = (tokens[i + 1 + cOff] ?? '').length > 2 ? i + 1 + cOff : i + 1 + cOff + 1;
        }
      }
    }
    out.push(quoteArgvToken(tok));
  }
  return out.join(' ');
}

function extractWrapperScriptBody(baseNoExt: string, args: readonly string[]): string | null {
  if (baseNoExt === 'vitest' || baseNoExt === 'jest') return `${baseNoExt} ${joinArgvPreservingQuotes(args)}`.trim();
  if (baseNoExt === 'wsl') {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === undefined) continue;
      const low = a.toLowerCase();
      if (low === '--' || low === '-e' || low === '--exec') return i + 1 < args.length ? joinArgvPreservingQuotes(args.slice(i + 1)) : null;
      if (WSL_WRAPPER_VALUE_FLAGS.has(low)) { i++; continue; }
      if (!a.startsWith('-')) return joinArgvPreservingQuotes(args.slice(i));
    }
    return null;
  }
  if (PM_WRAPPER_BASE_SET.has(baseNoExt)) {
    let sawDelegateSub = !(baseNoExt === 'pnpm' || baseNoExt === 'npm' || baseNoExt === 'bun');
    let skippedYarnSub = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === undefined) continue;
      if (a === '--') return i + 1 < args.length ? joinArgvPreservingQuotes(args.slice(i + 1)) : null;
      if (PM_WRAPPER_VALUE_FLAGS.has(a)) { i++; continue; }
      if (a.startsWith('-')) continue;
      const low = a.toLowerCase();
      if (!sawDelegateSub) {
        if (low === 'test') return `${baseNoExt} ${joinArgvPreservingQuotes(args.slice(i))}`;
        if (PM_DELEGATE_SUBS.has(low)) { sawDelegateSub = true; continue; }
        return null;
      }
      if (baseNoExt === 'yarn' && !skippedYarnSub && PM_DELEGATE_SUBS.has(low)) { skippedYarnSub = true; continue; }
      return low === 'test' ? `${baseNoExt} ${joinArgvPreservingQuotes(args.slice(i))}` : joinArgvPreservingQuotes(args.slice(i));
    }
    return null;
  }
  if (!Object.hasOwn(SHELL_BODY_WRAPPER_VALUE_FLAGS, baseNoExt)) return null;
  const valueFlags = SHELL_BODY_WRAPPER_VALUE_FLAGS[baseNoExt];
  let skippedWrapperPositional = false;
  let sawSuHelp = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === '--') return baseNoExt === 'su' ? (sawSuHelp ? null : 'bash') : ((baseNoExt === 'timeout' && !skippedWrapperPositional ? i + 2 : i + 1) < args.length ? joinArgvPreservingQuotes(args.slice(i + (baseNoExt === 'timeout' && !skippedWrapperPositional ? 2 : 1))) : null);
    if (baseNoExt === 'su') {
      if (a === '--help' || a === '--version' || a === '-h' || a === '-V') sawSuHelp = true;
      if (a === '--command' && i + 1 < args.length) return args[i + 1] ?? null;
      if (a.startsWith('--command=')) return a.slice('--command='.length);
      const suFlag = parseSuCommandShortFlag(a);
      if (suFlag !== null) return suFlag.attached.length > 0 ? suFlag.attached : (i + 1 < args.length ? args[i + 1] ?? null : null);
    }
    if (baseNoExt === 'env') {
      const envFlag = parseEnvSplitShortFlag(a);
      const takesNext = a === '--split-string' || (envFlag !== null && envFlag.attached.length === 0);
      const splitVal = takesNext ? (args[i + 1] ?? null) : (a.startsWith('--split-string=') ? a.slice(15) : (envFlag !== null ? envFlag.attached : null));
      if (splitVal !== null) return [splitVal, ...(i + (takesNext ? 2 : 1) < args.length ? [joinArgvPreservingQuotes(args.slice(i + (takesNext ? 2 : 1)))] : [])].join(' ');
    }
    if (baseNoExt === 'sudo' && isSudoInteractiveFlag(a)) return 'bash';
    if ((valueFlags !== undefined && valueFlags.has(a)) || (baseNoExt === 'sudo' && isSudoConsumingShortCluster(a))) { i++; continue; }
    if (a.startsWith('-') || a.includes('=')) continue;
    if (!skippedWrapperPositional && (baseNoExt === 'timeout' || (baseNoExt === 'su' && hasPreDashSuCommand(args, false, i + 1)))) { skippedWrapperPositional = true; continue; }
    return baseNoExt === 'su' ? (sawSuHelp ? null : 'bash') : joinArgvPreservingQuotes(args.slice(i));
  }
  return baseNoExt === 'su' && !sawSuHelp ? 'bash' : null;
}

export function extractRawScriptBody(ctx: ExecutionContext): string | null {
  const { payload, cmdBasename, args } = ctx;
  if (payload.type === 'eval') return payload.code;
  if (payload.type === 'script') return readCachedScriptFile(payload, ctx.cwd);
  const baseNoExt = cmdBasename.toLowerCase().replace(POSIX_SHELL_EXT_RE, '');
  if (baseNoExt === 'pwsh' || baseNoExt === 'powershell') {
    const { cmdIdx: idx } = findPwshCommandIndex(args);
    if (idx === -1) return null;
    const tok = args[idx] ?? '';
    const colonBody = tok.includes(':') ? tok.slice(tok.indexOf(':') + 1) : '';
    const parts = colonBody.length > 0 ? [colonBody, ...args.slice(idx + 1)] : args.slice(idx + 1);
    return parts.length > 0 ? unwrapBalancedOuterQuotes(parts.join(' ').trim()) : null;
  }
  if (POSIX_SHELL_BASE_SET.has(baseNoExt)) {
    const { bodyIdx } = findPosixShellCAndBody(args);
    return bodyIdx !== -1 ? (args[bodyIdx] ?? null) : null;
  }
  if (baseNoExt === 'cmd') {
    const idx = args.findIndex(a => CMD_SLASH_C_RE.test(a));
    if (idx === -1) return null;
    const tok = args[idx] ?? '';
    const parts = tok.length > 2 ? [tok.slice(3), ...args.slice(idx + 1)] : args.slice(idx + 1);
    return parts.filter(p => p.length > 0).length > 0 ? parts.join(' ').trim() : null;
  }
  return DOCKER_CONTAINER_CMDS.has(baseNoExt) ? extractDockerContainerBody(args) : extractWrapperScriptBody(baseNoExt, args);
}

const INTERACTIVE_FLAG_FAST_RE = /(?:(?:^|[\s;|&(])-[a-zA-Z]*i|--interactive|--inspect|\bpdb\b)/i;
const NODE_INSPECT_FAST_RE = /\binspect\b/i;

function findBlockedReplName(body: string, skipBareRepl = false, skipBareScan = false): string | null {
  const interactive = (INTERACTIVE_FLAG_FAST_RE.test(body) ? matchInteractiveFlagInBody(body) : null)
    ?? (NODE_INSPECT_FAST_RE.test(body) ? NODE_INSPECT_SUBCMD_REGEX.exec(body) : null);
  if (interactive !== null) return (interactive[3] ?? interactive[4] ?? 'repl-app').toLowerCase();
  return (skipBareRepl || skipBareScan) ? null : findBlockedTuiOrReplInBody(body, 'repl');
}

function blockScriptPattern(hint: string, detail?: string): never {
  console.error(`\n   💡 AGENT HINT: ${hint}\n\x1b[38;5;208m   🛠️ AUTONOMOUS HEALING: Execution blocked. Fix parameters or invoke the appropriate native tool (logged for CMS-03). Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})\x1b[0m`);
  if (detail !== undefined) console.error(`   ${detail}`);
  console.error(`   Please use standard terminal commands instead.`);
  process.exit(1);
}

const UNWRAP_PREFIX_FAST_RE = /(?:(?:^|[;\n&|{}()`\s])[A-Za-z_][A-Za-z0-9_]*=[^\s;\n&|{}()`]*[ \t]+[^\s;\n&|{}()`]|\b(?:sudo|env|su|doas|time|timeout|stdbuf|nohup|exec|wsl)\b)/i;
const FIRST_WS_RE = /\s/;

function unwrapSegmentPrefixes(text: string): string {
  if (!UNWRAP_PREFIX_FAST_RE.test(text)) return text;
  return text.replace(UNWRAP_SEG_RE, (full, sep: string, seg: string) => {
    const trimmed = seg.trim(), sp = trimmed.search(FIRST_WS_RE);
    if (trimmed.length === 0 || sp === -1) return full;
    const firstTok = trimmed.slice(0, sp);
    if (!(firstTok.includes('=') && ENV_ASSIGN_RE.test(firstTok)) && !SHELL_BODY_WRAPPERS.has(wrapperBase(firstTok))) return full;
    const lead = LEADING_WS_RE.exec(seg)?.[0] ?? '';
    const tokens = expandAttachedWrapperTokens(trimmed.split(/\s+/).filter(Boolean));
    const cmdIdx = findUnwrappedBodyCmdIndex(tokens);
    return cmdIdx === 0 || cmdIdx >= tokens.length ? full : `${sep}${lead}${tokens.slice(cmdIdx).join(' ')}`;
  });
}

function scanShellBody(ctx: ExecutionContext, rawBody: string, label: string, depth = 0): void {
  const { sanitized, dbSanitized, nestedBodies } = inspectShellQuoteSpans(rawBody);
  const body = unwrapSegmentPrefixes(sanitized);
  let unwrappedDbCache: string | undefined;
  const getUnwrappedDb = (): string => (unwrappedDbCache ??= dbSanitized === sanitized ? body : unwrapSegmentPrefixes(dbSanitized));
  const blockInteractive = (app: string): never => blockScriptPattern(`You passed '${app}' inside ${label}.`, `Because 'agent-exec.ts' is non-interactive, running TUI/REPL applications will hang indefinitely.`);
  const checkTui = TUI_FAST_REGEX.test(body);
  const hasSingleCmdStdin = depth === 0 && ctx.payload.type === 'command' && typeof ctx.payload.stdin === 'string' && ctx.payload.stdin.length > 0 && !/[;\n&|]/.test(body);
  const checkRepl = REPL_FAST_REGEX.test(dbSanitized);
  const canFuseBare = checkTui && checkRepl && !hasSingleCmdStdin && dbSanitized === sanitized;
  let fusedReplCmd: string | null = null;
  if (canFuseBare) {
    const fused = findBlockedTuiAndReplInBody(body, true, true);
    if (fused.tuiCmd !== null) blockInteractive(fused.tuiCmd);
    fusedReplCmd = fused.replCmd;
  } else if (checkTui) { const tuiCmd = findBlockedTuiOrReplInBody(body, 'tui'); if (tuiCmd !== null) blockInteractive(tuiCmd); }
  const replCmd = checkRepl ? (findBlockedReplName(getUnwrappedDb(), hasSingleCmdStdin, canFuseBare) ?? fusedReplCmd) : null; if (replCmd !== null) blockInteractive(replCmd);
  const dbOrSshCmd = findInteractiveDbOrSshInBody(dbSanitized); if (dbOrSshCmd !== null) blockInteractive(dbOrSshCmd);
  const isWslTarget = ctx.payload.target === 'wsl2';
  if (WATCH_AND_SHELL_FAST_RE.test(body)) {
    for (const rule of SHELL_BODY_BLOCK_RULES) {
      if (rule.nonWslOnly === true && isWslTarget) continue;
      const text = rule.useUnwrappedDb === true ? getUnwrappedDb() : body;
      if ((rule.fastRe === undefined || rule.fastRe.test(text)) && rule.re.test(text)) blockScriptPattern(rule.hint.replace('{label}', label), rule.detail);
    }
  }
  if (depth < 3) for (const nested of nestedBodies) scanShellBody(ctx, nested, label, depth + 1);
}
export function scanExtractedScriptBody(ctx: ExecutionContext): void {
  const isEvalOrScript = ctx.payload.type === 'eval' || ctx.payload.type === 'script';
  const meta = isEvalOrScript ? resolvePayloadInterpAndExt(ctx.payload) : undefined;
  if (meta !== undefined && isKnownNonShellPayload(ctx.payload, ctx.evalInterpreterDefaulted, meta)) return;
  const rawBody = extractRawScriptBody(ctx);
  if (rawBody !== null && (meta === undefined || !isNonShellCodeBody(ctx.payload, rawBody, ctx.evalInterpreterDefaulted, undefined, meta))) scanShellBody(ctx, rawBody, ctx.payload.type === 'eval' ? 'an eval payload' : 'an inline script');
}
