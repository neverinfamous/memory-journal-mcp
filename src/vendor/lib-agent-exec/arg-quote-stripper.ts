// @ts-nocheck
import path from 'node:path';
import {
  FLAGS_WITH_ARG_SET_BY_TOOL,
  findPatternExprIndex,
  inspectCombinedShortFlag,
  isPwsh,
  scanSearchMatcherFlags,
} from './command-utils.js';
import { findPosixShellCAndBody } from './interceptors/system-command-context.js';
import type { ExecPayload } from './schema.js';
import { recordAgentIssue } from './utils.js';

const EMPTY_INDEX_SET: ReadonlySet<number> = new Set();
const POSIX_INLINE_SHELLS = new Set(['sh', 'bash', 'zsh', 'ash', 'dash']);
const SEARCH_BASENAMES = new Set(['grep', 'egrep', 'fgrep', 'rg']);
const PWSH_QUOTE_EXEMPT_BOUNDARY_FLAGS: ReadonlySet<string> = new Set([
  '--', '-file', '-f', '-encodedcommand', '-ec', '-en',
]);

export function findWslShellInlineScriptIndex(cmdName: string, cmdArgs: readonly string[]): number {
  const base = path.basename(cmdName).toLowerCase().replace(/\.exe$/, '');
  if (!POSIX_INLINE_SHELLS.has(base)) return -1;
  return findPosixShellCAndBody(cmdArgs).bodyIdx;
}

export function collectArgJsonValueIndices(cmd: string, args: readonly string[]): ReadonlySet<number> {
  const base = path.basename(cmd).toLowerCase().replace(/\.exe$/, '');
  if (base !== 'jq' && base !== 'yq') return EMPTY_INDEX_SET;
  let out: Set<number> | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (a === '--argjson' && i + 2 < args.length) {
      out ??= new Set();
      out.add(i + 2);
      i += 2;
    } else if (a === '--arg' || a === '--argfile' || a === '--slurpfile' || a === '--rawfile') {
      i += 2;
    }
  }
  return out ?? EMPTY_INDEX_SET;
}

function findPwshInlineScriptStartIndex(cmd: string, args: readonly string[]): number {
  if (!isPwsh(path.basename(cmd))) return -1;
  for (let i = 0; i < args.length; i++) {
    const low = (args[i] ?? '').toLowerCase();
    const head = low.includes(':') ? low.slice(0, low.indexOf(':')) : low;
    if (PWSH_QUOTE_EXEMPT_BOUNDARY_FLAGS.has(head)) return -1;
    if (head === '-c' || head === '-command') return i + 1;
  }
  return -1;
}

export function collectSearchLiteralQuoteExemptIndices(
  cmd: string,
  args: readonly string[],
  precomputedPatternIdx?: number,
): Set<number> | null {
  const base = path.basename(cmd).toLowerCase().replace(/\.exe$/, '');
  if (!SEARCH_BASENAMES.has(base)) return null;
  const hasFixed = scanSearchMatcherFlags(cmd, args).fixedStrings;
  const valueFlags = Object.hasOwn(FLAGS_WITH_ARG_SET_BY_TOOL, base) ? FLAGS_WITH_ARG_SET_BY_TOOL[base] : undefined;
  let exempt: Set<number> | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--') break;
    if (!a.startsWith('-')) continue;
    const shortInfo = inspectCombinedShortFlag(base, a, valueFlags);
    const isPatternOpt = a === '-e' || a === '--regexp' || (shortInfo.tailChar === 'e' && shortInfo.takesSeparateValue);
    if (isPatternOpt && i + 1 < args.length) {
      if (hasFixed || !/\s/.test((args[i + 1] ?? '').slice(1, -1))) (exempt ??= new Set()).add(i + 1);
      i++;
      continue;
    }
    if (shortInfo.takesSeparateValue) i++;
  }
  const patIdx = precomputedPatternIdx !== undefined ? precomputedPatternIdx : findPatternExprIndex(cmd, args);
  if (patIdx !== -1 && (hasFixed || !/\s/.test((args[patIdx] ?? '').slice(1, -1)))) (exempt ??= new Set()).add(patIdx);
  return exempt;
}

export function stripRedundantArgQuotes(cmd: string, args: string[], payload?: ExecPayload): string[] {
  if (!args.some((a) => a.length >= 2 && (a[0] === '"' || a[0] === "'"))) return args;
  const exemptArgJson = collectArgJsonValueIndices(cmd, args);
  const exemptSearchPattern = collectSearchLiteralQuoteExemptIndices(cmd, args);
  const inlineScriptIdx = findWslShellInlineScriptIndex(cmd, args);
  const pwshInlineStart = findPwshInlineScriptStartIndex(cmd, args);
  let cleaned: string[] | null = null;
  for (let idx = 0; idx < args.length; idx++) {
    const arg = args[idx] ?? '';
    let nextArg = arg;
    if (
      !exemptArgJson.has(idx) &&
      exemptSearchPattern?.has(idx) !== true &&
      idx !== inlineScriptIdx &&
      (pwshInlineStart === -1 || idx < pwshInlineStart) &&
      arg.length >= 2
    ) {
      const q = arg[0];
      if ((q === '"' || q === "'") && arg.indexOf(q, 1) === arg.length - 1) {
        nextArg = arg.slice(1, -1);
        if (cleaned === null) cleaned = args.slice(0, idx);
      }
    }
    if (cleaned !== null) cleaned.push(nextArg);
  }
  if (cleaned !== null) {
    recordAgentIssue('UNNECESSARY_QUOTES', 'Arguments wrapped in quotes were detected', payload ?? { args });
    console.error(`\n   💡 AGENT HINT: Arguments wrapped in quotes were detected.`);
    console.error(`   Because 'shell: false' is used, quotes are NOT needed for spaces. Auto-healing by stripping wrapping quotes...`);
    return cleaned;
  }
  return args;
}
