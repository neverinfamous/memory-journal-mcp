import { ValidationError } from '../../../types/errors.js'
import { isRecord } from '../../../utils/type-guards.js'
import { parseCanonicalPositiveInt } from '../../../utils/safe-positive-int.js'
import { classifyControlFlagAlias } from '../../../utils/use-test-db-key.js'
import { findCanonicalRegistryKey } from '../../../utils/workspace-resolver.js'
import type { ToolContext } from '../../../types/index.js'
import type { ExecuteCodeInput } from './payload-synthesizer.js'
import { METHOD_ALIASES } from '../../../codemode/constants/method-aliases.js'

type ProjectRegistry = NonNullable<ToolContext['config']>['projectRegistry']

function normalizeMethodKey(name: string): string {
    return name.replace(/_/g, '').toLowerCase()
}

/** Normalized (lowercase, underscore-stripped) set of every canonical `readOnlyHint: false` MCP tool. */
const CANONICAL_MUTATING_METHODS: ReadonlySet<string> = new Set([
    'createentry', 'createentryminimal', 'markanchorsstale', 'updateconfiguration',
    'updateentry', 'deleteentry', 'restoreentry', 'mergetags', 'runautoprune',
    'rebuildvectorindex', 'addtovectorindex', 'batchcreateentries', 'batchupdateentries',
    'batchdeleteentries', 'registerproject', 'updateproject', 'deleteproject', 'linkentries', 'unlinkentries',
    'exportmarkdown', 'importmarkdown', 'importexternal', 'backupjournal', 'restorebackup',
    'cleanupbackups', 'checkentrystaleness', 'optimizedatabase', 'creategithubproject', 'creategithubissuewithentry',
    'closegithubissuewithentry', 'creategithubmilestone', 'updategithubmilestone',
    'deletegithubmilestone', 'movekanbanitem', 'addkanbanitem', 'deletekanbanitem',
    'teamcreateentry', 'teamupdateentry', 'teamdeleteentry', 'teamrestoreentry',
    'teammergetags', 'teambatchcreateentries', 'teambatchupdateentries',
    'teambatchdeleteentries', 'teamlinkentries', 'teamunlinkentries', 'teamexportmarkdown', 'teamimportmarkdown',
    'teamimportexternal', 'teambackup', 'teamrebuildvectorindex', 'teamaddtovectorindex',
    'teamaddmember', 'teamremovemember', 'teamupdatememberrole', 'teamconsolidateauthors',
    'teamaddauthoralias', 'teamremoveauthoralias', 'executecode', 'mjexecutecode',
    'recordauditrun', 'recordsearchfeedback', 'savememory', 'upsert', 'append',
])

const MUTATING_GROUP_METHODS: ReadonlyMap<string, ReadonlySet<string>> = (() => {
    const map = new Map<string, Set<string>>()
    for (const [group, aliases] of Object.entries(METHOD_ALIASES)) {
        const set = new Set<string>()
        for (const [alias, target] of Object.entries(aliases)) {
            if (CANONICAL_MUTATING_METHODS.has(normalizeMethodKey(target))) {
                set.add(normalizeMethodKey(alias))
            }
        }
        if (set.size > 0) map.set(group.toLowerCase(), set)
    }
    return map
})()

const MJ_CALL_TOKEN_RE =
    /\bmj\s*\.\s*([a-zA-Z_$][\w$]*)(?:\s*\.\s*([a-zA-Z_$][\w$]*))?(?=\s*(?:\(|\)|\||$))/g

const MUTATING_SYNTHESIS_METHOD_RE =
    /\bmj\s*\.\s*(?:[a-zA-Z_$][\w$]*\s*\.\s*)?(?:team_?)?(?:batch_?|bulk_?)?(?:create|update|delete|restore|merge|link|unlink|backup|cleanup|import|rebuild|optimize|vacuum|add|remove|register|consolidate|run_?auto_?prune|auto_?prune|prune|save_?memory|mark_?anchors|mark_?stale|close_?github|close_?issue|move_?kanban|set_?|append_?|export_?markdown|check_?(?:entry_?)?staleness|edit|modify|upsert|change_?role)[A-Za-z0-9_]*(?:\s*\)|\s*\(|\s*\|\|)/i

export function isSynthesizedMutatingCode(code: string): boolean {
    if (MUTATING_SYNTHESIS_METHOD_RE.test(code)) return true
    for (const m of code.matchAll(MJ_CALL_TOKEN_RE)) {
        const seg1 = m[1]
        const seg2 = m[2]
        if (seg1 === undefined) continue
        if (seg2 !== undefined) {
            const normMethod = normalizeMethodKey(seg2)
            if (
                CANONICAL_MUTATING_METHODS.has(normMethod) ||
                MUTATING_GROUP_METHODS.get(seg1.toLowerCase())?.has(normMethod) === true
            ) {
                return true
            }
        } else {
            const normMethod = normalizeMethodKey(seg1)
            if (
                CANONICAL_MUTATING_METHODS.has(normMethod) ||
                MUTATING_GROUP_METHODS.get('core')?.has(normMethod) === true
            ) {
                return true
            }
        }
    }
    return false
}

export function readonlySynthesisBlockedResult(): { earlyReturn: Record<string, unknown> } {
    return {
        earlyReturn: {
            success: false,
            error: 'Cannot synthesize or recover mutating Code Mode operations in read-only mode.',
            code: 'PERMISSION_DENIED',
            category: 'authorization',
            recoverable: false,
            project_id: undefined,
            executionTimeMs: 0,
        },
    }
}

function conflictError(error: string): { errorResponse: Record<string, unknown> } {
    return {
        errorResponse: {
            success: false,
            error,
            code: 'VALIDATION_ERROR',
            category: 'validation',
            recoverable: true,
            project_id: undefined,
            executionTimeMs: 0,
        },
    }
}

type ControlFlagKind = 'readonly' | 'dryrun' | 'usetestdb'

const CONTROL_FLAG_CONFLICT_MESSAGES: Record<ControlFlagKind, string> = {
    readonly: "Conflicting values provided for 'readonly', 'readOnly', or 'read_only'.",
    dryrun: "Conflicting values provided for 'dry_run' and 'dryRun'.",
    usetestdb: "Conflicting values provided for 'use_test_db' and 'useTestDb'.",
}

function classifyControlFlagKey(k: string): ControlFlagKind | 'overpadded' | undefined {
    const res = classifyControlFlagAlias(k)
    if (res === 'none') return undefined
    if (res === 'overpadded') return 'overpadded'
    return res.kind
}

export function collectAndValidateCodeModeControlFlags(
    input: ExecuteCodeInput,
    rawParams: unknown
): { readonlyRequested: boolean; isDryRun: boolean; useTestDb: boolean } {
    let readonlyVal: boolean | undefined
    let dryRunVal: boolean | undefined
    let useTestDbVal: boolean | undefined
    const rawRec = isRecord(rawParams) ? rawParams : undefined

    const inspectRecord = (rec: Record<string, unknown>, skipRec?: Record<string, unknown>): void => {
        for (const k in rec) {
            if (!Object.hasOwn(rec, k)) continue
            if (skipRec !== undefined && Object.hasOwn(skipRec, k)) continue
            const kind = classifyControlFlagKey(k)
            if (kind === undefined) continue
            const v = rec[k]
            if (v === undefined) continue
            if (kind === 'overpadded') {
                throw new ValidationError(`Invalid over-padded control flag key '${k.slice(0, 32)}…'.`)
            }
            if (typeof v !== 'boolean') {
                throw new ValidationError(`Invalid value for '${k}': must be a boolean.`)
            }
            if (kind === 'readonly') {
                if (readonlyVal !== undefined && readonlyVal !== v) {
                    throw new ValidationError(CONTROL_FLAG_CONFLICT_MESSAGES.readonly)
                }
                readonlyVal = v
            } else if (kind === 'dryrun') {
                if (dryRunVal !== undefined && dryRunVal !== v) {
                    throw new ValidationError(CONTROL_FLAG_CONFLICT_MESSAGES.dryrun)
                }
                dryRunVal = v
            } else {
                if (useTestDbVal !== undefined && useTestDbVal !== v) {
                    throw new ValidationError(CONTROL_FLAG_CONFLICT_MESSAGES.usetestdb)
                }
                useTestDbVal = v
            }
        }
    }

    if (rawRec !== undefined) inspectRecord(rawRec)
    inspectRecord(input, rawRec)
    return {
        readonlyRequested: readonlyVal === true,
        isDryRun: dryRunVal === true,
        useTestDb: useTestDbVal === true,
    }
}

export function validateReadonlyAliasConflicts(input: ExecuteCodeInput, rawParams: unknown): void {
    validateNormalizedBooleanFlagConflicts(
        input,
        rawParams,
        'readonly',
        CONTROL_FLAG_CONFLICT_MESSAGES.readonly
    )
}

function hasNormalizedBooleanAliasTrue(
    input: ExecuteCodeInput,
    rawParams: unknown,
    normalizedName: ControlFlagKind
): boolean {
    const hasTrue = (rec: Record<string, unknown>): boolean => {
        for (const k in rec) {
            if (!Object.hasOwn(rec, k)) continue
            const kind = classifyControlFlagKey(k)
            if (kind === 'overpadded' && rec[k] !== undefined) {
                throw new ValidationError(`Invalid over-padded control flag key '${k.slice(0, 32)}…'.`)
            }
            if (kind === normalizedName && rec[k] === true) {
                return true
            }
        }
        return false
    }
    return hasTrue(input) || (isRecord(rawParams) && hasTrue(rawParams))
}

export function hasReadonlyAliasTrue(input: ExecuteCodeInput, rawParams?: unknown): boolean {
    return hasNormalizedBooleanAliasTrue(input, rawParams, 'readonly')
}

export function hasDryRunAliasTrue(input: ExecuteCodeInput, rawParams?: unknown): boolean {
    return hasNormalizedBooleanAliasTrue(input, rawParams, 'dryrun')
}

export function hasUseTestDbAliasTrue(input: ExecuteCodeInput, rawParams?: unknown): boolean {
    return hasNormalizedBooleanAliasTrue(input, rawParams, 'usetestdb')
}

function validateNormalizedBooleanFlagConflicts(
    input: ExecuteCodeInput,
    rawParams: unknown,
    normalizedName: ControlFlagKind,
    errorMessage: string
): void {
    const rawRec = isRecord(rawParams) ? rawParams : undefined
    let firstVal: boolean | undefined
    const check = (rec: Record<string, unknown>, skipRec?: Record<string, unknown>): void => {
        for (const k in rec) {
            if (!Object.hasOwn(rec, k)) continue
            if (skipRec !== undefined && Object.hasOwn(skipRec, k)) continue
            const kind = classifyControlFlagKey(k)
            const v = rec[k]
            if (v === undefined) continue
            if (kind === 'overpadded') {
                throw new ValidationError(`Invalid over-padded control flag key '${k.slice(0, 32)}…'.`)
            }
            if (kind !== normalizedName) continue
            if (typeof v !== 'boolean') {
                throw new ValidationError(`Invalid value for '${k}': must be a boolean.`)
            }
            if (firstVal !== undefined && firstVal !== v) {
                throw new ValidationError(errorMessage)
            }
            firstVal = v
        }
    }
    if (rawRec !== undefined) check(rawRec)
    check(input, rawRec)
}

export function validateDryRunAliasConflicts(input: ExecuteCodeInput, rawParams: unknown): void {
    validateNormalizedBooleanFlagConflicts(
        input,
        rawParams,
        'dryrun',
        CONTROL_FLAG_CONFLICT_MESSAGES.dryrun
    )
}

export function validateUseTestDbAliasConflicts(input: ExecuteCodeInput, rawParams: unknown): void {
    validateNormalizedBooleanFlagConflicts(
        input,
        rawParams,
        'usetestdb',
        CONTROL_FLAG_CONFLICT_MESSAGES.usetestdb
    )
}

function resolveNonConflictingStringAlias(
    rec: Record<string, unknown>,
    keys: readonly string[],
    label: string
): { value: string | undefined } | { errorResponse: Record<string, unknown> } {
    const nonBlank: string[] = []
    for (const k of keys) {
        const v = rec[k]
        if (v === undefined || v === null) continue
        if (typeof v !== 'string') {
            return conflictError(`Invalid non-string value for '${k}'.`)
        }
        const trimmed = v.trim()
        if (trimmed !== '') nonBlank.push(trimmed)
    }
    if (nonBlank.length > 1 && nonBlank.some((v) => v !== nonBlank[0])) {
        return conflictError(`Conflicting values provided for ${label} aliases.`)
    }
    return { value: nonBlank[0] }
}

function canonicalProjectAliasComparable(val: unknown): string | undefined {
    if (typeof val === 'number') {
        return String(val)
    }
    if (typeof val === 'string') {
        const trimmed = val.trim()
        if (trimmed === '') return undefined
        const pos = parseCanonicalPositiveInt(trimmed)
        return pos !== undefined ? String(pos) : trimmed
    }
    return undefined
}

function resolveLookupProjectNum(
    registry: ProjectRegistry,
    name: string
): number | undefined {
    if (registry === undefined) return undefined
    const key = findCanonicalRegistryKey(name, registry)
    if (key !== undefined && Object.hasOwn(registry, key)) {
        return registry[key]?.project_number
    }
    if (/[/\\]/.test(name)) {
        const leaf = name.split(/[/\\]/).filter(Boolean).pop()
        const leafKey = leaf !== undefined ? findCanonicalRegistryKey(leaf, registry) : undefined
        if (leafKey !== undefined && Object.hasOwn(registry, leafKey)) {
            return registry[leafKey]?.project_number
        }
    }
    return undefined
}

export interface TopLevelScopeAliases {
    workspaceInput: string | undefined
    repoInput: string | undefined
    projectInput: number | string | undefined
}

function collectNumericProjectAliases(
    rec: Record<string, unknown>
): { numDefined: { raw: number | string; norm: string }[] } | { errorResponse: Record<string, unknown> } {
    const numKeys = ['project_number', 'projectNumber', 'project_id', 'projectId'] as const
    const numDefined: { raw: number | string; norm: string }[] = []
    for (const k of numKeys) {
        const v = rec[k]
        if (v === undefined || v === null) continue
        if (typeof v !== 'number' && typeof v !== 'string') {
            return conflictError(`Invalid value for '${k}'.`)
        }
        const norm = canonicalProjectAliasComparable(v)
        if (norm !== undefined) numDefined.push({ raw: v, norm })
    }
    const rawProject = rec['project']
    if (rawProject !== undefined && rawProject !== null) {
        if (typeof rawProject === 'number') {
            const norm = canonicalProjectAliasComparable(rawProject)
            if (norm !== undefined) numDefined.push({ raw: rawProject, norm })
        } else if (typeof rawProject === 'string') {
            const numericProj = parseCanonicalPositiveInt(rawProject.trim())
            if (numericProj !== undefined) numDefined.push({ raw: rawProject, norm: String(numericProj) })
        } else {
            return conflictError("Invalid value for 'project'.")
        }
    }
    if (numDefined.length > 1 && numDefined.some((d) => d.norm !== numDefined[0]?.norm)) {
        return conflictError("Conflicting values provided for 'project_number' / 'project_id' aliases.")
    }
    return { numDefined }
}

export function resolveTopLevelScopeAliases(
    input: ExecuteCodeInput,
    effectiveRegistry: ProjectRegistry
): TopLevelScopeAliases | { errorResponse: Record<string, unknown> } {
    const rec: Record<string, unknown> = input
    const wsRes = resolveNonConflictingStringAlias(rec, ['workspace_id', 'workspaceId', 'workspace'], "'workspace_id'")
    if ('errorResponse' in wsRes) return wsRes

    const repoRes = resolveNonConflictingStringAlias(rec, ['repo', 'repo_name', 'repoName', 'repository'], "'repo'")
    if ('errorResponse' in repoRes) return repoRes

    const numRes = collectNumericProjectAliases(rec)
    if ('errorResponse' in numRes) return numRes
    const { numDefined } = numRes

    const isNumericProjectStr =
        typeof rec['project'] === 'string' && parseCanonicalPositiveInt(rec['project'].trim()) !== undefined
    const nameKeys =
        typeof rec['project'] === 'string' && !isNumericProjectStr
            ? (['project_name', 'projectName', 'project'] as const)
            : (['project_name', 'projectName'] as const)
    const nameRes = resolveNonConflictingStringAlias(rec, nameKeys, "'project_name'")
    if ('errorResponse' in nameRes) return nameRes

    let projectInput: number | string | undefined = numDefined[0]?.raw
    if (nameRes.value !== undefined) {
        const resolvedKey = findCanonicalRegistryKey(nameRes.value, effectiveRegistry)
        if (wsRes.value !== undefined && wsRes.value !== '*' && resolvedKey !== undefined) {
            const wsKey = findCanonicalRegistryKey(wsRes.value, effectiveRegistry) ?? wsRes.value
            if (wsKey.toLowerCase() !== resolvedKey.toLowerCase()) {
                return conflictError(`Project alias '${nameRes.value}' conflicts with workspace_id '${wsRes.value}'.`)
            }
        }
        const resolvedNum =
            resolveLookupProjectNum(effectiveRegistry, nameRes.value) ??
            parseCanonicalPositiveInt(nameRes.value.trim())
        if (numDefined[0] !== undefined && resolvedNum !== undefined) {
            const firstNum = parseCanonicalPositiveInt(numDefined[0].norm)
            if (firstNum !== undefined && firstNum !== resolvedNum) {
                return conflictError(
                    `Project alias '${nameRes.value}' (project #${String(resolvedNum)}) conflicts with project_number '${numDefined[0].norm}'.`
                )
            }
        }
        projectInput ??= resolvedNum ?? nameRes.value
    }

    return { workspaceInput: wsRes.value, repoInput: repoRes.value, projectInput }
}
