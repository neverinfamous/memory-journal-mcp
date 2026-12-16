import {
    findBestMatchingPathEntry,
    findCanonicalRegistryKey,
    sameWorkspaceScope,
} from '../../utils/workspace-registry-match.js'
import { loadProjectRegistryFromConfig } from '../../utils/workspace-resolver.js'
import {
    getActiveProjectRegistry,
    hasActiveProjectRegistry,
} from '../worker/registry-state.js'
import { isRecord } from './shared-utils.js'

const STALENESS_REPO_KEYS = ['repo', 'repo_name', 'repoName', 'repository'] as const
const STALENESS_REPO_METHODS = new Set([
    'check_entry_staleness',
    'checkEntryStaleness',
    'mark_anchors_stale',
    'markAnchorsStale',
    'record_audit_run',
    'recordAuditRun',
    'get_audit_trust',
    'getAuditTrust',
    'list_audit_runs',
    'listAuditRuns',
])

function stalenessRepoErr(error: string, suggestion: string): { error: Record<string, unknown> } {
    return {
        error: {
            success: false,
            error,
            code: 'VALIDATION_ERROR',
            category: 'validation',
            suggestion,
            recoverable: true,
        },
    }
}

function isPathOrSlugCandidate(val: string): { isPath: boolean; slugLeaf: string | undefined } {
    const isPath =
        val.includes('\\') ||
        val.startsWith('/') ||
        val.startsWith('./') ||
        val.startsWith('../') ||
        /^[A-Za-z]:[\\/]/.test(val)
    if (isPath) return { isPath: true, slugLeaf: undefined }
    const parts = val.split('/')
    if (parts.length === 2 && parts[0] !== '' && parts[1] !== '') {
        return { isPath: false, slugLeaf: parts[1] }
    }
    return { isPath: false, slugLeaf: undefined }
}

function normalizeStalenessRepoKey(
    obj: Record<string, unknown>
): { error: Record<string, unknown> } | undefined {
    const presentKeys = STALENESS_REPO_KEYS.filter((k) => k in obj && obj[k] !== undefined)
    if (presentKeys.length === 0) return undefined

    const registry = hasActiveProjectRegistry()
        ? getActiveProjectRegistry()
        : loadProjectRegistryFromConfig()
    let resolvedWs: string | undefined
    for (const key of presentKeys) {
        const rawVal = obj[key]
        if (typeof rawVal !== 'string' || rawVal.trim() === '') {
            return stalenessRepoErr(
                `Invalid '${key}': expected a non-empty workspace or repository identifier.`,
                "Pass 'workspace_id' (e.g. 'memory-journal-mcp') or omit 'repo'."
            )
        }
        const trimmed = rawVal.trim()
        const directMatch = findCanonicalRegistryKey(trimmed, registry)
        const { isPath, slugLeaf } = isPathOrSlugCandidate(trimmed)
        const pathOrSlugMatch =
            directMatch ??
            (isPath && registry !== undefined
                ? findBestMatchingPathEntry(trimmed, registry)?.workspaceId
                : slugLeaf !== undefined
                  ? findCanonicalRegistryKey(slugLeaf, registry)
                  : undefined)
        if (pathOrSlugMatch === undefined && (isPath || slugLeaf !== undefined)) {
            return stalenessRepoErr(
                `Repository '${trimmed}' did not match a registered workspace in projectRegistry.`,
                "Pass a registered 'workspace_id' rather than an unregistered path or owner/repo slug."
            )
        }
        const candidateWs = pathOrSlugMatch ?? trimmed
        if (resolvedWs !== undefined && !sameWorkspaceScope(resolvedWs, candidateWs, registry)) {
            return stalenessRepoErr(
                'Conflicting repository target aliases were provided.',
                "Pass a single 'workspace_id' value."
            )
        }
        resolvedWs = candidateWs
    }
    if (resolvedWs === undefined) return undefined

    const existingWsRaw = obj['workspace_id'] ?? obj['workspaceId']
    if (existingWsRaw === undefined) {
        obj['workspace_id'] = resolvedWs
        for (const key of STALENESS_REPO_KEYS) Reflect.deleteProperty(obj, key)
        return undefined
    }
    if (typeof existingWsRaw === 'string') {
        const trimmedWs = existingWsRaw.trim()
        const canonicalExisting =
            trimmedWs === '*' ? '*' : (findCanonicalRegistryKey(trimmedWs, registry) ?? trimmedWs)
        if (canonicalExisting !== '*' && sameWorkspaceScope(canonicalExisting, resolvedWs, registry)) {
            for (const key of STALENESS_REPO_KEYS) Reflect.deleteProperty(obj, key)
            return undefined
        }
        // [INVARIANT] Leave conflicting `repo` aliases intact so `.strict()` handler schemas fail closed.
        return undefined
    }
    return undefined
}

export function applyStalenessRepoInterception(
    methodName: string,
    args: unknown[],
    alreadyCloned: boolean
): { error: Record<string, unknown> } | undefined {
    if (!STALENESS_REPO_METHODS.has(methodName)) return undefined
    const targetIdx =
        args.length === 1 && isRecord(args[0]) ? 0 : args.length === 2 && isRecord(args[1]) ? 1 : -1
    if (targetIdx < 0) return undefined
    const rawTarget = args[targetIdx]
    if (!isRecord(rawTarget)) return undefined
    const obj = targetIdx === 0 && alreadyCloned ? rawTarget : { ...rawTarget }
    const repoErr = normalizeStalenessRepoKey(obj)
    if (repoErr !== undefined) return repoErr
    args[targetIdx] = obj
    return undefined
}
