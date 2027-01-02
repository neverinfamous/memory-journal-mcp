// @ts-nocheck
import path from 'node:path';
import { classifyShortInlineFlag } from '../argv/shell-cli-parsers.js';
import { convertToWindowsPath } from '../command-utils.js';
import { configureCwdModuleResolution, rewriteInlineScriptToTempFile } from '../inline-script-healer.js';
import { hasUnsafeWin32PathSyntax } from '../path-safety.js';
import type { ExecutionContext } from './types.js';

const INLINE_INTERPRETER_SET: ReadonlySet<string> = new Set(['node', 'bun', 'python', 'python3', 'tsx', 'ts-node']);
const WIN_SCRIPT_EXT_RE = /\.(?:exe|cmd|bat)$/i;
const GEMINI_SCRATCH_RE = /[\\/]\.gemini[\\/][^\\/]+[\\/]brain[\\/]/i;
const INLINE_WIN_MNT_RE = /^\/?mnt\/[a-zA-Z](?:\/|$)/i;
const INLINE_NON_HOST_MNT_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/i;

const JS_INLINE_FLAG_SET: ReadonlySet<string> = new Set(['-e', '-p', '--eval', '--print']);
const NODE_INLINE_VAL_FLAGS: ReadonlySet<string> = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader',
  '-C', '--conditions', '--input-type', '--env-file', '--env-file-if-exists',
  '--title', '--diagnostic-dir', '--icu-data-dir', '--redirect-warnings',
  '--report-directory', '--report-filename', '--report-signal',
  '--dns-result-order', '--disable-warning', '--max-http-header-size',
  '--max-old-space-size', '--heapsnapshot-signal', '--heapsnapshot-near-heap-limit',
  '--max-semi-space-size', '--cpu-prof-interval', '--openssl-config',
  '--watch-path', '--experimental-policy', '--policy-integrity',
]);
const BUN_INLINE_VAL_FLAGS: ReadonlySet<string> = new Set([
  '-r', '--preload', '--conditions', '--env-file', '--cwd', '--config', '-c',
  '--filter', '--port', '--shell', '--elide-lines', '--define', '-L',
  '--main-fields', '--extension-order', '--jsx', '--jsx-factory', '--jsx-fragment',
  '--jsx-import-source', '--user-agent',
]);
const TSX_INLINE_VAL_FLAGS: ReadonlySet<string> = new Set([
  '-r', '--require', '--import', '--tsconfig', '--tsconfig-override', '--conditions', '--env-file',
]);
const TSNODE_INLINE_VAL_FLAGS: ReadonlySet<string> = new Set([
  '-r', '--require', '-P', '--project', '-O', '--compiler-options',
]);
const PY_INLINE_VAL_FLAGS: ReadonlySet<string> = new Set([
  '-W', '-X', '--check-hash-based-pycs', '-Q',
]);
const INLINE_PRE_VALUE_FLAGS_BY_INTERPRETER: Record<string, ReadonlySet<string>> = {
  node: NODE_INLINE_VAL_FLAGS,
  bun: BUN_INLINE_VAL_FLAGS,
  tsx: TSX_INLINE_VAL_FLAGS,
  'ts-node': TSNODE_INLINE_VAL_FLAGS,
  python: PY_INLINE_VAL_FLAGS,
  python3: PY_INLINE_VAL_FLAGS,
};

function hasPyInlineFlag(arg: string): boolean {
  return arg === '-c' || arg === '--command' || arg.startsWith('--command=') || classifyShortInlineFlag('python', arg) !== null;
}

// [SIDE-EFFECT]: Writes temp scripts, mutates `ctx.args`/`ctx.envOverrides`/`ctx.payload.args`; skips host probes for unsafe or non-host POSIX paths.
export function rewriteInlineInterpreterScripts(ctx: ExecutionContext, isCommand: boolean, originalCmd: string): void {
  if (!isCommand) return;
  const interpreterName = originalCmd.replace(WIN_SCRIPT_EXT_RE, '').toLowerCase();
  if (!INLINE_INTERPRETER_SET.has(interpreterName)) return;
  const isPython = interpreterName === 'python' || interpreterName === 'python3';
  const valFlags = Object.hasOwn(INLINE_PRE_VALUE_FLAGS_BY_INTERPRETER, interpreterName)
    ? INLINE_PRE_VALUE_FLAGS_BY_INTERPRETER[interpreterName]
    : undefined;
  let hasInlineFlag = false;
  let hasExternalScratchScript = false;
  let stopInlineFlagScan = false;
  for (let i = 0; i < ctx.args.length; i++) {
    const arg = ctx.args[i];
    if (arg === undefined) continue;
    if (!hasExternalScratchScript && GEMINI_SCRATCH_RE.test(arg)) hasExternalScratchScript = true;
    if (!stopInlineFlagScan && !hasInlineFlag) {
      if (arg === '--') { stopInlineFlagScan = true; continue; }
      if (isPython && arg.startsWith('-m')) { stopInlineFlagScan = true; continue; }
      const matchedInline = isPython
        ? hasPyInlineFlag(arg)
        : (JS_INLINE_FLAG_SET.has(arg) || arg.startsWith('--eval=') || arg.startsWith('--print=') || classifyShortInlineFlag(interpreterName, arg) !== null);
      if (matchedInline) { hasInlineFlag = true; continue; }
      if (!arg.includes('=') && valFlags?.has(arg) === true) {
        if (i + 1 < ctx.args.length && !hasExternalScratchScript && GEMINI_SCRATCH_RE.test(ctx.args[i + 1] ?? '')) {
          hasExternalScratchScript = true;
        }
        i++;
        continue;
      }
      if (!arg.startsWith('-')) stopInlineFlagScan = true;
    }
    if (hasInlineFlag && hasExternalScratchScript) break;
  }
  if (!hasInlineFlag && !hasExternalScratchScript) return;
  const { cwd, skipHostProbe } = resolveInlineCwd(ctx, interpreterName);
  if (hasInlineFlag) {
    const rewritten = rewriteInlineScriptToTempFile({
      interpreterName,
      args: ctx.args,
      envOverrides: ctx.envOverrides,
      cwd,
      skipHostProbe,
      ...(ctx.payload.target !== undefined ? { target: ctx.payload.target } : {}),
      ...(ctx.payload.env !== undefined ? { payloadEnv: ctx.payload.env } : {}),
      onSync: () => {
        if ('command' in ctx.payload) ctx.payload.args = ctx.args;
      },
    });
    if (rewritten !== null) {
      if ('command' in ctx.payload) {
        ctx.payload.args = ctx.args;
      }
      return;
    }
  }
  if (skipHostProbe || isPython || !hasExternalScratchScript) return;
  configureCwdModuleResolution(ctx.envOverrides, cwd, interpreterName, ctx.payload.target, ctx.payload.env);
}

function normalizeHostMntPath(raw: string): string {
  return process.platform === 'win32' && INLINE_WIN_MNT_RE.test(raw) ? convertToWindowsPath(raw) : raw;
}

function extractBunCwdArg(args: readonly string[]): string | undefined {
  let lastCwd: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--' || JS_INLINE_FLAG_SET.has(a) || a.startsWith('--eval=') || a.startsWith('--print=') || classifyShortInlineFlag('bun', a) !== null) break;
    if (a.startsWith('--cwd=')) { lastCwd = a.slice('--cwd='.length).trim(); continue; }
    if (a === '--cwd' && args[i + 1] !== undefined) { lastCwd = args[++i]?.trim(); continue; }
    if (BUN_INLINE_VAL_FLAGS.has(a)) { i++; continue; }
    if (!a.startsWith('-')) break;
  }
  return lastCwd;
}

function resolveInlineCwd(ctx: ExecutionContext, interpreterName: string): { cwd: string; skipHostProbe: boolean } {
  const payloadCwd = ctx.payload.cwd?.trim();
  const ctxCwd = ctx.cwd?.trim();
  const isNonHostPosixPath = (p: string | undefined): boolean => process.platform === 'win32'
    && p !== undefined && ((p.startsWith('/') && !INLINE_NON_HOST_MNT_RE.test(p)) || p.startsWith('~'));
  const isUnsafeOrNonHost = (p: string | undefined): boolean =>
    p !== undefined && p.length > 0 && (hasUnsafeWin32PathSyntax(p) || isNonHostPosixPath(p));
  if (isUnsafeOrNonHost(payloadCwd)) return { cwd: process.cwd(), skipHostProbe: true };
  let baseCwd: string;
  if (payloadCwd !== undefined && payloadCwd.length > 0) {
    baseCwd = path.resolve(normalizeHostMntPath(payloadCwd));
  } else if (ctxCwd !== undefined && ctxCwd.length > 0) {
    if (isUnsafeOrNonHost(ctxCwd)) return { cwd: process.cwd(), skipHostProbe: true };
    baseCwd = path.resolve(normalizeHostMntPath(ctxCwd));
  } else {
    baseCwd = process.cwd();
  }
  if (hasUnsafeWin32PathSyntax(baseCwd)) return { cwd: process.cwd(), skipHostProbe: true };
  if (interpreterName === 'bun') {
    const bunCwd = extractBunCwdArg(ctx.args);
    if (bunCwd !== undefined && bunCwd.length > 0) {
      if (isUnsafeOrNonHost(bunCwd)) return { cwd: process.cwd(), skipHostProbe: true };
      const resolvedBunCwd = path.resolve(baseCwd, normalizeHostMntPath(bunCwd));
      if (hasUnsafeWin32PathSyntax(resolvedBunCwd)) return { cwd: process.cwd(), skipHostProbe: true };
      return { cwd: resolvedBunCwd, skipHostProbe: false };
    }
  }
  return { cwd: baseCwd, skipHostProbe: false };
}
