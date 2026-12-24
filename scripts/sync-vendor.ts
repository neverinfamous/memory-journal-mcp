import { parseArgs } from 'node:util';
import { readFileSync, mkdirSync, lstatSync } from 'node:fs';
import { join, dirname, resolve, relative, isAbsolute, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import { builtinModules } from 'node:module';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  acquireSyncVendorLock,
  assertCleanUpstreamLibPaths,
  assertNoSymlinkInSubpath,
  assertSafeSyncWorktree,
  findVendorContentDrift,
  writeBufferAtomicIfChanged,
} from './sync-vendor-guards.js';
import {
  computeVendorDrift,
  formatDriftReport,
  getVendorSelfTestFiles,
  normalizeLf,
  pruneOrphanedVendorFiles,
  reconcileManifestFiles,
  resolveContainmentPath,
  resolveLibUpstreams,
  runVendorVerifyGates,
  stageGitPaths,
  toPosixRelPath,
  type ResolvedLibUpstream,
  type ScannedVendorSourceSpecifiers,
} from './sync-vendor-workflow.js';
import { collectModuleSpecifiers } from './vendor-import-scanner.js';
import { hasHostScriptReferences, neutralizeVendoredDoc } from './vendor-doc-neutralizer.js';

const BUILTIN_MODULES = new Set(builtinModules);

/**
 * Extract relative and third-party package specifiers using the lightweight ESM specifier scanner (`collectModuleSpecifiers`).
 */
function classifyVendorSpecifiers(
  source: string,
  precomputed?: ScannedVendorSourceSpecifiers
): { relative: string[]; packages: Set<string> } {
  const relativeSpecifiers: string[] = [];
  const packages = new Set<string>();
  const matchesPrecomputed =
    precomputed !== undefined &&
    (precomputed.sourceText === source ||
      (precomputed.renderedText !== undefined && precomputed.renderedText === source));
  const specifiers = matchesPrecomputed ? precomputed.specifiers : collectModuleSpecifiers(source);
  for (const specifier of specifiers) {
    if (specifier.startsWith('.')) {
      relativeSpecifiers.push(specifier);
      continue;
    }
    if (specifier.startsWith('/') || specifier.startsWith('node:') || specifier.startsWith('bun:')) {
      continue;
    }
    const parts = specifier.split('/');
    const name = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] ?? specifier);
    if (BUILTIN_MODULES.has(name)) continue;
    packages.add(name);
  }
  return { relative: relativeSpecifiers, packages };
}

const VendorLibSchema = z
  .object({
    source: z.string().min(1),
    upstreamHint: z.string().min(1).optional(),
    files: z.array(z.string().min(1)),
    syncedAt: z.string().optional(),
    syncedFromCommit: z.string().optional(),
  })
  .loose();

const VENDOR_LIB_KEY_RE = /^[a-z0-9][a-z0-9._-]*$/i;

const VendorManifestSchema = z
  .object({
    libs: z.record(
      z.string().refine((key) => key !== '.' && key !== '..' && VENDOR_LIB_KEY_RE.test(key), {
        message: 'Vendor library key must be a single-segment slug.',
      }),
      VendorLibSchema
    ),
  })
  .loose();

const PackageJsonDepsSchema = z
  .object({
    dependencies: z.record(z.string(), z.string()).optional(),
    devDependencies: z.record(z.string(), z.string()).optional(),
    optionalDependencies: z.record(z.string(), z.string()).optional(),
    peerDependencies: z.record(z.string(), z.string()).optional(),
  })
  .loose();

type VendorManifest = z.infer<typeof VendorManifestSchema>;
type StagedWrite =
  | { kind: 'ts'; destFile: string; content: string }
  | { kind: 'doc'; destFile: string; content: string }
  | { kind: 'copy'; srcFile: string; destFile: string };

function readDeclaredPackages(cwd: string): Set<string> {
  const pkg = PackageJsonDepsSchema.parse(JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')));
  const declared = new Set<string>();
  for (const section of [
    pkg.dependencies,
    pkg.devDependencies,
    pkg.optionalDependencies,
    pkg.peerDependencies,
  ]) {
    if (section !== undefined) {
      for (const name of Object.keys(section)) declared.add(name);
    }
  }
  return declared;
}

function readUpstreamDepRanges(upstreamRoots: readonly string[]): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const upstreamRoot of upstreamRoots) {
    try {
      const pkg = PackageJsonDepsSchema.parse(
        JSON.parse(readFileSync(join(upstreamRoot, 'package.json'), 'utf8'))
      );
      Object.assign(merged, pkg.dependencies ?? {}, pkg.devDependencies ?? {});
    } catch {
      /* ignore missing/unreadable upstream package.json */
    }
  }
  return merged;
}

function renderVendoredTs(src: string): string {
  const lf = normalizeLf(src);
  return lf.startsWith('// @ts-nocheck') ? lf : `// @ts-nocheck\n${lf}`;
}

function renderVendoredDoc(src: string): string {
  return normalizeLf(neutralizeVendoredDoc(src));
}

function stageVendorWrites(
  cwd: string,
  upstreams: ReadonlyMap<string, ResolvedLibUpstream>,
  libsToSync: string[],
  manifest: VendorManifest,
  preScannedSpecifiers?: ReadonlyMap<string, ScannedVendorSourceSpecifiers>
): {
  writes: StagedWrite[];
  stagedTsSources: Map<string, string>;
  stagedPaths: Set<string>;
  nextManifest: VendorManifest;
} {
  const writes: StagedWrite[] = [];
  const stagedTsSources = new Map<string, string>();
  const stagedPaths = new Set<string>();
  const nextManifest = structuredClone(manifest);
  const syncedAt = new Date().toISOString();
  const vendorRoot = resolve(join(cwd, 'src', 'vendor'));

  for (const lib of libsToSync) {
    const libConfig = nextManifest.libs[lib];
    if (libConfig === undefined) continue;
    const resolvedUpstream = upstreams.get(lib);
    if (resolvedUpstream === undefined) {
      throw new Error(`Missing resolved upstream repository for '${lib}'.`);
    }
    const upstreamResolved = resolve(resolvedUpstream.upstreamRoot);
    const sourceDir = resolveContainmentPath(upstreamResolved, libConfig.source, 'Vendor library source path', 'upstream root', lib);
    const destDir = resolveContainmentPath(vendorRoot, lib, 'Vendor library path', 'src/vendor', lib);
    for (const file of libConfig.files) {
      const srcFile = resolveContainmentPath(sourceDir, file, 'Vendor source path', 'upstream library root', file);
      assertNoSymlinkInSubpath(upstreamResolved, srcFile, `vendor source ${lib}`);
      const destFile = resolveContainmentPath(destDir, file, 'Vendor destination path', `src/vendor/${lib}`, file);
      assertNoSymlinkInSubpath(vendorRoot, destFile, `vendor destination ${lib}`);
      stagedPaths.add(destFile);
      if (file.endsWith('.ts')) {
        const key = `${lib}/${file.replace(/\\/g, '/')}`;
        const cached = preScannedSpecifiers?.get(key);
        const rawSource = cached !== undefined ? cached.sourceText : readFileSync(srcFile, 'utf8');
        const cleanContent = renderVendoredTs(rawSource);
        if (cached !== undefined) cached.renderedText = cleanContent;
        stagedTsSources.set(destFile, cleanContent);
        writes.push({ kind: 'ts', destFile, content: cleanContent });
      } else if (file.endsWith('.md')) {
        // [INTENT] Upstream docs cite host-only `.agents/scripts` wrappers; ship path-neutral wording instead.
        writes.push({ kind: 'doc', destFile, content: renderVendoredDoc(readFileSync(srcFile, 'utf8')) });
      } else {
        writes.push({ kind: 'copy', srcFile, destFile });
      }
    }
    libConfig.syncedAt = syncedAt;
    libConfig.syncedFromCommit = resolvedUpstream.headSha;
  }
  return { writes, stagedTsSources, stagedPaths, nextManifest };
}

function targetExists(target: string, existingTargets: Set<string>, missingTargets: Set<string>): boolean {
  if (existingTargets.has(target)) return true;
  if (missingTargets.has(target)) return false;
  const st = lstatSync(target, { throwIfNoEntry: false });
  if (st !== undefined && !st.isSymbolicLink() && st.isFile()) { existingTargets.add(target); return true; }
  missingTargets.add(target);
  return false;
}

function validateVendorLibraries(
  cwd: string, libsToSync: string[], manifest: VendorManifest, declared: ReadonlySet<string>,
  stagedTsSources?: ReadonlyMap<string, string>, stagedPaths?: ReadonlySet<string>,
  preScannedSpecifiers?: ReadonlyMap<string, ScannedVendorSourceSpecifiers>
): { unresolved: Map<string, Set<string>>; missing: Map<string, Set<string>> } {
  const missing = new Map<string, Set<string>>();
  const unresolved = new Map<string, Set<string>>();
  const existingTargets = new Set<string>(stagedPaths);
  const missingTargets = new Set<string>();
  const vendorRoot = resolve(join(cwd, 'src', 'vendor'));
  for (const lib of libsToSync) {
    const libConfig = manifest.libs[lib];
    if (libConfig === undefined) continue;
    const libRoot = resolveContainmentPath(vendorRoot, lib, 'Vendor library path', 'src/vendor', lib);
    for (const file of libConfig.files) {
      if (!file.endsWith('.ts')) continue;
      const filePath = resolveContainmentPath(libRoot, file, 'Vendor file path', `src/vendor/${lib}`, file);
      if (!stagedTsSources?.has(filePath)) assertNoSymlinkInSubpath(vendorRoot, filePath, `vendor file ${lib}`);
      const source = stagedTsSources?.get(filePath) ?? readFileSync(filePath, 'utf8');
      const { relative: relativeSpecifiers, packages } = classifyVendorSpecifiers(
        source,
        preScannedSpecifiers?.get(`${lib}/${file.replace(/\\/g, '/')}`)
      );
      for (const specifier of relativeSpecifiers) {
        const target = resolve(dirname(filePath), specifier.replace(/\.js$/, '.ts'));
        const targetRel = relative(libRoot, target);
        const escapesLib = targetRel === '..' || targetRel.startsWith('..' + sep) || isAbsolute(targetRel);
        if (!escapesLib && targetExists(target, existingTargets, missingTargets)) continue;
        const users = unresolved.get(`${lib}/${specifier.replace(/\\/g, '/')}`) ?? new Set<string>();
        users.add(`${lib}/${file.replace(/\\/g, '/')}`);
        unresolved.set(`${lib}/${specifier.replace(/\\/g, '/')}`, users);
      }
      for (const pkg of packages) {
        if (declared.has(pkg)) continue;
        const users = missing.get(pkg) ?? new Set<string>();
        users.add(`${lib}/${file}`);
        missing.set(pkg, users);
      }
    }
  }
  return { unresolved, missing };
}

function findVendorDocsAndMissingFiles(cwd: string, libsToSync: string[], manifest: VendorManifest): { missingFiles: string[]; nonNeutralDocs: string[] } {
  const missingFiles: string[] = [];
  const nonNeutralDocs: string[] = [];
  const vendorRoot = resolve(join(cwd, 'src', 'vendor'));
  for (const lib of libsToSync) {
    const libConfig = manifest.libs[lib];
    if (libConfig === undefined) continue;
    const libRoot = resolveContainmentPath(vendorRoot, lib, 'Vendor library path', 'src/vendor', lib);
    for (const file of libConfig.files) {
      const filePath = resolveContainmentPath(libRoot, file, 'Vendor file path', `src/vendor/${lib}`, file);
      const st = assertNoSymlinkInSubpath(vendorRoot, filePath, `vendor file ${lib}`);
      const normalized = `${lib}/${file.replace(/\\/g, '/')}`;
      if (st === undefined || !st.isFile()) { missingFiles.push(normalized); continue; }
      if (file.endsWith('.md') && hasHostScriptReferences(readFileSync(filePath, 'utf8'))) nonNeutralDocs.push(normalized);
    }
  }
  return { missingFiles, nonNeutralDocs };
}

function assertNoVendorIssues(unresolved: Map<string, Set<string>>, missing: Map<string, Set<string>>, resolveUpstreamDeps: () => Record<string, string>): void {
  if (unresolved.size > 0) {
    console.error('\nVendored files import sibling modules that are not synced (add them to src/vendor/VENDOR.json "files"):');
    for (const [specifier, users] of unresolved) console.error(`  - ${specifier}  <- ${[...users].slice(0, 3).join(', ')}`);
  }
  if (missing.size > 0) {
    const upstreamDeps = resolveUpstreamDeps();
    console.error('\nVendored code imports packages that are not declared in package.json:');
    for (const [pkg, users] of missing) {
      const range = upstreamDeps[pkg];
      console.error(`  - ${pkg}${range !== undefined ? ` (upstream uses ${range})` : ''}  <- ${[...users].slice(0, 3).join(', ')}`);
    }
    console.error(`\nAdd them, e.g.: pnpm add -D ${[...missing.keys()].map((pkg) => (upstreamDeps[pkg] !== undefined ? `${pkg}@${upstreamDeps[pkg]}` : pkg)).join(' ')}`);
  }
  if (unresolved.size > 0 || missing.size > 0) throw new Error('Vendor library validation failed.');
}

function haveSameFiles(prev: readonly string[] | undefined, next: readonly string[] | undefined): boolean {
  return prev !== undefined && next !== undefined && prev.length === next.length && prev.every((f, i) => f === next[i]);
}

function commitStagedVendorWrites(
  cwd: string, vendorJsonPath: string, prevManifest: VendorManifest, libsToSync: readonly string[],
  upstreams: ReadonlyMap<string, ResolvedLibUpstream>, staged: ReturnType<typeof stageVendorWrites>,
  options: { stage: boolean; json: boolean; syncManifest: boolean }, reconciled?: ReturnType<typeof reconcileManifestFiles>
): void {
  const createdDirs = new Set<string>();
  const changedFiles: string[] = [];
  let unchangedCount = 0;
  for (const item of staged.writes) {
    const dir = dirname(item.destFile);
    if (!createdDirs.has(dir)) { mkdirSync(dir, { recursive: true }); createdDirs.add(dir); }
    const nextContent = item.kind === 'copy' ? readFileSync(item.srcFile) : Buffer.from(item.content, 'utf8');
    if (writeBufferAtomicIfChanged(item.destFile, nextContent)) changedFiles.push(toPosixRelPath(cwd, item.destFile));
    else unchangedCount++;
  }
  const writtenCount = changedFiles.length;
  const prunedFiles = options.syncManifest ? pruneOrphanedVendorFiles(cwd, libsToSync, staged.nextManifest) : [];
  changedFiles.push(...prunedFiles);
  const manifestChanged = libsToSync.some((lib) => {
    const prev = prevManifest.libs[lib], next = staged.nextManifest.libs[lib];
    return prev?.syncedFromCommit !== next?.syncedFromCommit || !haveSameFiles(prev?.files, next?.files);
  });
  const manifestUpdated = (writtenCount > 0 || manifestChanged || prunedFiles.length > 0)
    && writeBufferAtomicIfChanged(vendorJsonPath, Buffer.from(JSON.stringify(staged.nextManifest, null, 2) + '\n', 'utf8'));
  if (manifestUpdated) changedFiles.push(toPosixRelPath(cwd, vendorJsonPath));
  if (options.stage) stageGitPaths(cwd, changedFiles);

  const syncedFromCommits = Object.fromEntries(libsToSync.map((lib) => [lib, upstreams.get(lib)?.headSha ?? '']));
  const syncedFromCommit = [...new Set(Object.values(syncedFromCommits).filter((s) => s !== ''))].join(', ');
  if (options.json) {
    console.log(JSON.stringify({
      mode: 'sync', syncedFromCommit, syncedFromCommits, writtenCount, unchangedCount, manifestUpdated, staged: options.stage, changedFiles,
      addedManifestFiles: reconciled?.addedFiles ?? [], removedManifestFiles: reconciled?.removedFiles ?? [], prunedFiles,
    }));
    return;
  }
  const pruneSuffix = prunedFiles.length > 0 ? `, pruned ${String(prunedFiles.length)}` : '';
  const stageSuffix = options.stage ? `, staged ${String(changedFiles.length)} file(s)` : '';
  console.log(`\nSynced ${String(writtenCount)} changed file(s), ${String(unchangedCount)} unchanged${pruneSuffix}, VENDOR.json ${manifestUpdated ? 'updated' : 'unchanged'}${stageSuffix}`);
}

function runVendorSelfTests(cwd: string, vendorJsonPath: string, rawLib: string | undefined, rawUpstream: string | undefined, alreadyChecked: boolean): void {
  console.log('\nRunning tests...');
  if (!alreadyChecked) runCheckMode(cwd, vendorJsonPath, rawLib, rawUpstream);
  execFileSync(process.execPath, [join(cwd, 'node_modules', 'vitest', 'vitest.mjs'), 'run', ...getVendorSelfTestFiles(rawLib)], { cwd, stdio: 'inherit', shell: false, windowsHide: true });
}

function resolveSelectedLibs(vendorData: VendorManifest, rawLib?: string): string[] {
  const available = Object.keys(vendorData.libs);
  if (rawLib === undefined) return available;
  if (!available.includes(rawLib)) throw new Error(`Library ${rawLib} not found in VENDOR.json`);
  return [rawLib];
}

function validateAndAssertLibraries(
  cwd: string, libsToSync: string[], manifest: VendorManifest,
  resolveUpstreamDeps: () => Record<string, string>,
  staged?: ReturnType<typeof stageVendorWrites>,
  preScannedSpecifiers?: ReadonlyMap<string, ScannedVendorSourceSpecifiers>
): void {
  const declared = readDeclaredPackages(cwd);
  const { unresolved, missing } = validateVendorLibraries(cwd, libsToSync, manifest,
    declared,
    staged?.stagedTsSources,
    staged?.stagedPaths,
    preScannedSpecifiers
  );
  assertNoVendorIssues(unresolved, missing, resolveUpstreamDeps);
}

function runCheckMode(cwd: string, vendorJsonPath: string, rawLib?: string, rawUpstream?: string): void {
  const vendorData = VendorManifestSchema.parse(JSON.parse(readFileSync(vendorJsonPath, 'utf8')));
  const libsToSync = resolveSelectedLibs(vendorData, rawLib);

  // [INVARIANT] Synced docs are neutralized at stage time; --check guards against missing files or hand-copied upstream READMEs.
  const { missingFiles, nonNeutralDocs } = findVendorDocsAndMissingFiles(cwd, libsToSync, vendorData);
  if (missingFiles.length > 0) {
    console.error('\nMissing vendored files listed in src/vendor/VENDOR.json (re-run `pnpm run sync:vendor`):');
    for (const missingFile of missingFiles) console.error(`  - ${missingFile}`);
    throw new Error('Missing vendored files found.');
  }
  if (nonNeutralDocs.length > 0) {
    console.error('\nVendored docs still reference host-only `.agents/scripts` wrappers (re-run `pnpm run sync:vendor`):');
    for (const doc of nonNeutralDocs) console.error(`  - ${doc}`);
    throw new Error('Non-neutral vendored docs found.');
  }

  const resolveUpstreamDeps = (): Record<string, string> => {
    try {
      const roots = [...new Set([...resolveLibUpstreams(cwd, libsToSync, vendorData, rawUpstream, false).values()].map((u) => u.upstreamRoot))];
      return readUpstreamDepRanges(roots);
    } catch { /* best-effort dep-range hint; omit on upstream lookup error */ return {}; }
  };
  validateAndAssertLibraries(cwd, libsToSync, vendorData, resolveUpstreamDeps);
}

function runDriftMode(cwd: string, vendorJsonPath: string, rawLib: string | undefined, rawUpstream: string | undefined, jsonOutput: boolean): void {
  const vendorData = VendorManifestSchema.parse(JSON.parse(readFileSync(vendorJsonPath, 'utf8')));
  const libsToSync = resolveSelectedLibs(vendorData, rawLib);
  const upstreams = resolveLibUpstreams(cwd, libsToSync, vendorData, rawUpstream);
  const report = computeVendorDrift(cwd, upstreams, libsToSync, vendorData, renderVendoredTs, renderVendoredDoc);
  console.log(jsonOutput ? JSON.stringify(report) : formatDriftReport(report));
  if (report.drifted) throw new Error('Vendor drift detected (run `pnpm run sync:vendor` to update).');
}

function runWriteMode(
  cwd: string, vendorJsonPath: string, rawLib: string | undefined, rawUpstream: string | undefined,
  allowDirty: boolean, stage: boolean, jsonOutput: boolean, syncManifest: boolean, metadataOnly: boolean
): void {
  const releaseLock = acquireSyncVendorLock(cwd, rawLib !== undefined ? [rawLib] : ['*']);
  try {
    const vendorData = VendorManifestSchema.parse(JSON.parse(readFileSync(vendorJsonPath, 'utf8')));
    const libsToSync = resolveSelectedLibs(vendorData, rawLib);
    assertSafeSyncWorktree(cwd, libsToSync, allowDirty, { vendorOnlyScope: metadataOnly });
    const upstreams = resolveLibUpstreams(cwd, libsToSync, vendorData, rawUpstream);
    const dirsByRoot = new Map<string, string[]>();
    for (const lib of libsToSync) {
      const source = vendorData.libs[lib]?.source;
      const root = upstreams.get(lib)?.upstreamRoot;
      if (source === undefined || root === undefined) continue;
      const list = dirsByRoot.get(root) ?? [];
      list.push(source);
      dirsByRoot.set(root, list);
    }
    for (const [root, dirs] of dirsByRoot) assertCleanUpstreamLibPaths(root, dirs, allowDirty);
    const workingManifest = syncManifest ? structuredClone(vendorData) : vendorData;
    const reconciled = syncManifest ? reconcileManifestFiles(cwd, upstreams, libsToSync, workingManifest) : undefined;
    const staged = stageVendorWrites(cwd, upstreams, libsToSync, workingManifest, reconciled?.scannedSpecifiers);
    if (metadataOnly) {
      const drifted = findVendorContentDrift(staged.writes);
      if (drifted.length > 0) {
        throw new Error(`Refusing --metadata-only sync: vendored file content drift detected (${String(drifted.length)} file(s)); run full pnpm run sync:vendor -- --lib <lib> on a clean worktree.`);
      }
    }
    const uniqueRoots = [...dirsByRoot.keys()];
    validateAndAssertLibraries(cwd, libsToSync, staged.nextManifest, () => readUpstreamDepRanges(uniqueRoots), staged, reconciled?.scannedSpecifiers);
    commitStagedVendorWrites(cwd, vendorJsonPath, vendorData, libsToSync, upstreams, staged, { stage, json: jsonOutput, syncManifest }, reconciled);
  } finally {
    releaseLock();
  }
}

export function runSyncVendor(rawArgv?: readonly string[], cwdOverride?: string): void {
  const args = parseArgs({
    ...(rawArgv !== undefined ? { args: [...rawArgv] } : {}),
    options: {
      lib: { type: 'string' }, 'upstream-root': { type: 'string' },
      test: { type: 'boolean', default: false }, verify: { type: 'boolean', default: false },
      check: { type: 'boolean', default: false }, drift: { type: 'boolean', default: false },
      stage: { type: 'boolean', default: false }, json: { type: 'boolean', default: false },
      'allow-dirty': { type: 'boolean', default: false }, 'sync-manifest': { type: 'boolean', default: false },
      'metadata-only': { type: 'boolean', default: false },
    },
  });
  const v = args.values;
  if ((v.drift || v.check) && (v.stage || v['sync-manifest'] || v.verify)) throw new Error('Cannot combine --drift/--check with --stage/--sync-manifest/--verify.');
  if (v.drift && v.check) throw new Error('Cannot combine --drift and --check.');
  if (v['metadata-only'] && (v.drift || v.check || v.stage || v['sync-manifest'] || v.test || v.verify || v['allow-dirty'])) {
    throw new Error('Cannot combine --metadata-only with --drift/--check/--stage/--sync-manifest/--test/--verify/--allow-dirty.');
  }
  if (v.json && (v.check || v.test || v.verify)) throw new Error('Cannot combine --json with --check/--test/--verify.');
  if (v['allow-dirty'] && (v.check || v.drift)) throw new Error('Cannot combine --allow-dirty with --check/--drift.');
  const cwd = cwdOverride ?? process.cwd(), vendorJsonPath = join(cwd, 'src', 'vendor', 'VENDOR.json');
  const rawLib = typeof v.lib === 'string' ? v.lib : undefined;
  const rawUpstream = typeof v['upstream-root'] === 'string' ? v['upstream-root'] : undefined;
  if (rawUpstream !== undefined && rawUpstream.trim() === '') throw new Error('Invalid blank --upstream-root path.');
  if (v.drift) runDriftMode(cwd, vendorJsonPath, rawLib, rawUpstream, v.json);
  else if (v.check) runCheckMode(cwd, vendorJsonPath, rawLib, rawUpstream);
  else runWriteMode(cwd, vendorJsonPath, rawLib, rawUpstream, v['allow-dirty'], v.stage, v.json, v['sync-manifest'], v['metadata-only']);
  if (v.test || v.verify) runVendorSelfTests(cwd, vendorJsonPath, rawLib, rawUpstream, v.check);
  if (v.verify) runVendorVerifyGates(cwd);
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) {
  try { runSyncVendor(); } catch (err: unknown) {
    console.error('\nSync failed:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
