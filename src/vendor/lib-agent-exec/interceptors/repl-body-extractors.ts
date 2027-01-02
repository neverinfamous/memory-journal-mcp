// @ts-nocheck
import path from 'node:path';
import { PM_WRAPPER_BASES, POSIX_SHELL_BASE_SET, WSL_SESSION_VALUE_FLAG_SET, normalizePwshFlagToken, readEnvSplitFlagValue } from '../argv/tool-specs.js';
import { parseCmdExeSwitchArg } from '../path-convert.js';
import { tokenizeEnvSplitString } from '../wsl-env-sanitizer.js';
import { DOCKER_GLOBAL_VALUE_FLAGS as BASE_DOCKER_GLOBAL_FLAGS, consumesNextDockerGlobalFlag } from './container-global-flags.js';
import { DOCKER_VALUE_FLAGS, absorbsNextDockerShortValue } from './docker-tty-repl-guard.js';
import { extractKubectlContainerTarget } from './kubectl-interceptor.js';
import { isPosixShellStdinReaderArgs } from './repl-ansi-c-decoder.js';
import {
  SHELL_BODY_WRAPPER_VALUE_FLAGS, collectSshPositionals, countUnclosedParamFallbacks, expandAttachedWrapperTokens, findPwshCommandIndex,
  findUnwrappedBodyCmdIndex, hasPreDashSuCommand, isDoasInteractiveFlag, isSuOrEnvCommandPrefix, isSudoInteractiveFlag,
  isWrapperConsumingShortCluster, parseSuCommandShortFlag, tokenizeShellSegment, unwrapBodyTokWithDepth, wrapperBase,
} from './repl-tui-constants.js';
import { extractPmWrapperBody, isDirectPmCallPrefixWithFinder } from './repl-pm-extractors.js';
import { ENV_ASSIGN_RE, SHELL_BODY_REDIR_RE, classifyTasksetFlag, isWinRelativeExePath, normalizeShellCmdToken, quoteArgvToken, resolveWrapperDoubleDashIndex } from './repl-shell-quote-utils.js';
import { stripPwshNonDelimBacktickEscapes } from './repl-runtime-parsers.js';
import { findPosixShellCAndBody, isPwshCommandFlag } from './system-command-context.js';
import { shouldDeactivateNonSubshellTail } from './repl-tail-deactivation.js';
import { readCachedScriptFile } from './system-shell-routing.js';
import type { ExecutionContext } from './types.js';

export const POSIX_SHELL_EXT_RE = /\.(?:exe|cmd|bat)$/;
export const DOCKER_CONTAINER_CMDS: ReadonlySet<string> = new Set(['docker', 'docker-compose', 'podman', 'podman-compose', 'kubectl']);
export const PM_WRAPPER_BASE_SET: ReadonlySet<string> = PM_WRAPPER_BASES;

const DOCKER_VALUE_FLAG_SET: ReadonlySet<string> = new Set(DOCKER_VALUE_FLAGS);
const DOCKER_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([...BASE_DOCKER_GLOBAL_FLAGS, '-f', '--file', '-p', '--project-name', '--project-directory', '--env-file', '--profile', '--progress', '--ansi', '--parallel', '--wait-timeout']);
const WSL_WRAPPER_VALUE_FLAGS: ReadonlySet<string> = WSL_SESSION_VALUE_FLAG_SET;
const WIN_SHELL_BASE_SET: ReadonlySet<string> = new Set(['pwsh', 'powershell', 'cmd']);
const DQ_ESCAPE_META_RE = /([\\"$`])/g;
const WIN_WRAPPER_EXT_RE = /\.(?:exe|cmd|bat)$/i;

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

function findDockerRunExecIndex(cmdArgs: readonly string[]): number {
  for (let i = 0; i < cmdArgs.length; i++) {
    const a = cmdArgs[i];
    if (a === undefined || a === '--') break;
    if (a === 'run' || a === 'exec') return i;
    if (!a.startsWith('-')) {
      if (a === 'compose' || a === 'container') continue;
      break;
    }
    if (consumesNextDockerGlobalFlag(a, BASE_DOCKER_GLOBAL_FLAGS) || (!a.includes('=') && DOCKER_GLOBAL_VALUE_FLAGS.has(a))) i++;
  }
  return -1;
}

function extractContainerShellTail(containerCmd: string | null, containerCmdArgs: string[]): { body: string; isPwsh: boolean } | null {
  if (containerCmd === null) return null;
  const baseCmd = path.posix.basename(containerCmd.replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '');
  if (POSIX_SHELL_BASE_SET.has(baseCmd)) {
    const { bodyIdx, attachedBody } = findPosixShellCAndBody(containerCmdArgs);
    const body = attachedBody ?? (bodyIdx !== -1 ? containerCmdArgs[bodyIdx] : undefined);
    return body !== undefined ? { body, isPwsh: false } : null;
  }
  if (WIN_SHELL_BASE_SET.has(baseCmd)) {
    if (baseCmd === 'cmd') {
      for (let idx = 0; idx < containerCmdArgs.length; idx++) {
        const arg = containerCmdArgs[idx] ?? '';
        if (!arg.startsWith('/')) break;
        const parsed = parseCmdExeSwitchArg(arg);
        if (parsed?.kind === 'k') break;
        if (parsed === null || parsed.kind !== 'c') continue;
        const tail = parsed.rest.length > 0 ? [parsed.rest, ...containerCmdArgs.slice(idx + 1)] : containerCmdArgs.slice(idx + 1);
        if (tail.length > 0) return { body: unwrapBalancedOuterQuotes(tail.join(' ').trim()), isPwsh: false };
        break;
      }
    } else {
      const { cmdIdx } = findPwshCommandIndex(containerCmdArgs);
      if (cmdIdx !== -1) {
        const first = containerCmdArgs[cmdIdx] ?? '';
        const tail = first.includes(':') ? [first.slice(first.indexOf(':') + 1), ...containerCmdArgs.slice(cmdIdx + 1)] : containerCmdArgs.slice(cmdIdx + 1);
        const body = unwrapBalancedOuterQuotes(tail.join(' ').trim());
        if (body.length > 0) return { body, isPwsh: true };
      }
    }
  }
  return { body: joinArgvPreservingQuotes([containerCmd, ...containerCmdArgs]), isPwsh: false };
}

export function extractDockerContainerBody(cmdArgs: readonly string[], isKubectl = false): { body: string; isPwsh: boolean } | null {
  if (isKubectl) { const tgt = extractKubectlContainerTarget(cmdArgs); return tgt === null ? null : extractContainerShellTail(tgt.containerCmd, tgt.containerCmdArgs); }
  const runExecIdx = findDockerRunExecIndex(cmdArgs);
  if (runExecIdx === -1) return null;
  let skipNextValue = false, capturedEntrypoint: string | null = null, expectingEntrypointVal = false, pastDoubleDash = false, containerName: string | null = null, containerCmd: string | null = null;
  const containerCmdArgs: string[] = [];
  for (let i = runExecIdx + 1; i < cmdArgs.length; i++) {
    const arg = cmdArgs[i];
    if (arg === undefined) continue;
    if (expectingEntrypointVal) { expectingEntrypointVal = false; if (arg.trim().length > 0) capturedEntrypoint = arg; continue; }
    if (skipNextValue) { skipNextValue = false; continue; }
    if (!pastDoubleDash && containerCmd === null && arg === '--') { pastDoubleDash = true; continue; }
    if (!pastDoubleDash && containerName === null && (arg === '-T' || arg === '--no-TTY')) continue;
    if (!pastDoubleDash && containerName === null && arg.startsWith('-')) {
      if (arg === '--entrypoint') { expectingEntrypointVal = true; continue; }
      if (arg.startsWith('--entrypoint=')) {
        const val = arg.slice('--entrypoint='.length);
        if (val.trim().length > 0) capturedEntrypoint = val;
        continue;
      }
      if (!arg.includes('=') && (DOCKER_VALUE_FLAG_SET.has(arg) || absorbsNextDockerShortValue(arg))) skipNextValue = true;
      continue;
    }
    if (containerName === null) { containerName = arg; if (capturedEntrypoint !== null) containerCmd = capturedEntrypoint; continue; }
    if (containerCmd === null) { containerCmd = arg; continue; }
    containerCmdArgs.push(arg);
  }
  return extractContainerShellTail(containerCmd, containerCmdArgs);
}

function resolveShellBodyStartIndices(tokens: readonly string[], shellStartIdx: number): { posixBodyIdx: number; winBodyStartIdx: number } {
  const suOrEnvBody = shellStartIdx > 0 && isSuOrEnvCommandPrefix(tokens.slice(0, shellStartIdx), tokens[shellStartIdx - 1]);
  if (suOrEnvBody) return { posixBodyIdx: shellStartIdx, winBodyStartIdx: -1 };
  const head = tokens[shellStartIdx];
  if (head === undefined) return { posixBodyIdx: -1, winBodyStartIdx: -1 };
  const base = path.posix.basename(head.replace(/\\/g, '/')).toLowerCase().replace(POSIX_SHELL_EXT_RE, '');
  const tail = tokens.slice(shellStartIdx + 1);
  if (POSIX_SHELL_BASE_SET.has(base)) {
    const { bodyIdx } = findPosixShellCAndBody(tail, true);
    return { posixBodyIdx: bodyIdx !== -1 ? shellStartIdx + 1 + bodyIdx : -1, winBodyStartIdx: -1 };
  }
  if (base === 'pwsh' || base === 'powershell') {
    const { cmdIdx } = findPwshCommandIndex(tail);
    if (cmdIdx === -1) return { posixBodyIdx: -1, winBodyStartIdx: -1 };
    const winBodyStartIdx = (tail[cmdIdx] ?? '').includes(':') ? shellStartIdx + 1 + cmdIdx : shellStartIdx + 2 + cmdIdx;
    return { posixBodyIdx: -1, winBodyStartIdx };
  }
  if (base === 'cmd') {
    for (let k = 0; k < tail.length; k++) {
      const a = tail[k] ?? '';
      if (!a.startsWith('/')) break;
      const parsedCmd = parseCmdExeSwitchArg(a);
      if (parsedCmd?.kind === 'k') break;
      if (parsedCmd?.kind !== 'c') continue;
      const winBodyStartIdx = parsedCmd.rest.length > 0 ? shellStartIdx + 1 + k : shellStartIdx + 2 + k;
      return { posixBodyIdx: -1, winBodyStartIdx };
    }
    return { posixBodyIdx: -1, winBodyStartIdx: -1 };
  }
  return { posixBodyIdx: -1, winBodyStartIdx: -1 };
}

function joinArgvPreservingQuotes(rawTokens: readonly string[]): string {
  const tokens = expandAttachedWrapperTokens(rawTokens);
  const out: string[] = [];
  const shellStartIdx = findUnwrappedBodyCmdIndex(tokens);
  const resolved = resolveShellBodyStartIndices(tokens, shellStartIdx);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i] ?? '';
    if (i === resolved.posixBodyIdx) {
      out.push(tok.includes("'") ? `"${tok.replace(DQ_ESCAPE_META_RE, '\\$1')}"` : `'${tok}'`);
      continue;
    }
    if (resolved.winBodyStartIdx !== -1 && i >= resolved.winBodyStartIdx) {
      out.push(tok);
      continue;
    }
    out.push(quoteArgvToken(tok));
  }
  return out.join(' ');
}

function extractWslWrapperBody(args: readonly string[]): string | null {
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

export function isDirectPmCallPrefix(base: string, segTokens: readonly string[], segCmdIdx: number): boolean {
  return isDirectPmCallPrefixWithFinder(base, segTokens, segCmdIdx, findUnwrappedBodyCmdIndex, joinArgvPreservingQuotes);
}

function extractSuCommandArg(args: readonly string[], idx: number): { matched: true; body: string | null } | { matched: false; isHelp: boolean } {
  const a = args[idx] ?? '';
  if (a === '--help' || a === '--version' || a === '-h' || a === '-V') return { matched: false, isHelp: true };
  if (a === '--command') return idx + 1 < args.length ? { matched: true, body: args[idx + 1] ?? null } : { matched: false, isHelp: false };
  if (a.startsWith('--command=')) return { matched: true, body: a.slice('--command='.length) };
  const suFlag = parseSuCommandShortFlag(a);
  if (suFlag === null) return { matched: false, isHelp: false };
  const body = suFlag.attached.length > 0 ? suFlag.attached : (idx + 1 < args.length ? (args[idx + 1] ?? null) : null);
  return { matched: true, body };
}

function extractEnvSplitBody(args: readonly string[], idx: number): string | null {
  const split = readEnvSplitFlagValue(args[idx] ?? '', args[idx + 1]);
  if (split === null) return null;
  const tailStart = idx + (split.consumesNext ? 2 : 1);
  const decodedSplit = split.value.includes('\\') ? joinArgvPreservingQuotes(tokenizeEnvSplitString(split.value)) : split.value;
  if (tailStart >= args.length) return `env ${decodedSplit}`;
  return `env ${decodedSplit} ${joinArgvPreservingQuotes(args.slice(tailStart))}`;
}

// [INVARIANT]: Returns literal 'bash' sentinel for bare su (unless help/version) and interactive-flag sudo/doas so downstream guards flag them; bare sudo/doas returns null.
function extractUnixWrapperBody(baseNoExt: string, args: readonly string[]): string | null {
  if (!Object.hasOwn(SHELL_BODY_WRAPPER_VALUE_FLAGS, baseNoExt)) return null;
  const valueFlags = SHELL_BODY_WRAPPER_VALUE_FLAGS[baseNoExt];
  let skippedWrapperPositional = false;
  let sawSuHelp = false;
  let sawPidFlag = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === '--') {
      if (baseNoExt === 'su') return sawSuHelp ? null : 'bash';
      const nextIdx = resolveWrapperDoubleDashIndex(baseNoExt, args, i, skippedWrapperPositional, sawPidFlag);
      return nextIdx < args.length ? joinArgvPreservingQuotes(args.slice(nextIdx)) : null;
    }
    if (baseNoExt === 'su') {
      const suCmd = extractSuCommandArg(args, i);
      if (suCmd.matched) return suCmd.body;
      if (suCmd.isHelp) sawSuHelp = true;
    }
    if (baseNoExt === 'env') {
      const splitBody = extractEnvSplitBody(args, i);
      if (splitBody !== null) return splitBody;
    }
    if ((baseNoExt === 'sudo' && isSudoInteractiveFlag(a)) || (baseNoExt === 'doas' && isDoasInteractiveFlag(a))) return 'bash';
    const tsFlag = baseNoExt === 'taskset' ? classifyTasksetFlag(a) : 'none';
    if (tsFlag === 'pid' || (baseNoExt === 'chrt' && (a === '-p' || a === '--pid'))) sawPidFlag = true;
    else if (tsFlag === 'cpu-attached') { skippedWrapperPositional = true; continue; }
    if ((valueFlags !== undefined && valueFlags.has(a)) || isWrapperConsumingShortCluster(baseNoExt, a)) { i++; continue; }
    if (a.startsWith('-') || ((baseNoExt === 'sudo' || baseNoExt === 'env') && ENV_ASSIGN_RE.test(a))) continue;
    if (!skippedWrapperPositional && (baseNoExt === 'timeout' || (baseNoExt === 'su' && hasPreDashSuCommand(args, false, i + 1)) || ((baseNoExt === 'taskset' || baseNoExt === 'chrt') && !sawPidFlag))) { skippedWrapperPositional = true; continue; }
    return baseNoExt === 'su' ? (sawSuHelp ? null : 'bash') : joinArgvPreservingQuotes(args.slice(i));
  }
  return baseNoExt === 'su' && !sawSuHelp ? 'bash' : null;
}

export function extractWrapperScriptBody(baseNoExt: string, args: readonly string[]): string | null {
  if (baseNoExt === 'vitest' || baseNoExt === 'jest') return `${baseNoExt} ${joinArgvPreservingQuotes(args)}`.trim();
  if (baseNoExt === 'wsl') return extractWslWrapperBody(args);
  if (PM_WRAPPER_BASE_SET.has(baseNoExt)) return extractPmWrapperBody(baseNoExt, args, joinArgvPreservingQuotes);
  return extractUnixWrapperBody(baseNoExt, args);
}

export function extractRawScriptBodyWithMeta(ctx: ExecutionContext): { body: string | null; isDockerPwsh: boolean } {
  const { payload, cmdBasename, args } = ctx;
  if (payload.type === 'eval') return { body: payload.code, isDockerPwsh: false };
  if (payload.type === 'script' && !payload.templateOverride) return { body: readCachedScriptFile(payload, ctx.cwd), isDockerPwsh: false };
  const baseNoExt = cmdBasename.toLowerCase().replace(POSIX_SHELL_EXT_RE, '');
  if (DOCKER_CONTAINER_CMDS.has(baseNoExt)) {
    const inner = extractDockerContainerBody(args, baseNoExt === 'kubectl');
    return { body: inner?.body ?? null, isDockerPwsh: inner?.isPwsh === true };
  }
  return { body: extractDirectCommandBody(cmdBasename, args), isDockerPwsh: false };
}

export function extractRawScriptBody(ctx: ExecutionContext): string | null {
  return extractRawScriptBodyWithMeta(ctx).body;
}

export function extractDirectCommandBody(cmdBasename: string, args: readonly string[]): string | null {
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
    const { bodyIdx, attachedBody } = findPosixShellCAndBody(args);
    return attachedBody ?? (bodyIdx !== -1 ? (args[bodyIdx] ?? null) : null);
  }
  if (baseNoExt === 'cmd') {
    for (let idx = 0; idx < args.length; idx++) {
      const arg = args[idx] ?? '';
      if (!arg.startsWith('/')) break;
      const parsed = parseCmdExeSwitchArg(arg);
      if (parsed?.kind === 'k') break;
      if (parsed === null || parsed.kind !== 'c') continue;
      const parts = parsed.rest.length > 0 ? [parsed.rest, ...args.slice(idx + 1)] : args.slice(idx + 1);
      const body = unwrapBalancedOuterQuotes(parts.join(' ').trim());
      return body.length > 0 ? body : null;
    }
    return null;
  }
  if (baseNoExt === 'ssh') { const pos = collectSshPositionals(args, 'ssh'); return pos.length >= 2 ? pos.slice(1).join(' ') : null; }
  return DOCKER_CONTAINER_CMDS.has(baseNoExt) ? (extractDockerContainerBody(args, baseNoExt === 'kubectl')?.body ?? null) : extractWrapperScriptBody(baseNoExt, args);
}

function isShellHeadWrapperPrefixTokens(tokens: readonly string[], endsWithWs: boolean, cachedCmdIdx: number): boolean {
  if (tokens.length > 0 && !endsWithWs) return false;
  if (tokens.length === 0) return true;
  if (cachedCmdIdx >= 0 && cachedCmdIdx < tokens.length) return false;
  return findUnwrappedBodyCmdIndex(tokens, '__CMD__') === tokens.length;
}

export function isHeadWrapperOrGluedQuote(segTokens: readonly string[], segEndsWithWs: boolean, segCmdIdx: number): boolean {
  if (isShellHeadWrapperPrefixTokens(segTokens, segEndsWithWs, segCmdIdx)) return true;
  return !segEndsWithWs && segTokens.length > 0 && !SHELL_BODY_REDIR_RE.test(segTokens[segTokens.length - 1] ?? '') && findUnwrappedBodyCmdIndex(segTokens.slice(0, -1)) === segTokens.length - 1;
}

const KNOWN_NESTED_SHELL_BASES: ReadonlySet<string> = new Set(['cmd', 'pwsh', 'powershell', 'ssh', 'bash', 'sh', 'zsh', 'ash', 'dash']);

// [BOUNDARY]: Probes trailing tokens with synthetic '__BODY__' sentinel; recursive PM/ssh unwrapping caps at depth < 4.
export function isNestedPosixShellCPrefixTokens(rawTokens: readonly string[], cachedCmdIdx: number, depth = 0, isPwsh = false): boolean {
  if (rawTokens.length === 0) return false;
  const pwToks = isPwsh && rawTokens.some(t => t.includes('`')) ? rawTokens.map(stripPwshNonDelimBacktickEscapes) : rawTokens;
  const tokens = !isPwsh && pwToks.some(t => t.includes('\\')) ? pwToks.map(normalizeShellCmdToken) : pwToks;
  const cmdIdx = cachedCmdIdx >= 0 ? cachedCmdIdx : findUnwrappedBodyCmdIndex(tokens);
  let fbDepth = 0;
  for (let i = 0; i < cmdIdx; i++) fbDepth = Math.max(0, fbDepth + countUnclosedParamFallbacks(tokens[i] ?? ''));
  const rawCmd = cmdIdx >= 0 && cmdIdx < tokens.length ? unwrapBodyTokWithDepth(tokens[cmdIdx] ?? '', fbDepth) : undefined;
  if (rawCmd === undefined) {
    if (isSuOrEnvCommandPrefix(tokens, tokens[tokens.length - 1])) return true;
    for (let idx = 0, d = 0; idx < tokens.length; d = Math.max(0, d + countUnclosedParamFallbacks(tokens[idx++] ?? ''))) {
      if (wrapperBase(unwrapBodyTokWithDepth(tokens[idx] ?? '', d)) === 'eval' && (idx === tokens.length - 1 || tokens[idx + 1] === '--')) return true;
    }
    return false;
  }
  const noQuotes = rawCmd.replace(/^['"]|['"]$/g, ''), rPos = noQuotes.search(/[<>]/);
  const cleanCmd = rPos > 0 ? noQuotes.slice(0, rPos) : noQuotes;
  let base = path.posix.basename(cleanCmd.replace(/\\/g, '/')).toLowerCase().replace(WIN_WRAPPER_EXT_RE, '');
  if (!isPwsh && !DOCKER_CONTAINER_CMDS.has(base) && !PM_WRAPPER_BASE_SET.has(base) && !KNOWN_NESTED_SHELL_BASES.has(base) && isWinRelativeExePath(cleanCmd)) {
    const rawNoBs = cleanCmd.replace(/\\(.)/g, '$1').toLowerCase().replace(WIN_WRAPPER_EXT_RE, '');
    if (DOCKER_CONTAINER_CMDS.has(rawNoBs) || PM_WRAPPER_BASE_SET.has(rawNoBs) || KNOWN_NESTED_SHELL_BASES.has(rawNoBs)) base = rawNoBs;
  }
  if (shouldDeactivateNonSubshellTail(base, tokens, cmdIdx)) return false;
  if (DOCKER_CONTAINER_CMDS.has(base)) return extractDockerContainerBody([...tokens.slice(cmdIdx + 1), '__BODY__'], base === 'kubectl')?.body === '__BODY__';
  if (PM_WRAPPER_BASE_SET.has(base)) {
    const extracted = extractPmWrapperBody(base, [...tokens.slice(cmdIdx + 1), '__BODY__'], joinArgvPreservingQuotes, false, true, true);
    if (extracted === '__BODY__') return true;
    if (depth < 4 && extracted !== null && extracted.includes('__BODY__') && !extracted.startsWith(`${base} test `)) {
      const innerToks = tokenizeShellSegment(extracted);
      if (innerToks[innerToks.length - 1] === '__BODY__') return isNestedPosixShellCPrefixTokens(innerToks.slice(0, -1), -1, depth + 1, isPwsh);
    }
    return false;
  }
  if (base === 'cmd') {
    const remaining = tokens.slice(cmdIdx + 1);
    const lastParsed = remaining.length > 0 ? parseCmdExeSwitchArg(remaining[remaining.length - 1] ?? '') : null;
    return lastParsed !== null && lastParsed.kind === 'c' && lastParsed.rest.length === 0 && remaining.slice(0, -1).every(t => /^\/[^\s;|&]+$/.test(t));
  }
  if (base === 'pwsh' || base === 'powershell') {
    const remaining = tokens.slice(cmdIdx + 1);
    const { cmdIdx: pwshIdx } = findPwshCommandIndex([...remaining, '__BODY__']);
    if (pwshIdx === -1 || pwshIdx !== remaining.length - 1) return false;
    const low = normalizePwshFlagToken((remaining[pwshIdx] ?? '').toLowerCase());
    return isPwshCommandFlag(low.endsWith(':') ? low.slice(0, -1) : low);
  }
  if (base === 'ssh') {
    const pos = collectSshPositionals(tokens.slice(cmdIdx + 1), 'ssh');
    return pos.length === 1 || (pos.length >= 2 && depth < 4 && isNestedPosixShellCPrefixTokens(pos.slice(1), -1, depth + 1, isPwsh));
  }
  const lastTok = tokens[tokens.length - 1] ?? '', rawHerePre = lastTok.endsWith('<<<') ? lastTok.slice(0, -3) : '', hereRPos = rawHerePre.search(/[<>]/);
  const hereHead = cmdIdx === tokens.length - 1 && lastTok.endsWith('<<<') ? wrapperBase(hereRPos > 0 ? rawHerePre.slice(0, hereRPos) : rawHerePre).replace(WIN_WRAPPER_EXT_RE, '') : '';
  const effBase = hereHead.length > 0 ? hereHead : base;
  if (effBase !== 'bash' && effBase !== 'sh' && effBase !== 'zsh' && effBase !== 'ash' && effBase !== 'dash') return false;
  const remaining = tokens.slice(cmdIdx + 1);
  if (hereHead.length > 0 || ((remaining[remaining.length - 1] ?? '').endsWith('<<<') && isPosixShellStdinReaderArgs(remaining, 0, remaining.length - 1))) return true;
  const { flagIdx, bodyIdx } = findPosixShellCAndBody([...remaining, '__BODY__'], true);
  if (flagIdx !== -1 && bodyIdx === remaining.length) return true;
  const filtered = remaining.filter(t => !((t.startsWith('$(') && t.endsWith(')')) || (t.startsWith('`') && t.length >= 2 && t.endsWith('`'))));
  if (filtered.length < remaining.length) {
    const fRes = findPosixShellCAndBody([...filtered, '__BODY__'], true);
    return fRes.flagIdx !== -1 && fRes.bodyIdx === filtered.length;
  }
  return false;
}
