import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, rmSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { assertNoSymlinkInSubpath, getSanitizedVendorGitEnv } from './sync-vendor-guards.js';
import { collectModuleSpecifiers } from './vendor-import-scanner.js';

export interface VendorManifestLibLike {
  source: string;
  upstreamHint?: string | undefined;
  files: string[];
  syncedAt?: string | undefined;
  syncedFromCommit?: string | undefined;
}

export interface VendorManifestLike {
  libs: Record<string, VendorManifestLibLike>;
}

function hasUpstreamLibFiles(rootDir: string, libConfig: VendorManifestLibLike): boolean {
  const sourceDir = join(rootDir, libConfig.source);
  if (statSync(sourceDir, { throwIfNoEntry: false })?.isDirectory() !== true) return false;
  const probeFile = libConfig.files[0];
  return probeFile === undefined || statSync(join(sourceDir, probeFile), { throwIfNoEntry: false })?.isFile() === true;
}

function resolveSafeUpstreamHint(baseRoot: string, hint: string, libLabel: string): string | undefined {
  try {
    return resolveContainmentPath(baseRoot, hint, `Vendor upstreamHint (${libLabel})`);
  } catch {
    return undefined;
  }
}

function resolveCandidateWithHint(baseRoot: string, libConfig: VendorManifestLibLike, lib: string): string | undefined {
  if (hasUpstreamLibFiles(baseRoot, libConfig)) return baseRoot;
  if (libConfig.upstreamHint !== undefined) {
    const hinted = resolveSafeUpstreamHint(baseRoot, libConfig.upstreamHint, lib);
    if (hinted !== undefined && hasUpstreamLibFiles(hinted, libConfig)) return hinted;
  }
  return undefined;
}

// [BOUNDARY] Lookup order: --upstream-root > VENDOR_UPSTREAM_<LIB> > VENDOR_UPSTREAM_ROOT > ../<upstreamHint> > sorted ../ scan, with resolveSafeUpstreamHint containment.
function resolveUpstreamRootForLib(
  cwd: string,
  lib: string,
  libConfig: VendorManifestLibLike,
  explicit?: string
): string {
  if (explicit !== undefined) {
    if (explicit.trim() === '') throw new Error('Invalid blank --upstream-root path.');
    const resolved = resolve(cwd, explicit);
    return resolveCandidateWithHint(resolved, libConfig, lib) ?? resolved;
  }
  const perLibEnvKey = `VENDOR_UPSTREAM_${lib.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
  for (const configured of [process.env[perLibEnvKey], process.env['VENDOR_UPSTREAM_ROOT']]) {
    if (configured !== undefined && configured.trim() !== '') {
      const resolved = resolve(cwd, configured);
      return resolveCandidateWithHint(resolved, libConfig, lib) ?? resolved;
    }
  }
  const parentDir = resolve(cwd, '..');
  if (statSync(parentDir, { throwIfNoEntry: false })?.isDirectory() === true) {
    if (libConfig.upstreamHint !== undefined) {
      const hinted = resolveSafeUpstreamHint(parentDir, libConfig.upstreamHint, lib);
      if (hinted !== undefined && hasUpstreamLibFiles(hinted, libConfig)) return hinted;
    }
    const entries = readdirSync(parentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const candidate = join(parentDir, entry.name);
      if (hasUpstreamLibFiles(candidate, libConfig)) return candidate;
    }
  }
  throw new Error(
    `Upstream vendor repository for '${lib}' not found. Pass --upstream-root <path> or set ${perLibEnvKey} / VENDOR_UPSTREAM_ROOT.`
  );
}

function readUpstreamHeadSha(upstreamRoot: string): string {
  return execFileSync('git', ['-c', 'core.fsmonitor=false', '--no-optional-locks', 'rev-parse', 'HEAD'], {
    cwd: upstreamRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: getSanitizedVendorGitEnv(true),
  }).trim();
}

export function resolveLibUpstreams(
  cwd: string,
  libsToSync: readonly string[],
  manifest: VendorManifestLike,
  explicit?: string,
  withHeadSha = true
): Map<string, ResolvedLibUpstream> {
  const result = new Map<string, ResolvedLibUpstream>();
  const shaCache = new Map<string, string>();
  for (const lib of libsToSync) {
    const libConfig = manifest.libs[lib];
    if (libConfig === undefined) continue;
    const upstreamRoot = resolveUpstreamRootForLib(cwd, lib, libConfig, explicit);
    let headSha = shaCache.get(upstreamRoot);
    if (headSha === undefined) {
      headSha = withHeadSha ? readUpstreamHeadSha(upstreamRoot) : '';
      shaCache.set(upstreamRoot, headSha);
    }
    result.set(lib, { upstreamRoot, headSha });
  }
  return result;
}

export interface ResolvedLibUpstream {
  upstreamRoot: string;
  headSha: string;
}

export interface DriftLibReport {
  lib: string;
  syncedFromCommit: string | null;
  upstreamCommit: string;
  commitMatches: boolean;
  changedFiles: string[];
  missingFiles: string[];
  unchangedCount: number;
}

export interface VendorDriftReport {
  mode: 'drift';
  upstreamCommit: string;
  drifted: boolean;
  libs: DriftLibReport[];
}

export function normalizeLf(text: string): string {
  return text.includes('\r') ? text.replace(/\r\n/g, '\n') : text;
}

export function toPosixRelPath(rootDir: string, absPath: string): string {
  return relative(rootDir, absPath).replace(/\\/g, '/');
}

const WIN_RESERVED_VENDOR_SEG_RE =
  /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9\u00b9\u00b2\u00b3]|LPT[0-9\u00b9\u00b2\u00b3])(?:[ \t]*(?:\.[\s\S]*)?)?$/i;
const CONTROL_CHAR_RE = /\p{Cc}/u;

// [BOUNDARY] Enforces strict proper-descendant containment (rejecting rel === '') plus Win32 reserved-device, trailing-dot/space, control-char, UNC, and colon rejection.
export function resolveContainmentPath(
  rootDir: string,
  relPath: string,
  subjectLabel: string,
  rootLabel = 'root directory',
  detailValue = relPath
): string {
  if (
    relPath.trim() === '' ||
    CONTROL_CHAR_RE.test(relPath) ||
    /^[\\/]{2}/.test(relPath) ||
    relPath.includes(':')
  ) {
    throw new Error(`${subjectLabel} is invalid or escapes ${rootLabel}: ${detailValue}`);
  }
  for (const seg of relPath.split(/[\\/]+/)) {
    if (seg === '') continue;
    if (WIN_RESERVED_VENDOR_SEG_RE.test(seg)) {
      throw new Error(`${subjectLabel} uses reserved Win32 device name: ${detailValue}`);
    }
    if (seg !== '.' && seg !== '..' && (seg.endsWith('.') || seg.endsWith(' '))) {
      throw new Error(`${subjectLabel} has trailing dot or space segment: ${detailValue}`);
    }
  }
  const rootResolved = resolve(rootDir);
  const candidate = resolve(join(rootResolved, relPath));
  const rel = relative(rootResolved, candidate);
  if (rel === '' || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
    throw new Error(`${subjectLabel} escapes ${rootLabel}: ${detailValue}`);
  }
  return candidate;
}

export function stageGitPaths(cwd: string, relPaths: readonly string[]): void {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const raw of relPaths) {
    const cleaned = raw.trim();
    if (cleaned.length === 0 || isAbsolute(cleaned) || cleaned.startsWith('--')) {
      throw new Error(`Invalid relative path for git staging: '${raw}'`);
    }
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      unique.push(cleaned);
    }
  }
  if (unique.length === 0) return;

  const CHUNK_SIZE = 50;
  for (let i = 0; i < unique.length; i += CHUNK_SIZE) {
    const chunk = unique.slice(i, i + CHUNK_SIZE);
    execFileSync('git', ['-c', 'core.fsmonitor=false', 'add', '--', ...chunk], {
      cwd,
      stdio: 'inherit',
      windowsHide: true,
      env: getSanitizedVendorGitEnv(false),
    });
  }
}

export function computeVendorDrift(
  cwd: string,
  upstreams: ReadonlyMap<string, ResolvedLibUpstream>,
  libsToSync: readonly string[],
  manifest: VendorManifestLike,
  renderTs: (rawSource: string) => string,
  renderDoc: (rawDoc: string) => string
): VendorDriftReport {
  const vendorRoot = resolve(join(cwd, 'src', 'vendor'));
  const libs: DriftLibReport[] = [];
  let drifted = false;
  const uniqueHeadShas: string[] = [];

  for (const lib of libsToSync) {
    const libConfig = manifest.libs[lib];
    if (libConfig === undefined) continue;
    const resolvedUpstream = upstreams.get(lib);
    if (resolvedUpstream === undefined) {
      throw new Error(`Missing resolved upstream repository for vendor library '${lib}'.`);
    }
    const { upstreamRoot, headSha } = resolvedUpstream;
    if (!uniqueHeadShas.includes(headSha)) uniqueHeadShas.push(headSha);
    const upstreamResolved = resolve(upstreamRoot);
    const sourceDir = resolveContainmentPath(upstreamResolved, libConfig.source, `Vendor library source path (${lib})`);
    const destDir = resolveContainmentPath(vendorRoot, lib, `Vendor library destination path (${lib})`);
    const changedFiles: string[] = [];
    const missingFiles: string[] = [];
    let unchangedCount = 0;

    for (const file of libConfig.files) {
      const srcFile = resolveContainmentPath(sourceDir, file, `Vendor source path (${lib})`);
      assertNoSymlinkInSubpath(upstreamResolved, srcFile, `vendor source ${lib}`);
      const destFile = resolveContainmentPath(destDir, file, `Vendor destination path (${lib})`);
      assertNoSymlinkInSubpath(vendorRoot, destFile, `vendor destination ${lib}`);
      const relOut = toPosixRelPath(cwd, destFile);
      const st = statSync(destFile, { throwIfNoEntry: false });
      if (st === undefined || !st.isFile()) {
        missingFiles.push(relOut);
        continue;
      }

      let expectedBuf: Buffer;
      if (file.endsWith('.ts')) {
        expectedBuf = Buffer.from(renderTs(readFileSync(srcFile, 'utf8')), 'utf8');
      } else if (file.endsWith('.md')) {
        expectedBuf = Buffer.from(renderDoc(readFileSync(srcFile, 'utf8')), 'utf8');
      } else {
        expectedBuf = readFileSync(srcFile);
      }

      if (Buffer.compare(expectedBuf, readFileSync(destFile)) === 0) {
        unchangedCount++;
      } else {
        changedFiles.push(relOut);
      }
    }

    const syncedFromCommit = libConfig.syncedFromCommit ?? null;
    const commitMatches = syncedFromCommit === headSha;
    if (!commitMatches || changedFiles.length > 0 || missingFiles.length > 0) {
      drifted = true;
    }
    libs.push({
      lib,
      syncedFromCommit,
      upstreamCommit: headSha,
      commitMatches,
      changedFiles,
      missingFiles,
      unchangedCount,
    });
  }

  return { mode: 'drift', upstreamCommit: uniqueHeadShas.join(', '), drifted, libs };
}

export function formatDriftReport(report: VendorDriftReport): string {
  const lines: string[] = [`Upstream HEAD: ${report.upstreamCommit}`];
  for (const lib of report.libs) {
    const commitTag = lib.commitMatches ? `commit=match (${lib.upstreamCommit.slice(0, 8)})` : `commit=${lib.syncedFromCommit ?? 'none'} -> ${lib.upstreamCommit}`;
    lines.push(
      `- ${lib.lib}: ${commitTag}, changed=${String(lib.changedFiles.length)}, missing=${String(lib.missingFiles.length)}, unchanged=${String(lib.unchangedCount)}`
    );
    for (const f of lib.changedFiles.slice(0, 10)) lines.push(`    M ${f}`);
    if (lib.changedFiles.length > 10) lines.push(`    ... +${String(lib.changedFiles.length - 10)} more changed`);
    for (const f of lib.missingFiles.slice(0, 10)) lines.push(`    ! ${f} (missing)`);
  }
  lines.push(report.drifted ? 'Status: DRIFT DETECTED' : 'Status: UP TO DATE');
  return lines.join('\n');
}

function tryEnqueueRelativeTarget(
  sourceDir: string,
  upstreamResolved: string,
  srcFile: string,
  specifier: string,
  lib: string,
  seen: Set<string>,
  queue: string[],
  added: string[]
): void {
  const rawTarget = resolve(dirname(srcFile), specifier);
  const candidates = specifier.endsWith('.js') ? [rawTarget, `${rawTarget.slice(0, -3)}.ts`] : [rawTarget];
  for (const candidate of candidates) {
    const rel = relative(sourceDir, candidate);
    if (rel === '' || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) continue;
    const st = statSync(candidate, { throwIfNoEntry: false });
    if (st?.isFile() !== true) continue;
    assertNoSymlinkInSubpath(upstreamResolved, candidate, `vendor source ${lib}`);
    const relPosix = toPosixRelPath(sourceDir, candidate);
    if (!seen.has(relPosix)) {
      seen.add(relPosix);
      queue.push(relPosix);
      added.push(`${lib}/${relPosix}`);
    }
    break;
  }
}

export interface ScannedVendorSourceSpecifiers {
  sourceText: string;
  renderedText?: string;
  specifiers: string[];
}

export interface ManifestReconcileResult {
  addedFiles: string[];
  removedFiles: string[];
  scannedSpecifiers?: ReadonlyMap<string, ScannedVendorSourceSpecifiers>;
}

/**
 * [INTENT] Reconcile selected library file lists in VENDOR.json against upstream sources:
 * prune removed upstream files and transitively enqueue newly imported relative modules.
 */
export function reconcileManifestFiles(
  _cwd: string,
  upstreams: ReadonlyMap<string, ResolvedLibUpstream>,
  libsToSync: readonly string[],
  manifest: VendorManifestLike
): ManifestReconcileResult {
  const addedFiles: string[] = [];
  const removedFiles: string[] = [];
  const scannedSpecifiers = new Map<string, ScannedVendorSourceSpecifiers>();
  for (const lib of libsToSync) {
    const libConfig = manifest.libs[lib];
    const resolvedUpstream = upstreams.get(lib);
    if (libConfig === undefined || resolvedUpstream === undefined) continue;
    const upstreamResolved = resolve(resolvedUpstream.upstreamRoot);
    const sourceDir = resolveContainmentPath(upstreamResolved, libConfig.source, `Vendor library source path (${lib})`);
    const seen = new Set<string>();
    const queue: string[] = [];
    const addedForLib: string[] = [];
    const removedForLib: string[] = [];

    for (const file of libConfig.files) {
      const srcFile = resolveContainmentPath(sourceDir, file, `Vendor source path (${lib})`);
      assertNoSymlinkInSubpath(upstreamResolved, srcFile, `vendor source ${lib}`);
      if (statSync(srcFile, { throwIfNoEntry: false })?.isFile() === true) {
        seen.add(file);
        queue.push(file);
      } else {
        removedForLib.push(`${lib}/${file}`);
      }
    }

    for (let i = 0; i < queue.length; i++) {
      const relFile = queue[i];
      if (relFile === undefined || !relFile.endsWith('.ts')) continue;
      const srcFile = resolveContainmentPath(sourceDir, relFile, `Vendor source path (${lib})`);
      const sourceText = readFileSync(srcFile, 'utf8');
      const specifiers = collectModuleSpecifiers(sourceText);
      scannedSpecifiers.set(`${lib}/${relFile.replace(/\\/g, '/')}`, { sourceText, specifiers });
      for (const spec of specifiers) {
        if (!spec.startsWith('.')) continue;
        tryEnqueueRelativeTarget(sourceDir, upstreamResolved, srcFile, spec, lib, seen, queue, addedForLib);
      }
    }

    if (addedForLib.length > 0 || removedForLib.length > 0) {
      libConfig.files = [...seen].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      addedFiles.push(...addedForLib);
      removedFiles.push(...removedForLib);
    }
  }
  return { addedFiles, removedFiles, scannedSpecifiers };
}

function pruneDirRecursive(
  cwd: string,
  vendorRoot: string,
  destDir: string,
  curDir: string,
  lib: string,
  allowedSet: ReadonlySet<string>,
  pruned: string[]
): void {
  const entries = readdirSync(curDir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(curDir, entry.name);
    if (entry.isSymbolicLink()) {
      assertNoSymlinkInSubpath(vendorRoot, fullPath, `vendor destination ${lib}`);
      continue;
    }
    if (entry.isDirectory()) {
      pruneDirRecursive(cwd, vendorRoot, destDir, fullPath, lib, allowedSet, pruned);
      if (readdirSync(fullPath).length === 0) rmdirSync(fullPath);
      continue;
    }
    if (!entry.isFile()) continue;
    const relInsideLib = toPosixRelPath(destDir, fullPath);
    if (allowedSet.has(relInsideLib)) continue;
    resolveContainmentPath(destDir, relInsideLib, `Vendor prune path (${lib})`);
    unlinkSync(fullPath);
    pruned.push(toPosixRelPath(cwd, fullPath));
  }
}

export function pruneOrphanedVendorFiles(
  cwd: string,
  libsToSync: readonly string[],
  manifest: VendorManifestLike
): string[] {
  const vendorRoot = resolve(join(cwd, 'src', 'vendor'));
  const pruned: string[] = [];
  for (const lib of libsToSync) {
    const libConfig = manifest.libs[lib];
    if (libConfig === undefined) continue;
    const destDir = resolveContainmentPath(vendorRoot, lib, `Vendor library destination path (${lib})`);
    const destStat = assertNoSymlinkInSubpath(vendorRoot, destDir, `vendor destination ${lib}`);
    if (destStat?.isDirectory() !== true) continue;
    pruneDirRecursive(cwd, vendorRoot, destDir, destDir, lib, new Set(libConfig.files), pruned);
  }
  return pruned;
}

export function getVendorSelfTestFiles(rawLib?: string): string[] {
  const base = [
    'tests/unit/sync-vendor-guards.test.ts',
    'tests/unit/sync-vendor-workflow.test.ts',
    'tests/unit/vendor-doc-neutralizer.test.ts',
    'tests/unit/vendor-agent-exec-smoke.test.ts',
  ];
  return rawLib === 'lib-agent-exec' || rawLib === 'commit'
    ? base
    : ['tests/unit/git-tools.test.ts', ...base];
}

export function runVendorVerifyGates(cwd: string): void {
  const runNodeStep = (args: string[]): void => {
    execFileSync(process.execPath, args, { cwd, stdio: 'inherit', shell: false, windowsHide: true });
  };
  runNodeStep([join(cwd, 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'scripts/run-checks.ts', 'lint']);
  runNodeStep([join(cwd, 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'scripts/run-checks.ts', 'typecheck']);
  rmSync(join(cwd, 'dist'), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  runNodeStep([join(cwd, 'node_modules', 'tsup', 'dist', 'cli-default.js')]);
  runNodeStep([
    join(cwd, 'node_modules', '@typescript', 'native-preview', 'lib', 'tsgo.js'),
    '--project', 'tsconfig.build.json', '--emitDeclarationOnly',
  ]);
}
