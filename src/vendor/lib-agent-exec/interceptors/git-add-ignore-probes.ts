// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { blockGitAdd, mergeGitEnv } from './git-add-broad-scan.js';
import { sanitizeBannerToken } from '../ansi.js';

export interface GitIgnoreProbe {
  ignored: boolean;
  pattern: string | null;
  sourceFile?: string | null;
  failed?: boolean;
}

/**
 * [INTENT]: Ask git (in the payload cwd) whether a path is ignored, and by which pattern.
 * Tracked files are never reported as ignored by `git check-ignore`.
 */
export function probeGitIgnore(
  cwd: string,
  target: string,
  gitOverrideFlags: readonly string[] = [],
  payloadEnv?: Record<string, string | undefined>
): GitIgnoreProbe {
  const batch = runGitCheckIgnoreBatch(cwd, [target], gitOverrideFlags, payloadEnv);
  if (batch.failed) {
    return { ignored: false, pattern: null, sourceFile: null, failed: true };
  }
  return batch.probes.get(target) ?? { ignored: false, pattern: null, sourceFile: null };
}

const WHOLESALE_AGENTS_PATTERNS: ReadonlySet<string> = new Set([
  '.agents', '.agents/', '.agents/*', '.agents/**', '.agents/**/*',
]);

export function isWholesaleAgentsIgnore(pattern: string | null, sourceFile?: string | null): boolean {
  if (pattern === null) return false;
  const trimmed = pattern.trim().replace(/^\/+/, '').replace(/^\*\*\//, '').toLowerCase();
  const norm = trimmed.endsWith('/') && trimmed.length > 1 ? trimmed.slice(0, -1) : trimmed;
  if (WHOLESALE_AGENTS_PATTERNS.has(trimmed) || WHOLESALE_AGENTS_PATTERNS.has(norm)) return true;
  if ((norm === '*' || norm === '**' || norm === '**/*') && typeof sourceFile === 'string') {
    const normSource = sourceFile.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    return normSource === '.agents/.gitignore' || normSource.endsWith('/.agents/.gitignore');
  }
  const agentsIdx = norm.lastIndexOf('/.agents');
  return agentsIdx !== -1 && (WHOLESALE_AGENTS_PATTERNS.has(norm.slice(agentsIdx + 1)) || WHOLESALE_AGENTS_PATTERNS.has(trimmed.slice(agentsIdx + 1)));
}

export function probePrivateStateInDir(dirPath: string): 'missing' | 'clean' | 'private' | 'error' {
  const baseName = path.basename(dirPath).toLowerCase();
  const agentsDir = baseName === '.agents' ? dirPath : path.join(dirPath, '.agents');
  try {
    const entries = fs.readdirSync(agentsDir);
    const hasPrivate = entries.some((entryName) => {
      const nameLower = entryName.toLowerCase();
      return nameLower === 'scratch' || nameLower === 'cache' || nameLower.endsWith('issues.jsonl');
    });
    return hasPrivate ? 'private' : 'clean';
  } catch (err: unknown) {
    const code = typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : '';
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`WARN: failed inspecting '${sanitizeBannerToken(agentsDir)}': ${sanitizeBannerToken(msg)}`);
    return 'error';
  }
}

function runGitCheckIgnoreBatch(
  cwd: string,
  targets: readonly string[],
  gitOverrideFlags: readonly string[] = [],
  payloadEnv?: Record<string, string | undefined>
): { probes: Map<string, GitIgnoreProbe>; failed: boolean } {
  const result = new Map<string, GitIgnoreProbe>();
  if (targets.length === 0) return { probes: result, failed: false };
  try {
    const res = spawnSync('git', [...gitOverrideFlags, 'check-ignore', '-v', '-z', '--stdin'], {
      cwd,
      encoding: 'utf8',
      input: `${targets.join('\0')}\0`,
      timeout: 10000,
      windowsHide: true,
      env: mergeGitEnv(payloadEnv),
    });
    if (res.error !== undefined) {
      console.error(`[git-add-ignore-probes] git check-ignore batch failed: ${sanitizeBannerToken(res.error.message)}`);
      return { probes: result, failed: true };
    }
    if (res.status !== 0 && res.status !== 1) {
      const detail = typeof res.stderr === 'string' && res.stderr.trim().length > 0 ? res.stderr.trim() : `exit ${String(res.status)}`;
      console.error(`[git-add-ignore-probes] git check-ignore batch exited abnormally: ${sanitizeBannerToken(detail)}`);
      return { probes: result, failed: true };
    }
    if (res.status !== 0 || typeof res.stdout !== 'string' || res.stdout.length === 0) return { probes: result, failed: false };
    const fields = res.stdout.split('\0');
    for (let i = 0; i + 3 < fields.length; i += 4) {
      const sourceFile = fields[i] ?? null;
      const pattern = fields[i + 2] ?? null;
      const pathname = fields[i + 3];
      if (pathname !== undefined && pathname.length > 0) {
        result.set(pathname, { ignored: pattern !== null && !pattern.startsWith('!'), pattern, sourceFile });
      }
    }
    return { probes: result, failed: false };
  } catch (err: unknown) {
    console.error(`[git-add-ignore-probes] git check-ignore batch failed: ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
    return { probes: result, failed: true };
  }
}

export function probeGitIgnoreBatch(
  cwd: string,
  targets: readonly string[],
  gitOverrideFlags: readonly string[] = [],
  payloadEnv?: Record<string, string | undefined>
): Map<string, GitIgnoreProbe> {
  return runGitCheckIgnoreBatch(cwd, targets, gitOverrideFlags, payloadEnv).probes;
}

export function guardBroadAgentsForceAdd(
  rawLabel: string,
  repoRoot: string,
  gitOverrideFlags: readonly string[] = [],
  payloadEnv?: Record<string, string | undefined>,
  preProbes?: ReadonlyMap<string, GitIgnoreProbe>,
): ReadonlyMap<string, GitIgnoreProbe> | undefined {
  const rootAgentsDir = path.resolve(repoRoot, '.agents');
  const stateProbe = probePrivateStateInDir(rootAgentsDir);
  if (stateProbe === 'error') {
    blockGitAdd(`Refusing to force-add broad directory '${sanitizeBannerToken(rawLabel)}': could not inspect '.agents' for private state.`, `Remove '${sanitizeBannerToken(rawLabel)}' from 'git add -f'. Stage explicit tracked paths only.`);
  }
  if (stateProbe === 'private') {
    blockGitAdd(`Refusing to force-add broad directory '${sanitizeBannerToken(rawLabel)}': '.agents' contains scratch/cache directories or *issues.jsonl logs.`, `Remove '${sanitizeBannerToken(rawLabel)}' from 'git add -f'. Stage explicit tracked paths only.`);
  }
  if (stateProbe === 'clean') {
    let probes = preProbes;
    if (probes === undefined || !probes.has('.agents') || (!probes.get('.agents')?.ignored && !probes.has('.agents/.gitignore'))) {
      const batch = runGitCheckIgnoreBatch(repoRoot, ['.agents', '.agents/.gitignore'], gitOverrideFlags, payloadEnv);
      if (batch.failed) {
        blockGitAdd(`Refusing to force-add broad directory '${sanitizeBannerToken(rawLabel)}': git check-ignore failed while verifying '.agents' ignore policy.`, `Stage explicit tracked paths instead of '${sanitizeBannerToken(rawLabel)}'.`);
      }
      probes = batch.probes;
    }
    const dirProbe = probes.get('.agents');
    const childProbe = (dirProbe !== undefined && dirProbe.ignored) ? dirProbe : probes.get('.agents/.gitignore');
    if (childProbe !== undefined && childProbe.ignored && isWholesaleAgentsIgnore(childProbe.pattern, childProbe.sourceFile)) {
      blockGitAdd(`Refusing to force-add broad directory '${sanitizeBannerToken(rawLabel)}': this repo ignores '.agents/' wholesale (${sanitizeBannerToken(childProbe.pattern ?? '.agents/')}), so its agent tooling must stay out of git.`, `Remove '${sanitizeBannerToken(rawLabel)}' from 'git add -f'. Stage explicit tracked paths only.`);
    }
    return probes;
  }
  return undefined;
}

export interface PendingAgentsProbe {
  rawSpec: string;
  probeRoot: string;
  probeTarget: string;
  isWildcardOrRootGlob: boolean;
}

export function evaluateAgentsIgnoreProbes(
  agentsProbes: readonly PendingAgentsProbe[],
  repoRoot: string,
  hasForce: boolean,
  gitOverrideFlags: readonly string[],
  payloadEnv: Record<string, string | undefined> | undefined,
  preRootProbes?: ReadonlyMap<string, GitIgnoreProbe>,
): boolean {
  if (agentsProbes.length === 0) return false;
  const probesByRoot = new Map<string, string[]>();
  for (const item of agentsProbes) {
    if (item.probeRoot === repoRoot && preRootProbes !== undefined && preRootProbes.has(item.probeTarget)) continue;
    const list = probesByRoot.get(item.probeRoot) ?? [];
    list.push(item.probeTarget);
    probesByRoot.set(item.probeRoot, list);
  }
  const probeResultsByRoot = new Map<string, Map<string, GitIgnoreProbe>>();
  if (preRootProbes !== undefined) probeResultsByRoot.set(repoRoot, new Map(preRootProbes));
  for (const [probeRoot, targets] of probesByRoot) {
    const batch = runGitCheckIgnoreBatch(probeRoot, targets, gitOverrideFlags, payloadEnv);
    if (batch.failed) {
      blockGitAdd(`Refusing to ${hasForce ? 'force-add' : 'add'} '.agents' paths: git check-ignore failed while verifying ignore policy.`, 'Stage explicit tracked paths only.');
    }
    const existing = probeResultsByRoot.get(probeRoot);
    if (existing !== undefined) { for (const [k, v] of batch.probes) existing.set(k, v); }
    else probeResultsByRoot.set(probeRoot, batch.probes);
  }
  let anyIgnoredAgents = false;
  let suppressForceInject = false;
  let cachedRootProbes: ReadonlyMap<string, GitIgnoreProbe> | undefined = probeResultsByRoot.get(repoRoot);
  for (const item of agentsProbes) {
    const rootProbes = probeResultsByRoot.get(item.probeRoot);
    const probe = rootProbes?.get(item.probeTarget) ?? { ignored: false, pattern: null, sourceFile: null };
    if (probe.ignored && isWholesaleAgentsIgnore(probe.pattern, probe.sourceFile)) {
      blockGitAdd(`Refusing to ${hasForce ? 'force-add' : 'add'} '${sanitizeBannerToken(item.rawSpec)}': this repo ignores '.agents/' wholesale (${sanitizeBannerToken(probe.pattern ?? '.agents/')}), so its agent tooling must stay out of git.`, `Remove '${sanitizeBannerToken(item.rawSpec)}' from 'git add' (and drop -f). Stage explicit tracked paths only.`);
    } else if (probe.ignored) {
      // [INVARIANT]: Wildcard/root globs run guardBroadAgentsForceAdd and suppress auto-injecting -f on broad globs.
      if (!hasForce && item.isWildcardOrRootGlob) {
        const nextProbes = guardBroadAgentsForceAdd(item.rawSpec, repoRoot, gitOverrideFlags, payloadEnv, cachedRootProbes);
        if (nextProbes !== undefined) cachedRootProbes = nextProbes;
        suppressForceInject = true;
        continue;
      }
      anyIgnoredAgents = true;
    }
  }
  return anyIgnoredAgents && !suppressForceInject;
}
