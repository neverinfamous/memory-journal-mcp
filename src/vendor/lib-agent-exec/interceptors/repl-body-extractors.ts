// @ts-nocheck
import path from 'node:path';
import { DOCKER_GLOBAL_VALUE_FLAGS as BASE_DOCKER_GLOBAL_FLAGS, consumesNextDockerGlobalFlag } from './docker-lifecycle-guards.js';
import { DOCKER_VALUE_FLAGS, absorbsNextDockerShortValue } from './docker-tty-repl-guard.js';
import { extractKubectlContainerTarget } from './kubectl-interceptor.js';
import {
  SHELL_BODY_WRAPPER_VALUE_FLAGS, collectSshPositionals, expandAttachedWrapperTokens, findPwshCommandIndex,
  findUnwrappedBodyCmdIndex, hasPreDashSuCommand, isDoasInteractiveFlag, isSuOrEnvCommandPrefix, isSudoInteractiveFlag,
  isWrapperConsumingShortCluster, parseEnvSplitShortFlag, parseSuCommandShortFlag,
} from './repl-tui-constants.js';
import { quoteArgvToken } from './repl-shell-quote-utils.js';
import { findPosixShellCAndBody } from './system-command-context.js';
import { readCachedScriptFile } from './system-shell-routing.js';
import type { ExecutionContext } from './types.js';

export const POSIX_SHELL_EXT_RE = /\.(?:exe|cmd|bat)$/;
export const CMD_ATTACHED_SWITCH_FAST_RE = /\bcmd(?:\.exe)?\s[^\n;|&]*\/[cr][^\s;|&]/i;
export const DOCKER_CONTAINER_CMDS: ReadonlySet<string> = new Set(['docker', 'docker-compose', 'podman', 'podman-compose', 'kubectl']);
export const PM_WRAPPER_BASE_SET: ReadonlySet<string> = new Set(['npx', 'pnpx', 'bunx', 'yarn', 'pnpm', 'npm', 'bun']);

const DOCKER_VALUE_FLAG_SET: ReadonlySet<string> = new Set(DOCKER_VALUE_FLAGS);
const DOCKER_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  ...BASE_DOCKER_GLOBAL_FLAGS, '-f', '--file', '-p', '--project-name',
  '--project-directory', '--env-file', '--profile', '--progress', '--ansi', '--parallel', '--wait-timeout',
]);
const PM_WRAPPER_VALUE_FLAGS = new Set([
  '-C', '--dir', '--cwd', '--prefix', '--filter', '-F', '-p', '--package', '--userconfig', '-w', '--workspace',
  '--registry', '--cache', '--loglevel', '--globalconfig', '--store-dir', '--reporter', '--mutex',
  '--network-timeout', '--tag', '--access', '--otp', '--scope', '--auth-type', '--config',
]);
const WSL_WRAPPER_VALUE_FLAGS: ReadonlySet<string> = new Set(['-d', '--distribution', '-u', '--user', '--cd', '--shell-type']);
const POSIX_SHELL_BASE_SET: ReadonlySet<string> = new Set(['bash', 'sh', 'zsh', 'ash', 'dash']);
const WIN_SHELL_BASE_SET: ReadonlySet<string> = new Set(['pwsh', 'powershell', 'cmd']);
const PM_DELEGATE_SUBS: ReadonlySet<string> = new Set(['exec', 'x', 'dlx', 'run']);
const CMD_SLASH_C_RE = /^(?:\/[^\s;|&/]+)*\/[cr](?:[=:]?(.*))$/i;
const DQ_ESCAPE_META_RE = /([\\"$`])/g;
const PM_CALL_NEXT_SHORT_RE = /^-[a-bd-oq-zA-Z]*c$/;
const PM_CALL_ATTACHED_SHORT_RE = /^-[a-bd-oq-zA-Z]*c(.+)$/;
const PM_PKG_NEXT_SHORT_RE = /^-[a-bd-oq-zA-Z]*p$/;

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
    const { bodyIdx } = findPosixShellCAndBody(containerCmdArgs);
    return bodyIdx !== -1 && containerCmdArgs[bodyIdx] !== undefined ? { body: containerCmdArgs[bodyIdx], isPwsh: false } : null;
  }
  if (WIN_SHELL_BASE_SET.has(baseCmd)) {
    if (baseCmd === 'cmd') {
      const cIdx = containerCmdArgs.findIndex(a => CMD_SLASH_C_RE.test(a));
      if (cIdx !== -1) {
        const m = CMD_SLASH_C_RE.exec(containerCmdArgs[cIdx] ?? '');
        const attached = m?.[1] !== undefined && m[1].length > 0 ? [m[1]] : [];
        const tail = [...attached, ...containerCmdArgs.slice(cIdx + 1)];
        if (tail.length > 0) return { body: unwrapBalancedOuterQuotes(tail.join(' ').trim()), isPwsh: false };
      }
    } else {
      const { cmdIdx } = findPwshCommandIndex(containerCmdArgs);
      if (cmdIdx !== -1) {
        const first = containerCmdArgs[cmdIdx] ?? '';
        const tail = first.includes(':') ? [first.slice(first.indexOf(':') + 1), ...containerCmdArgs.slice(cmdIdx + 1)] : containerCmdArgs.slice(cmdIdx + 1);
        if (tail.length > 0) return { body: unwrapBalancedOuterQuotes(tail.join(' ').trim()), isPwsh: true };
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
    const { bodyIdx } = findPosixShellCAndBody(tail);
    return { posixBodyIdx: bodyIdx !== -1 ? shellStartIdx + 1 + bodyIdx : -1, winBodyStartIdx: -1 };
  }
  if (base === 'pwsh' || base === 'powershell') {
    const { cmdIdx } = findPwshCommandIndex(tail);
    if (cmdIdx === -1) return { posixBodyIdx: -1, winBodyStartIdx: -1 };
    const winBodyStartIdx = (tail[cmdIdx] ?? '').includes(':') ? shellStartIdx + 1 + cmdIdx : shellStartIdx + 2 + cmdIdx;
    return { posixBodyIdx: -1, winBodyStartIdx };
  }
  if (base === 'cmd') {
    const cOff = tail.findIndex(a => CMD_SLASH_C_RE.test(a));
    if (cOff === -1 || !tail.slice(0, cOff).every(a => a.startsWith('/'))) return { posixBodyIdx: -1, winBodyStartIdx: -1 };
    const winBodyStartIdx = (tail[cOff] ?? '').length > 2 ? shellStartIdx + 1 + cOff : shellStartIdx + 2 + cOff;
    return { posixBodyIdx: -1, winBodyStartIdx };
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

function readPmCallArg(tok: string, nextTok: string | undefined): { matched: true; script: string | null } | { matched: false } {
  if (tok === '-c' || tok === '--call' || tok === '--call=' || tok === '-c=') return { matched: true, script: nextTok ?? null };
  if (tok.startsWith('--call=')) return { matched: true, script: tok.slice('--call='.length) };
  if (tok.startsWith('-c=')) return { matched: true, script: tok.slice(3) };
  if (!tok.startsWith('--') && PM_CALL_NEXT_SHORT_RE.test(tok)) return { matched: true, script: nextTok ?? null };
  if (!tok.startsWith('--') && PM_CALL_ATTACHED_SHORT_RE.test(tok)) return { matched: true, script: tok.slice(tok.indexOf('c') + 1) };
  return { matched: false };
}

function extractPmWrapperBody(baseNoExt: string, args: readonly string[]): string | null {
  let sawDelegateSub = !(baseNoExt === 'pnpm' || baseNoExt === 'npm' || baseNoExt === 'bun');
  let skippedYarnSub = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === '--') return i + 1 < args.length ? joinArgvPreservingQuotes(args.slice(i + 1)) : null;
    const acceptsCallFlag = baseNoExt === 'npx' || baseNoExt === 'bunx' || (baseNoExt === 'npm' && sawDelegateSub);
    if (acceptsCallFlag) {
      const callArg = readPmCallArg(a, args[i + 1]);
      if (callArg.matched) return callArg.script;
    } else if (a === '-c') {
      i++;
      continue;
    }
    if (PM_WRAPPER_VALUE_FLAGS.has(a) || (!a.startsWith('--') && PM_PKG_NEXT_SHORT_RE.test(a))) { i++; continue; }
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
  const a = args[idx] ?? '';
  const envFlag = parseEnvSplitShortFlag(a);
  let takesNext = false;
  let splitVal: string | null = null;
  if (a === '--split-string' || (envFlag !== null && envFlag.attached.length === 0)) {
    takesNext = true;
    splitVal = args[idx + 1] ?? null;
  } else if (a.startsWith('--split-string=')) {
    splitVal = a.slice(15);
  } else if (envFlag !== null) {
    splitVal = envFlag.attached;
  }
  if (splitVal === null) return null;
  const tailStart = idx + (takesNext ? 2 : 1);
  if (tailStart >= args.length) return `env ${splitVal}`;
  return `env ${splitVal} ${joinArgvPreservingQuotes(args.slice(tailStart))}`;
}

function extractUnixWrapperBody(baseNoExt: string, args: readonly string[]): string | null {
  if (!Object.hasOwn(SHELL_BODY_WRAPPER_VALUE_FLAGS, baseNoExt)) return null;
  const valueFlags = SHELL_BODY_WRAPPER_VALUE_FLAGS[baseNoExt];
  let skippedWrapperPositional = false;
  let sawSuHelp = false;
  let sawPidFlag = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    const skipDdPos = (baseNoExt === 'timeout' || ((baseNoExt === 'taskset' || baseNoExt === 'chrt') && !sawPidFlag)) && !skippedWrapperPositional ? 2 : 1;
    if (a === '--') {
      if (baseNoExt === 'su') return sawSuHelp ? null : 'bash';
      return i + skipDdPos < args.length ? joinArgvPreservingQuotes(args.slice(i + skipDdPos)) : null;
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
    if ((baseNoExt === 'taskset' || baseNoExt === 'chrt') && (a === '-p' || a === '--pid')) sawPidFlag = true;
    if ((valueFlags !== undefined && valueFlags.has(a)) || isWrapperConsumingShortCluster(baseNoExt, a)) { i++; continue; }
    if (a.startsWith('-') || a.includes('=')) continue;
    if (!skippedWrapperPositional && (baseNoExt === 'timeout' || (baseNoExt === 'su' && hasPreDashSuCommand(args, false, i + 1)) || ((baseNoExt === 'taskset' || baseNoExt === 'chrt') && !sawPidFlag))) { skippedWrapperPositional = true; continue; }
    return baseNoExt === 'su' ? (sawSuHelp ? null : 'bash') : joinArgvPreservingQuotes(args.slice(i));
  }
  return baseNoExt === 'su' && !sawSuHelp ? 'bash' : null;
}

export function extractWrapperScriptBody(baseNoExt: string, args: readonly string[]): string | null {
  if (baseNoExt === 'vitest' || baseNoExt === 'jest') return `${baseNoExt} ${joinArgvPreservingQuotes(args)}`.trim();
  if (baseNoExt === 'wsl') return extractWslWrapperBody(args);
  if (PM_WRAPPER_BASE_SET.has(baseNoExt)) return extractPmWrapperBody(baseNoExt, args);
  return extractUnixWrapperBody(baseNoExt, args);
}

export function extractRawScriptBody(ctx: ExecutionContext): string | null {
  const { payload, cmdBasename, args } = ctx;
  if (payload.type === 'eval') return payload.code;
  if (payload.type === 'script' && !payload.templateOverride) return readCachedScriptFile(payload, ctx.cwd);
  return extractDirectCommandBody(cmdBasename, args);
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
    const { bodyIdx } = findPosixShellCAndBody(args);
    return bodyIdx !== -1 ? (args[bodyIdx] ?? null) : null;
  }
  if (baseNoExt === 'cmd') {
    const idx = args.findIndex(a => CMD_SLASH_C_RE.test(a));
    if (idx === -1) return null;
    const m = CMD_SLASH_C_RE.exec(args[idx] ?? '');
    const tail = m?.[1] ?? '';
    const parts = tail.length > 0 ? [tail, ...args.slice(idx + 1)] : args.slice(idx + 1);
    return parts.filter(p => p.length > 0).length > 0 ? unwrapBalancedOuterQuotes(parts.join(' ').trim()) : null;
  }
  if (baseNoExt === 'ssh') { const pos = collectSshPositionals(args, 'ssh'); return pos.length >= 2 ? pos.slice(1).join(' ') : null; }
  return DOCKER_CONTAINER_CMDS.has(baseNoExt) ? (extractDockerContainerBody(args, baseNoExt === 'kubectl')?.body ?? null) : extractWrapperScriptBody(baseNoExt, args);
}
