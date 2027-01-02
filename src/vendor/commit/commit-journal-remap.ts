// @ts-nocheck
/**
 * [INTENT]: Synchronizes rewritten local commit SHAs (`--amend` / `--rescore`) with
 * `memory-journal-mcp` (`memory_journal.auto_context`, `Commit: <sha>` trailers, target
 * `commit-narrative` metadata/anchors, and `audit_runs.head_sha`) via Node in-process
 * `import()` or a bounded `15s` `node .../dist/cli/commands/commit-remap.js --stdin-json` subprocess.
 *
 * [BOUNDARY]: 100% path-neutral and soft-failing when `memory-journal-mcp` or `commit-remap.js`
 * is absent so standalone `commit` remains portable outside the Memory Journal ecosystem.
 */

import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import {
  resolveInProcessCommitRemapModule,
  resolveMemoryJournalCli,
} from './commit-journal-bridge.js';
import { resolveConfigPathSelection } from './commit-journal-config.js';
import {
  resolveJournalTarget,
  type ResolvedJournalTarget,
} from './commit-journal.js';
import { isRegularNonSymlinkFile, redactSensitiveText } from './commit-security.js';

const SUBPROCESS_TIMEOUT_MS = 15_000;
const SUBPROCESS_MAX_BUFFER_BYTES = 1024 * 1024;

export interface CommitShaMapping {
  readonly oldSha: string;
  readonly newSha: string;
}

export interface CommitRemapTargetUpdate {
  readonly oldSha: string;
  readonly newSha: string;
  readonly impactScore?: number | undefined;
  readonly trustScore?: number | undefined;
  readonly validationStatus?: 'passed' | 'none' | 'failed' | undefined;
  readonly contentBody?: string | undefined;
  readonly anchors?: readonly string[] | undefined;
}

export interface CommitRemapBridgeRequest {
  readonly cwd: string;
  readonly workspaceId?: string | undefined;
  readonly projectNumber?: number | undefined;
  readonly configPath?: string | undefined;
  readonly mappings: readonly CommitShaMapping[];
  readonly updatedTarget?: CommitRemapTargetUpdate | undefined;
}

const commitRemapResultSchema = z
  .object({
    success: z.literal(true),
    workspaceId: z.string().min(1).max(255),
    remappedEntries: z.number().int().nonnegative(),
    remappedAuditRuns: z.number().int().nonnegative(),
    targetEntryUpdated: z.boolean(),
  })
  .strict();

export type CommitRemapBridgeResult = z.infer<typeof commitRemapResultSchema>;

type InProcessCommitRemapFn = (request: CommitRemapBridgeRequest) => Promise<unknown>;

function isInProcessCommitRemapFn(val: unknown): val is InProcessCommitRemapFn {
  return typeof val === 'function';
}

function getInProcessCommitRemapFn(mod: unknown): InProcessCommitRemapFn | null {
  if (typeof mod !== 'object' || mod === null || !('remapCommitShasInProcess' in mod)) {
    return null;
  }
  const candidate = mod.remapCommitShasInProcess;
  return isInProcessCommitRemapFn(candidate) ? candidate : null;
}

type InProcessRemapOutcome =
  | { readonly attempted: false }
  | { readonly attempted: true; readonly result: CommitRemapBridgeResult | null };

async function runCommitRemapInProcess(
  modulePath: string,
  request: CommitRemapBridgeRequest
): Promise<InProcessRemapOutcome> {
  // [INVARIANT]: Never load Node's native SQLCipher addon in-process under Bun runtime.
  if (typeof process.versions['bun'] !== 'undefined') return { attempted: false };
  if (!isRegularNonSymlinkFile(modulePath)) return { attempted: false };
  let fn: InProcessCommitRemapFn | null;
  try {
    const mod: unknown = await import(pathToFileURL(modulePath).href);
    fn = getInProcessCommitRemapFn(mod);
  } catch (err: unknown) {
    console.warn(
      `⚠️ In-process journal SHA remap import failed; falling back to subprocess: ${redactSensitiveText(err instanceof Error ? err.message : String(err))}`
    );
    return { attempted: false };
  }
  if (fn === null) return { attempted: false };
  try {
    const raw = await fn(request);
    const parsed = commitRemapResultSchema.safeParse(raw);
    if (!parsed.success) {
      console.warn('⚠️ In-process journal SHA remap returned invalid payload; skipping remap.');
      return { attempted: true, result: null };
    }
    return { attempted: true, result: parsed.data };
  } catch (err: unknown) {
    console.warn(
      `⚠️ In-process journal SHA remap failed: ${redactSensitiveText(err instanceof Error ? err.message : String(err))}`
    );
    return { attempted: true, result: null };
  }
}

function runCommitRemapSubprocess(
  modulePath: string,
  request: CommitRemapBridgeRequest
): CommitRemapBridgeResult | null {
  if (!isRegularNonSymlinkFile(modulePath)) return null;
  try {
    const res = spawnSync('node', [modulePath, '--stdin-json'], {
      input: JSON.stringify(request),
      cwd: request.cwd,
      encoding: 'utf-8',
      timeout: SUBPROCESS_TIMEOUT_MS,
      maxBuffer: SUBPROCESS_MAX_BUFFER_BYTES,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });
    if (res.error !== undefined || res.status !== 0 || typeof res.stdout !== 'string') {
      const detail =
        res.error?.message ||
        (typeof res.stderr === 'string' && res.stderr.trim().length > 0 ? res.stderr.trim() : '') ||
        `exit ${String(res.status)}`;
      console.warn(`⚠️ Journal SHA remap subprocess warning: ${redactSensitiveText(detail)}`);
      return null;
    }
    const trimmed = res.stdout.trim();
    if (trimmed.length === 0) {
      console.warn('⚠️ Journal SHA remap subprocess returned empty output; skipping remap.');
      return null;
    }
    // [BOUNDARY]: Parse only the final stdout line so leading CLI warnings do not break JSON parsing.
    const lastLine = trimmed.split('\n').pop() ?? trimmed;
    const parsed = commitRemapResultSchema.safeParse(JSON.parse(lastLine));
    if (!parsed.success) {
      console.warn('⚠️ Journal SHA remap subprocess returned invalid payload; skipping remap.');
      return null;
    }
    return parsed.data;
  } catch (err: unknown) {
    console.warn(
      `⚠️ Journal SHA remap warning: ${redactSensitiveText(err instanceof Error ? err.message : String(err))}`
    );
    return null;
  }
}

export async function remapJournalAndAuditShas(options: {
  readonly cwd: string;
  readonly mappings: readonly CommitShaMapping[];
  readonly explicitProjectNumber?: number | undefined;
  readonly resolvedTarget?: ResolvedJournalTarget | undefined;
  readonly configPath?: string | undefined;
  readonly updatedTarget?: CommitRemapTargetUpdate | undefined;
}): Promise<CommitRemapBridgeResult | null> {
  if (options.mappings.length === 0) return null;
  const configSelection = resolveConfigPathSelection(options.configPath);
  if (configSelection.status === 'invalid') {
    return null;
  }
  const effectiveConfig = configSelection.status === 'ok' ? configSelection.path : undefined;
  const target =
    options.resolvedTarget ??
    resolveJournalTarget(options.cwd, options.explicitProjectNumber, effectiveConfig);
  if (target.conflictReason !== undefined) {
    console.warn(`⚠️ Skipping journal SHA remap due to workspace conflict: ${redactSensitiveText(target.conflictReason)}`);
    return null;
  }
  if (target.workspaceId === undefined || target.workspaceId.trim().length === 0) {
    return null;
  }
  const resolvedCli = resolveMemoryJournalCli(options.cwd, effectiveConfig);
  const remapModule = resolveInProcessCommitRemapModule(resolvedCli);
  if (remapModule === null) return null;

  const request: CommitRemapBridgeRequest = {
    cwd: options.cwd,
    workspaceId: target.workspaceId,
    ...(target.projectNumber !== undefined ? { projectNumber: target.projectNumber } : {}),
    ...(effectiveConfig !== undefined ? { configPath: effectiveConfig } : {}),
    mappings: options.mappings,
    ...(options.updatedTarget !== undefined ? { updatedTarget: options.updatedTarget } : {}),
  };

  // [INVARIANT]: Subprocess fallback runs only when inProc.attempted is false (Bun runtime or import/export unavailable) and is suppressed once remapCommitShasInProcess executes to prevent duplicate SQLite mutations.
  const inProc = await runCommitRemapInProcess(remapModule, request);
  const result = inProc.attempted ? inProc.result : runCommitRemapSubprocess(remapModule, request);
  if (result !== null && (result.remappedEntries > 0 || result.remappedAuditRuns > 0)) {
    console.log(
      `📓 Remapped journal/audit SHA references (${String(result.remappedEntries)} journal entry(s), ${String(result.remappedAuditRuns)} audit_runs row(s)).`
    );
  }
  return result;
}
