// @ts-nocheck
import path from 'node:path';
import { classifyJsInlineShortFlag } from './argv/shell-cli-parsers.js';

export type ValidationLockKind = 'build' | 'typecheck' | 'playwright' | 'full-lint' | 'full-test' | 'check';
export interface ValidationClassification { kind: ValidationLockKind; label: string; }

const RUNNER_CMDS = new Set(['pnpm', 'pnpx', 'bun', 'bunx', 'npm', 'npx', 'yarn']);
const RUNNER_VALUE_FLAGS = new Set(['-C', '--dir', '--cwd', '--prefix', '--filter', '-F', '--filter-prod', '--workspace-concurrency', '--test-pattern', '-c', '--call', '--userconfig', '-p', '--package', '--store-dir', '--loglevel', '--reporter', '--env-file', '--preload', '--config', '--tsconfig-override', '--define', '--registry', '--cache', '--globalconfig', '--mutex', '--network-timeout', '--conditions']);
const NPM_RUNNER_VALUE_FLAGS = new Set([...RUNNER_VALUE_FLAGS, '-w', '--workspace']);
const BUN_RUNNER_VALUE_FLAGS = new Set([...RUNNER_VALUE_FLAGS, '-r', '-d', '-L', '--loader', '--port', '--shell', '--elide-lines', '--console-depth', '--main-fields', '--extension-order', '--jsx', '--jsx-factory', '--jsx-fragment', '--jsx-import-source', '--user-agent']);
const NODE_VALUE_FLAGS = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '--conditions', '-C', '--input-type', '--env-file', '--env-file-if-exists', '--title', '-e', '--eval', '-p', '--print', '--diagnostic-dir', '--icu-data-dir', '--redirect-warnings', '--report-directory', '--report-dir', '--report-filename', '--report-signal', '--dns-result-order', '--disable-warning', '--max-http-header-size', '--max-old-space-size', '--max-old-space-size-percentage', '--heapsnapshot-signal', '--heapsnapshot-near-heap-limit', '--max-semi-space-size', '--cpu-prof-interval', '--cpu-prof-dir', '--cpu-prof-name', '--heap-prof-dir', '--heap-prof-name', '--heap-prof-interval', '--tls-cipher-list', '--secure-heap', '--secure-heap-min', '--tls-keylog', '--localstorage-file', '--snapshot-blob', '--build-snapshot-config', '--experimental-sea-config', '--watch-kill-signal', '--unhandled-rejections', '--trace-event-categories', '--trace-event-file-pattern', '--debug-port', '--v8-pool-size', '--import-map', '--openssl-config', '--watch-path', '--experimental-policy', '--policy-integrity']);
const DIRECT_NODE_TOOLS = new Set(['tsc', 'tsup', 'vitest', 'playwright', 'eslint', 'esbuild', 'vite', 'next']);
const CODE_FILE_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;
const ESLINT_VALUE_FLAGS = new Set(['-c', '--config', '-f', '--format', '--ext', '--rulesdir', '-o', '--output-file', '--cache-location', '--cache-strategy', '--parser', '--parser-options', '--plugin', '--rule', '--env', '--global', '--resolve-plugins-relative-to', '--ignore-path', '--ignore-pattern', '--max-warnings']);
export const TEST_VALUE_FLAGS = new Set(['-c', '--config', '--configLoader', '--config-loader', '--project', '--reporter', '--reporters', '--reporter-outfile', '-r', '-t', '--test-name-pattern', '--testNamePattern', '--shard', '--timeout', '--test-timeout', '--testTimeout', '--hook-timeout', '--hookTimeout', '--teardown-timeout', '--teardownTimeout', '--bail', '--maxWorkers', '--minWorkers', '--max-workers', '--min-workers', '--maxThreads', '--minThreads', '--max-threads', '--min-threads', '--concurrency', '--maxConcurrency', '--environment', '--environmentOptions', '--environment-options', '--env', '--root', '--dir', '--cwd', '--mode', '--outputFile', '--output-file', '--pool', '--preload', '--tsconfig', '--filter', '-n', '--exclude', '--include', '--rerun-each', '--max-concurrency', '--retry', '--seed', '--sequence.seed', '--sequence.hooks', '--sequence.setupFiles', '--sequence.groupOrder', '--slowTestThreshold', '--slow-test-threshold', '--coverage.provider', '--coverage.reporter', '--coverage-reporter', '--coverage-dir', '--coverage.reportsDirectory', '--coverage.include', '--coverage.exclude', '--coverage.extension', '--coverage.processingConcurrency', '--coverage.thresholds.lines', '--coverage.thresholds.statements', '--coverage.thresholds.functions', '--coverage.thresholds.branches', '--browser.name', '--browser.provider', '--setupFiles', '--changed', '--diff', '--merge-reports', '--mergeReports', '--typecheck.tsconfig', '--typecheck.checker', '--execArgv', '--attachments', '--expect.poll.interval', '--expect.poll.timeout', '--inspect-port', '--inspectPort', '--env-file', '--tsconfig-override', '--grep', '-g', '--grep-invert', '-gv', '--workers', '-j', '--trace', '--output', '--repeat-each', '--max-failures', '-d', '--define', '--conditions', '-L', '--loader', '--port', '--shell', '--elide-lines', '--console-depth', '--main-fields', '--extension-order', '--jsx', '--jsx-factory', '--jsx-fragment', '--jsx-import-source', '--user-agent']);
const VITE_NEXT_VALUE_FLAGS = new Set(['-c', '--config', '-m', '--mode', '--base', '--outDir', '--logLevel', '-l', '-H', '--hostname', '-p', '--port', '--root', '--assetsDir']);

const E2E_TOOL_RE = /^pretest:e2e$|^test:e2e(?::.*)?$|^test-e2e(?:-.*)?$/;
const BUILD_TOOL_RE = /^(?:build(?::.*|-.*)?|compile)$/;
const TYPECHECK_TOOL_RE = /^typecheck(?::.*|-.*)?$/;
const LINT_TOOL_RE = /^lint(?::.*|-.*)?$/;
const TEST_BENCH_TOOL_RE = /^(?:test(?::(?:coverage|unit|integration|vendor|zod|all))?|bench)$/;

function normalizeCmdBasename(rawCmd: string): string {
  return path.basename(rawCmd.trim()).toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, '');
}

const OPTIONAL_NUMERIC_VAL_RE = /^\d+$/;
const OPTIONAL_HOST_PORT_RE = /^(?:(?:\[[^\]]+\]|[^/\\:\s]+):)?\d+$/;
const OPTIONAL_PORT_FLAGS = new Set(['--api', '--inspect', '--inspect-brk', '--inspectBrk']);

// [INTENT]: Classify optional-value forms of `--parallel` (digits only) and `--api`/`--inspect*` (`[host:]port`)
// [INVARIANT]: Excluded from `TEST_VALUE_FLAGS` so bare flags do not consume subcommands (`run`) or positional test targets.
export function isOptionalTestFlagValue(flag: string, nextToken: string | undefined): boolean {
  if (nextToken === undefined || nextToken.startsWith('-')) return false;
  if (flag === '--parallel') return OPTIONAL_NUMERIC_VAL_RE.test(nextToken);
  if (OPTIONAL_PORT_FLAGS.has(flag)) return OPTIONAL_HOST_PORT_RE.test(nextToken);
  return false;
}

export function skipLeadingFlags(
  args: readonly string[],
  startIdx: number,
  valueFlags: ReadonlySet<string>,
  optionalValueCheck?: (flag: string, nextToken: string | undefined) => boolean,
): number {
  let i = startIdx;
  while (i < args.length) {
    const token = args[i];
    if (token === undefined || token === '--' || !token.startsWith('-')) return i;
    i += !token.includes('=') && (valueFlags.has(token) || (optionalValueCheck?.(token, args[i + 1]) ?? false)) ? 2 : 1;
  }
  return args.length;
}

function unwrapNestedBin(bin: string, rest: readonly string[], depth: number): { tool: string; rest: readonly string[] } | null {
  const baseName = normalizeCmdBasename(bin);
  const atIdx = baseName.indexOf('@');
  const normBin = (atIdx > 0 ? baseName.slice(0, atIdx) : baseName).replace(/\.(?:mjs|cjs|js)$/i, '');
  if (normBin === 'node' || RUNNER_CMDS.has(normBin)) return unwrapRunnerCommand(normBin, rest, depth + 1);
  return { tool: normBin, rest };
}

function resolveRunScriptTarget(scriptName: string | undefined, restArgs: readonly string[], depth: number): { tool: string; rest: readonly string[] } | null {
  if (scriptName === undefined || scriptName.length === 0) return null;
  const normScript = normalizeCmdBasename(scriptName).replace(/\.(?:mjs|cjs|js)$/i, '');
  if (normScript === 'node' || RUNNER_CMDS.has(normScript) || scriptName.includes('/') || scriptName.includes('\\')) return unwrapNestedBin(scriptName, restArgs, depth);
  return { tool: scriptName, rest: restArgs };
}

const INLINE_EVAL_FLAGS = new Set(['-e', '--eval', '-p', '--print']);

function isInlineEvalFlag(token: string, runtime?: 'bun' | 'node'): boolean {
  if (INLINE_EVAL_FLAGS.has(token)) return true;
  const eqIdx = token.indexOf('=');
  if (eqIdx > 0 && INLINE_EVAL_FLAGS.has(token.slice(0, eqIdx))) return true;
  return runtime !== undefined && classifyJsInlineShortFlag(runtime, token) !== null;
}

function hasLeadingInlineEvalFlag(args: readonly string[], valueFlags: ReadonlySet<string>, runtime?: 'bun' | 'node'): boolean {
  let i = 0;
  while (i < args.length) {
    const token = args[i];
    if (token === undefined || token === '--' || !token.startsWith('-')) return false;
    if (isInlineEvalFlag(token, runtime)) return true;
    i += !token.includes('=') && valueFlags.has(token) ? 2 : 1;
  }
  return false;
}

function unwrapNodeInvocation(args: readonly string[], depth: number): { tool: string; rest: readonly string[] } | null {
  let idx = 0;
  while (idx < args.length) {
    const token = args[idx];
    if (token === undefined) return null;
    if (token === '--') { idx += 1; break; }
    if (isInlineEvalFlag(token, 'node')) return null;
    if (token === '--run') return resolveRunScriptTarget(args[idx + 1], args.slice(idx + 2), depth);
    if (token.startsWith('--run=')) return resolveRunScriptTarget(token.slice(6), args.slice(idx + 1), depth);
    if (!token.startsWith('-')) break;
    idx += !token.includes('=') && NODE_VALUE_FLAGS.has(token) ? 2 : 1;
  }
  const script = args[idx];
  if (script === undefined) return null;
  const scriptBase = path.basename(script).toLowerCase().replace(/\.(?:mjs|cjs|js)$/i, '');
  return DIRECT_NODE_TOOLS.has(scriptBase) ? { tool: scriptBase, rest: args.slice(idx + 1) } : null;
}

export function unwrapRunnerCommand(cmd: string, args: readonly string[], depth = 0): { tool: string; rest: readonly string[] } | null {
  if (depth > 4) return null;
  const base = normalizeCmdBasename(cmd);
  if (base === 'node') return unwrapNodeInvocation(args, depth);
  if (!RUNNER_CMDS.has(base)) return { tool: base, rest: args };
  const runnerFlags = base === 'bun' ? BUN_RUNNER_VALUE_FLAGS : (base === 'npm' ? NPM_RUNNER_VALUE_FLAGS : RUNNER_VALUE_FLAGS);
  if (base === 'bun' && hasLeadingInlineEvalFlag(args, runnerFlags, 'bun')) return null;
  const idx = skipLeadingFlags(args, 0, runnerFlags);
  const first = args[idx];
  if (first === undefined) return null;
  if (base === 'yarn' && first === 'workspace' && idx + 2 < args.length) {
    return unwrapRunnerCommand('yarn', args.slice(idx + 2), depth + 1);
  }
  if ((base === 'pnpm' && (first === 'exec' || first === 'dlx')) || (base === 'yarn' && (first === 'exec' || first === 'dlx')) || (base === 'npm' && first === 'exec') || (base === 'bun' && first === 'x')) {
    let toolIdx = skipLeadingFlags(args, idx + 1, runnerFlags);
    if (args[toolIdx] === '--') toolIdx += 1;
    const bin = args[toolIdx];
    return bin !== undefined ? unwrapNestedBin(bin, args.slice(toolIdx + 1), depth) : null;
  }
  if (base === 'npx' || base === 'pnpx' || base === 'bunx') {
    let binIdx = idx;
    let bin = first;
    if (bin === '--') {
      binIdx = idx + 1;
      bin = args[binIdx] ?? '';
      if (bin.length === 0) return null;
    }
    return unwrapNestedBin(bin, args.slice(binIdx + 1), depth);
  }
  if (first === 'run' || first === 'run-script') {
    let scriptIdx = skipLeadingFlags(args, idx + 1, runnerFlags);
    if (args[scriptIdx] === '--') scriptIdx += 1;
    return resolveRunScriptTarget(args[scriptIdx], args.slice(scriptIdx + 1), depth);
  }
  if ((base === 'npm' || base === 'pnpm') && (first === 't' || first === 'tst')) return { tool: 'test', rest: args.slice(idx + 1) };
  if (base === 'bun' && first === 'test') return { tool: 'bun-test', rest: args.slice(idx + 1) };
  if (first.includes('/') || first.includes('\\')) return unwrapNestedBin(first, args.slice(idx + 1), depth);
  return { tool: first, rest: args.slice(idx + 1) };
}

function hasPositionalTargetPaths(
  args: readonly string[],
  valueFlags: ReadonlySet<string>,
  requireCodeExt: boolean,
  optionalValueCheck?: (flag: string, nextToken: string | undefined) => boolean,
): boolean {
  let i = 0;
  let seenDoubleDash = false;
  let matchedCount = 0;
  while (i < args.length) {
    const token = args[i];
    if (token === undefined) break;
    if (!seenDoubleDash && token === '--') { seenDoubleDash = true; i += 1; continue; }
    if (!seenDoubleDash && token.startsWith('-')) {
      i += !token.includes('=') && (valueFlags.has(token) || (optionalValueCheck?.(token, args[i + 1]) ?? false)) ? 2 : 1;
      continue;
    }
    if (token.includes('*') || token.includes('?')) return false;
    if (requireCodeExt) {
      // [INVARIANT]: Mixed directory + file eslint runs (e.g. `eslint src/ foo.test.ts`) lint an entire directory tree and must acquire `full-lint`.
      if (!CODE_FILE_EXT_RE.test(token)) return false;
      matchedCount += 1;
    } else {
      const normTok = path.posix.normalize(token.replace(/\\/g, '/')).replace(/\/+$/, '') || '.';
      if (normTok === '.' || normTok === '..' || normTok === '*' || normTok === '**' || normTok === './*' || normTok === '**/*') return false;
      matchedCount += 1;
    }
    i += 1;
  }
  return matchedCount > 0;
}

/** [INTENT]: Classify whether a command requires per-repo validation serialization or can run lock-free. */
export function classifyValidationCommand(cmd: string, args: readonly string[]): ValidationClassification | null {
  const unwrapped = unwrapRunnerCommand(cmd, args);
  if (unwrapped === null) return null;
  const { tool, rest } = unwrapped;
  const lowerTool = tool.toLowerCase();

  if (lowerTool === 'playwright') {
    const subIdx = skipLeadingFlags(rest, 0, TEST_VALUE_FLAGS, isOptionalTestFlagValue);
    return rest[subIdx] === 'test' ? { kind: 'playwright', label: tool } : null;
  }
  if (E2E_TOOL_RE.test(lowerTool)) return { kind: 'playwright', label: tool };
  if (lowerTool === 'tsc') return rest.some((a) => a === '-b' || a === '--build' || a.startsWith('--build=')) ? { kind: 'build', label: 'tsc -b' } : { kind: 'typecheck', label: 'tsc' };
  if (lowerTool === 'tsup' || lowerTool === 'esbuild') return { kind: 'build', label: lowerTool };
  if (lowerTool === 'vite' || lowerTool === 'next') return rest[skipLeadingFlags(rest, 0, VITE_NEXT_VALUE_FLAGS)] === 'build' ? { kind: 'build', label: `${lowerTool} build` } : null;
  if (lowerTool === 'eslint') return hasPositionalTargetPaths(rest, ESLINT_VALUE_FLAGS, true) ? null : { kind: 'full-lint', label: 'eslint' };
  if (lowerTool === 'bun-test') return hasPositionalTargetPaths(rest, TEST_VALUE_FLAGS, false, isOptionalTestFlagValue) ? null : { kind: 'full-test', label: 'bun test' };
  if (lowerTool === 'vitest') {
    const subIdx = skipLeadingFlags(rest, 0, TEST_VALUE_FLAGS, isOptionalTestFlagValue);
    const sub = rest[subIdx];
    if (sub === 'bench') return { kind: 'full-test', label: 'vitest bench' };
    if (sub === 'typecheck') return { kind: 'typecheck', label: 'vitest typecheck' };
    const targetArgs = sub === 'run' || sub === 'watch' || sub === 'dev' ? rest.slice(subIdx + 1) : rest;
    return hasPositionalTargetPaths(targetArgs, TEST_VALUE_FLAGS, false, isOptionalTestFlagValue) ? null : { kind: 'full-test', label: 'vitest' };
  }
  if (BUILD_TOOL_RE.test(lowerTool)) return { kind: 'build', label: tool };
  if (TYPECHECK_TOOL_RE.test(lowerTool)) return { kind: 'typecheck', label: tool };
  if (LINT_TOOL_RE.test(lowerTool)) return { kind: 'full-lint', label: tool };
  if (TEST_BENCH_TOOL_RE.test(lowerTool)) return { kind: 'full-test', label: tool };
  if (lowerTool === 'check') return { kind: 'check', label: 'check' };
  return null;
}
