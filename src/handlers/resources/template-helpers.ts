/**
 * Helpers shared by the project-scoped template resources (templates.ts).
 * [BOUNDARY] `resolveCommitGithub` and matched registry entries suppress `process.cwd()` / host `context.github` fallbacks (and throw `InvalidParams` on ambiguous `project_number`); outside network transport, `resolveProjectScope` still falls back to `process.cwd()` when `projectNumber` is unregistered.
 */

import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import type { JournalEntry } from '../../types/index.js'
import { parseSessionCommitContext } from '../../types/auto-context.js'
import {
    isEffectiveNetworkTransport,
    resolveEffectiveProjectRegistry,
} from '../../utils/workspace-resolver.js'
import {
    getGitHubIntegration,
    type GitHubIntegration,
} from '../../github/github-integration/index.js'
import type { ResourceContext } from './shared.js'
import { fenceUntrustedInline, resourceWorkspace } from './shared.js'
import { fenceNonCanonicalRefOrKey, markUntrustedContent } from '../../utils/security-utils.js'
import { isSafeLastModifiedTimestamp } from './team.js'
import type { enrichCommits } from '../../github/commit-references/index.js'

function fenceTimestamp(value: string): string {
    if (typeof value !== 'string') return value
    return isSafeLastModifiedTimestamp(value) ? value : fenceUntrustedInline(value)
}

export type EnrichedCommit = Awaited<ReturnType<typeof enrichCommits>>[number]

export interface IssueGroup {
    number: number
    title?: string
    state?: string
    milestone?: { number: number; title: string }
    commits: { hash: string; subject: string; authorName: string; date: string }[]
}

export interface PrGroup {
    number: number
    title?: string
    state?: string
    commits: { hash: string; subject: string; authorName: string; date: string }[]
}

/**
 * Resolve the workspace and working directory for a project-scoped resource.
 * When a project registry is configured the project must be registered; otherwise the
 * caller should return an empty result with `hint` instead of data from another project.
 */
export function resolveProjectScope(
    context: ResourceContext,
    projectNumber: number
): { workspaceId: string; cwd?: string; repoPath?: string; hasRegistry: boolean; hint?: string } {
    const registry = resolveEffectiveProjectRegistry(
        context.briefingConfig?.projectRegistry,
        context.runtime,
        context.briefingConfig?.allowedIoRoots
    )
    const fallbackCwd = isEffectiveNetworkTransport(context.runtime) ? undefined : process.cwd()
    if (registry !== undefined && Object.keys(registry).length > 0) {
        const matches = Object.entries(registry).filter(
            ([, entry]) => entry.project_number === projectNumber
        )
        if (matches.length > 1) {
            const owners = matches.map(([key]) => fenceNonCanonicalRefOrKey(key)).join(', ')
            throw new ProtocolError(
                ProtocolErrorCode.InvalidParams,
                `Ambiguous project_number ${String(projectNumber)}: registered to multiple projects (${owners}). Pass an explicit repo/workspace selector.`
            )
        }
        const matched = matches[0]
        if (matched !== undefined) {
            const [key, entry] = matched
            const entryPath =
                entry.path !== undefined && entry.path.trim() !== '' ? entry.path : undefined
            return {
                workspaceId: key,
                ...(entryPath !== undefined ? { cwd: entryPath, repoPath: entryPath } : {}),
                hasRegistry: true,
            }
        }
        return {
            workspaceId: resourceWorkspace(context),
            ...(fallbackCwd !== undefined ? { cwd: fallbackCwd } : {}),
            hasRegistry: true,
            hint: `Project #${String(projectNumber)} is not in the project registry, so no workspace or repository could be resolved for it.`,
        }
    }
    return {
        workspaceId: resourceWorkspace(context),
        ...(fallbackCwd !== undefined ? { cwd: fallbackCwd } : {}),
        hasRegistry: false,
    }
}

/** Unique commit SHAs referenced by session-summary / commit-narrative entries. */
export function collectUniqueCommits(entries: JournalEntry[]): string[] {
    const commits: string[] = []
    for (const entry of entries) {
        if (entry.tags.includes('session-summary') || entry.tags.includes('commit-narrative')) {
            const ctx = parseSessionCommitContext(entry.autoContext)
            if (ctx && ctx.commits.length > 0) {
                commits.push(...ctx.commits)
            }
        }
    }
    return Array.from(new Set(commits))
}

/** Collect raw commit SHAs and fenced per-entry metadata from session/commit entries. */
export function collectProjectCommitMetadata(entries: JournalEntry[]): {
    rawUniqueCommits: string[]
    metadata: Record<string, unknown>[]
} {
    const commits: string[] = []
    const metadata: Record<string, unknown>[] = []
    for (const entry of entries) {
        if (!entry.tags.includes('session-summary') && !entry.tags.includes('commit-narrative')) {
            continue
        }
        const ctx = parseSessionCommitContext(entry.autoContext)
        if (ctx && ctx.commits.length > 0) {
            commits.push(...ctx.commits)
            metadata.push({
                entryId: entry.id,
                timestamp: fenceTimestamp(entry.timestamp),
                commits: ctx.commits,
                branch: ctx.branch ? fenceUntrustedInline(ctx.branch) : ctx.branch,
                pr: ctx.pr,
                repo: ctx.repo ? fenceUntrustedInline(ctx.repo) : ctx.repo,
            })
        }
    }
    return { rawUniqueCommits: Array.from(new Set(commits)), metadata }
}

/** Resolve the GitHub integration scoped to a project registry path. */
export function resolveCommitGithub(
    context: ResourceContext,
    scope: { repoPath?: string; hasRegistry: boolean }
): GitHubIntegration | undefined {
    if (scope.repoPath !== undefined) {
        return getGitHubIntegration(scope.repoPath, context.runtime)
    }
    if (scope.hasRegistry || isEffectiveNetworkTransport(context.runtime)) {
        return undefined
    }
    return context.github ?? undefined
}

function toCommitSummary(commit: EnrichedCommit): {
    hash: string
    subject: string
    authorName: string
    date: string
} {
    return {
        hash: commit.hash,
        subject: fenceUntrustedInline(commit.subject),
        authorName: fenceUntrustedInline(commit.authorName),
        date: fenceTimestamp(commit.date),
    }
}

const MAX_COMMIT_BODY_CHARS = 4000

export function fenceEnrichedCommits(commits: EnrichedCommit[]): EnrichedCommit[] {
    return commits.map((commit) => ({
        ...commit,
        subject: fenceUntrustedInline(commit.subject),
        authorName: fenceUntrustedInline(commit.authorName),
        date: fenceTimestamp(commit.date),
        ...(typeof commit.body === 'string' && commit.body.trim() !== ''
            ? {
                  body: markUntrustedContent(
                      commit.body.length > MAX_COMMIT_BODY_CHARS
                          ? `${commit.body.slice(0, MAX_COMMIT_BODY_CHARS)}... [truncated]`
                          : commit.body
                  ),
              }
            : {}),
        references: commit.references.map((ref) => ({
            ...ref,
            ...(ref.title !== undefined ? { title: fenceUntrustedInline(ref.title) } : {}),
            ...(ref.state !== undefined ? { state: fenceUntrustedInline(ref.state) } : {}),
            ...(ref.milestone !== undefined
                ? {
                      milestone: {
                          ...ref.milestone,
                          title: fenceUntrustedInline(ref.milestone.title),
                      },
                  }
                : {}),
        })),
    }))
}

/** Collapse short (< 40 hex) commit prefixes when their full 40-char SHA is also present. */
export function collapseShortCommitPrefixes(
    rawUniqueCommits: readonly string[],
    enrichedCommits: readonly EnrichedCommit[]
): string[] {
    const fullHashesInInput = new Set(
        rawUniqueCommits.filter((h) => /^[0-9a-fA-F]{40}$/.test(h)).map((h) => h.toLowerCase())
    )
    if (fullHashesInInput.size === 0) return [...rawUniqueCommits]
    const sortedFullHashes = Array.from(fullHashesInInput).sort()
    const enrichedHashSet = new Set(enrichedCommits.map((c) => c.hash.toLowerCase()))
    const hasEnrichedMatch = (prefix: string): boolean => {
        let lo = 0
        let hi = sortedFullHashes.length
        while (lo < hi) {
            const mid = (lo + hi) >>> 1
            if ((sortedFullHashes[mid] ?? '') < prefix) {
                lo = mid + 1
            } else {
                hi = mid
            }
        }
        for (let i = lo; i < sortedFullHashes.length; i++) {
            const full = sortedFullHashes[i]
            if (!full?.startsWith(prefix)) break
            if (enrichedCommits.length === 0 || enrichedHashSet.has(full)) {
                return true
            }
        }
        return false
    }
    return rawUniqueCommits.filter((hash) => {
        if (hash.length >= 40) return true
        return !hasEnrichedMatch(hash.toLowerCase())
    })
}

export function groupCommitsByIssue(enrichedCommits: EnrichedCommit[]): IssueGroup[] {
    const issues = new Map<number, IssueGroup>()
    const seenHashesByIssue = new Map<number, Set<string>>()
    for (const commit of enrichedCommits) {
        const commitHashKey = commit.hash.toLowerCase()
        let summary: ReturnType<typeof toCommitSummary> | undefined
        for (const ref of commit.references) {
            if (ref.type !== 'issue') continue
            let group = issues.get(ref.number)
            let seenHashes = seenHashesByIssue.get(ref.number)
            if (group === undefined || seenHashes === undefined) {
                group = {
                    number: ref.number,
                    ...(ref.title !== undefined ? { title: fenceUntrustedInline(ref.title) } : {}),
                    ...(ref.state !== undefined ? { state: fenceUntrustedInline(ref.state) } : {}),
                    ...(ref.milestone !== undefined
                        ? {
                              milestone: {
                                  ...ref.milestone,
                                  title: fenceUntrustedInline(ref.milestone.title),
                              },
                          }
                        : {}),
                    commits: [],
                }
                seenHashes = new Set<string>()
                issues.set(ref.number, group)
                seenHashesByIssue.set(ref.number, seenHashes)
            }
            if (!seenHashes.has(commitHashKey)) {
                seenHashes.add(commitHashKey)
                summary ??= toCommitSummary(commit)
                group.commits.push(summary)
            }
        }
    }
    return Array.from(issues.values())
}

export function groupCommitsByPr(enrichedCommits: EnrichedCommit[]): PrGroup[] {
    const prs = new Map<number, PrGroup>()
    const seenHashesByPr = new Map<number, Set<string>>()
    for (const commit of enrichedCommits) {
        const commitHashKey = commit.hash.toLowerCase()
        let summary: ReturnType<typeof toCommitSummary> | undefined
        for (const ref of commit.references) {
            if (ref.type !== 'pull_request') continue
            let group = prs.get(ref.number)
            let seenHashes = seenHashesByPr.get(ref.number)
            if (group === undefined || seenHashes === undefined) {
                group = {
                    number: ref.number,
                    ...(ref.title !== undefined ? { title: fenceUntrustedInline(ref.title) } : {}),
                    ...(ref.state !== undefined ? { state: fenceUntrustedInline(ref.state) } : {}),
                    commits: [],
                }
                seenHashes = new Set<string>()
                prs.set(ref.number, group)
                seenHashesByPr.set(ref.number, seenHashes)
            }
            if (!seenHashes.has(commitHashKey)) {
                seenHashes.add(commitHashKey)
                summary ??= toCommitSummary(commit)
                group.commits.push(summary)
            }
        }
    }
    return Array.from(prs.values())
}
