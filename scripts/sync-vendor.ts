import { parseArgs } from 'node:util';
import { readFileSync, mkdirSync, readdirSync, statSync } from 'node:fs';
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
  writeBufferAtomicIfChanged,
} from './sync-vendor-guards.js';
import {
  computeVendorDrift,
  formatDriftReport,
  normalizeLf,
  resolveContainmentPath,
  stageGitPaths,
  toPosixRelPath,
} from './sync-vendor-workflow.js';
import { collectModuleSpecifiers } from './vendor-import-scanner.js';
import { hasHostScriptReferences, neutralizeVendoredDoc } from './vendor-doc-neutralizer.js';

const BUILTIN_MODULES = new Set(builtinModules);

/**
 * Extract relative and third-party package specifiers using TypeScript's lightweight preprocessor scan.
 */
function classifyVendorSpecifiers(source: string): { relative: string[]; packages: Set<string> } {
  const relativeSpecifiers: string[] = [];
  const packages = new Set<string>();
  for (const specifier of collectModuleSpecifiers(source)) {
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

function resolveUpstreamRoot(cwd: string, explicit?: string): string {
  if (explicit !== undefined) {
    if (explicit.trim() === '') {
      throw new Error('Invalid blank --upstream-root path.');
    }
    return resolve(cwd, explicit);
  }
  const configured = process.env['VENDOR_UPSTREAM_ROOT'];
  if (configured !== undefined && configured.trim() !== '') {
    return resolve(cwd, configured);
  }
  const parentDir = resolve(cwd, '..');
  if (statSync(parentDir, { throwIfNoEntry: false })?.isDirectory() === true) {
    for (const entry of readdirSync(parentDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = join(parentDir, entry.name);
      if (statSync(join(candidate, '.agents', 'scripts', 'lib-agent-exec', 'agent-exec.ts'), { throwIfNoEntry: false }) !== undefined) {
        return candidate;
      }
    }
  }
  throw new Error(
    'Upstream vendor repository not found. Pass --upstream-root <path> or set VENDOR_UPSTREAM_ROOT.'
  );
}

const VendorLibSchema = z
  .object({
    source: z.string().min(1),
    files: z.array(z.string().min(1)),
    syncedAt: z.string().optional(),
    syncedFromCommit: z.string().optional(),
  })
  .loose();

const VendorManifestSchema = z
  .object({
    libs: z.record(z.string(), VendorLibSchema),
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

function readUpstreamDepRanges(upstreamRoot: string | undefined): Record<string, string> {
  if (upstreamRoot === undefined) return {};
  try {
    const pkg = PackageJsonDepsSchema.parse(
      JSON.parse(readFileSync(join(upstreamRoot, 'package.json'), 'utf8'))
    );
    return { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  } catch {
    return {};
  }
}

function renderVendoredTs(src: string): string {
  const lf = normalizeLf(src);
  return lf.startsWith('// @ts-nocheck') ? lf : `// @ts-nocheck\n${lf}`;
}

function renderVendoredDoc(src: string): string {
  return normalizeLf(neutralizeVendoredDoc(src));
}

function readUpstreamHeadSha(upstreamRoot: string): string {
  return execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: upstreamRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim();
}

function stageVendorWrites(
  cwd: string,
  upstreamRoot: string,
  headSha: string,
  libsToSync: string[],
  manifest: VendorManifest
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
  const upstreamResolved = resolve(upstreamRoot);

  for (const lib of libsToSync) {
    const libConfig = nextManifest.libs[lib];
    if (libConfig === undefined) continue;
    const sourceDir = resolveContainmentPath(upstreamResolved, libConfig.source, 'Vendor library source path', 'upstream root', lib);
    const destDir = resolveContainmentPath(vendorRoot, lib, 'Vendor library path', 'src/vendor', lib);
    for (const file of libConfig.files) {
      const srcFile = resolveContainmentPath(sourceDir, file, 'Vendor source path', 'upstream library root', file);
      assertNoSymlinkInSubpath(upstreamResolved, srcFile, `vendor source ${lib}`);
      const destFile = resolveContainmentPath(destDir, file, 'Vendor destination path', `src/vendor/${lib}`, file);
      assertNoSymlinkInSubpath(vendorRoot, destFile, `vendor destination ${lib}`);
      stagedPaths.add(destFile);
      if (file.endsWith('.ts')) {
        const cleanContent = renderVendoredTs(readFileSync(srcFile, 'utf8'));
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
    libConfig.syncedFromCommit = headSha;
  }
  return { writes, stagedTsSources, stagedPaths, nextManifest };
}

function targetExists(target: string, existingTargets: Set<string>, missingTargets: Set<string>): boolean {
  if (existingTargets.has(target)) return true;
  if (missingTargets.has(target)) return false;
  if (statSync(target, { throwIfNoEntry: false }) !== undefined) { existingTargets.add(target); return true; }
  missingTargets.add(target);
  return false;
}

function validateVendorLibraries(
  cwd: string, libsToSync: string[], manifest: VendorManifest, declared: ReadonlySet<string>,
  stagedTsSources?: ReadonlyMap<string, string>, stagedPaths?: ReadonlySet<string>
): { unresolved: Map<string, Set<string>>; missing: Map<string, Set<string>> } {
  const missing = new Map<string, Set<string>>();
  const unresolved = new Map<string, Set<string>>();
  const existingTargets = new Set<string>(stagedPaths);
  const missingTargets = new Set<string>();
  for (const lib of libsToSync) {
    const libConfig = manifest.libs[lib];
    if (libConfig === undefined) continue;
    const libRoot = resolve(join(cwd, 'src', 'vendor', lib));
    for (const file of libConfig.files) {
      if (!file.endsWith('.ts')) continue;
      const filePath = resolve(join(libRoot, file));
      const source = stagedTsSources?.get(filePath) ?? readFileSync(filePath, 'utf8');
      const { relative: relativeSpecifiers, packages } = classifyVendorSpecifiers(source);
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
  for (const lib of libsToSync) {
    const libConfig = manifest.libs[lib];
    if (libConfig === undefined) continue;
    for (const file of libConfig.files) {
      const filePath = resolve(join(cwd, 'src', 'vendor', lib, file));
      const normalized = `${lib}/${file.replace(/\\/g, '/')}`;
      const st = statSync(filePath, { throwIfNoEntry: false });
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

function commitStagedVendorWrites(
  cwd: string, vendorJsonPath: string, prevManifest: VendorManifest, libsToSync: readonly string[], headSha: string,
  staged: ReturnType<typeof stageVendorWrites>, options: { stage: boolean; json: boolean }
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
  const commitChanged = libsToSync.some((lib) => prevManifest.libs[lib]?.syncedFromCommit !== staged.nextManifest.libs[lib]?.syncedFromCommit);
  const manifestUpdated = (writtenCount > 0 || commitChanged) && writeBufferAtomicIfChanged(vendorJsonPath, Buffer.from(JSON.stringify(staged.nextManifest, null, 2) + '\n', 'utf8'));
  if (manifestUpdated) changedFiles.push(toPosixRelPath(cwd, vendorJsonPath));
  if (options.stage) stageGitPaths(cwd, changedFiles);

  if (options.json) {
    console.log(JSON.stringify({ mode: 'sync', syncedFromCommit: headSha, writtenCount, unchangedCount, manifestUpdated, staged: options.stage, changedFiles }));
    return;
  }
  const stageSuffix = options.stage ? `, staged ${String(changedFiles.length)} file(s)` : '';
  console.log(`\nSynced ${String(writtenCount)} changed file(s), ${String(unchangedCount)} unchanged, VENDOR.json ${manifestUpdated ? 'updated' : 'unchanged'}${stageSuffix}`);
}

function runVendorSelfTests(cwd: string, vendorJsonPath: string, rawLib: string | undefined, rawUpstream: string | undefined, alreadyChecked: boolean): void {
  console.log('\nRunning tests...');
  if (!alreadyChecked) runCheckMode(cwd, vendorJsonPath, rawLib, rawUpstream);
  const testFiles =
    rawLib === 'lib-agent-exec'
      ? ['tests/unit/sync-vendor-guards.test.ts', 'tests/unit/sync-vendor-workflow.test.ts', 'tests/unit/vendor-doc-neutralizer.test.ts']
      : ['tests/unit/git-tools.test.ts', 'tests/unit/sync-vendor-guards.test.ts', 'tests/unit/sync-vendor-workflow.test.ts', 'tests/unit/vendor-doc-neutralizer.test.ts'];
  execFileSync(process.execPath, [join(cwd, 'node_modules', 'vitest', 'vitest.mjs'), 'run', ...testFiles], { stdio: 'inherit', shell: false });
}

function resolveSelectedLibs(vendorData: VendorManifest, rawLib?: string): string[] {
  const available = Object.keys(vendorData.libs);
  if (rawLib === undefined) return available;
  if (!available.includes(rawLib)) throw new Error(`Library ${rawLib} not found in VENDOR.json`);
  return [rawLib];
}

function validateAndAssertLibraries(
  cwd: string, libsToSync: string[], manifest: VendorManifest, resolveUpstreamDeps: () => Record<string, string>, staged?: ReturnType<typeof stageVendorWrites>
): void {
  const declared = readDeclaredPackages(cwd);
  const { unresolved, missing } = validateVendorLibraries(cwd, libsToSync, manifest, declared, staged?.stagedTsSources, staged?.stagedPaths);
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
    try { return readUpstreamDepRanges(resolveUpstreamRoot(cwd, rawUpstream)); } catch { return {}; }
  };
  validateAndAssertLibraries(cwd, libsToSync, vendorData, resolveUpstreamDeps);
}

function runDriftMode(cwd: string, vendorJsonPath: string, rawLib: string | undefined, rawUpstream: string | undefined, jsonOutput: boolean): void {
  const vendorData = VendorManifestSchema.parse(JSON.parse(readFileSync(vendorJsonPath, 'utf8')));
  const libsToSync = resolveSelectedLibs(vendorData, rawLib);
  const upstreamRoot = resolveUpstreamRoot(cwd, rawUpstream);
  const headSha = readUpstreamHeadSha(upstreamRoot);
  const report = computeVendorDrift(cwd, upstreamRoot, headSha, libsToSync, vendorData, renderVendoredTs, renderVendoredDoc);
  console.log(jsonOutput ? JSON.stringify(report) : formatDriftReport(report));
  if (report.drifted) throw new Error('Vendor drift detected (run `pnpm run sync:vendor` to update).');
}

function runWriteMode(
  cwd: string, vendorJsonPath: string, rawLib: string | undefined, rawUpstream: string | undefined, allowDirty: boolean, stage: boolean, jsonOutput: boolean
): void {
  const releaseLock = acquireSyncVendorLock(cwd, rawLib !== undefined ? [rawLib] : ['*']);
  try {
    const vendorData = VendorManifestSchema.parse(JSON.parse(readFileSync(vendorJsonPath, 'utf8')));
    const libsToSync = resolveSelectedLibs(vendorData, rawLib);
    assertSafeSyncWorktree(cwd, libsToSync, allowDirty);
    const upstreamRoot = resolveUpstreamRoot(cwd, rawUpstream);
    const sourceDirs = libsToSync.map((lib) => vendorData.libs[lib]?.source).filter((source): source is string => source !== undefined);
    assertCleanUpstreamLibPaths(upstreamRoot, sourceDirs, allowDirty);
    const headSha = readUpstreamHeadSha(upstreamRoot);
    const staged = stageVendorWrites(cwd, upstreamRoot, headSha, libsToSync, vendorData);
    validateAndAssertLibraries(cwd, libsToSync, staged.nextManifest, () => readUpstreamDepRanges(upstreamRoot), staged);
    commitStagedVendorWrites(cwd, vendorJsonPath, vendorData, libsToSync, headSha, staged, { stage, json: jsonOutput });
  } finally {
    releaseLock();
  }
}

export function runSyncVendor(rawArgv?: readonly string[], cwdOverride?: string): void {
  const args = parseArgs({
    ...(rawArgv !== undefined ? { args: [...rawArgv] } : {}),
    options: {
      lib: { type: 'string' },
      'upstream-root': { type: 'string' },
      test: { type: 'boolean', default: false },
      check: { type: 'boolean', default: false },
      drift: { type: 'boolean', default: false },
      stage: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      'allow-dirty': { type: 'boolean', default: false },
    },
  });
  if (args.values.drift && args.values.check) throw new Error('Cannot combine --drift and --check.');
  if (args.values.drift && args.values.stage) throw new Error('Cannot combine --drift and --stage.');
  if (args.values.check && args.values.stage) throw new Error('Cannot combine --check and --stage.');
  const cwd = cwdOverride ?? process.cwd();
  const vendorJsonPath = join(cwd, 'src', 'vendor', 'VENDOR.json');
  const rawLib = typeof args.values.lib === 'string' ? args.values.lib : undefined;
  const rawUpstream = typeof args.values['upstream-root'] === 'string' ? args.values['upstream-root'] : undefined;
  if (rawUpstream !== undefined && rawUpstream.trim() === '') throw new Error('Invalid blank --upstream-root path.');

  if (args.values.drift) runDriftMode(cwd, vendorJsonPath, rawLib, rawUpstream, args.values.json);
  else if (args.values.check) runCheckMode(cwd, vendorJsonPath, rawLib, rawUpstream);
  else runWriteMode(cwd, vendorJsonPath, rawLib, rawUpstream, args.values['allow-dirty'], args.values.stage, args.values.json);

  if (args.values.test) runVendorSelfTests(cwd, vendorJsonPath, rawLib, rawUpstream, args.values.check);
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) {
  try {
    runSyncVendor();
  } catch (err: unknown) {
    console.error('\nSync failed:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
