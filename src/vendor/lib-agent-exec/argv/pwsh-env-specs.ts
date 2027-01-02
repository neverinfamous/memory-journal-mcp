// @ts-nocheck
/**
 * [INTENT]: Leaf-layer PowerShell flag predicates, GNU `env -S` split-string parsing,
 * and command-line argument tokenizer shared by `src/argv/tool-specs.ts` and callers.
 */
export const PWSH_EXEC_FLAGS: ReadonlySet<string> = new Set([
  '-executionpolicy', '-ep', '-workingdirectory', '-wd', '-inputformat', '-if',
  '-outputformat', '-of', '-configurationname', '-configurationfile', '-settingsfile',
  '-custompipename', '-windowstyle', '-w', '-version', '-v',
]);

const PWSH_LONG_VALUE_PREFIXES: readonly { flag: string; minLen: number }[] = [
  { flag: '-executionpolicy', minLen: 3 },
  { flag: '-workingdirectory', minLen: 3 },
  { flag: '-windowstyle', minLen: 3 },
  { flag: '-inputformat', minLen: 3 },
  { flag: '-outputformat', minLen: 3 },
  { flag: '-settingsfile', minLen: 3 },
  { flag: '-custompipename', minLen: 3 },
  { flag: '-configurationname', minLen: 5 },
  { flag: '-configurationfile', minLen: 5 },
  { flag: '-version', minLen: 2 },
];

export const PWSH_VERSION_VALUE_RE = /^\d+(?:\.\d+)*$/;

export function isPwshNoProfileFlag(head: string): boolean {
  return head.length >= 4 && '-noprofile'.startsWith(head);
}

export function isPwshNonInteractiveFlag(head: string): boolean {
  return head.length >= 5 && '-noninteractive'.startsWith(head);
}

export function isPwshExecutionPolicyFlag(head: string): boolean {
  return head === '-ep' || (head.length >= 3 && '-executionpolicy'.startsWith(head));
}

export function isPwshValueFlag(arg: string): boolean {
  const low = arg.toLowerCase();
  if (low.includes(':') || !low.startsWith('-')) return false;
  if (PWSH_EXEC_FLAGS.has(low)) return true;
  return PWSH_LONG_VALUE_PREFIXES.some(p => low.length >= p.minLen && p.flag.startsWith(low));
}

// [INTENT]: Keeps `hasExtraSlash` guards so POSIX paths (e.g. /usr/bin/foo) are not rewritten into PowerShell `-flag` tokens.
export function normalizePwshFlagToken(rawLower: string): string {
  if (!rawLower.startsWith('/') || rawLower === '/?') return rawLower;
  const colonIdx = rawLower.indexOf(':');
  const hasExtraSlash = colonIdx !== -1
    ? rawLower.includes('/', 1) && rawLower.indexOf('/', 1) < colonIdx
    : rawLower.includes('/', 1);
  return hasExtraSlash ? rawLower : `-${rawLower.slice(1)}`;
}

export function shouldSkipPwshValueOperand(head: string, hasColon: boolean, nextArg: string | undefined): boolean {
  if (hasColon || !isPwshValueFlag(head)) return false;
  if (head.length >= 2 && '-version'.startsWith(head)) {
    return nextArg !== undefined && PWSH_VERSION_VALUE_RE.test(nextArg);
  }
  return true;
}

const ENV_S_FLAG_RE = /^-[i0v]*S([\s\S]*)$/;

export function parseEnvSplitShortFlag(tok: string): { attached: string } | null {
  const m = ENV_S_FLAG_RE.exec(tok);
  return m !== null ? { attached: m[1] ?? '' } : null;
}

export function isEnvSplitLongFlagHead(head: string): boolean {
  return head.length >= 3 && '--split-string'.startsWith(head);
}

export interface EnvSplitFlagMatch {
  readonly kind: 'long' | 'short';
  readonly attached: string;
  readonly hasEq: boolean;
}

/**
 * [INTENT]: Parse GNU `env` `-S`/`--split-string` (including `--s`..`--split-string` and `--s=...`,
 * plus combined short `-iS`, `-0S`, `-vS`) into `{ kind, attached, hasEq }` (`readEnvSplitFlagValue` resolves `consumesNext`).
 */
export function parseEnvSplitFlagArg(tok: string): EnvSplitFlagMatch | null {
  if (!tok.startsWith('-')) return null;
  if (tok.startsWith('--')) {
    const eqIdx = tok.indexOf('=');
    const head = eqIdx !== -1 ? tok.slice(0, eqIdx) : tok;
    if (!isEnvSplitLongFlagHead(head)) return null;
    return {
      kind: 'long',
      attached: eqIdx !== -1 ? tok.slice(eqIdx + 1) : '',
      hasEq: eqIdx !== -1,
    };
  }
  const shortMatch = parseEnvSplitShortFlag(tok);
  return shortMatch !== null ? { kind: 'short', attached: shortMatch.attached, hasEq: false } : null;
}

export function readEnvSplitFlagValue(
  tok: string,
  nextArg: string | undefined,
): { readonly value: string; readonly consumesNext: boolean } | null {
  const splitOpt = parseEnvSplitFlagArg(tok);
  if (splitOpt === null) return null;
  if (splitOpt.attached.length > 0 || splitOpt.hasEq) {
    return { value: splitOpt.attached, consumesNext: false };
  }
  return nextArg !== undefined ? { value: nextArg, consumesNext: true } : null;
}

/** [INVARIANT]: Halves backslash runs before `"` or unquoted `'`; preserves backslashes literally inside single quotes. */
export function tokenizeArgs(str: string): string[] {
  const args: string[] = [];
  let currentArg = '';
  let quote: '"' | "'" | null = null;
  let hasToken = false;
  for (let i = 0; i < str.length; i++) {
    const char = str[i];
    if (char === undefined) continue;
    if (char === '\\' && quote !== "'") {
      let runLen = 1;
      while (str[i + runLen] === '\\') runLen++;
      const afterRun = str[i + runLen];
      if (afterRun === '"' || (quote === null && afterRun === "'")) {
        const pairCount = Math.floor(runLen / 2);
        if (pairCount > 0) currentArg += '\\'.repeat(pairCount);
        if (runLen % 2 === 1 && afterRun !== undefined) {
          currentArg += afterRun;
          i += runLen;
        } else {
          i += runLen - 1;
        }
        hasToken = true;
        continue;
      }
      currentArg += '\\'.repeat(runLen);
      hasToken = true;
      i += runLen - 1;
      continue;
    }
    if ((char === '"' || char === "'") && quote === null) { quote = char; hasToken = true; continue; }
    if (char === quote) { quote = null; continue; }
    if (quote === null && (char === ' ' || char === '\t' || char === '\n' || char === '\r')) {
      if (hasToken) { args.push(currentArg); currentArg = ''; hasToken = false; }
      continue;
    }
    currentArg += char;
    hasToken = true;
  }
  if (hasToken) args.push(currentArg);
  return args;
}
