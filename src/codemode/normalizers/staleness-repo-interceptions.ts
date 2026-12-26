import {
    findBestMatchingPathEntry,
    findCanonicalRegistryKey,
    sameWorkspaceScope,
} from '../../utils/workspace-registry-match.js'
import { resolveEffectiveProjectRegistry } from '../../utils/workspace-resolver.js'
import {
    getActiveProjectRegistry,
    hasActiveProjectRegistry,
} from '../worker/registry-state.js'
import { MAX_SCOPE_PATHS } from '../../handlers/tools/audit-trust-paths.js'
import { isRecord, sanitizeValidationToken } from './shared-utils.js'

const STALENESS_REPO_KEYS = [
    'repo',
    'repo_name',
    'repoName',
    'repository',
    'repo_path',
    'repoPath',
] as const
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
        /^[A-Za-z]:/.test(val)
    if (isPath) return { isPath: true, slugLeaf: undefined }
    const parts = val.split('/')
    if (parts.length > 2) return { isPath: true, slugLeaf: undefined }
    if (parts.length === 2 && parts[0] !== '' && parts[1] !== '') {
        return { isPath: false, slugLeaf: parts[1] }
    }
    return { isPath: false, slugLeaf: undefined }
}

function normalizeStalenessRepoKey(
    obj: Record<string, unknown>
): { error: Record<string, unknown> } | undefined {
    const presentKeys = STALENESS_REPO_KEYS.filter((k) => Object.hasOwn(obj, k) && obj[k] !== undefined)
    if (presentKeys.length === 0) return undefined

    const registry = hasActiveProjectRegistry()
        ? getActiveProjectRegistry()
        : resolveEffectiveProjectRegistry(undefined)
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
                `Repository '${sanitizeValidationToken(trimmed)}' did not match a registered workspace in projectRegistry.`,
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

    const existingWsRaw =
        Object.hasOwn(obj, 'workspace_id') && obj['workspace_id'] !== undefined
            ? obj['workspace_id']
            : obj['workspaceId']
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

const GET_AUDIT_TRUST_METHODS = new Set(['get_audit_trust', 'getAuditTrust'])
const RECORD_AUDIT_RUN_METHODS = new Set(['record_audit_run', 'recordAuditRun'])
const AUDIT_KIND_METHODS = new Set([
    'record_audit_run',
    'recordAuditRun',
    'list_audit_runs',
    'listAuditRuns',
])
const AUDIT_KIND_SLUG_RE = /^[a-z][a-z0-9-]{1,63}$/
const INVALID_AUDIT_OUTCOME_ALIASES = new Set(['clean', 'pass', 'fixed', 'resolved', 'remediated'])
const GET_AUDIT_TRUST_UNSUPPORTED_KEYS = [
    'include_runs',
    'includeRuns',
    'include_history',
    'includeHistory',
    'audit_kind',
    'auditKind',
    'audit_kinds',
    'auditKinds',
    'kind',
] as const

function normalizeAuditKindSlug(obj: Record<string, unknown>): void {
    const hasSnakeKind = Object.hasOwn(obj, 'audit_kind') && obj['audit_kind'] !== undefined
    const hasCamelKind = Object.hasOwn(obj, 'auditKind') && obj['auditKind'] !== undefined
    const hasShortKind = Object.hasOwn(obj, 'kind') && obj['kind'] !== undefined
    if ((hasSnakeKind ? 1 : 0) + (hasCamelKind ? 1 : 0) + (hasShortKind ? 1 : 0) !== 1) return
    const kindKey = hasSnakeKind ? 'audit_kind' : hasCamelKind ? 'auditKind' : 'kind'
    const rawKind = obj[kindKey]
    if (typeof rawKind === 'string') {
        const candidate = rawKind.trim().toLowerCase().replace(/_/g, '-')
        if (candidate !== rawKind && AUDIT_KIND_SLUG_RE.test(candidate)) obj[kindKey] = candidate
    }
}

// [INTENT] Prevent-first + Mitigate healing for recurring audit-trust Code Mode hallucinations
// observed in logs/agent-issues.jsonl (scope_paths, include_drifted_files, include_details,
// include_runs, include_history, audit_kind/audit_kinds/auditKinds, snake_case underscores, outcome:'clean'|'pass'|'fixed'|'resolved'|'remediated').
function normalizeAuditTrustArgs(
    methodName: string,
    obj: Record<string, unknown>
): { error: Record<string, unknown> } | undefined {
    if (GET_AUDIT_TRUST_METHODS.has(methodName)) {
        const hasSnakeScope = Object.hasOwn(obj, 'scope_paths') && obj['scope_paths'] !== undefined
        const hasCamelScope = Object.hasOwn(obj, 'scopePaths') && obj['scopePaths'] !== undefined
        const hasShortScope = Object.hasOwn(obj, 'scope') && obj['scope'] !== undefined
        const scopeCount = (hasSnakeScope ? 1 : 0) + (hasCamelScope ? 1 : 0) + (hasShortScope ? 1 : 0)
        if (scopeCount === 1 && obj['paths'] === undefined && obj['path'] === undefined) {
            const rawScope = hasSnakeScope ? obj['scope_paths'] : hasCamelScope ? obj['scopePaths'] : obj['scope']
            if (typeof rawScope !== 'string' && !Array.isArray(rawScope)) {
                return stalenessRepoErr(
                    "🛠️ AUTONOMOUS HEALING: get_audit_trust 'paths' (or 'scope_paths'/'scope') must be a string or string array.",
                    "Pass paths: ['src/foo.ts'] using repo-relative POSIX paths."
                )
            }
            obj['paths'] = Array.isArray(rawScope) ? rawScope : [rawScope]
            Reflect.deleteProperty(obj, 'scope_paths')
            Reflect.deleteProperty(obj, 'scopePaths')
            Reflect.deleteProperty(obj, 'scope')
        }
        if (Object.hasOwn(obj, 'include_drifted_files') && obj['include_drifted_files'] === true) {
            Reflect.deleteProperty(obj, 'include_drifted_files')
        }
        if (Object.hasOwn(obj, 'includeDriftedFiles') && obj['includeDriftedFiles'] === true) {
            Reflect.deleteProperty(obj, 'includeDriftedFiles')
        }
        if (Object.hasOwn(obj, 'include_details') && obj['include_details'] === true) {
            Reflect.deleteProperty(obj, 'include_details')
        }
        if (Object.hasOwn(obj, 'includeDetails') && obj['includeDetails'] === true) {
            Reflect.deleteProperty(obj, 'includeDetails')
        }
        const unsupported = GET_AUDIT_TRUST_UNSUPPORTED_KEYS.filter(
            (k) => Object.hasOwn(obj, k) && obj[k] !== undefined
        )
        if (unsupported.length > 0) {
            return stalenessRepoErr(
                `🛠️ AUTONOMOUS HEALING: get_audit_trust does not accept ${unsupported.map((k) => `'${k}'`).join(', ')} (accepts only workspace_id, project_number, and paths; by_audit_kind and drifted_files are returned by default).`,
                "Omit 'include_runs'/'include_history'/'audit_kind' for trust scores, or call mj.git.listAuditRuns({ workspace_id, audit_kind, limit }) for individual audit run history."
            )
        }
        return undefined
    }
    if (AUDIT_KIND_METHODS.has(methodName)) {
        normalizeAuditKindSlug(obj)
    }
    if (RECORD_AUDIT_RUN_METHODS.has(methodName)) {
        const rawScopePaths = obj['scope_paths'] ?? obj['scopePaths']
        if (Array.isArray(rawScopePaths) && rawScopePaths.length > MAX_SCOPE_PATHS) {
            return stalenessRepoErr(
                `🛠️ AUTONOMOUS HEALING: record_audit_run scope_paths has ${String(rawScopePaths.length)} entries, exceeding the maximum of ${String(MAX_SCOPE_PATHS)}.`,
                `Use compact directory scopes (e.g. ['bin', 'proxy', 'scripts', 'src']) for full-repo audits exceeding ${String(MAX_SCOPE_PATHS)} files.`
            )
        }
        if (typeof obj['outcome'] === 'string') {
            const normalizedOutcome = obj['outcome'].trim().toLowerCase()
            if (INVALID_AUDIT_OUTCOME_ALIASES.has(normalizedOutcome)) {
                return stalenessRepoErr(
                    `🛠️ AUTONOMOUS HEALING: record_audit_run does not accept outcome: '${normalizedOutcome}'. Expected 'converged' (pass_count >= 2, 0 open including low), 'passed' (pass_count >= 1, 0 open including low), or 'findings_open' (>= 1 open, including unfixed low).`,
                    "Use outcome: 'converged' for >= 2 consecutive clean passes with 0 open findings, or outcome: 'passed' for a single clean pass."
                )
            }
        }
    }
    return undefined
}

const GET_AUDIT_TRUST_REWRITE_KEYS = [
    'scope_paths',
    'scopePaths',
    'scope',
    'include_drifted_files',
    'includeDriftedFiles',
    'include_details',
    'includeDetails',
] as const

const AUDIT_KIND_SLUG_KEYS = ['audit_kind', 'auditKind', 'kind'] as const

function hasOwnDefinedKey(obj: Record<string, unknown>, keys: readonly string[]): boolean {
    for (const k of keys) {
        if (Object.hasOwn(obj, k) && obj[k] !== undefined) return true
    }
    return false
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
    const needsRepoCheck = hasOwnDefinedKey(rawTarget, STALENESS_REPO_KEYS)
    const isGetAuditTrust = GET_AUDIT_TRUST_METHODS.has(methodName)
    const needsAuditTrustMutate =
        isGetAuditTrust &&
        (hasOwnDefinedKey(rawTarget, GET_AUDIT_TRUST_REWRITE_KEYS) ||
            hasOwnDefinedKey(rawTarget, GET_AUDIT_TRUST_UNSUPPORTED_KEYS))
    const needsAuditKindCheck =
        AUDIT_KIND_METHODS.has(methodName) && hasOwnDefinedKey(rawTarget, AUDIT_KIND_SLUG_KEYS)
    const needsOutcomeCheck =
        RECORD_AUDIT_RUN_METHODS.has(methodName) && typeof rawTarget['outcome'] === 'string'
    const needsScopePathsCheck =
        RECORD_AUDIT_RUN_METHODS.has(methodName) &&
        ((Array.isArray(rawTarget['scope_paths']) &&
            rawTarget['scope_paths'].length > MAX_SCOPE_PATHS) ||
            (Array.isArray(rawTarget['scopePaths']) &&
                rawTarget['scopePaths'].length > MAX_SCOPE_PATHS))
    if (
        !needsRepoCheck &&
        !needsAuditTrustMutate &&
        !needsAuditKindCheck &&
        !needsOutcomeCheck &&
        !needsScopePathsCheck
    ) {
        return undefined
    }
    const obj = targetIdx === 0 && alreadyCloned ? rawTarget : { ...rawTarget }
    if (needsRepoCheck) {
        const repoErr = normalizeStalenessRepoKey(obj)
        if (repoErr !== undefined) return repoErr
    }
    const auditErr = normalizeAuditTrustArgs(methodName, obj)
    if (auditErr !== undefined) return auditErr
    args[targetIdx] = obj
    return undefined
}
