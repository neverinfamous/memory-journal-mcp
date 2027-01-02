// @ts-nocheck
import {
  normalizeRegistryPath,
  readNormalizedMemoryJournalRegistry,
  resolveCachedDirRealpath,
  type NormalizedRegistryEntry,
} from './commit-journal-bridge.js';

export interface ResolvedJournalTarget {
  workspaceId?: string;
  projectNumber?: number;
  conflictReason?: string;
}

function getCandidateRegistryPaths(cwd: string): string[] {
  const logical = normalizeRegistryPath(cwd);
  const real = resolveCachedDirRealpath(cwd);
  if (real === null) return [logical];
  const canonical = normalizeRegistryPath(real);
  return canonical !== logical ? [logical, canonical] : [logical];
}

function matchesRegistryPrefix(cwdPath: string, entryPath: string): boolean {
  if (entryPath.length === 0) return false;
  return cwdPath.startsWith(entryPath) && (cwdPath.length === entryPath.length || cwdPath.charCodeAt(entryPath.length) === 47);
}

function findBestEntryMatchLen(
  entry: NormalizedRegistryEntry,
  candidatePaths: readonly string[]
): number {
  const norm = entry.normalizedPath;
  const canon = entry.canonicalNormalizedPath;
  let bestLen = -1;
  for (const cwdPath of candidatePaths) {
    if (norm.length > bestLen && matchesRegistryPrefix(cwdPath, norm)) {
      bestLen = norm.length;
    }
    if (canon !== undefined && canon.length > bestLen && matchesRegistryPrefix(cwdPath, canon)) {
      bestLen = canon.length;
    }
  }
  return bestLen;
}

function findLongestRegistryPathMatch(
  entries: readonly NormalizedRegistryEntry[],
  candidatePaths: readonly string[]
): { workspaceId: string; projectNumber?: number; matchLen: number } | undefined {
  let best: { workspaceId: string; projectNumber?: number; matchLen: number } | undefined;
  for (const entry of entries) {
    const matchLen = findBestEntryMatchLen(entry, candidatePaths);
    if (matchLen !== -1 && (best === undefined || matchLen > best.matchLen)) {
      best = {
        workspaceId: entry.workspaceId,
        ...(entry.projectNumber !== undefined ? { projectNumber: entry.projectNumber } : {}),
        matchLen,
      };
    }
  }
  return best;
}

// [INTENT]: Matches sibling `<repo>.wiki` (and nested paths) to its parent repo entry when the wiki repo is not explicitly registered.
function findLongestCompanionWikiMatch(
  entries: readonly NormalizedRegistryEntry[],
  candidatePaths: readonly string[]
): { workspaceId: string; projectNumber?: number; matchLen: number } | undefined {
  let best: { workspaceId: string; projectNumber?: number; matchLen: number } | undefined;
  for (const entry of entries) {
    const wikiNorm = `${entry.normalizedPath}.wiki`;
    const wikiCanon = entry.canonicalNormalizedPath !== undefined ? `${entry.canonicalNormalizedPath}.wiki` : undefined;
    let matchLen = -1;
    for (const cwdPath of candidatePaths) {
      if (wikiNorm.length > matchLen && matchesRegistryPrefix(cwdPath, wikiNorm)) {
        matchLen = wikiNorm.length;
      }
      if (wikiCanon !== undefined && wikiCanon.length > matchLen && matchesRegistryPrefix(cwdPath, wikiCanon)) {
        matchLen = wikiCanon.length;
      }
    }
    if (matchLen !== -1 && (best === undefined || matchLen > best.matchLen)) {
      best = {
        workspaceId: entry.workspaceId,
        ...(entry.projectNumber !== undefined ? { projectNumber: entry.projectNumber } : {}),
        matchLen,
      };
    }
  }
  return best;
}

function findWorkspacesByProjectNumber(
  entries: readonly NormalizedRegistryEntry[],
  projectNumber: number
): string[] {
  const matches: string[] = [];
  for (const entry of entries) {
    if (entry.projectNumber === projectNumber) {
      matches.push(entry.workspaceId);
    }
  }
  return matches;
}

// [INVARIANT]: On conflict, intentionally preserves workspaceId, explicit projectNumber, and conflictReason together; createJournalEntry is the fail-closed boundary that rejects writes when conflictReason is set.
function resolveExplicitProjectWorkspace(
  entries: NonNullable<ReturnType<typeof readNormalizedMemoryJournalRegistry>>,
  bestPathMatch: ReturnType<typeof findLongestRegistryPathMatch>,
  explicitProjectNumber: number,
  result: ResolvedJournalTarget
): void {
  if (bestPathMatch !== undefined && bestPathMatch.projectNumber === explicitProjectNumber) {
    result.workspaceId = bestPathMatch.workspaceId;
    return;
  }
  if (bestPathMatch !== undefined) {
    const registeredLabel = bestPathMatch.projectNumber !== undefined
      ? `#${String(bestPathMatch.projectNumber)}`
      : 'unassigned project';
    const conflictReason = `--journal-project ${String(explicitProjectNumber)} conflicts with registered workspace '${bestPathMatch.workspaceId}' (${registeredLabel}). Refusing cross-workspace journal write.`;
    result.workspaceId = bestPathMatch.workspaceId;
    result.conflictReason = conflictReason;
    console.warn(`⚠️ AUTONOMOUS HEALING: ${conflictReason}`);
    return;
  }
  const matchedWorkspaces = findWorkspacesByProjectNumber(entries, explicitProjectNumber);
  if (matchedWorkspaces.length === 1 && matchedWorkspaces[0] !== undefined) {
    result.workspaceId = matchedWorkspaces[0];
    return;
  }
  if (matchedWorkspaces.length > 1) {
    const conflictReason = `--journal-project ${String(explicitProjectNumber)} matches multiple registered workspaces (${matchedWorkspaces.join(', ')}). Refusing ambiguous journal write.`;
    result.conflictReason = conflictReason;
    console.warn(`⚠️ AUTONOMOUS HEALING: ${conflictReason}`);
  }
}

// [INTENT]: Resolves deterministic workspace_id and project_number from PROJECT_REGISTRY / memory-journal.config.{json,yaml,yml} so commit.ts --journal never falls back to keyword-alias matching.
export function resolveJournalTarget(
  cwd: string,
  explicitProjectNumber?: number,
  configPath?: string
): ResolvedJournalTarget {
  const result: ResolvedJournalTarget = {};
  if (explicitProjectNumber !== undefined) {
    result.projectNumber = explicitProjectNumber;
  }

  const entries = readNormalizedMemoryJournalRegistry(configPath, cwd);
  if (entries === undefined) {
    return result;
  }

  const candidatePaths = getCandidateRegistryPaths(cwd);
  const directMatch = findLongestRegistryPathMatch(entries, candidatePaths);
  const wikiMatch = findLongestCompanionWikiMatch(entries, candidatePaths);
  const bestPathMatch =
    wikiMatch !== undefined && (directMatch === undefined || wikiMatch.matchLen > directMatch.matchLen)
      ? wikiMatch
      : directMatch;
  if (explicitProjectNumber !== undefined) {
    resolveExplicitProjectWorkspace(entries, bestPathMatch, explicitProjectNumber, result);
  } else if (bestPathMatch !== undefined) {
    result.workspaceId = bestPathMatch.workspaceId;
    if (bestPathMatch.projectNumber !== undefined) {
      result.projectNumber = bestPathMatch.projectNumber;
    }
  }

  return result;
}
