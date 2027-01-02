// @ts-nocheck
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { z } from 'zod';
import {
  resolveInProcessAuditTrustModule,
  resolveMemoryJournalCli,
} from './commit-journal-bridge.js';
import { resolveConfigPathSelection } from './commit-journal-config.js';
import {
  resolveJournalTarget,
  type ResolvedJournalTarget,
} from './commit-journal.js';
import { hasSymlinkAncestorSync, isRegularNonSymlinkFile, redactSensitiveText } from './commit-security.js';

/** [INVARIANT]: Default commit confidence when no verified audit_runs cover the workspace or probe is unavailable. */
export const BASELINE_COMMIT_CONFIDENCE = 0.25;
const SUBPROCESS_TIMEOUT_MS = 25000;
const SUBPROCESS_MAX_BUFFER_BYTES = 1024 * 1024;
const MAX_PROBE_ARRAY_ITEMS = 5000;
const MAX_PROBE_STDIN_BYTES = 262_144;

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
  if (typeof mod !== 'object' || mod === null || !Object.hasOwn(mod, 'resolveStagedAuditTrustInProcess')) {
    return null;
  }
  const candidate: unknown = Reflect.get(mod, 'resolveStagedAuditTrustInProcess');
  return isInProcessAuditTrustFn(candidate) ? candidate : null;
}

type InProcessAuditTrustOutcome =
  | { readonly attempted: false }
  | { readonly attempted: true; readonly score: number | null };

async function runAuditTrustInProcessOutcome(
  auditTrustModulePath: string,
  request: StagedAuditTrustProbeRequest
): Promise<InProcessAuditTrustOutcome> {
  if (typeof process.versions['bun'] !== 'undefined') {
    return { attempted: false };
  }
  if (!isRegularNonSymlinkFile(auditTrustModulePath) || hasSymlinkAncestorSync(auditTrustModulePath)) {
    return { attempted: false };
  }
  let resolver: InProcessAuditTrustFn | null;
  try {
    const mod: unknown = await import(pathToFileURL(auditTrustModulePath).href);
    resolver = getInProcessAuditTrustResolver(mod);
  } catch (err: unknown) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    console.warn(`⚠️ Dynamic audit-trust in-process probe import failed; falling back to subprocess: ${sanitizeProbeStderr(rawMsg)}`);
    return { attempted: false };
  }
  if (resolver === null) {
    return { attempted: false };
  }
  try {
    const rawResult = await resolver(request);
    const parsed = stagedAuditTrustResultSchema.safeParse(rawResult);
    if (!parsed.success) {
      console.warn('⚠️ Dynamic audit-trust in-process probe returned invalid payload; falling back to default confidence.');
      return { attempted: true, score: null };
    }
    if (parsed.data.mode === 'fallback') {
      console.warn('⚠️ Dynamic audit-trust in-process probe degraded (mode=fallback).');
    }
    return { attempted: true, score: parsed.data.criticalBlocker ? 0 : parsed.data.trustScore };
  } catch (err: unknown) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    console.warn(`⚠️ Dynamic audit-trust in-process probe failed; falling back to default confidence: ${sanitizeProbeStderr(rawMsg)}`);
    return { attempted: true, score: null };
  }
}

/**
 * [BOUNDARY]: Node.js in-process audit trust probe. Never invoked inside Bun runtime because
 * Bun cannot load Node's native SQLCipher (`better-sqlite3`) addon in-process.
 */
export async function runAuditTrustInProcessProbe(
  auditTrustModulePath: string,
  request: StagedAuditTrustProbeRequest
): Promise<number | null> {
  const outcome = await runAuditTrustInProcessOutcome(auditTrustModulePath, request);
  return outcome.attempted ? outcome.score : null;
}

function sanitizeProbeStderr(raw: string): string {
  const stripped = stripVTControlCharacters(raw);
  const redacted = redactSensitiveText(stripped);
  const cleaned = redacted.replace(/[\p{Cc}\u2028\u2029]/gu, ' ').trim();
  return cleaned.length > 400 ? `${cleaned.slice(0, 397)}...` : cleaned;
}

function serializeAuditTrustProbeRequest(request: StagedAuditTrustProbeRequest): string | null {
  const stagedCount = request.stagedPaths?.length ?? 0;
  const modifiedCount = request.modifiedPaths?.length ?? 0;
  if (stagedCount > MAX_PROBE_ARRAY_ITEMS || modifiedCount > MAX_PROBE_ARRAY_ITEMS) {
    console.warn(
      `⚠️ Dynamic audit-trust subprocess probe skipped (path count staged=${String(stagedCount)} modified=${String(modifiedCount)} exceeds limit ${String(MAX_PROBE_ARRAY_ITEMS)}); falling back to default confidence.`
    );
    return null;
  }
  let estimatedChars = 0;
  for (const list of [request.stagedPaths, request.modifiedPaths]) {
    if (list === undefined) continue;
    for (const p of list) {
      estimatedChars += p.length;
      if (estimatedChars > MAX_PROBE_STDIN_BYTES) {
        console.warn(
          `⚠️ Dynamic audit-trust subprocess probe skipped (estimated path length exceeds limit ${String(MAX_PROBE_STDIN_BYTES)} bytes); falling back to default confidence.`
        );
        return null;
      }
    }
  }
  const serializedRequest = JSON.stringify(request);
  const payloadBytes =
    serializedRequest.length > MAX_PROBE_STDIN_BYTES
      ? serializedRequest.length
      : Buffer.byteLength(serializedRequest, 'utf8');
  if (payloadBytes > MAX_PROBE_STDIN_BYTES) {
    console.warn(
      `⚠️ Dynamic audit-trust subprocess probe skipped (payload ${String(payloadBytes)} bytes exceeds limit ${String(MAX_PROBE_STDIN_BYTES)}); falling back to default confidence.`
    );
    return null;
  }
  return serializedRequest;
}

function formatSubprocessProbeFailureDetail(res: {
  error?: Error | undefined;
  status: number | null;
  signal: NodeJS.Signals | null;
  stderr: string | Buffer | null;
}): string {
  if (res.error !== undefined) return sanitizeProbeStderr(res.error.message);
  const stderrText = typeof res.stderr === 'string' ? res.stderr.trim() : '';
  if (stderrText.length > 0) return sanitizeProbeStderr(stderrText);
  if (res.status === null && res.signal !== null) return `signal ${res.signal}`;
  return `exit status ${String(res.status)}`;
}

/**
 * [BOUNDARY]: Bounded 25s `node .../dist/cli/commands/audit-trust.js --stdin-json` subprocess probe
 * used by `bin/commit.ts` / `dist/commit.js` under Bun (and when Node's in-process import/export is unavailable).
 */
export function runAuditTrustSubprocessProbe(
  auditTrustModulePath: string,
  request: StagedAuditTrustProbeRequest
): number | null {
  if (!isRegularNonSymlinkFile(auditTrustModulePath) || hasSymlinkAncestorSync(auditTrustModulePath)) {
    return null;
  }
  try {
    const serializedRequest = serializeAuditTrustProbeRequest(request);
    if (serializedRequest === null) {
      return null;
    }
    const res = spawnSync('node', [auditTrustModulePath, '--stdin-json'], {
      input: serializedRequest,
      cwd: request.cwd,
      encoding: 'utf-8',
      timeout: SUBPROCESS_TIMEOUT_MS,
      maxBuffer: SUBPROCESS_MAX_BUFFER_BYTES,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });
    if (res.error !== undefined || res.status !== 0 || typeof res.stdout !== 'string') {
      console.warn(
        `⚠️ Dynamic audit-trust subprocess probe failed; falling back to default confidence: ${formatSubprocessProbeFailureDetail(res)}`
      );
      return null;
    }
    const trimmed = res.stdout.trim();
    if (trimmed.length === 0) {
      console.warn('⚠️ Dynamic audit-trust subprocess probe returned empty output; falling back to default confidence.');
      return null;
    }
    // [BOUNDARY]: Parse only the final stdout line so leading CLI warnings do not break JSON parsing.
    const lastLine = trimmed.split('\n').pop() ?? trimmed;
    const rawJson: unknown = JSON.parse(lastLine);
    const parsed = stagedAuditTrustResultSchema.safeParse(rawJson);
    if (!parsed.success) {
      console.warn('⚠️ Dynamic audit-trust subprocess probe returned invalid payload; falling back to default confidence.');
      return null;
    }
    const stderrText = typeof res.stderr === 'string' ? res.stderr.trim() : '';
    const sanitizedStderr = stderrText.length > 0 ? sanitizeProbeStderr(stderrText) : '';
    if (parsed.data.mode === 'fallback' || sanitizedStderr.length > 0) {
      const detail = sanitizedStderr.length > 0 ? sanitizedStderr : 'mode=fallback';
      console.warn(`⚠️ Dynamic audit-trust subprocess probe degraded (${detail}).`);
    }
    return parsed.data.criticalBlocker ? 0 : parsed.data.trustScore;
  } catch (err: unknown) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    console.warn(`⚠️ Dynamic audit-trust subprocess probe failed; falling back to default confidence: ${sanitizeProbeStderr(rawMsg)}`);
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
  const configSelection = resolveConfigPathSelection(options.configPath);
  if (configSelection.status === 'invalid') {
    return BASELINE_COMMIT_CONFIDENCE;
  }
  const effectiveConfig = configSelection.status === 'ok' ? configSelection.path : undefined;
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
  // [INVARIANT]: Subprocess fallback runs only when in-process loading is unavailable (Bun runtime or import/export unavailable), never re-running after resolver() already executed.
  const inProc = await runAuditTrustInProcessOutcome(auditTrustModule, request);
  if (inProc.attempted) {
    return inProc.score ?? BASELINE_COMMIT_CONFIDENCE;
  }
  return runAuditTrustSubprocessProbe(auditTrustModule, request) ?? BASELINE_COMMIT_CONFIDENCE;
}
