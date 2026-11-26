import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { assertNoSymlinkInSubpath } from './sync-vendor-guards.js';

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

export function resolveContainmentPath(
  rootDir: string,
  relPath: string,
  subjectLabel: string,
  rootLabel = 'root directory',
  detailValue = relPath
): string {
  const rootResolved = resolve(rootDir);
  const candidate = resolve(join(rootResolved, relPath));
  const rel = relative(rootResolved, candidate);
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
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
    execFileSync('git', ['add', '--', ...chunk], {
      cwd,
      stdio: 'inherit',
      windowsHide: true,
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
