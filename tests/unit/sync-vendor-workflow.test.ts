import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { runSyncVendor } from '../../scripts/sync-vendor.js';
import { validateVendorLibraries } from '../../scripts/sync-vendor-validate.js';

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_COUNT: '3',
      GIT_CONFIG_KEY_0: 'core.fsmonitor',
      GIT_CONFIG_VALUE_0: 'false',
      GIT_CONFIG_KEY_1: 'core.autocrlf',
      GIT_CONFIG_VALUE_1: 'false',
      GIT_CONFIG_KEY_2: 'gc.auto',
      GIT_CONFIG_VALUE_2: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

function commitAll(cwd: string, message: string): void {
  runGit(cwd, ['add', '.']);
  runGit(cwd, [
    '-c', 'user.email=test@example.com',
    '-c', 'user.name=Test User',
    '-c', 'commit.gpgsign=false',
    'commit', '--quiet', '--no-verify', '-m', message,
  ]);
}

function seedUpstreamAndDownstream(makeDir: (prefix: string) => string): { upstream: string; downstream: string } {
  const upstream = makeDir('sync-wf-upstream-');
  const downstream = makeDir('sync-wf-downstream-');

  mkdirSync(path.join(upstream, 'src-lib'), { recursive: true });
  writeFileSync(path.join(upstream, 'package.json'), '{"name":"upstream","dependencies":{}}', 'utf8');
  writeFileSync(path.join(upstream, 'src-lib', 'index.ts'), 'export const val = 1;\r\n', 'utf8');
  writeFileSync(path.join(upstream, 'src-lib', 'README.md'), 'Run `bun .agents/scripts/commit.ts` cleanly.\r\n', 'utf8');
  runGit(upstream, ['init', '--quiet']);
  commitAll(upstream, 'feat: initial upstream');

  mkdirSync(path.join(downstream, 'src', 'vendor', 'demo-lib'), { recursive: true });
  writeFileSync(path.join(downstream, '.gitignore'), '.test-output/\n', 'utf8');
  writeFileSync(path.join(downstream, 'package.json'), '{"name":"downstream","dependencies":{}}', 'utf8');
  writeFileSync(path.join(downstream, 'README.md'), '# downstream\n', 'utf8');
  writeFileSync(
    path.join(downstream, 'src', 'vendor', 'VENDOR.json'),
    JSON.stringify({ libs: { 'demo-lib': { source: 'src-lib', files: ['index.ts', 'README.md'] } } }, null, 2) + '\n',
    'utf8'
  );
  runGit(downstream, ['init', '--quiet']);
  commitAll(downstream, 'chore: init downstream');

  return { upstream, downstream };
}

describe('sync-vendor workflow enhancements', () => {
  const tempDirs: string[] = [];
  let templateRoot = '';
  let templateEmptyGitDir = '';
  let templateUpstream = '';
  let templateDownstream = '';

  beforeAll(() => {
    templateRoot = mkdtempSync(path.join(os.tmpdir(), 'sync-wf-tpl-'));
    const emptyGitRoot = mkdtempSync(path.join(templateRoot, 'empty-git-'));
    runGit(emptyGitRoot, ['init', '--quiet']);
    templateEmptyGitDir = path.join(emptyGitRoot, '.git');
    const seeded = seedUpstreamAndDownstream((prefix) => mkdtempSync(path.join(templateRoot, prefix)));
    templateUpstream = seeded.upstream;
    templateDownstream = seeded.downstream;
  });

  afterAll(() => {
    if (templateRoot !== '' && existsSync(templateRoot)) {
      rmSync(templateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function cloneSeededRepos(makeDir: (prefix: string) => string): { upstream: string; downstream: string } {
    const upstream = makeDir('sync-wf-upstream-');
    const downstream = makeDir('sync-wf-downstream-');
    cpSync(templateUpstream, upstream, { recursive: true });
    cpSync(templateDownstream, downstream, { recursive: true });
    return { upstream, downstream };
  }

  afterEach(() => {
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined && existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }
  });

  it('normalizes CRLF to LF on synced .ts/.md files and emits structured JSON with --json', () => {
    const { upstream, downstream } = cloneSeededRepos(makeTempDir);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg: unknown) => logs.push(String(msg)));

    runSyncVendor(['--upstream-root', upstream, '--json'], downstream);

    const syncedTs = readFileSync(path.join(downstream, 'src', 'vendor', 'demo-lib', 'index.ts'), 'utf8');
    const syncedMd = readFileSync(path.join(downstream, 'src', 'vendor', 'demo-lib', 'README.md'), 'utf8');
    expect(syncedTs).toBe('// @ts-nocheck\nexport const val = 1;\n');
    expect(syncedTs).not.toContain('\r');
    expect(syncedMd).not.toContain('\r');

    const payload = JSON.parse(logs[logs.length - 1] ?? '{}') as {
      mode: string;
      writtenCount: number;
      manifestUpdated: boolean;
      staged: boolean;
      changedFiles: string[];
    };
    expect(payload.mode).toBe('sync');
    expect(payload.writtenCount).toBe(2);
    expect(payload.manifestUpdated).toBe(true);
    expect(payload.staged).toBe(false);
    expect(payload.changedFiles).toEqual([
      'src/vendor/demo-lib/index.ts',
      'src/vendor/demo-lib/README.md',
      'src/vendor/VENDOR.json',
    ]);
  });

  it('detects clean vs drifted state with --drift --json without mutating files', () => {
    const { upstream, downstream } = cloneSeededRepos(makeTempDir);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg: unknown) => logs.push(String(msg)));

    runSyncVendor(['--upstream-root', upstream, '--json'], downstream);
    runSyncVendor(['--drift', '--upstream-root', upstream, '--json'], downstream);

    const cleanReport = JSON.parse(logs[logs.length - 1] ?? '{}') as {
      mode: string;
      drifted: boolean;
      libs: Array<{ lib: string; commitMatches: boolean; changedFiles: string[] }>;
    };
    expect(cleanReport.mode).toBe('drift');
    expect(cleanReport.drifted).toBe(false);
    expect(cleanReport.libs[0]?.commitMatches).toBe(true);

    writeFileSync(path.join(upstream, 'src-lib', 'index.ts'), 'export const val = 2;\n', 'utf8');
    commitAll(upstream, 'feat: bump val');

    expect(() => runSyncVendor(['--drift', '--upstream-root', upstream, '--json'], downstream)).toThrow(
      /Vendor drift detected/
    );
    const driftReport = JSON.parse(logs[logs.length - 1] ?? '{}') as {
      drifted: boolean;
      libs: Array<{ lib: string; commitMatches: boolean; changedFiles: string[] }>;
    };
    expect(driftReport.drifted).toBe(true);
    expect(driftReport.libs[0]?.commitMatches).toBe(false);
    expect(driftReport.libs[0]?.changedFiles).toEqual(['src/vendor/demo-lib/index.ts']);
    expect(readFileSync(path.join(downstream, 'src', 'vendor', 'demo-lib', 'index.ts'), 'utf8')).toContain('val = 1');
  });

  it('stages only synced vendor paths with --stage and leaves unrelated files unstaged', () => {
    const { upstream, downstream } = cloneSeededRepos(makeTempDir);
    writeFileSync(path.join(downstream, 'README.md'), '# dirty unrelated file\n', 'utf8');
    writeFileSync(path.join(downstream, 'untracked-notes.txt'), 'temp\n', 'utf8');
    vi.spyOn(console, 'log').mockImplementation(() => {});

    runSyncVendor(['--upstream-root', upstream, '--stage', '--allow-dirty'], downstream);

    const staged = runGit(downstream, ['diff', '--cached', '--name-only']).trim().split(/\r?\n/).sort();
    const unstaged = runGit(downstream, ['diff', '--name-only']).trim().split(/\r?\n/);
    expect(staged).toEqual([
      'src/vendor/VENDOR.json',
      'src/vendor/demo-lib/README.md',
      'src/vendor/demo-lib/index.ts',
    ]);
    expect(unstaged).toEqual(['README.md']);
  });

  it('rejects incompatible flag combinations fail-closed', () => {
    const { upstream, downstream } = cloneSeededRepos(makeTempDir);
    expect(() => runSyncVendor(['--drift', '--check', '--upstream-root', upstream], downstream)).toThrow(/Cannot combine/);
    expect(() => runSyncVendor(['--drift', '--stage', '--upstream-root', upstream], downstream)).toThrow(/Cannot combine/);
    expect(() => runSyncVendor(['--check', '--stage', '--upstream-root', upstream], downstream)).toThrow(/Cannot combine/);
    expect(() => runSyncVendor(['--sync-manifest', '--drift', '--upstream-root', upstream], downstream)).toThrow(/Cannot combine/);
    expect(() => runSyncVendor(['--sync-manifest', '--check', '--upstream-root', upstream], downstream)).toThrow(/Cannot combine/);
    expect(() => runSyncVendor(['--verify', '--drift', '--upstream-root', upstream], downstream)).toThrow(/Cannot combine/);
    expect(() => runSyncVendor(['--verify', '--check', '--upstream-root', upstream], downstream)).toThrow(/Cannot combine/);
  });

  it('auto-discovers transitive imports, prunes removed upstream files, and stages deletions with --sync-manifest --stage', () => {
    const { upstream, downstream } = cloneSeededRepos(makeTempDir);
    mkdirSync(path.join(upstream, 'src-lib', 'sub'), { recursive: true });
    writeFileSync(path.join(upstream, 'src-lib', 'index.ts'), "export * from './sub/used.js';\n", 'utf8');
    writeFileSync(path.join(upstream, 'src-lib', 'sub', 'used.ts'), 'export const used = 1;\n', 'utf8');
    writeFileSync(path.join(upstream, 'src-lib', 'sub', 'unused.ts'), 'export const unused = 2;\n', 'utf8');
    writeFileSync(path.join(upstream, 'src-lib', 'obsolete.ts'), 'export const old = true;\n', 'utf8');
    commitAll(upstream, 'feat: add sub module and obsolete');

    writeFileSync(
      path.join(downstream, 'src', 'vendor', 'VENDOR.json'),
      JSON.stringify(
        { libs: { 'demo-lib': { source: 'src-lib', files: ['README.md', 'index.ts', 'obsolete.ts', 'sub/used.ts'] } } },
        null,
        2
      ) + '\n',
      'utf8'
    );
    const silentLogs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg: unknown) => silentLogs.push(String(msg)));
    runSyncVendor(['--upstream-root', upstream, '--json'], downstream);
    commitAll(downstream, 'chore: sync initial vendor files');

    runGit(upstream, ['rm', '-q', 'src-lib/obsolete.ts']);
    writeFileSync(path.join(upstream, 'src-lib', 'sub', 'transitive.ts'), 'export const leaf = 42;\n', 'utf8');
    writeFileSync(path.join(upstream, 'src-lib', 'sub', 'used.ts'), "export { leaf as used } from './transitive.js';\n", 'utf8');
    writeFileSync(path.join(upstream, 'src-lib', 'orphan.ts'), 'export const orphan = true;\n', 'utf8');
    commitAll(upstream, 'refactor: replace obsolete with transitive');

    runSyncVendor(['--upstream-root', upstream, '--sync-manifest', '--stage', '--json'], downstream);
    const out = JSON.parse(silentLogs[silentLogs.length - 1] ?? '{}') as {
      addedManifestFiles?: string[];
      removedManifestFiles?: string[];
      prunedFiles?: string[];
      changedFiles: string[];
    };

    expect(out.addedManifestFiles).toEqual(['demo-lib/sub/transitive.ts']);
    expect(out.removedManifestFiles).toEqual(['demo-lib/obsolete.ts']);
    expect(out.prunedFiles).toEqual(['src/vendor/demo-lib/obsolete.ts']);
    expect(existsSync(path.join(downstream, 'src', 'vendor', 'demo-lib', 'sub', 'transitive.ts'))).toBe(true);
    expect(existsSync(path.join(downstream, 'src', 'vendor', 'demo-lib', 'obsolete.ts'))).toBe(false);
    expect(existsSync(path.join(downstream, 'src', 'vendor', 'demo-lib', 'sub', 'unused.ts'))).toBe(false);
    expect(existsSync(path.join(downstream, 'src', 'vendor', 'demo-lib', 'orphan.ts'))).toBe(false);

    const staged = runGit(downstream, ['diff', '--cached', '--name-only']).trim().split(/\r?\n/).sort();
    expect(staged).toEqual([
      'src/vendor/VENDOR.json',
      'src/vendor/demo-lib/obsolete.ts',
      'src/vendor/demo-lib/sub/transitive.ts',
      'src/vendor/demo-lib/sub/used.ts',
    ]);

    const manifest = JSON.parse(readFileSync(path.join(downstream, 'src', 'vendor', 'VENDOR.json'), 'utf8')) as {
      libs: Record<string, { files: string[] }>;
    };
    expect(manifest.libs['demo-lib']?.files).toEqual(['README.md', 'index.ts', 'sub/transitive.ts', 'sub/used.ts']);

    runSyncVendor(['--drift', '--upstream-root', upstream, '--json'], downstream);
  }, 60_000);

  it('syncs and checks drift across multiple sibling upstream repositories independently', () => {
    const parent = makeTempDir('sync-multi-root-');
    const upstreamA = path.join(parent, 'lib-alpha');
    const upstreamB = path.join(parent, 'host-tools');
    const downstream = path.join(parent, 'consumer-repo');

    mkdirSync(path.join(upstreamA, 'src'), { recursive: true });
    writeFileSync(path.join(upstreamA, 'package.json'), '{"name":"lib-alpha","dependencies":{}}', 'utf8');
    writeFileSync(path.join(upstreamA, 'src', 'alpha.ts'), 'export const alpha = 1;\n', 'utf8');
    cpSync(templateEmptyGitDir, path.join(upstreamA, '.git'), { recursive: true });
    commitAll(upstreamA, 'feat: alpha');

    mkdirSync(path.join(upstreamB, '.agents', 'scripts'), { recursive: true });
    writeFileSync(path.join(upstreamB, 'package.json'), '{"name":"host-tools","dependencies":{}}', 'utf8');
    writeFileSync(path.join(upstreamB, '.agents', 'scripts', 'helper.ts'), 'export const helper = true;\n', 'utf8');
    cpSync(templateEmptyGitDir, path.join(upstreamB, '.git'), { recursive: true });
    commitAll(upstreamB, 'feat: helper');

    mkdirSync(path.join(downstream, 'src', 'vendor', 'lib-alpha'), { recursive: true });
    mkdirSync(path.join(downstream, 'src', 'vendor', 'host-helper'), { recursive: true });
    writeFileSync(path.join(downstream, '.gitignore'), '.test-output/\n', 'utf8');
    writeFileSync(path.join(downstream, 'package.json'), '{"name":"consumer","dependencies":{}}', 'utf8');
    writeFileSync(
      path.join(downstream, 'src', 'vendor', 'VENDOR.json'),
      JSON.stringify(
        {
          libs: {
            'lib-alpha': { source: 'src', upstreamHint: 'lib-alpha', files: ['alpha.ts'] },
            'host-helper': { source: '.agents/scripts', files: ['helper.ts'] },
          },
        },
        null,
        2
      ) + '\n',
      'utf8'
    );
    cpSync(templateEmptyGitDir, path.join(downstream, '.git'), { recursive: true });
    commitAll(downstream, 'chore: init consumer');

    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg: unknown) => logs.push(String(msg)));

    runSyncVendor(['--json'], downstream);
    const syncOut = JSON.parse(logs[logs.length - 1] ?? '{}') as {
      writtenCount: number;
      syncedFromCommits: Record<string, string>;
    };
    expect(syncOut.writtenCount).toBe(2);
    expect(syncOut.syncedFromCommits['lib-alpha']).not.toBe(syncOut.syncedFromCommits['host-helper']);

    runSyncVendor(['--drift', '--json'], downstream);
    const driftOut = JSON.parse(logs[logs.length - 1] ?? '{}') as {
      drifted: boolean;
      libs: Array<{ lib: string; commitMatches: boolean }>;
    };
    expect(driftOut.drifted).toBe(false);
    expect(driftOut.libs.every((l) => l.commitMatches)).toBe(true);
  });

  it('--metadata-only refreshes VENDOR.json HEAD alongside unrelated foreign WIP and fails closed on actual content drift or invalid flag combos', () => {
    const { upstream, downstream } = cloneSeededRepos(makeTempDir);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg: unknown) => logs.push(String(msg)));

    // Initial full sync so vendored files match upstream
    runSyncVendor(['--upstream-root', upstream, '--json'], downstream);
    commitAll(downstream, 'chore: sync vendor');

    // Create a metadata-only upstream commit (outside src-lib)
    writeFileSync(path.join(upstream, 'NOTES.md'), 'unrelated upstream change\n', 'utf8');
    commitAll(upstream, 'docs: unrelated note');

    // Dirty an unrelated file in downstream outside src/vendor/
    writeFileSync(path.join(downstream, 'README.md'), '# unrelated foreign wip\n', 'utf8');

    // Invalid flag combos must fail closed
    expect(() => runSyncVendor(['--upstream-root', upstream, '--metadata-only', '--verify'], downstream)).toThrow(
      /Cannot combine --metadata-only/i
    );
    expect(() => runSyncVendor(['--upstream-root', upstream, '--metadata-only', '--stage'], downstream)).toThrow(
      /Cannot combine --metadata-only/i
    );
    expect(() => runSyncVendor(['--upstream-root', upstream, '--metadata-only', '--allow-dirty'], downstream)).toThrow(
      /Cannot combine --metadata-only/i
    );

    // Metadata-only refresh succeeds cleanly alongside unrelated foreign WIP
    runSyncVendor(['--upstream-root', upstream, '--lib', 'demo-lib', '--metadata-only', '--json'], downstream);
    const metaOut = JSON.parse(logs[logs.length - 1] ?? '{}') as { writtenCount: number; manifestUpdated: boolean };
    expect(metaOut.writtenCount).toBe(0);
    expect(metaOut.manifestUpdated).toBe(true);

    // Now introduce actual content drift in upstream src-lib and verify --metadata-only fails closed
    writeFileSync(path.join(upstream, 'src-lib', 'index.ts'), 'export const val = 2;\n', 'utf8');
    commitAll(upstream, 'feat: bump val');
    expect(() =>
      runSyncVendor(['--upstream-root', upstream, '--lib', 'demo-lib', '--metadata-only'], downstream)
    ).toThrow(/Refusing --metadata-only sync: vendored file content drift detected/i);
  });

  it('rejects VENDOR.json path traversal in --check mode', () => {
    const { upstream, downstream } = cloneSeededRepos(makeTempDir);
    writeFileSync(path.join(downstream, 'src', 'vendor', 'escape.ts'), 'export const bad = true;\n', 'utf8');
    writeFileSync(
      path.join(downstream, 'src', 'vendor', 'VENDOR.json'),
      JSON.stringify(
        { libs: { 'demo-lib': { source: 'src-lib', files: ['../escape.ts'] } } },
        null,
        2
      ) + '\n',
      'utf8'
    );
    expect(() => runSyncVendor(['--check', '--upstream-root', upstream], downstream)).toThrow(
      /escapes|containment|traversal/i
    );
  });

  it('validateVendorLibraries ignores orphan disk files in staged write mode and rejects symlinked subdirs in check mode', () => {
    const root = makeTempDir('sync-wf-val-');
    const libRoot = path.join(root, 'src', 'vendor', 'demo-lib');
    mkdirSync(libRoot, { recursive: true });
    const entryPath = path.join(libRoot, 'index.ts');
    const orphanPath = path.join(libRoot, 'orphan.ts');
    writeFileSync(entryPath, "import './orphan.js';\n", 'utf8');
    writeFileSync(orphanPath, 'export const orphan = true;\n', 'utf8');

    const manifest = { libs: { 'demo-lib': { files: ['index.ts'] } } };
    const stagedTsSources = new Map([[entryPath, "import './orphan.js';\n"]]);
    const stagedPaths = new Set([entryPath]);
    const stagedResult = validateVendorLibraries(
      root,
      ['demo-lib'],
      manifest,
      new Set<string>(),
      stagedTsSources,
      stagedPaths
    );
    expect(stagedResult.unresolved.has('demo-lib/./orphan.js')).toBe(true);

    // Intermediate symlinked subdirectory check in --check mode (stagedPaths === undefined)
    const outsideDir = makeTempDir('sync-wf-outside-');
    writeFileSync(path.join(outsideDir, 'sub.ts'), 'export const x = 1;\n', 'utf8');
    const linkDir = path.join(libRoot, 'linked');
    symlinkSync(outsideDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    writeFileSync(entryPath, "import './linked/sub.js';\n", 'utf8');
    expect(() =>
      validateVendorLibraries(root, ['demo-lib'], manifest, new Set<string>())
    ).toThrow(/symbolic link|symlink|junction/i);
  });
});
