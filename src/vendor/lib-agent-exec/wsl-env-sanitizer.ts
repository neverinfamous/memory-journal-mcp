// @ts-nocheck
import path from 'node:path';

const WSL_UUID_NAME_PREFIX = 'AGENT_EXEC_WSL_UUID=';
const ENV_SPLIT_ESCAPE_MAP: Readonly<Record<string, string>> = { _: ' ', n: '\n', r: '\r', t: '\t', f: '\f', v: '\v' };

export function isWslEnvCommand(tok: string): boolean {
  if (tok === 'env') return true;
  if (tok.length < 3 || !/env/i.test(tok)) return false;
  const norm = path.posix.normalize(tok.replace(/\\/g, '/').toLowerCase());
  return path.posix.basename(norm) === 'env';
}

// [INTENT]: Lex GNU `env -S` split strings (`\'`/`\\` inside single quotes, `#` comments only at token start).
export function tokenizeEnvSplitString(raw: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let hasTok = false;
  let quote = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charAt(i);
    if (quote === "'") {
      if (ch === '\\' && i + 1 < raw.length && (raw[i + 1] === "'" || raw[i + 1] === '\\')) {
        cur += raw.charAt(i + 1);
        i++;
        continue;
      }
      if (ch === "'") quote = '';
      else cur += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw.charAt(i + 1);
      i++;
      if (quote === '' && next === '_') {
        if (hasTok) { tokens.push(cur); cur = ''; hasTok = false; }
        continue;
      }
      hasTok = true;
      if (quote === '' && next === 'c') { if (cur.length > 0) tokens.push(cur); return tokens; }
      cur += Object.hasOwn(ENV_SPLIT_ESCAPE_MAP, next) ? (ENV_SPLIT_ESCAPE_MAP[next] ?? next) : next;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = '';
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; hasTok = true; continue; }
    if (ch === '#' && !hasTok) { const nl = raw.indexOf('\n', i + 1); if (nl === -1) break; i = nl; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') { if (hasTok) { tokens.push(cur); cur = ''; hasTok = false; } continue; }
    cur += ch;
    hasTok = true;
  }
  if (hasTok) tokens.push(cur);
  return tokens;
}

function formatEnvSplitToken(tok: string): string {
  if (tok.length === 0) return "''";
  if (!/[\s"'\\#$]/.test(tok)) return tok;
  return !tok.includes("'") && !tok.includes('\\') ? `'${tok}'` : `"${tok.replace(/([\\"$])/g, '\\$1')}"`;
}

export class WslEnvSanitizerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WslEnvSanitizerError';
  }
}

function sanitizeSplitArgValue(rawSplit: string, envPair: string, clearsEnv: boolean, depth: number): string {
  if (depth >= 7) {
    throw new WslEnvSanitizerError('Security Block: Excessive nested env -S split-string recursion in WSL invocation.');
  }
  const splitToks = tokenizeEnvSplitString(rawSplit);
  return sanitizeInnerWslEnvArgs(['env', ...splitToks], envPair, clearsEnv, depth + 1).slice(1).map(formatEnvSplitToken).join(' ');
}

function matchGnuEnvLongFlag(flagHead: string): 'ignore-env' | 'unset' | 'split-string' | 'chdir' | 'argv0' | null {
  // [INVARIANT]: `>= 10` (`--ignore-e`) is the shortest unambiguous GNU `getopt_long` prefix for `--ignore-environment` without colliding with `--ignore-signal`.
  if (flagHead.length >= 10 && '--ignore-environment'.startsWith(flagHead)) return 'ignore-env';
  if (flagHead.length >= 3 && '--unset'.startsWith(flagHead)) return 'unset';
  if (flagHead.length >= 3 && '--split-string'.startsWith(flagHead)) return 'split-string';
  if (flagHead.length >= 3 && '--chdir'.startsWith(flagHead)) return 'chdir';
  if (flagHead.length >= 3 && '--argv0'.startsWith(flagHead)) return 'argv0';
  return null;
}

function handleShortEnvCluster(
  a: string,
  tokens: readonly string[],
  idxRef: { idx: number },
  envPair: string,
  state: { clearsEnv: boolean; handledViaSplit: boolean },
  out: string[],
  depth: number,
): boolean {
  if (a.startsWith('--') || a.length < 2) return false;
  const chars = a.slice(1);
  const kept: string[] = [];
  for (let k = 0; k < chars.length; k++) {
    const ch = chars.charAt(k);
    if (ch === 'i') { state.clearsEnv = true; state.handledViaSplit = false; kept.push('i'); continue; }
    if (ch === 'S') {
      const attached = chars.slice(k + 1);
      if (attached.length === 0 && idxRef.idx + 1 >= tokens.length) {
        out.push(`-${kept.join('')}S`);
        return true;
      }
      const rawSplit = attached.length > 0 ? attached : (tokens[++idxRef.idx] ?? '');
      const inner = sanitizeSplitArgValue(rawSplit, envPair, state.clearsEnv, depth);
      if (state.clearsEnv) state.handledViaSplit = true;
      const headFlag = `-${kept.join('')}S`;
      if (attached.length > 0) out.push(`${headFlag}${inner}`);
      else out.push(headFlag, inner);
      return true;
    }
    if (ch === 'C' || ch === 'u' || ch === 'a') {
      const attached = chars.slice(k + 1);
      if (attached.length === 0 && idxRef.idx + 1 >= tokens.length) {
        out.push(`-${kept.join('')}${ch}`);
        return true;
      }
      const operand = attached.length > 0 ? attached : (tokens[++idxRef.idx] ?? '');
      if (ch === 'u' && (operand === 'AGENT_EXEC_WSL_UUID' || operand.includes('$'))) {
        if (kept.length > 0) out.push(`-${kept.join('')}`);
        return true;
      }
      const headFlag = `-${kept.join('')}${ch}`;
      if (attached.length > 0) out.push(`${headFlag}${operand}`);
      else out.push(headFlag, operand);
      return true;
    }
    kept.push(ch);
  }
  out.push(a);
  return true;
}

function consumeLongEnvOption(
  a: string,
  cur: readonly string[],
  idxRef: { idx: number },
  envPair: string,
  state: { clearsEnv: boolean; handledViaSplit: boolean },
  out: string[],
  depth: number,
): boolean {
  const eqIdx = a.indexOf('=');
  const flagHead = eqIdx === -1 ? a : a.slice(0, eqIdx);
  const longKind = matchGnuEnvLongFlag(flagHead);
  if (longKind === null) return false;
  if (longKind === 'ignore-env') { state.clearsEnv = true; state.handledViaSplit = false; out.push(a); return true; }
  if (longKind === 'unset') {
    if (eqIdx === -1 && idxRef.idx + 1 >= cur.length) { out.push(a); return true; }
    const target = eqIdx === -1 ? (cur[++idxRef.idx] ?? '') : a.slice(eqIdx + 1);
    if (target !== 'AGENT_EXEC_WSL_UUID' && !target.includes('$')) {
      if (eqIdx === -1) out.push(a, target); else out.push(a);
    }
    return true;
  }
  if (longKind === 'split-string') {
    if (eqIdx === -1 && idxRef.idx + 1 >= cur.length) { out.push(a); return true; }
    const rawSplit = eqIdx === -1 ? (cur[++idxRef.idx] ?? '') : a.slice(eqIdx + 1);
    const inner = sanitizeSplitArgValue(rawSplit, envPair, state.clearsEnv, depth);
    if (state.clearsEnv) state.handledViaSplit = true;
    if (eqIdx === -1) out.push(a, inner); else out.push(`${flagHead}=${inner}`);
    return true;
  }
  if (eqIdx === -1) {
    if (idxRef.idx + 1 >= cur.length) out.push(a);
    else out.push(a, cur[++idxRef.idx] ?? '');
  } else out.push(a);
  return true;
}

/** [INTENT]: Iteratively sanitize chained `env` invocations, GNU getopt prefixes, short clusters, and `-S` strings to preserve AGENT_EXEC_WSL_UUID. */
export function sanitizeInnerWslEnvArgs(
  tokens: readonly string[],
  envPair: string,
  forceClearEnv = false,
  depth = 0,
): string[] {
  let offset = 0;
  let nextForceClear = forceClearEnv;
  const out: string[] = [];
  while (offset < tokens.length && isWslEnvCommand(tokens[offset] ?? '')) {
    out.push(tokens[offset] ?? 'env');
    const state = { clearsEnv: nextForceClear, handledViaSplit: false };
    const idxRef = { idx: offset + 1 };
    let sawDoubleDash = false;
    let emittedAssignment = false;
    while (idxRef.idx < tokens.length) {
      for (; idxRef.idx < tokens.length; idxRef.idx++) {
        const a = tokens[idxRef.idx] ?? '';
        if (a === '--') { out.push(a); idxRef.idx++; sawDoubleDash = true; break; }
        if (!a.startsWith('-') || a === '-') break;
        if (a === '-i') { state.clearsEnv = true; state.handledViaSplit = false; out.push(a); continue; }
        if (a.startsWith('--') && consumeLongEnvOption(a, tokens, idxRef, envPair, state, out, depth)) continue;
        if (handleShortEnvCluster(a, tokens, idxRef, envPair, state, out, depth)) continue;
        out.push(a);
      }
      // [INVARIANT]: GNU coreutils `env` checks `argv[optind] == "-"` after `getopt_long` stops at `--`, so `env -- -` clears the environment.
      if (tokens[idxRef.idx] === '-') {
        state.clearsEnv = true; state.handledViaSplit = false; out.push('-'); idxRef.idx++;
      }
      let droppedUuid = false;
      while (idxRef.idx < tokens.length) {
        const tok = tokens[idxRef.idx] ?? '';
        if (tok.startsWith('=') || !tok.includes('=')) break;
        if (tok.startsWith(WSL_UUID_NAME_PREFIX)) droppedUuid = true;
        else { out.push(tok); emittedAssignment = true; }
        idxRef.idx++;
      }
      if (!sawDoubleDash && !emittedAssignment && droppedUuid && (tokens[idxRef.idx]?.startsWith('-') ?? false)) continue;
      break;
    }
    if (state.clearsEnv && !state.handledViaSplit) out.push(envPair);
    if (idxRef.idx >= tokens.length) return out;
    offset = idxRef.idx;
    nextForceClear = false;
  }
  for (let k = offset; k < tokens.length; k++) out.push(tokens[k] ?? '');
  return out;
}
