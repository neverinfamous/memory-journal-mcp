/**
 * memory-journal-mcp - Code Mode API Interceptions for Git Tools
 */

import { isRecord } from '../../utils/type-guards.js'

const GIT_SEARCH_ALIAS_KEYS = ['text', 'message', 'description', 'q', 'search'] as const
const GIT_PARAM_REMAPS: readonly [string, string][] = [
    ['keep', 'maxCount'],
    ['limit', 'maxCount'],
    ['max_count', 'maxCount'],
    ['tech_debt_audit', 'techDebtAudit'],
    ['sort_by', 'sortBy'],
    ['repo_name', 'repo'],
    ['repository', 'repo'],
    ['workspace', 'workspace_id'],
]

function hasGitParamAlias(methodName: string, obj: Record<string, unknown>): boolean {
    const isSearchCommits = methodName === 'search_commits' || methodName === 'searchCommits'
    if (isSearchCommits && obj['query'] === undefined) {
        for (const key of GIT_SEARCH_ALIAS_KEYS) {
            if (obj[key] !== undefined) return true
        }
    }
    for (const [src, dst] of GIT_PARAM_REMAPS) {
        if (obj[src] !== undefined && obj[dst] === undefined) return true
    }
    return false
}

function remapGitParamAliases(methodName: string, obj: Record<string, unknown>): void {
    const isSearchCommits = methodName === 'search_commits' || methodName === 'searchCommits'
    if (isSearchCommits) {
        for (const key of GIT_SEARCH_ALIAS_KEYS) {
            if (obj[key] !== undefined && obj['query'] === undefined) {
                obj['query'] = obj[key]
                Reflect.deleteProperty(obj, key)
            }
        }
    }
    for (const [src, dst] of GIT_PARAM_REMAPS) {
        if (obj[src] !== undefined && obj[dst] === undefined) {
            obj[dst] = obj[src]
            Reflect.deleteProperty(obj, src)
        }
    }
}

const GIT_METHODS: ReadonlySet<string> = new Set([
    'get_commit_history',
    'getCommitHistory',
    'search_commits',
    'searchCommits',
    'get_release_info',
    'getReleaseInfo',
    'get_unreleased_commits',
    'getUnreleasedCommits',
    'analyze_commit_patterns',
    'analyzeCommitPatterns',
])

// [BOUNDARY] Runs first in `applyArgInterceptions`, rejecting unsupported `range`/`stats`/`include_files`/search-query flags early with autonomous-healing errors.
export function applyGitInterceptions(
    methodName: string,
    args: unknown[]
): { args: unknown[] } | { error: Record<string, unknown> } | null {
    const firstArg = args[0]
    if (GIT_METHODS.has(methodName) && args.length === 1 && isRecord(firstArg)) {
        const obj: Record<string, unknown> = hasGitParamAlias(methodName, firstArg)
            ? { ...firstArg }
            : firstArg
        if (obj !== firstArg) {
            args[0] = obj
            remapGitParamAliases(methodName, obj)
        }

        // Hallucinated history flags interception for get_commit_history
        if (
            (methodName === 'get_commit_history' || methodName === 'getCommitHistory') &&
            (obj['range'] !== undefined ||
                obj['stats'] !== undefined ||
                obj['include_files'] !== undefined)
        ) {
            return {
                error: {
                    success: false,
                    error: `${methodName} does not accept range, stats, or include_files.`,
                    code: 'VALIDATION_ERROR',
                    category: 'validation',
                    suggestion:
                        '🛠️ AUTONOMOUS HEALING: Use ref (e.g., "HEAD" or a branch/tag) instead of range; per-file diffstats are returned by default unless summary: true is passed (omit stats/include_files).',
                    recoverable: true,
                },
            }
        }

        if (
            methodName !== 'search_commits' &&
            methodName !== 'searchCommits' &&
            (obj['q'] !== undefined || obj['query'] !== undefined || obj['search'] !== undefined)
        ) {
            return {
                error: {
                    success: false,
                    error: `${methodName} does not support search queries (q/query/search). It only retrieves history or analysis.`,
                    code: 'VALIDATION_ERROR',
                    category: 'validation',
                    suggestion: 'Remove the query parameter, or use search_commits for text search.',
                    recoverable: true,
                },
            }
        }

        return { args: [obj] }
    }

    return null
}
