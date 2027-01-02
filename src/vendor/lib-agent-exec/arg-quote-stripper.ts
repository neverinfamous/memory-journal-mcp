// @ts-nocheck
/**
 * [INTENT]: Strips redundant wrapping quotes from CLI arguments before spawning child processes.
 * [INVARIANT]: Exempts --argjson, double-quoted jq/gh filters, literal/unanchored single-token search patterns (or any -F/fgrep pattern), and inline shell scripts.
 */
import { scanArgv } from './argv/argv-scanner.js';
import { findPosixShellCAndBody, findPwshInlineScriptStartIndexFromArgs } from './argv/shell-cli-parsers.js';
import { getToolArgvSpec, normalizeToolBasename } from './argv/tool-specs.js';
import {
  FLAGS_WITH_ARG_SET_BY_TOOL,
  findPatternExprIndex,
  inspectCombinedShortFlag,
  isPwsh,
  scanSearchMatcherFlags,
} from './command-utils.js';
import type { ExecPayload } from './schema.js';
import { recordAgentIssue } from './utils.js';
import { ANSI_RESET, ANSI_WARN, logWarn } from './ansi.js';

const EMPTY_INDEX_SET: ReadonlySet<number> = new Set();
const POSIX_INLINE_SHELLS = new Set(['sh', 'bash', 'zsh', 'ash', 'dash']);
const SEARCH_BASENAMES = new Set(['grep', 'egrep', 'fgrep', 'rg']);
const GH_SKIP_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-f', '-F', '--field', '--raw-field', '-H', '--header', '-X', '--method',
  '--input', '-R', '--repo', '-b', '--body', '-t', '--template', '--title',
  '--json', '--limit', '--state', '--label', '--assignee', '--author',
  '--base', '--head', '--hostname', '--cache', '--preview', '--workflow',
  '--event', '--branch', '--commit', '--user', '--status',
]);

export function findWslShellInlineScriptIndex(cmdName: string, cmdArgs: readonly string[]): number {
  const base = normalizeToolBasename(cmdName);
  if (!POSIX_INLINE_SHELLS.has(base)) return -1;
  return findPosixShellCAndBody(cmdArgs).bodyIdx;
}

export function collectArgJsonValueIndices(cmd: string, args: readonly string[]): ReadonlySet<number> {
  const base = normalizeToolBasename(cmd);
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
  if (!isPwsh(normalizeToolBasename(cmd))) return -1;
  return findPwshInlineScriptStartIndexFromArgs(args);
}

function isLiteralQuotedSearchPattern(arg: string, hasFixed: boolean): boolean {
  if (hasFixed) return true;
  const inner = arg.slice(1, -1);
  // [INVARIANT]: Anchored regex patterns (e.g. `"^foo$"` / `'^foo$'`) are shell-quoted regexes, not literal quoted strings.
  return !/\s/.test(inner) && !inner.startsWith('^') && !inner.endsWith('$');
}

export function collectSearchLiteralQuoteExemptIndices(
  cmd: string,
  args: readonly string[],
  precomputedPatternIdx?: number,
): Set<number> | null {
  const base = normalizeToolBasename(cmd);
  if (!SEARCH_BASENAMES.has(base)) return null;
  const hasFixed = base === 'fgrep' || scanSearchMatcherFlags(cmd, args).fixedStrings;
  const valueFlags = Object.hasOwn(FLAGS_WITH_ARG_SET_BY_TOOL, base) ? FLAGS_WITH_ARG_SET_BY_TOOL[base] : undefined;
  let exempt: Set<number> | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--') break;
    if (!a.startsWith('-')) continue;
    const shortInfo = inspectCombinedShortFlag(base, a, valueFlags);
    const isPatternOpt = a === '-e' || a === '--regexp' || (shortInfo.tailChar === 'e' && shortInfo.takesSeparateValue);
    if (isPatternOpt && i + 1 < args.length) {
      if (isLiteralQuotedSearchPattern(args[i + 1] ?? '', hasFixed)) (exempt ??= new Set()).add(i + 1);
      i++;
      continue;
    }
    if (shortInfo.takesSeparateValue) i++;
  }
  const patIdx = precomputedPatternIdx !== undefined ? precomputedPatternIdx : findPatternExprIndex(cmd, args);
  if (patIdx !== -1 && isLiteralQuotedSearchPattern(args[patIdx] ?? '', hasFixed)) (exempt ??= new Set()).add(patIdx);
  return exempt;
}

export function collectJqFilterQuoteExemptIndices(cmd: string, args: readonly string[]): ReadonlySet<number> {
  const base = normalizeToolBasename(cmd);
  if (base === 'gh') {
    if (!args.some((a) => a === '--jq' || a === '-q')) return EMPTY_INDEX_SET;
    let out: Set<number> | null = null;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === undefined || a === '--') break;
      if ((a === '--jq' || a === '-q') && i + 1 < args.length) {
        (out ??= new Set()).add(i + 1);
        i++;
        continue;
      }
      if (GH_SKIP_VALUE_FLAGS.has(a)) i++;
    }
    return out ?? EMPTY_INDEX_SET;
  }
  if (base === 'jq') {
    const spec = getToolArgvSpec('jq');
    if (spec === undefined) return EMPTY_INDEX_SET;
    const tokens = scanArgv(args, spec);
    for (const token of tokens) {
      // [INVARIANT]: Double-quoted "-f"/"--from-file" is a jq filter string, not the from-file flag.
      if (
        token.kind === 'flag' &&
        !(token.isQuotedRaw && token.raw.startsWith('"')) &&
        (token.canonicalKey === '-f' || token.canonicalKey === '--from-file')
      ) {
        return EMPTY_INDEX_SET;
      }
    }
    for (const token of tokens) {
      if (token.kind === 'positional' || (token.kind === 'flag' && token.isQuotedRaw && token.raw.startsWith('"'))) {
        return new Set([token.rawIndex]);
      }
    }
  }
  return EMPTY_INDEX_SET;
}

export function stripRedundantArgQuotes(cmd: string, args: string[], payload?: ExecPayload): string[] {
  let hasBalancedQuote = false;
  let hasDoubleQuoted = false;
  for (const a of args) {
    if (a.length < 2) continue;
    const c0 = a[0];
    if ((c0 === '"' || c0 === "'") && a[a.length - 1] === c0) {
      hasBalancedQuote = true;
      if (c0 === '"') {
        hasDoubleQuoted = true;
        break;
      }
    }
  }
  if (!hasBalancedQuote) return args;
  const base = normalizeToolBasename(cmd);
  const exemptArgJson = base === 'jq' || base === 'yq' ? collectArgJsonValueIndices(base, args) : EMPTY_INDEX_SET;
  const exemptJqFilter = hasDoubleQuoted && (base === 'gh' || base === 'jq')
    ? collectJqFilterQuoteExemptIndices(base, args)
    : EMPTY_INDEX_SET;
  const exemptSearchPattern = SEARCH_BASENAMES.has(base) ? collectSearchLiteralQuoteExemptIndices(base, args) : null;
  const inlineScriptIdx = POSIX_INLINE_SHELLS.has(base) ? findWslShellInlineScriptIndex(base, args) : -1;
  const pwshInlineStart = isPwsh(base) ? findPwshInlineScriptStartIndex(base, args) : -1;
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
      if (
        (q === '"' || q === "'") &&
        !(q === '"' && exemptJqFilter.has(idx)) &&
        arg.indexOf(q, 1) === arg.length - 1
      ) {
        nextArg = arg.slice(1, -1);
        if (cleaned === null) cleaned = args.slice(0, idx);
      }
    }
    if (cleaned !== null) cleaned.push(nextArg);
  }
  if (cleaned !== null) {
    recordAgentIssue('UNNECESSARY_QUOTES', 'Arguments wrapped in quotes were detected', payload ?? { args });
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: Arguments wrapped in quotes were detected.${ANSI_RESET}`);
    logWarn(`   Because 'shell: false' is used, quotes are NOT needed for spaces. Auto-healing by stripping wrapping quotes...`);
    return cleaned;
  }
  return args;
}
