// @ts-nocheck
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import {
  resolveInProcessAuditTrustModule,
  resolveMemoryJournalCli,
} from './commit-journal-bridge.js';
import { resolveSafeConfigPath } from './commit-journal-config.js';
import {
  resolveJournalTarget,
  type ResolvedJournalTarget,
} from './commit-journal.js';
import { isRegularNonSymlinkFile, redactSensitiveText } from './commit-security.js';

/** [INVARIANT]: Default commit confidence when no verified audit_runs cover the workspace or probe is unavailable. */
export const BASELINE_COMMIT_CONFIDENCE = 0.25;
const SUBPROCESS_TIMEOUT_MS = 25000;
const SUBPROCESS_MAX_BUFFER_BYTES = 1024 * 1024;

export interface StagedAuditTrustProbeRequest {
  cwd: string;
  workspaceId?: string | undefined;
  projectNumber?: number | undefined;
  configPath?: string | undefined;
  stagedPaths?: readonly string[] | undefined;
  modifiedPaths?: readonly string[] | undefined;
}

const stagedAuditTrustResultSchema = z.object({
  trustScore: z.number().min(0).max(1),
  baselineScore: z.number().min(0).max(1),
  criticalBlocker: z.boolean(),
  mode: z.enum(['git', 'fast_baseline', 'fallback']),
});

type InProcessAuditTrustFn = (request: StagedAuditTrustProbeRequest) => Promise<unknown>;

function isInProcessAuditTrustFn(val: unknown): val is InProcessAuditTrustFn {
  return typeof val === 'function';
}

function getInProcessAuditTrustResolver(mod: unknown): InProcessAuditTrustFn | null {
  if (typeof mod !== 'object' || mod === null || !('resolveStagedAuditTrustInProcess' in mod)) {
    return null;
  }
  const candidate = mod.resolveStagedAuditTrustInProcess;
  return isInProcessAuditTrustFn(candidate) ? candidate : null;
}

/**
 * [BOUNDARY]: Node.js in-process audit trust probe. Never invoked inside Bun runtime because
 * Bun cannot load Node's native SQLCipher (`better-sqlite3`) addon in-process.
 */
export async function runAuditTrustInProcessProbe(
  auditTrustModulePath: string,
  request: StagedAuditTrustProbeRequest
): Promise<number | null> {
  if (typeof process.versions['bun'] !== 'undefined') {
    return null;
  }
  if (!isRegularNonSymlinkFile(auditTrustModulePath)) {
    return null;
  }
  try {
    const mod: unknown = await import(pathToFileURL(auditTrustModulePath).href);
    const resolver = getInProcessAuditTrustResolver(mod);
    if (resolver === null) {
      return null;
    }
    const rawResult = await resolver(request);
    const parsed = stagedAuditTrustResultSchema.safeParse(rawResult);
    if (!parsed.success) {
      console.warn('⚠️ Dynamic audit-trust in-process probe returned invalid payload; falling back to default confidence.');
      return null;
    }
    return parsed.data.trustScore;
  } catch (err: unknown) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    console.warn(`⚠️ Dynamic audit-trust in-process probe failed; falling back to default confidence: ${redactSensitiveText(rawMsg)}`);
    return null;
  }
}

/**
 * [BOUNDARY]: Bounded 25s `node .../dist/cli/commands/audit-trust.js --stdin-json` subprocess probe
 * used by Bun `commit.ts` (and as a safe fallback if Node in-process loading fails).
 */
export function runAuditTrustSubprocessProbe(
  auditTrustModulePath: string,
  request: StagedAuditTrustProbeRequest
): number | null {
  if (!isRegularNonSymlinkFile(auditTrustModulePath)) {
    return null;
  }
  try {
    const res = spawnSync('node', [auditTrustModulePath, '--stdin-json'], {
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
      const stderrText = typeof res.stderr === 'string' ? res.stderr.trim() : '';
      const detail =
        res.error !== undefined
          ? res.error.message
          : (stderrText.length > 0 ? stderrText : `exit status ${String(res.status)}`);
      console.warn(`⚠️ Dynamic audit-trust subprocess probe failed; falling back to default confidence: ${redactSensitiveText(detail)}`);
      return null;
    }
    const trimmed = res.stdout.trim();
    if (trimmed.length === 0) {
      console.warn('⚠️ Dynamic audit-trust subprocess probe returned empty output; falling back to default confidence.');
      return null;
    }
    const lastLine = trimmed.split('\n').pop() ?? trimmed;
    const rawJson: unknown = JSON.parse(lastLine);
    const parsed = stagedAuditTrustResultSchema.safeParse(rawJson);
    if (!parsed.success) {
      console.warn('⚠️ Dynamic audit-trust subprocess probe returned invalid payload; falling back to default confidence.');
      return null;
    }
    return parsed.data.trustScore;
  } catch (err: unknown) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    console.warn(`⚠️ Dynamic audit-trust subprocess probe failed; falling back to default confidence: ${redactSensitiveText(rawMsg)}`);
    return null;
  }
}

export interface ResolveDynamicCommitConfidenceOptions {
  cwd: string;
  stagedFiles: readonly string[];
  modifiedFiles: readonly string[];
  validation: 'passed' | 'none' | 'failed';
  explicitConfidence?: number | undefined;
  resolvedTarget?: ResolvedJournalTarget | undefined;
  configPath?: string | undefined;
}

/**
 * [INTENT]: Resolves commit confidence BEFORE git trailers (`History-Confidence:`) are generated
 * so `History-Confidence` and `--journal` `trust:` always record the exact same audit-backed score.
 */
export async function resolveDynamicCommitConfidence(
  options: ResolveDynamicCommitConfidenceOptions
): Promise<number> {
  if (options.explicitConfidence !== undefined) {
    return options.explicitConfidence;
  }
  if (options.validation === 'failed') {
    return 0;
  }
  const effectiveConfig = resolveSafeConfigPath(options.configPath);
  const target = options.resolvedTarget ?? resolveJournalTarget(options.cwd, undefined, effectiveConfig);
  if (
    target.conflictReason !== undefined ||
    target.workspaceId === undefined ||
    target.workspaceId.trim().length === 0
  ) {
    return BASELINE_COMMIT_CONFIDENCE;
  }
  const resolvedCli = resolveMemoryJournalCli(options.cwd, effectiveConfig);
  const auditTrustModule = resolveInProcessAuditTrustModule(resolvedCli);
  if (auditTrustModule === null) {
    return BASELINE_COMMIT_CONFIDENCE;
  }
  const request: StagedAuditTrustProbeRequest = {
    cwd: options.cwd,
    workspaceId: target.workspaceId,
    ...(target.projectNumber !== undefined ? { projectNumber: target.projectNumber } : {}),
    ...(effectiveConfig !== undefined ? { configPath: effectiveConfig } : {}),
    ...(options.stagedFiles.length > 0 ? { stagedPaths: options.stagedFiles } : {}),
    ...(options.modifiedFiles.length > 0 ? { modifiedPaths: options.modifiedFiles } : {}),
  };
  if (typeof process.versions['bun'] === 'undefined') {
    const inProcScore = await runAuditTrustInProcessProbe(auditTrustModule, request);
    if (inProcScore !== null) {
      return inProcScore;
    }
  }
  return runAuditTrustSubprocessProbe(auditTrustModule, request) ?? BASELINE_COMMIT_CONFIDENCE;
}
