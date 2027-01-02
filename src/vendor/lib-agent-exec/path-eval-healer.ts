// @ts-nocheck
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseShortOptionCluster } from './argv/argv-scanner.js';
import { classifyShortInlineFlag } from './argv/shell-cli-parsers.js';
import { charSetFrom, normalizeToolBasename } from './argv/tool-specs.js';
import { FLAGS_WITH_ARG_SET_BY_TOOL, convertToWslPath, inspectCombinedShortFlag } from './command-utils.js';
import { buildNonCodeSpans, findSpanContaining } from './quote-spans.js';
import { healModuleImports, type HealModuleImportOptions } from './path-module-healer.js';
import { healSingleEvalPathResult } from './path-eval-path.js';
import { TS_MODULE_EXTS, createPathProbeCache, type PathProbeCache } from './path-healer.js';
import { ANSI_RESET, ANSI_WARN } from './ansi.js';
import { scanPosixHeredocSpans } from './shell-ir/shell-heredoc.js';
import { type ShellDialect, findDoubleQuotedEndWithSubst } from './shell-ir/shell-subst.js';
import {
  type EvalHealTarget as HealTarget,
  type EvalNonCodeSpans as NonCodeSpans,
  LEADING_QUOTE_RE,
  WS_ONLY_RE,
  emitEvalPathHeal,
  healEvalPathFlag,
  healEvalPowerShell,
  quoteWrap,
  rewriteEvalStatements,
  tokenizeEvalArgsLossless,
} from './path-eval-ps-healer.js';

const READ_DIR_TOOLS: ReadonlySet<string> = new Set(['ls', 'dir']);
const MUTATING_FILE_TOOLS: ReadonlySet<string> = new Set(['rm', 'cp', 'mv', 'touch', 'mkdir', 'chmod']);
const RUNNER_SUBCOMMANDS: ReadonlySet<string> = new Set(['run', 'test', 'exec', 'x', 'dev', 'start', 'build']);

const FILE_TOOL_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  head: new Set(['-n', '--lines', '-c', '--bytes']),
  tail: new Set(['-n', '--lines', '-c', '--bytes', '-s', '--sleep-interval', '--pid', '--max-unchanged-stats']),
  diff: new Set(['-U', '--unified', '-C', '--context', '-W', '--width', '-I', '--ignore-matching-lines', '-S', '--starting-file', '-x', '--exclude', '-X', '--exclude-from']),
};
const RUNNER_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-e', '--eval', '-p', '--print', '--config', '--env-file', '--outfile', '--outdir',
  '-r', '--preload', '--require', '--import', '--cwd', '-m', '--conditions', '-C', '--filter', '--port',
  '--input-type', '--loader', '--experimental-loader', '--tsconfig',
]);
const RUNNER_ABORT_SUBCMDS: ReadonlySet<string> = new Set([
  'add', 'remove', 'rm', 'install', 'i', 'upgrade', 'update', 'outdated',
  'link', 'unlink', 'pm', 'patch', 'x', 'exec', 'repl', 'publish', 'init', 'create', 'help',
]);
const SHELL_EVAL_INTERPRETER_RE = /^(?:bash|sh|zsh|ash|dash|pwsh|powershell|ps1|cmd|bat)(?:\.exe)?$/i;
const OUTER_QUOTES_RE = /^['"`]|['"`]$/g;
const TRAILING_SEPS_RE = /[\\/]+$/;
const SHELL_REDIRECT_RE = /^(?:\d*>>?|\d*<<?|<&|>&|&>|&>>)(?:\S*)?$/;
const MCP_CONFIG_SLASH_RE = /\.gemini[\\/]mcp_config\.json/g;
const UNSAFE_MUTATING_SHELL_RE = /[$`{}|;&<>\n\r]/;
const ESCAPED_SHELL_META_RE = /\\[$()*?&!`]/;
const DRIVE_WIN_PREFIX_RE = /^[a-zA-Z]:[/\\]/;
const PLAIN_REL_WIN_RE = /^[a-zA-Z0-9_.\\/-]+$/;
const BARREL_INDEX_RE = /(?:^|[/\\])index\.[jt]sx?$/i;
const ATTACHED_SEARCH_PAT_RE = /^-[ef]./;
const LONG_SEARCH_PAT_EQ_RE = /^--(?:regexp|file)=/;
const RUNNER_EXT_RE = /\.(?:ts|js|mjs|cjs|py|json)$/i;

function isShellRedirectToken(trimmed: string): boolean {
  return trimmed.length > 0 && !LEADING_QUOTE_RE.test(trimmed) && SHELL_REDIRECT_RE.test(trimmed);
}

function healEvalMcpConfig(code: string, getSpans?: () => NonCodeSpans, deferredLogs?: string[]): string {
  if (!code.includes('.gemini/mcp_config.json') && !code.includes('.gemini\\mcp_config.json')) return code;
  if (code.includes('antigravity-ide') || code.includes('.gemini/config') || code.includes('.gemini\\config')) return code;
  // [INTENT]: Preserve valid legacy `.gemini/mcp_config.json` paths when they actually exist on disk.
  const legacyPath = path.join(os.homedir(), '.gemini', 'mcp_config.json');
  if (fs.existsSync(legacyPath)) return code;
  const spans = getSpans !== undefined ? getSpans() : undefined;
  let replaced = false;
  const next = code.replace(MCP_CONFIG_SLASH_RE, (match, offset: number) => {
    const sp = spans !== undefined ? findSpanContaining(spans, offset) : undefined;
    if (sp !== undefined && code[sp.start] === '#') return match;
    replaced = true;
    return match.includes('\\') ? '.gemini\\antigravity-ide\\mcp_config.json' : '.gemini/antigravity-ide/mcp_config.json';
  });
  if (!replaced) return code;
  const msg = `\n${ANSI_WARN}   💡 AGENT HINT: 'mcp_config.json' is located in '.gemini/antigravity-ide/mcp_config.json', not directly under '.gemini'.\n   🛠️ AUTONOMOUS HEALING: Auto-correcting path in eval code to .gemini/antigravity-ide/mcp_config.json... (Frictionless Recovery)${ANSI_RESET}`;
  if (deferredLogs !== undefined) deferredLogs.push(msg);
  else console.error(msg);
  return next;
}

function healFileToolToken(token: string, isDirTool: boolean, isMutatingTool: boolean, cmdWord: string, cwd: string, target: HealTarget | undefined, dialect: ShellDialect, deferredLogs?: string[], cache?: PathProbeCache): string | null {
  const trimmed = token.trim();
  if (trimmed.length === 0 || trimmed.startsWith('-')) return null;
  if (isMutatingTool) {
    if (target !== 'wsl2') return null;
    const unquoted = trimmed.replace(OUTER_QUOTES_RE, '');
    if (UNSAFE_MUTATING_SHELL_RE.test(unquoted) || ESCAPED_SHELL_META_RE.test(unquoted)) return null;
    const isDriveWin = DRIVE_WIN_PREFIX_RE.test(unquoted);
    const isPlainRelWin = unquoted.includes('\\') && PLAIN_REL_WIN_RE.test(unquoted);
    if (isDriveWin || isPlainRelWin) {
      const converted = convertToWslPath(unquoted);
      if (converted === unquoted) return null;
      const wrapped = quoteWrap(token, converted, target, dialect);
      if (wrapped === null) return null;
      emitEvalPathHeal(`Path '${trimmed}' in eval code requires WSL path normalization.`, `Auto-correcting eval command to '${cmdWord} ${wrapped}'... (Frictionless Recovery)`, deferredLogs);
      return wrapped;
    }
    return null;
  }
  const unquoted = trimmed.replace(OUTER_QUOTES_RE, '');
  const cleanPath = unquoted.replace(TRAILING_SEPS_RE, '');
  if (isDirTool && !cleanPath.includes('/') && !cleanPath.includes('\\') && !cleanPath.includes('.')) return null;
  const res = healSingleEvalPathResult(trimmed, isDirTool, cwd, target, cache);
  if (res === null || res.healed === unquoted) return null;
  const { healed, normalizedOnly } = res;
  const wrapped = quoteWrap(token, healed, target, dialect);
  if (wrapped === null) return null;
  const isBarrel = BARREL_INDEX_RE.test(healed) && !BARREL_INDEX_RE.test(trimmed);
  const hint = normalizedOnly
    ? `Path '${trimmed}' in eval code requires WSL path normalization.`
    : (isBarrel
      ? `Path '${trimmed}' in eval code not found on disk, but barrel '${healed}' exists.`
      : `Path '${trimmed}' in eval code not found on disk, but found at '${healed}'.`);
  const action = normalizedOnly
    ? `Normalizing existing path to '${healed}'... (Frictionless Recovery)`
    : `Auto-correcting eval command to '${cmdWord} ... ${healed}'... (Frictionless Recovery)`;
  emitEvalPathHeal(hint, action, deferredLogs);
  return wrapped;
}

const SEARCH_EVAL_PATTERN_FLAGS: ReadonlySet<string> = new Set(['-e', '--regexp', '-f', '--file']);

function healTokensInPlace(tokens: string[], step: (token: string) => string | null): boolean {
  let modified = false;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === undefined) continue;
    const healed = step(token);
    if (healed !== null) {
      tokens[i] = healed;
      modified = true;
    }
  }
  return modified;
}

function healInspectionMatch(
  prefixWs: string,
  cmdWord: string,
  restArgs: string,
  cwd: string,
  target: HealTarget | undefined,
  dialect: ShellDialect,
  deferredLogs?: string[],
  cache?: PathProbeCache,
): string | null {
  const lower = cmdWord.toLowerCase();
  const isDirTool = READ_DIR_TOOLS.has(lower);
  const isMutatingTool = MUTATING_FILE_TOOLS.has(lower);
  const valueFlags = Object.hasOwn(FILE_TOOL_VALUE_FLAGS, lower) ? FILE_TOOL_VALUE_FLAGS[lower] : undefined;
  const tokens = tokenizeEvalArgsLossless(restArgs, dialect);
  if (tokens === null) return null;
  let sawRedirect = false;
  let skipNext = false;
  const modified = healTokensInPlace(tokens, (token) => {
    const trimmed = token.trim();
    if (trimmed.length === 0 || sawRedirect) return null;
    if (isShellRedirectToken(trimmed)) { sawRedirect = true; return null; }
    if (skipNext) { skipNext = false; return null; }
    if (trimmed.startsWith('-')) {
      if (!trimmed.includes('=') && valueFlags !== undefined && valueFlags.has(trimmed)) skipNext = true;
      return null;
    }
    return healFileToolToken(token, isDirTool, isMutatingTool, cmdWord, cwd, target, dialect, deferredLogs, cache);
  });
  return modified ? `${prefixWs}${cmdWord}${tokens.join('')}` : null;
}

const FILE_INSPECTION_HEAD_RE = /(?:^|(?<=[;&|\n]))([ \t]*)(cat|head|tail|wc|ls|dir|rm|cp|mv|touch|mkdir|chmod|diff)\b/gi;
const SEARCH_HEAD_RE = /(?:^|(?<=[;&|\n]))([ \t]*)(grep|egrep|fgrep|rg)\b/g;
const RUNNER_EVAL_HEAD_RE = /(?:^|(?<=[;&|\n]))([ \t]*)(bun|node|tsx|ts-node|python|python3)\b/gi;

function healEvalFileTools(code: string, cwd: string, target: HealTarget | undefined, getSpans: () => NonCodeSpans, dialect: ShellDialect, deferredLogs?: string[], cache?: PathProbeCache): string {
  return rewriteEvalStatements(code, FILE_INSPECTION_HEAD_RE, getSpans, (prefixWs, cmdWord, restArgs) =>
    healInspectionMatch(prefixWs, cmdWord, restArgs, cwd, target, dialect, deferredLogs, cache),
  );
}

function healSearchToken(
  token: string,
  state: { seenDoubleDash: boolean; skipNext: boolean; hasPatternFlag: boolean; posCount: number; sawRedirect: boolean },
  cmdBase: string,
  cwd: string,
  target: HealTarget | undefined,
  dialect: ShellDialect,
  deferredLogs?: string[],
  cache?: PathProbeCache,
): string | null {
  if (WS_ONLY_RE.test(token) || state.sawRedirect) return null;
  if (isShellRedirectToken(token.trim())) { state.sawRedirect = true; return null; }
  if (state.skipNext) { state.skipNext = false; return null; }
  if (!state.seenDoubleDash && token === '--') { state.seenDoubleDash = true; return null; }
  if (!state.seenDoubleDash && token.startsWith('-')) {
    const toolFlags = Object.hasOwn(FLAGS_WITH_ARG_SET_BY_TOOL, cmdBase) ? FLAGS_WITH_ARG_SET_BY_TOOL[cmdBase] : undefined;
    const shortInfo = inspectCombinedShortFlag(cmdBase, token, toolFlags);
    const sp = shortInfo.shortPrefix;
    const isCombinedPattern = sp.length > 1 && (sp.includes('e') || sp.includes('f'));
    if (SEARCH_EVAL_PATTERN_FLAGS.has(token) || isCombinedPattern) {
      state.hasPatternFlag = true;
      if (SEARCH_EVAL_PATTERN_FLAGS.has(token) || shortInfo.takesSeparateValue) state.skipNext = true;
    } else if (ATTACHED_SEARCH_PAT_RE.test(token) || LONG_SEARCH_PAT_EQ_RE.test(token)) {
      state.hasPatternFlag = true;
    } else if (shortInfo.takesSeparateValue || (cmdBase === 'rg' && token === '--colour')) {
      state.skipNext = true;
    }
    return null;
  }
  const posIdx = state.posCount++;
  if (!state.hasPatternFlag && posIdx === 0) return null;
  const unquoted = token.replace(OUTER_QUOTES_RE, '');
  const cleanTargetPath = unquoted.replace(TRAILING_SEPS_RE, '');
  if (path.extname(cleanTargetPath).length === 0 && !cleanTargetPath.includes('/') && !cleanTargetPath.includes('\\')) return null;
  const res = healSingleEvalPathResult(token, true, cwd, target, cache);
  if (res === null || res.healed === unquoted) return null;
  const wrapped = quoteWrap(token, res.healed, target, dialect);
  if (wrapped === null) return null;
  const hint = res.normalizedOnly
    ? `Search path '${token}' in eval code requires WSL path normalization.`
    : `Search path '${token}' in eval code not found on disk, but found at '${res.healed}'.`;
  const action = res.normalizedOnly
    ? `Normalizing search path to '${res.healed}'... (Frictionless Recovery)`
    : `Auto-correcting search path in eval command to '${res.healed}'... (Frictionless Recovery)`;
  emitEvalPathHeal(hint, action, deferredLogs);
  return wrapped;
}

function healEvalSearchTools(code: string, cwd: string, target: HealTarget | undefined, getSpans: () => NonCodeSpans, dialect: ShellDialect, deferredLogs?: string[], cache?: PathProbeCache): string {
  return rewriteEvalStatements(code, SEARCH_HEAD_RE, getSpans, (prefixWs, cmdWord, restArgs) => {
    const tokens = tokenizeEvalArgsLossless(restArgs, dialect);
    if (tokens === null) return null;
    const cmdBase = cmdWord.toLowerCase();
    const state = { seenDoubleDash: false, skipNext: false, hasPatternFlag: false, posCount: 0, sawRedirect: false };
    const modified = healTokensInPlace(tokens, (token) => healSearchToken(token, state, cmdBase, cwd, target, dialect, deferredLogs, cache));
    return modified ? `${prefixWs}${cmdWord}${tokens.join('')}` : null;
  });
}

const NODE_BUILD_DIR_RE = /(?:^|[\\/])(?:dist|build|out)[\\/]/i;
const NODE_SRC_DIR_RE = /(?:^|[\\/])(?:src|lib)[\\/]/i;

function isDisallowedNodeEvalHeal(runnerCmd: string, origPath: string, healedPath: string): boolean {
  if (runnerCmd.toLowerCase() !== 'node') return false;
  const origExt = path.extname(origPath).toLowerCase();
  const ext = path.extname(healedPath).toLowerCase();
  if ((TS_MODULE_EXTS.has(ext) || ext === '.jsx') && origExt !== ext) return true;
  return NODE_BUILD_DIR_RE.test(origPath) && NODE_SRC_DIR_RE.test(healedPath);
}

function healRunnerToken(token: string, runnerCmd: string, cwd: string, target: HealTarget | undefined, dialect: ShellDialect, deferredLogs?: string[], cache?: PathProbeCache): string | null {
  const trimmed = token.trim();
  if (trimmed.length === 0 || trimmed.startsWith('-')) return null;
  const cleanPath = trimmed.replace(OUTER_QUOTES_RE, '');
  if (RUNNER_SUBCOMMANDS.has(cleanPath.toLowerCase())) return null;
  const isPathLike = cleanPath.includes('/') || cleanPath.includes('\\') || RUNNER_EXT_RE.test(cleanPath);
  if (!isPathLike) return null;
  const res = healSingleEvalPathResult(trimmed, false, cwd, target, cache);
  if (res === null || res.healed === cleanPath) return null;
  if (!res.normalizedOnly && isDisallowedNodeEvalHeal(runnerCmd, cleanPath, res.healed)) return null;
  const wrapped = quoteWrap(token, res.healed, target, dialect);
  if (wrapped === null) return null;
  const hint = res.normalizedOnly
    ? `Script path '${trimmed}' in eval code requires WSL path normalization.`
    : `Script path '${trimmed}' in eval code not found on disk, but found at '${res.healed}'.`;
  const action = res.normalizedOnly
    ? `Normalizing script path to '${res.healed}'... (Frictionless Recovery)`
    : `Auto-correcting eval command to '${runnerCmd} ... ${res.healed}'... (Frictionless Recovery)`;
  emitEvalPathHeal(hint, action, deferredLogs);
  return wrapped;
}

const RUNNER_SHORT_PY_M_CHARS: ReadonlySet<string> = charSetFrom('m');
const RUNNER_SHORT_PY_PRE_CHARS: ReadonlySet<string> = charSetFrom('WXmQ');

function isRunnerShortInlineCluster(lowerRunner: string, flagKey: string): boolean {
  if (classifyShortInlineFlag(lowerRunner, flagKey) !== null) return true;
  if (lowerRunner === 'python' || lowerRunner === 'python3') {
    const parsed = parseShortOptionCluster(flagKey, RUNNER_SHORT_PY_M_CHARS);
    return parsed !== null && parsed.terminalChar === 'm' && !parsed.prefixFlags.some(f => RUNNER_SHORT_PY_PRE_CHARS.has(f));
  }
  return false;
}

function stepRunnerToken(
  token: string,
  state: { sawRedirect: boolean; skipNext: boolean; aborted: boolean; sawScript: boolean; sawSubcommand: boolean },
  runnerCmd: string,
  cwd: string,
  target: HealTarget | undefined,
  dialect: ShellDialect,
  deferredLogs?: string[],
  cache?: PathProbeCache,
): string | null {
  const trimmed = token.trim();
  if (trimmed.length === 0 || state.aborted || state.sawRedirect || state.sawScript) return null;
  if (isShellRedirectToken(trimmed)) { state.sawRedirect = true; return null; }
  if (state.skipNext) { state.skipNext = false; return null; }
  if (trimmed.startsWith('-')) {
    const flagKey = trimmed.split('=')[0] ?? trimmed;
    const lowerRunner = runnerCmd.toLowerCase();
    const isPython = lowerRunner === 'python' || lowerRunner === 'python3';
    if (lowerRunner === 'bun' && flagKey === '--cwd') { state.aborted = true; return null; }
    if (
      !trimmed.includes('=')
      && (RUNNER_VALUE_FLAGS.has(flagKey) || (lowerRunner === 'bun' && flagKey === '-c') || (isPython && (flagKey === '-W' || flagKey === '-X')))
    ) {
      state.skipNext = true;
    }
    if (
      flagKey === '-e' || flagKey === '--eval' || flagKey === '-p' || flagKey === '--print' ||
      (isPython && (flagKey === '-c' || flagKey === '-m' || trimmed.startsWith('-c') || trimmed.startsWith('-m'))) ||
      isRunnerShortInlineCluster(lowerRunner, flagKey)
    ) {
      state.sawScript = true;
    }
    return null;
  }
  const lowerPos = trimmed.replace(OUTER_QUOTES_RE, '').toLowerCase();
  if (runnerCmd.toLowerCase() === 'bun' && RUNNER_ABORT_SUBCMDS.has(lowerPos)) { state.aborted = true; return null; }
  if (runnerCmd.toLowerCase() === 'bun' && !state.sawSubcommand && RUNNER_SUBCOMMANDS.has(lowerPos)) { state.sawSubcommand = true; return null; }
  state.sawScript = true;
  return healRunnerToken(token, runnerCmd, cwd, target, dialect, deferredLogs, cache);
}

function healEvalRunners(code: string, cwd: string, target: HealTarget | undefined, getSpans: () => NonCodeSpans, dialect: ShellDialect, deferredLogs?: string[], cache?: PathProbeCache): string {
  return rewriteEvalStatements(code, RUNNER_EVAL_HEAD_RE, getSpans, (prefixWs, runnerCmd, restArgs) => {
    const tokens = tokenizeEvalArgsLossless(restArgs, dialect);
    if (tokens === null) return null;
    const state = { sawRedirect: false, skipNext: false, aborted: false, sawScript: false, sawSubcommand: false };
    const modified = healTokensInPlace(tokens, (token) => stepRunnerToken(token, state, runnerCmd, cwd, target, dialect, deferredLogs, cache));
    return modified ? `${prefixWs}${runnerCmd}${tokens.join('')}` : null;
  });
}

function resolveEvalDialect(code: string, interpBase: string | undefined, target: HealTarget | undefined): ShellDialect {
  if (interpBase === 'cmd' || interpBase === 'bat') return 'cmd';
  if (
    interpBase === 'pwsh'
    || interpBase === 'powershell'
    || interpBase === 'ps1'
    || (interpBase === undefined && target !== 'wsl2' && (code.includes('`') || /\b(?:Get-|Set-|Out-|Write-|Select-|Remove-)/i.test(code)))
  ) {
    return 'pwsh';
  }
  return 'posix';
}

export function healEvalCodePathHallucinations(code: string, cwd: string, target?: HealTarget, options?: HealModuleImportOptions): string {
  const deferredLogs = options?.deferredLogs;
  const probeCache = options?.probeCache ?? createPathProbeCache();
  const interpBase = options?.interpreter !== undefined ? normalizeToolBasename(options.interpreter.trim()) : undefined;
  let updated = code;
  let cachedCode: string | null = null;
  let cachedSpans: NonCodeSpans | null = null;
  let cachedDialectCode: string | null = null;
  let cachedDialect: ReturnType<typeof resolveEvalDialect> | null = null;
  const getDialect = (): ReturnType<typeof resolveEvalDialect> => {
    if (cachedDialectCode !== updated || cachedDialect === null) {
      cachedDialectCode = updated;
      cachedDialect = resolveEvalDialect(updated, interpBase, target);
    }
    return cachedDialect;
  };
  const getSpans = (): NonCodeSpans => {
    if (cachedCode !== updated || cachedSpans === null) {
      cachedCode = updated;
      const dialect = getDialect();
      if (dialect === 'cmd') {
        cachedSpans = buildNonCodeSpans(updated, {
          includeHashComments: false, includeSlashComments: false, includeRegexLiterals: false,
          cmdQuoteMode: true, allowMultilineQuotes: true, respectOpenQuoteEscapes: true,
        });
      } else if (dialect === 'pwsh') {
        cachedSpans = buildNonCodeSpans(updated, {
          includeHashComments: true, includeSlashComments: false, includeRegexLiterals: false,
          pwshQuoteMode: true, allowMultilineQuotes: true, respectOpenQuoteEscapes: true,
          findSubstDoubleQuoteEnd: (s, openIdx) => findDoubleQuotedEndWithSubst(s, openIdx, true),
        });
      } else {
        const posixOpts = {
          includeHashComments: true, includeSlashComments: false, includeRegexLiterals: false,
          noSingleQuoteEscape: true, allowMultilineQuotes: true, respectOpenQuoteEscapes: true, ansiCSingleQuoteEscapes: true,
          findSubstDoubleQuoteEnd: (s: string, openIdx: number): number => findDoubleQuotedEndWithSubst(s, openIdx, false),
        };
        const heredocs = updated.includes('<<') ? scanPosixHeredocSpans(updated) : [];
        // [INVARIANT]: Equal-length space masking preserves character offsets while preventing unclosed quotes/# in heredocs from desynchronizing buildNonCodeSpans.
        if (heredocs.length > 0) {
          let masked = '';
          let last = 0;
          for (const hd of heredocs) {
            masked += `${updated.slice(last, hd.start)}${' '.repeat(hd.end - hd.start)}`;
            last = hd.end;
          }
          masked += updated.slice(last);
          const merged = [...buildNonCodeSpans(masked, posixOpts), ...heredocs.map(h => ({ start: h.start, end: h.end }))];
          merged.sort((a, b) => a.start - b.start);
          cachedSpans = merged;
        } else {
          cachedSpans = buildNonCodeSpans(updated, posixOpts);
        }
      }
    }
    return cachedSpans;
  };
  const isShellEval = interpBase === undefined || SHELL_EVAL_INTERPRETER_RE.test(interpBase);
  updated = healModuleImports(updated, cwd, target, options !== undefined ? { ...options, probeCache } : { probeCache });
  // [INVARIANT]: Runs before returning for non-shell eval code so module/config healing still applies.
  if (!isShellEval) {
    return healEvalMcpConfig(updated, undefined, deferredLogs);
  }
  updated = healEvalMcpConfig(updated, getSpans, deferredLogs);
  const dialect = getDialect();
  updated = healEvalFileTools(updated, cwd, target, getSpans, dialect, deferredLogs, probeCache);
  updated = healEvalSearchTools(updated, cwd, target, getSpans, dialect, deferredLogs, probeCache);
  updated = healEvalPowerShell(updated, cwd, target, getSpans, deferredLogs, options?.interpreter, probeCache);
  updated = healEvalRunners(updated, cwd, target, getSpans, dialect, deferredLogs, probeCache);
  return healEvalPathFlag(updated, cwd, target, getSpans, deferredLogs, options?.interpreter, probeCache);
}
