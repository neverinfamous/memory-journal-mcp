// @ts-nocheck
import path from 'node:path';
import { isCanonicalAgentExecPath } from './commit-script-resolver.js';

const NESTED_DISALLOWED_EXACT = new Set([
  '--preload', '-r', '--require', '--import', '--loader', '--experimental-loader',
  '--env-file', '--env-file-if-exists', '--openssl-config', '--snapshot-blob', '--tls-keylog', '--localstorage-file',
  '--config', '--config-file', '--experimental-config-file', '--experimental-default-config-file',
  '--build-sea', '--experimental-sea-config', '--build-snapshot-config', '--vfs-load', '--experimental-vfs', '--experimental-package-map',
  '--cwd', '--dir', '-C', '--prefix', '-e', '--eval', '-p', '--print', '--package', '--run',
  '-i', '--interactive', '-c', '--call', '-d', '--define', '--tsconfig', '--tsconfig-override',
  '--inspect', '--inspect-brk', '--inspect-wait', '--inspect-port', '--debug-port',
  '--watch', '--watch-path', '--hot', '--redirect-warnings', '--test', '--test-global-setup', '--test-reporter', '--test-reporter-destination',
]);

const NESTED_RUNNER_VALUE_FLAGS = new Set([
  '--filter', '-F', '--conditions',
  '--title', '--disable-warning', '--dns-result-order', '--max-old-space-size', '--max-http-header-size',
  '--heapsnapshot-signal', '--heapsnapshot-near-heap-limit', '--input-type', '--diagnostic-dir', '--icu-data-dir',
  '--report-directory', '--report-filename', '--report-signal', '--secure-heap', '--secure-heap-min',
  '--tls-cipher-list', '--port', '--shell', '--elide-lines', '-L', '--main-fields',
  '--extension-order', '--jsx', '--jsx-factory', '--jsx-fragment', '--jsx-import-source', '--user-agent',
]);

export const NESTED_SAFE_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '--no-warnings', '--no-deprecation', '--no-experimental-fetch', '--experimental-strip-types', '--no-experimental-strip-types',
  '--experimental-transform-types', '--smol', '--bun', '--no-install', '--preserve-symlinks', '--preserve-symlinks-main',
  '--no-addons', '--enable-source-maps', '--yes', '-y', '--silent', '-s', '--quiet', '-q', '--frozen-lockfile', '--prefer-offline', '--offline',
]);

export const NESTED_NODE_ONLY_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--max-old-space-size', '--max-http-header-size', '--dns-result-order', '--disable-warning', '--title',
]);

export const NESTED_SAFE_VALUE_FLAGS: ReadonlySet<string> = new Set(['--conditions']);
const NESTED_JS_PRINT_RUNNERS = new Set(['bun', 'bun.exe', 'node', 'node.exe', 'tsx', 'tsx.cmd', 'ts-node', 'ts-node.cmd']);
const NESTED_SHORT_UNSAFE_RE = /[epric]/i;

export function isNestedAgentExecArgs(cmdBasename: string, args: readonly string[], cwd: string): boolean {
  const outerBase = path.basename(cmdBasename).toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, '');
  const isDirectJs = outerBase === 'node' || outerBase === 'tsx' || outerBase === 'ts-node';
  const isPkgExec = outerBase === 'npx' || outerBase === 'pnpx' || outerBase === 'bunx';
  const isPm = outerBase === 'pnpm' || outerBase === 'npm' || outerBase === 'yarn';
  if (!isDirectJs && outerBase !== 'bun' && !isPkgExec && !isPm) return false;
  let sawSubcmd = false, sawInnerRunner = false, sawFilter = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--' || a === '-') return false;
    const eqIdx = a.indexOf('=');
    const rawFlag = eqIdx === -1 ? a : a.slice(0, eqIdx);
    const lowFlag = rawFlag.toLowerCase();
    const normFlag = lowFlag.startsWith('--') ? `--${lowFlag.slice(2).replaceAll('_', '-')}` : lowFlag;
    if (NESTED_DISALLOWED_EXACT.has(rawFlag) || NESTED_DISALLOWED_EXACT.has(normFlag) || normFlag.startsWith('--inspect-')) return false;
    if (a.startsWith('-') && !a.startsWith('--') && a.length >= 2) {
      const shortTail = a.slice(1);
      if (NESTED_SHORT_UNSAFE_RE.test(shortTail) || shortTail.includes('d')) return false;
    }
    const isPnpmFilter = outerBase === 'pnpm' && (rawFlag === '--filter' || normFlag === '--filter' || rawFlag === '-F');
    const isSafeVal = ((isDirectJs || outerBase === 'bun' || eqIdx !== -1) && (NESTED_SAFE_VALUE_FLAGS.has(rawFlag) || NESTED_SAFE_VALUE_FLAGS.has(normFlag)))
      || ((outerBase === 'node' || eqIdx !== -1) && (NESTED_NODE_ONLY_VALUE_FLAGS.has(rawFlag) || NESTED_NODE_ONLY_VALUE_FLAGS.has(normFlag)));
    if (isSafeVal || isPnpmFilter || NESTED_RUNNER_VALUE_FLAGS.has(a) || NESTED_RUNNER_VALUE_FLAGS.has(normFlag)) {
      if (!isSafeVal && !isPnpmFilter) return false;
      if (isPnpmFilter) sawFilter = true;
      if (eqIdx === -1) i++;
      continue;
    }
    if (a.startsWith('-')) {
      if (eqIdx === -1 && (NESTED_SAFE_BOOL_FLAGS.has(rawFlag) || NESTED_SAFE_BOOL_FLAGS.has(normFlag))) continue;
      return false;
    }
    if (!sawSubcmd && ((outerBase === 'bun' && lowFlag === 'run') || (isPm && (lowFlag === 'exec' || lowFlag === 'dlx')))) { sawSubcmd = true; continue; }
    const base = path.basename(a).toLowerCase();
    if (!sawInnerRunner && (isPkgExec || (isPm && sawSubcmd)) && NESTED_JS_PRINT_RUNNERS.has(base)) { sawInnerRunner = true; continue; }
    return (base === 'agent-exec.ts' || base === 'agent-exec.js') && (!sawFilter || path.isAbsolute(a)) && isCanonicalAgentExecPath(a, cwd);
  }
  return false;
}
