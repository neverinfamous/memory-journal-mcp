// @ts-nocheck
// [BOUNDARY]: Keep free of heavy parser, interceptor, Zod, src/utils.ts, telemetry, or networking imports so --help/--version avoid eager module evaluation.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { ExecPayload } from './schema.js';
import { getAgentExecReadmeUrl } from './resolver-flag.js';
import { convertToWindowsPath } from './path-convert.js';
import { hasUnsafeWin32PathSyntax, isPathContained } from './path-safety.js';
import type { ExecutionContext } from './interceptors/types.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from './ansi.js';

const CLI_SCRIPT_FILE_EXTS = new Set(['.ts', '.js', '.mjs', '.cjs', '.py', '.sh', '.bash', '.ps1', '.bat', '.cmd']);
const CLI_NON_EXEC_FILE_EXTS = new Set(['.sql', '.txt', '.md', '.jsonl', '.log', '.csv', '.xml', '.html', '.yaml', '.yml', '.env']);

function cliErrorCodeOf(err: unknown): string | undefined {
  return err !== null && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
    ? err.code
    : undefined;
}

export function resolvePackageVersion(metaUrl: string): string {
  try {
    const baseDir = path.dirname(fileURLToPath(metaUrl));
    const candidates = [
      path.resolve(baseDir, '../package.json'),
      path.resolve(baseDir, '../../package.json'),
    ];
    const pkgPath = candidates.find((p) => fs.statSync(p, { throwIfNoEntry: false }) !== undefined);
    if (pkgPath !== undefined) {
      const pkg: unknown = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg !== null && typeof pkg === 'object' && 'version' in pkg && typeof pkg.version === 'string') {
        return pkg.version;
      }
    }
  } catch (err: unknown) {
    const code = cliErrorCodeOf(err);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      console.error(`⚠️ Failed reading version package.json: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return '1.0.0';
}

export function clonePayloadShallow(payload: ExecPayload): ExecPayload {
  return {
    ...payload,
    ...(payload.args !== undefined ? { args: [...payload.args] } : {}),
    ...(payload.env !== undefined ? { env: { ...payload.env } } : {}),
    ...(payload.webhookHeaders !== undefined ? { webhookHeaders: { ...payload.webhookHeaders } } : {}),
  };
}

// [BOUNDARY]: Non-JSON return embeds intentional ANSI banner formatting for preformatted emission; sanitizes untrusted msg via sanitizeBannerToken and expects readmeUrl to be a trusted internal URL.
export function formatUnknownOptionMessage(msg: string, isJson: boolean, readmeUrl?: string): string {
  if (isJson) {
    return `You passed a CLI flag to 'agent-exec.ts' (${msg}). 'agent-exec.ts' ONLY accepts a JSON payload file. Put your command and arguments INSIDE the JSON payload file.`;
  }
  const safeMsg = sanitizeBannerToken(msg);
  const refUrl = readmeUrl ?? getAgentExecReadmeUrl();
  return `\n   ${ANSI_WARN}🛠️ AUTONOMOUS HEALING: You passed a CLI flag to 'agent-exec.ts' (${safeMsg}).\n   'agent-exec.ts' ONLY accepts a JSON payload file. Put your command and arguments INSIDE the JSON payload file.\n   Ref: [AGENT_README.md](${refUrl})${ANSI_RESET}`;
}

export function printVersionAndExit(isJson: boolean, metaUrl: string): never {
  const version = resolvePackageVersion(metaUrl);
  console.log(isJson ? JSON.stringify({ version }) : version);
  process.exit(0);
}

export function healDiskFileFallback(
  payloadPath: string,
  absPayloadPath: string,
  ext: string,
  positionals: readonly string[],
  isJson: boolean,
  onBlockText: (msg: string) => never,
  onBlockAfterLog?: () => never,
): unknown {
  if (CLI_SCRIPT_FILE_EXTS.has(ext)) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: You passed a script file directly to agent-exec.ts instead of a JSON payload.\n   🛠️ AUTONOMOUS HEALING: Auto-wrapping script into JSON payload... (Frictionless Recovery)${ANSI_RESET}`);
    return { type: 'script', scriptPath: absPayloadPath, args: positionals.slice(1) };
  }
  if (CLI_NON_EXEC_FILE_EXTS.has(ext)) {
    const msg = `'${sanitizeBannerToken(payloadPath)}' is a data/text file, not an executable binary or JSON payload.`;
    if (isJson) onBlockText(msg);
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: ${msg}\n   🛠️ AUTONOMOUS HEALING: Execution blocked. Use 'read_file' to view file contents or an appropriate database tool. Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})${ANSI_RESET}`);
    if (onBlockAfterLog !== undefined) onBlockAfterLog();
    process.exit(1);
  }
  if (ext !== '.json' && positionals[0] !== undefined) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: You passed a non-JSON file directly to agent-exec.ts instead of a payload file.\n   🛠️ AUTONOMOUS HEALING: Auto-wrapping into command payload... (Frictionless Recovery)${ANSI_RESET}`);
    return { type: 'command', command: positionals[0], args: positionals.slice(1) };
  }
  return undefined;
}

const ALLOWED_PLUGIN_EXTS: ReadonlySet<string> = new Set(['.js', '.mjs', '.cjs', '.ts']);

export function resolveContainedRealPath(candidatePath: string, rootPath: string): string | null {
  try {
    if (hasUnsafeWin32PathSyntax(candidatePath)) return null;
    const resolvedRoot = path.resolve(rootPath);
    const resolvedCandidate = path.resolve(candidatePath);
    if (!isPathContained(resolvedCandidate, resolvedRoot)) return null;
    const lst = fs.lstatSync(resolvedCandidate, { throwIfNoEntry: false });
    if (lst === undefined || lst.isSymbolicLink() || !lst.isFile()) return null;
    const realRootRaw = fs.realpathSync.native(resolvedRoot);
    const realCandidateRaw = fs.realpathSync.native(resolvedCandidate);
    return isPathContained(realCandidateRaw, realRootRaw) ? realCandidateRaw : null;
  } catch (err: unknown) {
    const code = cliErrorCodeOf(err);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      console.error(`⚠️ Root containment realpath warning (${candidatePath}): ${err instanceof Error ? err.message : String(err)}`);
    }
    return null;
  }
}

export function isPathContainedInRoot(candidatePath: string, rootPath: string): boolean {
  try {
    const resolvedRoot = path.resolve(rootPath);
    const resolvedCandidate = path.resolve(candidatePath);
    if (!isPathContained(resolvedCandidate, resolvedRoot)) return false;
    const realRootRaw = fs.realpathSync.native(resolvedRoot);
    const realCandidateRaw = fs.realpathSync.native(resolvedCandidate);
    return isPathContained(realCandidateRaw, realRootRaw);
  } catch (err: unknown) {
    const code = cliErrorCodeOf(err);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      console.error(`⚠️ Root containment realpath warning (${candidatePath}): ${err instanceof Error ? err.message : String(err)}`);
    }
    return false;
  }
}

function isUnknownArray(val: unknown): val is unknown[] {
  return Array.isArray(val);
}

function registerPluginExports(plugin: unknown, customInterceptors: Array<(ctx: ExecutionContext) => void>): void {
  if (plugin === null || typeof plugin !== 'object') return;
  const interceptorsExport = 'interceptors' in plugin ? plugin.interceptors : undefined;
  const defaultExport = 'default' in plugin ? plugin.default : undefined;
  const seen = new Set<unknown>();
  const registerFn = (fn: unknown): void => {
    if (typeof fn !== 'function' || seen.has(fn)) return;
    seen.add(fn);
    customInterceptors.push((ctx: ExecutionContext) => { Reflect.apply(fn, undefined, [ctx]); });
  };
  for (const candidate of [interceptorsExport, defaultExport]) {
    if (typeof candidate === 'function') {
      registerFn(candidate);
      continue;
    }
    if (!isUnknownArray(candidate)) continue;
    for (const fn of candidate) {
      registerFn(fn);
    }
  }
}

type PluginPathClassification =
  | { kind: 'ok'; canonicalPath: string }
  | { kind: 'not_found' }
  | { kind: 'containment' };

function isContainedMissingAncestor(absPluginPath: string, resolvedRoot: string): boolean {
  try {
    const realRoot = fs.realpathSync.native(resolvedRoot);
    let cur = path.dirname(absPluginPath);
    while (isPathContained(cur, resolvedRoot)) {
      const curStat = fs.lstatSync(cur, { throwIfNoEntry: false });
      if (curStat !== undefined) {
        return !curStat.isSymbolicLink() && curStat.isDirectory() && isPathContained(fs.realpathSync.native(cur), realRoot);
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return false;
  } catch (err: unknown) {
    const code = cliErrorCodeOf(err);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      console.error(`⚠️ Root containment realpath warning (${absPluginPath}): ${err instanceof Error ? err.message : String(err)}`);
    }
    return false;
  }
}

// [BOUNDARY]: Only return 'not_found' when the nearest existing ancestor up to allowedRoot is a non-symlink directory whose realpath is contained within realpath(allowedRoot).
function classifyContainedPluginPath(
  absPluginPath: string,
  allowedRoots: readonly string[],
): PluginPathClassification {
  let sawContainedNotFound = false;
  for (const root of allowedRoots) {
    const resolvedRoot = path.resolve(root);
    if (!isPathContained(absPluginPath, resolvedRoot)) continue;
    const canonical = resolveContainedRealPath(absPluginPath, resolvedRoot);
    if (canonical !== null) return { kind: 'ok', canonicalPath: canonical };
    if (sawContainedNotFound) continue;
    let lst: fs.Stats | undefined;
    try {
      lst = fs.lstatSync(absPluginPath, { throwIfNoEntry: false });
    } catch (err: unknown) {
      const code = cliErrorCodeOf(err);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') continue;
    }
    if (lst === undefined && isContainedMissingAncestor(absPluginPath, resolvedRoot)) {
      sawContainedNotFound = true;
    }
  }
  return sawContainedNotFound ? { kind: 'not_found' } : { kind: 'containment' };
}

// [BOUNDARY]: Enforce extension allowlist and non-symlink realpath containment within allowedRoots before dynamic import into customInterceptors.
export async function loadWorkspacePlugins(
  pluginPaths: readonly string[],
  allowedRoots: readonly string[],
  onContainmentError: (absPluginPath: string) => never,
  onLoadError?: (absPluginPath: string, err: unknown) => never,
  onNotFoundError?: (absPluginPath: string) => never,
): Promise<void> {
  if (pluginPaths.length === 0) return;
  const { customInterceptors } = await import('./command-builder.js');
  await pluginPaths.reduce<Promise<void>>(async (prevPromise, pluginPath) => {
    await prevPromise;
    const absPluginPath = path.resolve(pluginPath);
    if (
      hasUnsafeWin32PathSyntax(pluginPath)
      || hasUnsafeWin32PathSyntax(absPluginPath)
      || !ALLOWED_PLUGIN_EXTS.has(path.extname(absPluginPath).toLowerCase())
    ) {
      onContainmentError(absPluginPath);
    }
    const classification = classifyContainedPluginPath(absPluginPath, allowedRoots);
    if (classification.kind === 'not_found') {
      (onNotFoundError ?? onContainmentError)(absPluginPath);
    }
    if (classification.kind !== 'ok') {
      onContainmentError(absPluginPath);
    }
    const canonicalPluginPath = classification.canonicalPath;
    try {
      const plugin: unknown = await import(pathToFileURL(canonicalPluginPath).href);
      registerPluginExports(plugin, customInterceptors);
    } catch (err: unknown) {
      if (onLoadError) {
        onLoadError(canonicalPluginPath, err);
      }
      throw err instanceof Error ? err : new Error(String(err));
    }
  }, Promise.resolve());
}

const MAX_TIMEOUT_MS = 2_147_483_647;
const CLI_VALUE_FLAGS = new Set([
  '-p', '--payload', '--base64', '--payloadPath', '-t', '--target',
  '--cwd', '--timeout', '--timeoutMs', '--interceptors', '--plugin',
]);
const CLI_SHORT_VALUE_FLAGS = new Set(['p', 't']);

function inspectCliFlagToken(tok: string): { consumesNext: boolean; attachesPayload: boolean } {
  if (tok === '--' || !tok.startsWith('-') || tok.length <= 1) return { consumesNext: false, attachesPayload: false };
  if (tok.startsWith('--')) {
    const attachesPayload = tok === '--payload' || tok === '--base64' || tok === '--payloadPath' ||
      tok.startsWith('--payload=') || tok.startsWith('--base64=') || tok.startsWith('--payloadPath=');
    return { consumesNext: CLI_VALUE_FLAGS.has(tok), attachesPayload };
  }
  let attachesPayload = false;
  for (let j = 1; j < tok.length; j++) {
    const ch = tok[j] ?? '';
    if (CLI_SHORT_VALUE_FLAGS.has(ch)) {
      if (ch === 'p') attachesPayload = true;
      return { consumesNext: j === tok.length - 1, attachesPayload };
    }
  }
  return { consumesNext: false, attachesPayload };
}

function normalizeShortVersionCluster(tok: string): string {
  if (tok === '-V') return '-v';
  if (!tok.startsWith('-') || tok.startsWith('--')) return tok;
  let stopIdx = tok.length;
  for (let j = 1; j < tok.length; j++) {
    if (CLI_SHORT_VALUE_FLAGS.has(tok[j] ?? '')) { stopIdx = j; break; }
  }
  const head = tok.slice(0, stopIdx);
  return head.includes('V') ? `${head.replace(/V/g, 'v')}${tok.slice(stopIdx)}` : tok;
}

function isTopLevelPayloadPositional(token: string): boolean {
  const trimmed = token.trim();
  return /^['"]?\s*(?:\{|```)/.test(trimmed) || trimmed.startsWith('base64:') || path.extname(trimmed).toLowerCase() === '.json';
}

export function hasTopLevelCliFlag(
  argv: readonly string[],
  predicate: (token: string) => boolean,
): boolean {
  let seenPositionalPayload = false;
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === undefined || tok === '--') break;
    if (predicate(tok)) return true;
    const flagInfo = inspectCliFlagToken(tok);
    if (flagInfo.attachesPayload) seenPositionalPayload = true;
    if (flagInfo.consumesNext) {
      i += 1;
      continue;
    }
    if (tok.startsWith('-')) continue;
    if (!seenPositionalPayload && isTopLevelPayloadPositional(tok)) {
      seenPositionalPayload = true;
      continue;
    }
    break;
  }
  return false;
}

// [INVARIANT]: Normalize top-level `-V` to `-v` before `parseArgs` runs so version checks match uniformly.
export function normalizeTopLevelVersionArg(argv: readonly string[]): string[] {
  const out = [...argv];
  let seenPositionalPayload = false;
  for (let i = 0; i < out.length; i++) {
    const tok = out[i];
    if (tok === undefined || tok === '--') break;
    const normalized = normalizeShortVersionCluster(tok);
    if (normalized !== tok) out[i] = normalized;
    const flagInfo = inspectCliFlagToken(tok);
    if (flagInfo.attachesPayload) seenPositionalPayload = true;
    if (flagInfo.consumesNext) { i += 1; continue; }
    if (tok.startsWith('-')) continue;
    if (!seenPositionalPayload && isTopLevelPayloadPositional(tok)) {
      seenPositionalPayload = true;
      continue;
    }
    break;
  }
  return out;
}

export function findFirstTopLevelPositionalIndex(argv: readonly string[]): number {
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === undefined) continue;
    if (tok === '--') return i + 1 < argv.length ? i + 1 : -1;
    if (inspectCliFlagToken(tok).consumesNext) {
      i += 1;
      continue;
    }
    if (tok.startsWith('-')) continue;
    return i;
  }
  return -1;
}

export function splitRawCommandInvocation(rawArgv: readonly string[]): {
  flagArgs: string[];
  rawPositionals: string[] | null;
} {
  let firstPosIdx = -1;
  let hasExplicitSourceFlag = false;
  for (let i = 0; i < rawArgv.length; i++) {
    const tok = rawArgv[i];
    if (tok === undefined) continue;
    if (tok === '--') {
      return { flagArgs: rawArgv.slice(0, i), rawPositionals: rawArgv.slice(i + 1) };
    }
    const flagInfo = inspectCliFlagToken(tok);
    if (flagInfo.attachesPayload) hasExplicitSourceFlag = true;
    if (flagInfo.consumesNext) {
      i += 1;
      continue;
    }
    if (tok.startsWith('-')) continue;
    firstPosIdx = i;
    break;
  }
  if (firstPosIdx === -1) return { flagArgs: [...rawArgv], rawPositionals: null };
  const firstPos = (rawArgv[firstPosIdx] ?? '').trim();
  if (!isTopLevelPayloadPositional(firstPos) && !hasExplicitSourceFlag) {
    return { flagArgs: rawArgv.slice(0, firstPosIdx), rawPositionals: rawArgv.slice(firstPosIdx) };
  }
  return { flagArgs: [...rawArgv], rawPositionals: null };
}

const DEFAULT_MAX_PAYLOAD_BYTES = 10 * 1024 * 1024;

export function getMaxPayloadBytes(): number {
  const raw = process.env['AGENT_EXEC_MAX_PAYLOAD_SIZE']?.trim() ?? '';
  if (/^[1-9]\d*$/.test(raw)) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_MAX_PAYLOAD_BYTES;
}

export function formatPayloadLimit(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))}MB limit`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)}KB limit`;
  return `${bytes} bytes limit`;
}

export function unwrapQuotedJsonInput(rawArg: string): string {
  const cleaned = rawArg.trim();
  if (
    (cleaned.startsWith("'") && cleaned.endsWith("'") && cleaned.length >= 2) ||
    (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2)
  ) {
    const inner = cleaned.slice(1, -1).trim();
    if (inner.startsWith('{') || inner.startsWith('```')) return inner;
  }
  return cleaned;
}

export function parseTimeoutOverride(cliTimeout: string | number | undefined): number | undefined {
  if (cliTimeout === undefined) return undefined;
  let numTimeout: number;
  if (typeof cliTimeout === 'number') {
    numTimeout = cliTimeout;
  } else {
    const trimmed = cliTimeout.trim();
    if (!/^(?:0|[1-9]\d*)$/.test(trimmed)) return undefined;
    numTimeout = Number(trimmed);
  }
  if (!Number.isSafeInteger(numTimeout) || numTimeout < 0) return undefined;
  return Math.min(numTimeout, MAX_TIMEOUT_MS);
}

// [SIDE-EFFECT]: Normalizes payload.cwd in-place for Windows targets; validates WSL2 /mnt/<drive> on host without overwriting payload.cwd, and skips host statSync for POSIX-internal WSL2 paths.
export function resolveAndValidateCwd(payload: ExecPayload, onInvalidCwd: (cwd: string) => never): string {
  let hostMntCwdForStat: string | undefined;
  if (payload.cwd !== undefined && typeof payload.cwd === 'string') {
    const unquotedCwd = payload.cwd.trim().replace(/^['"]|['"]$/g, '').trim();
    if (process.platform === 'win32' && /^\/?mnt\/[a-zA-Z](?:\/.*)?$/i.test(unquotedCwd)) {
      const normalizedMnt = unquotedCwd.startsWith('/') ? unquotedCwd : `/${unquotedCwd}`;
      const converted = convertToWindowsPath(normalizedMnt);
      if (payload.target === 'wsl2' && unquotedCwd.startsWith('/')) {
        hostMntCwdForStat = converted;
      } else {
        const origCwd = payload.cwd;
        payload.cwd = converted;
        console.error(`\n${ANSI_WARN}   💡 AGENT HINT: Provided cwd '${sanitizeBannerToken(origCwd)}' is a WSL mount path.${ANSI_RESET}`);
        console.error(`${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Auto-converting WSL cwd to Windows path... (Frictionless Recovery)${ANSI_RESET}`);
      }
    }
  }

  const isWslTarget = payload.target === 'wsl2';
  const trimmedCwd = typeof payload.cwd === 'string' ? payload.cwd.trim().replace(/^['"]|['"]$/g, '').trim() : undefined;
  if (typeof payload.cwd === 'string' && trimmedCwd !== undefined && trimmedCwd.length === 0) {
    onInvalidCwd(payload.cwd);
  }
  if (trimmedCwd !== undefined && trimmedCwd !== payload.cwd) {
    payload.cwd = trimmedCwd;
  }
  const isPosixInternalCwd = isWslTarget && trimmedCwd !== undefined && trimmedCwd.length > 0 &&
    ((trimmedCwd.startsWith('/') && !/^\/mnt\/[a-zA-Z](?:\/|$)/i.test(trimmedCwd)) || trimmedCwd.startsWith('~'));
  if (!isPosixInternalCwd && trimmedCwd !== undefined && hasUnsafeWin32PathSyntax(trimmedCwd)) {
    onInvalidCwd(trimmedCwd);
  }
  const cwd = trimmedCwd !== undefined && trimmedCwd.length > 0
    ? (isPosixInternalCwd ? process.cwd() : path.resolve(hostMntCwdForStat ?? trimmedCwd))
    : process.cwd();

  if (!isPosixInternalCwd) {
    let st: fs.Stats | undefined;
    try {
      st = fs.statSync(cwd, { throwIfNoEntry: false });
    } catch {
      onInvalidCwd(cwd);
    }
    if (st === undefined || !st.isDirectory()) {
      onInvalidCwd(cwd);
    }
  }
  if (!isPosixInternalCwd && hostMntCwdForStat === undefined && trimmedCwd !== undefined && trimmedCwd.length > 0) {
    payload.cwd = cwd;
  }
  return cwd;
}
