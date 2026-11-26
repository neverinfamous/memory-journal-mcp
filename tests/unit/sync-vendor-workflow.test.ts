import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runSyncVendor } from '../../scripts/sync-vendor.js';

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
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

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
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
    const { upstream, downstream } = seedUpstreamAndDownstream(makeTempDir);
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
    const { upstream, downstream } = seedUpstreamAndDownstream(makeTempDir);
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
    const { upstream, downstream } = seedUpstreamAndDownstream(makeTempDir);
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
    const { upstream, downstream } = seedUpstreamAndDownstream(makeTempDir);
    expect(() => runSyncVendor(['--drift', '--check', '--upstream-root', upstream], downstream)).toThrow(/Cannot combine/);
    expect(() => runSyncVendor(['--drift', '--stage', '--upstream-root', upstream], downstream)).toThrow(/Cannot combine/);
    expect(() => runSyncVendor(['--check', '--stage', '--upstream-root', upstream], downstream)).toThrow(/Cannot combine/);
  });

  it('syncs and checks drift across multiple sibling upstream repositories independently', () => {
    const parent = makeTempDir('sync-multi-root-');
    const upstreamA = path.join(parent, 'lib-alpha');
    const upstreamB = path.join(parent, 'host-tools');
    const downstream = path.join(parent, 'consumer-repo');

    mkdirSync(path.join(upstreamA, 'src'), { recursive: true });
    writeFileSync(path.join(upstreamA, 'package.json'), '{"name":"lib-alpha","dependencies":{}}', 'utf8');
    writeFileSync(path.join(upstreamA, 'src', 'alpha.ts'), 'export const alpha = 1;\n', 'utf8');
    runGit(upstreamA, ['init', '--quiet']);
    commitAll(upstreamA, 'feat: alpha');

    mkdirSync(path.join(upstreamB, '.agents', 'scripts'), { recursive: true });
    writeFileSync(path.join(upstreamB, 'package.json'), '{"name":"host-tools","dependencies":{}}', 'utf8');
    writeFileSync(path.join(upstreamB, '.agents', 'scripts', 'helper.ts'), 'export const helper = true;\n', 'utf8');
    runGit(upstreamB, ['init', '--quiet']);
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
    runGit(downstream, ['init', '--quiet']);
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
});
