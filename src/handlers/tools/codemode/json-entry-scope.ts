/**
 * Scope inheritance and project/workspace normalization helpers for Code Mode JSON payload recovery.
 * [BOUNDARY] Fails closed on invalid control flags (`> 64`-char or conflicting values) and guards cross-workspace/`'default'` scope inheritance.
 * [INVARIANT] Preserves conflicting `include_relationships` alias keys so strict Zod validation fails closed downstream.
 */

import {
    getActiveProjectRegistry,
    hasActiveProjectRegistry,
    resolveEffectiveProjectRegistry,
} from '../../../codemode/normalizers/project-alias-helpers.js'
import { findCanonicalRegistryKey, loadProjectRegistryFromConfig } from '../../../utils/workspace-resolver.js'
import { parseCanonicalPositiveInt, parsePositiveProjectNumber } from '../../../utils/safe-positive-int.js'
import { isRecord } from '../../../codemode/normalizers/shared-utils.js'
import { ValidationError } from '../../../types/errors.js'

/** Return the first defined, non-null, non-blank value matching `keys` on `primary` then `fallback`. */
export function firstNonBlankAlias(
    primary: Record<string, unknown>,
    fallback: Record<string, unknown> | undefined,
    keys: readonly string[]
): unknown {
    for (const src of fallback !== undefined ? [primary, fallback] : [primary]) {
        for (const k of keys) {
            const v = src[k]
            if (v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '')) {
                return v
            }
        }
    }
    return undefined
}

/** Resolves `entry_id` / `entryId` / `id` from a JSON recovery record without blank-string shadowing. */
export function readEntryIdField(target: Record<string, unknown>): {
    entryId: number | undefined
    invalidExplicitEntryId: number | string | undefined
} {
    const raw = firstNonBlankAlias(target, undefined, ['entry_id', 'entryId', 'id'])
    if (raw === undefined) {
        for (const k of ['entry_id', 'entryId', 'id'] as const) {
            if (typeof target[k] === 'string' && target[k].trim() === '') {
                return { entryId: undefined, invalidExplicitEntryId: '' }
            }
        }
        return { entryId: undefined, invalidExplicitEntryId: undefined }
    }
    const parsed = parsePositiveProjectNumber(raw)
    if (parsed !== undefined) return { entryId: parsed, invalidExplicitEntryId: undefined }
    if (typeof raw === 'number') {
        return { entryId: undefined, invalidExplicitEntryId: Number.isFinite(raw) ? raw : String(raw) }
    }
    if (typeof raw === 'string') return { entryId: undefined, invalidExplicitEntryId: raw.trim() }
    const invalidExplicitEntryId =
        typeof raw === 'boolean' ? String(raw) : typeof raw === 'object' ? (JSON.stringify(raw) ?? 'invalid') : 'invalid'
    return { entryId: undefined, invalidExplicitEntryId }
}

/** Resolves `project_number` / aliases from a JSON recovery payload record. */
export function readProjectNumber(target: Record<string, unknown>): number | string | undefined {
    const raw = firstNonBlankAlias(target, undefined, [
        'project_number',
        'projectNumber',
        'project_id',
        'projectId',
        'project_name',
        'projectName',
        'project',
    ])
    if (typeof raw === 'number') {
        if (Number.isSafeInteger(raw) && raw > 0) return raw
        return Number.isFinite(raw) ? raw : String(raw)
    }
    if (typeof raw === 'string' && raw.trim() !== '') {
        const trimmed = raw.trim()
        const parsed = /^p-?\d+$/i.test(trimmed)
            ? parseCanonicalPositiveInt(trimmed.replace(/^p-?/i, ''))
            : parseCanonicalPositiveInt(trimmed)
        if (parsed !== undefined) return parsed
        return trimmed
    }
    return undefined
}

/** Maps a `repo` / `owner/repo` value onto a registered workspace key; never copies it verbatim. */
export function resolveRepoWorkspace(repo: unknown): string | undefined {
    if (typeof repo !== 'string' || repo.trim() === '') return undefined
    const trimmed = repo.trim()
    const registry = hasActiveProjectRegistry()
        ? getActiveProjectRegistry()
        : (resolveEffectiveProjectRegistry() ?? loadProjectRegistryFromConfig())
    if (registry === undefined) return undefined
    const exactMatch = findCanonicalRegistryKey(trimmed, registry)
    if (exactMatch !== undefined) return exactMatch
    const name = trimmed.split(/[/\\]/).filter(Boolean).pop()?.trim() ?? ''
    if (name === '') return undefined
    return findCanonicalRegistryKey(name, registry)
}

/** Resolves explicit workspace or registered repo workspace from a JSON recovery payload record. */
export function readWorkspaceId(target: Record<string, unknown>): string | undefined {
    const raw = firstNonBlankString(target['workspace_id'], target['workspaceId'], target['workspace'])
    if (raw !== undefined) return raw
    return resolveRepoWorkspace(
        firstNonBlankString(target['repo'], target['repo_name'], target['repoName'], target['repository'])
    )
}

/**
 * Resolves compatible `(workspaceId, projectNumber)` scope inherited from outer wrapper onto target,
 * forwarding explicit `'default'` outer `project_number` onto `'default'` targets (and onto unspecified targets only when `allowDefaultProjForward` is `true`, default `false`).
 */
export function resolveCompatibleInheritedScope(
    target: Record<string, unknown>,
    original: Record<string, unknown>,
    allowDefaultProjForward = false
): { workspaceId?: string; projectNumber?: number | string } {
    const targetWs = readWorkspaceId(target)
    const origWs = original !== target ? readWorkspaceId(original) : undefined
    const targetProj = readProjectNumber(target)
    const origProj = original !== target ? readProjectNumber(original) : undefined

    const workspaceId = targetWs ?? (targetProj === undefined ? origWs : undefined)
    const compatibleWs = targetWs === undefined || targetWs.toLowerCase() === origWs?.toLowerCase()
    const origIsDefault = origWs?.toLowerCase() === 'default'
    const targetIsDefault = targetWs?.toLowerCase() === 'default'
    const origIsDefaultWithoutTargetWs = targetWs === undefined && origIsDefault
    const allowOrigProj =
        targetProj === undefined &&
        origProj !== undefined &&
        compatibleWs &&
        (!targetIsDefault || origIsDefault) &&
        (!origIsDefaultWithoutTargetWs || allowDefaultProjForward)

    return {
        ...(workspaceId !== undefined ? { workspaceId } : {}),
        ...(targetProj !== undefined
            ? { projectNumber: targetProj }
            : allowOrigProj
              ? { projectNumber: origProj }
              : {}),
    }
}

/** Populates missing `workspace_id` / `project_number` fields on recovered dispatch parameter maps. */
export function assignMissingScope(
    params: Record<string, unknown>,
    target: Record<string, unknown>,
    original: Record<string, unknown>
): void {
    const hasWsParam = params['workspace_id'] !== undefined || params['workspaceId'] !== undefined
    const hasProjParam = params['project_number'] !== undefined || params['projectNumber'] !== undefined
    const wsForScope = firstNonBlankString(params['workspace_id'], params['workspaceId'])
    const projForScope = firstNonBlankAlias(params, undefined, ['project_number', 'projectNumber'])
    const effectiveTarget =
        hasWsParam || hasProjParam
            ? {
                  ...target,
                  ...(hasWsParam ? { workspace_id: wsForScope ?? params['workspace_id'] ?? params['workspaceId'] } : {}),
                  ...(hasProjParam ? { project_number: projForScope ?? params['project_number'] ?? params['projectNumber'] } : {}),
              }
            : target
    const scope = resolveCompatibleInheritedScope(effectiveTarget, original)
    if (!hasWsParam && scope.workspaceId !== undefined) {
        params['workspace_id'] = scope.workspaceId
    }
    if (!hasProjParam && scope.projectNumber !== undefined) {
        params['project_number'] = scope.projectNumber
    }
}

export interface NestedControlFlags {
    readonly: boolean
    dryRun: boolean
    useTestDb: boolean
}

const CONTROL_FLAG_SPECS = [
    ['readonly', 'readonly', "Conflicting values provided for 'readonly', 'readOnly', or 'read_only'."],
    ['dryrun', 'dryRun', "Conflicting values provided for 'dry_run' and 'dryRun'."],
    ['usetestdb', 'useTestDb', "Conflicting values provided for 'use_test_db' and 'useTestDb'."],
] as const

function matchControlFlagNorm(key: string): 'readonly' | 'dryrun' | 'usetestdb' | undefined {
    const firstCode = key.charCodeAt(0)
    const firstLower = firstCode | 32
    if (firstCode !== 0x5f && firstLower !== 0x72 && firstLower !== 0x64 && firstLower !== 0x75) {
        return undefined
    }
    for (const [target] of CONTROL_FLAG_SPECS) {
        let ni = 0
        let matched = true
        for (let i = 0; i < key.length; i++) {
            let code = key.charCodeAt(i)
            if (code === 0x5f) continue
            if (code >= 0x41 && code <= 0x5a) code += 32
            if (ni >= target.length || code !== target.charCodeAt(ni)) {
                matched = false
                break
            }
            ni++
        }
        if (matched && ni === target.length) return target
    }
    return undefined
}

/**
 * Validates normalized `readonly`, `dryrun`, and `usetestdb` keys across recovery records,
 * rejecting over-padded (`> 64`-char), non-boolean, and conflicting booleans fail-closed.
 */
export function resolveNestedControlFlags(
    ...records: (Record<string, unknown> | undefined)[]
): NestedControlFlags {
    const seen: Record<'readonly' | 'dryRun' | 'useTestDb', boolean | undefined> = {
        readonly: undefined,
        dryRun: undefined,
        useTestDb: undefined,
    }
    const visited = new Set<Record<string, unknown>>()
    for (const rec of records) {
        if (rec === undefined || visited.has(rec)) continue
        visited.add(rec)
        for (const [k, v] of Object.entries(rec)) {
            if (v === undefined || k.length < 6) continue
            const norm = matchControlFlagNorm(k)
            const spec = norm !== undefined ? CONTROL_FLAG_SPECS.find(([n]) => n === norm) : undefined
            if (spec === undefined) continue
            if (k.length > 64) {
                throw new ValidationError(`Invalid over-padded control flag key '${k.slice(0, 32)}…'.`)
            }
            if (typeof v !== 'boolean') {
                throw new ValidationError(`Invalid value for '${k}': must be a boolean.`)
            }
            const [, prop, conflictMsg] = spec
            if (seen[prop] !== undefined && seen[prop] !== v) {
                throw new ValidationError(conflictMsg)
            }
            seen[prop] = v
        }
    }
    return {
        readonly: seen.readonly === true,
        dryRun: seen.dryRun === true,
        useTestDb: seen.useTestDb === true,
    }
}

/** Collects and validates normalized control flags from a structured recovery record and its child containers. */
export function collectRecoveryContainerFlags(
    primary: Record<string, unknown> | undefined,
    outer?: Record<string, unknown>,
    extra?: Record<string, unknown>
): NestedControlFlags {
    const candidates: (Record<string, unknown> | undefined)[] = [outer, extra, primary]
    for (const parent of [primary, outer, extra]) {
        if (parent === undefined) continue
        for (const key of ['payload', 'entry', 'input', 'params', 'args'] as const) {
            const child = parent[key]
            if (isRecord(child)) {
                candidates.push(child)
                if (isRecord(child['params'])) candidates.push(child['params'])
                if (isRecord(child['args'])) candidates.push(child['args'])
            }
        }
    }
    return resolveNestedControlFlags(...candidates)
}

/** True when any normalized `usetestdb` flag is enabled on target or outer wrapper (fail-closed on invalid/conflict). */
export function hasUseTestDbFlag(
    target: Record<string, unknown>,
    original?: Record<string, unknown>
): boolean {
    return resolveNestedControlFlags(target, original).useTestDb
}

/** Return the first non-blank trimmed string from candidate values. */
export function firstNonBlankString(...values: unknown[]): string | undefined {
    for (const val of values) {
        if (typeof val === 'string' && val.trim() !== '') return val.trim()
    }
    return undefined
}

/** Return first own defined property value matching `keys` on `primary` then `fallback`. */
export function firstDefinedAlias(
    primary: Record<string, unknown>,
    fallback: Record<string, unknown> | undefined,
    keys: readonly string[]
): unknown {
    for (const k of keys) if (Object.hasOwn(primary, k) && primary[k] !== undefined) return primary[k]
    if (fallback !== undefined) {
        for (const k of keys) if (Object.hasOwn(fallback, k) && fallback[k] !== undefined) return fallback[k]
    }
    return undefined
}

const INCLUDE_RELATIONSHIPS_KEYS = [
    'include_relationships',
    'includeRelationships',
    'include_relations',
    'includeRelations',
] as const

function assignIncludeRelationshipsParam(
    params: Record<string, unknown>,
    target: Record<string, unknown>,
    fb: Record<string, unknown> | undefined
): void {
    const sources = fb !== undefined && fb !== target ? [target, fb] : [target]
    let resolvedBool: boolean | undefined
    for (const src of sources) {
        for (const key of INCLUDE_RELATIONSHIPS_KEYS) {
            if (!Object.hasOwn(src, key)) continue
            const val = src[key]
            if (val === undefined) continue
            if (typeof val !== 'boolean') {
                params['include_relationships'] = val
                return
            }
            if (resolvedBool === undefined) {
                resolvedBool = val
            } else if (resolvedBool !== val) {
                params['include_relationships'] = resolvedBool
                params[key === 'include_relationships' ? 'include_relations' : key] = val
                return
            }
        }
    }
    if (resolvedBool !== undefined) {
        params['include_relationships'] = resolvedBool
    }
}

/** Parse string positive integer versions while preserving invalid values so `applyAutoVersion` cannot mask them. */
export function parseExpectedVersionValue(raw: unknown): unknown {
    if (typeof raw === 'string') {
        const trimmed = raw.trim()
        return parseCanonicalPositiveInt(trimmed) ?? raw
    }
    return raw
}

/** Forward delete (`permanent`, `expected_version`) and read-by-id (`include_relationships`, `compact`, `max_content_chars`, `source`) flags. */
export function assignScopedOpExtraFields(
    fnPath: string,
    params: Record<string, unknown>,
    target: Record<string, unknown>,
    original: Record<string, unknown>
): void {
    const fb = original !== target ? original : undefined
    if (fnPath === 'mj.admin.deleteEntry') {
        const permRaw = firstDefinedAlias(target, fb, ['permanent'])
        if (typeof permRaw === 'boolean') params['permanent'] = permRaw
        const verRaw = firstDefinedAlias(target, fb, ['expected_version', 'expectedVersion'])
        if (verRaw !== undefined) params['expected_version'] = parseExpectedVersionValue(verRaw)
        return
    }
    if (fnPath === 'mj.team.teamDeleteEntry') {
        const verRaw = firstDefinedAlias(target, fb, ['expected_version', 'expectedVersion'])
        if (verRaw !== undefined) params['expected_version'] = parseExpectedVersionValue(verRaw)
        return
    }
    if (fnPath === 'mj.core.getEntryById') {
        assignIncludeRelationshipsParam(params, target, fb)
        const compactRaw = firstDefinedAlias(target, fb, ['compact'])
        if (typeof compactRaw === 'boolean') params['compact'] = compactRaw
        const maxCharsRaw = firstDefinedAlias(target, fb, ['max_content_chars', 'maxContentChars'])
        if (typeof maxCharsRaw === 'number' && Number.isFinite(maxCharsRaw)) {
            params['max_content_chars'] = maxCharsRaw
        }
        const sourceRaw = firstDefinedAlias(target, fb, ['source'])
        if (typeof sourceRaw === 'string' && sourceRaw.trim() !== '') {
            params['source'] = sourceRaw.trim().toLowerCase()
        }
        return
    }
    if (fnPath === 'mj.team.teamGetEntryById') {
        assignIncludeRelationshipsParam(params, target, fb)
    }
}

/** Keys that explicitly discriminate a structured Code Mode command vs plain entry fields. */
export const STRUCTURED_DISCRIMINATOR_KEYS = [
    'action', 'operation', 'op', 'tool', 'method', 'function',
] as const

function recordHasDiscriminator(rec: Record<string, unknown>): boolean {
    return STRUCTURED_DISCRIMINATOR_KEYS.some((k) => rec[k] !== undefined)
}

/** True when `record` or its nested `payload`/`entry`/`input` wrapper declares a command/tool discriminator. */
export function hasStructuredDiscriminator(record: Record<string, unknown>): boolean {
    if (recordHasDiscriminator(record)) return true
    for (const wrapKey of ['payload', 'entry', 'input'] as const) {
        const inner = record[wrapKey]
        if (isRecord(inner) && recordHasDiscriminator(inner)) return true
    }
    return false
}
