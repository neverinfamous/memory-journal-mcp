/**
 * Mode-flag and scope-narrowing helpers for nested `executeCode` invocations.
 * Worker-thread safe (no host DB, config-file, or external npm imports).
 */

import { parseStringContextPayload } from '../shared-context-parsers.js'
import { readProjectRegistryPayload } from './registry-state.js'
import {
    isPlainRecord,
    isProjectStringValue,
    parseProjectNumberCandidate,
    readNarrowedWorkspace,
    uniqueWorkspaceForProjectNum,
} from './nested-exec-validation.js'

function scanNormalizedModeFlagKey(key: string, normalizedLower: string): 'match' | 'overpadded' | 'none' {
    if (key.length < normalizedLower.length) return 'none'
    let ni = 0
    for (let i = 0; i < key.length; i++) {
        let code = key.charCodeAt(i)
        if (code === 95) continue
        if (code >= 65 && code <= 90) code += 32
        if (ni >= normalizedLower.length || code !== normalizedLower.charCodeAt(ni)) return 'none'
        ni++
    }
    if (ni !== normalizedLower.length) return 'none'
    return key.length <= 64 ? 'match' : 'overpadded'
}

/** Zero-alloc case-insensitive key comparator ignoring `_` delimiters for mode flags. */
export function matchesNormalizedModeFlagKey(key: string, normalizedLower: string): boolean {
    return scanNormalizedModeFlagKey(key, normalizedLower) === 'match'
}

export function resolveNestedBooleanFlag(
    argRec: Record<string, unknown> | undefined,
    normalizedName: string,
    conflictError: string
): { value: boolean } | { error: string } {
    const res = resolveOptionalNestedBooleanFlag(argRec, normalizedName, conflictError)
    if ('error' in res) return res
    return { value: res.value === true }
}

// [BOUNDARY] Rejects underscore-stripped keys > 64 chars and fails closed on conflicting boolean aliases to protect readonly/dryRun/useTestDb guards.
export function resolveOptionalNestedBooleanFlag(
    argRec: Record<string, unknown> | undefined,
    normalizedName: string,
    conflictError: string
): { value: boolean | undefined } | { error: string } {
    if (argRec === undefined) return { value: undefined }
    let firstVal: boolean | undefined
    for (const k in argRec) {
        if (!Object.hasOwn(argRec, k)) continue
        const v = argRec[k]
        if (v === undefined) continue
        const matchKind = scanNormalizedModeFlagKey(k, normalizedName)
        if (matchKind === 'none') continue
        if (matchKind === 'overpadded') {
            return { error: `Invalid over-padded control flag key '${k.slice(0, 32)}…'.` }
        }
        if (typeof v !== 'boolean') {
            return { error: `Invalid value for '${k}': must be a boolean.` }
        }
        if (firstVal === undefined) {
            firstVal = v
        } else if (v !== firstVal) {
            return { error: conflictError }
        }
    }
    return { value: firstVal }
}

/**
 * Extracts and clamps nested `timeout` / `timeout_ms` / `timeoutMs` against the outer timeout budget.
 */
export function extractNestedTimeoutMs(
    argRec: Record<string, unknown> | undefined,
    outerTimeoutMs: number
): number | undefined {
    if (argRec === undefined) return undefined
    const raw = argRec['timeout'] ?? argRec['timeout_ms'] ?? argRec['timeoutMs']
    const num =
        typeof raw === 'number'
            ? raw
            : typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw.trim())
              ? Number(raw.trim())
              : Number.NaN
    if (!Number.isFinite(num) || num <= 0) return undefined
    const safeOuter =
        Number.isFinite(outerTimeoutMs) && outerTimeoutMs > 0 ? Math.max(1, Math.ceil(outerTimeoutMs)) : 1
    return Math.min(safeOuter, Math.max(1, Math.ceil(num)))
}

export function resolveNestedNarrowedScope(
    argRec: Record<string, unknown> | undefined,
    pinnedWorkspace: string | undefined,
    pinnedProjectNumber: number | undefined,
    projectRegistryRaw: unknown,
    preParsedContext?: Record<string, unknown>
): { workspaceId?: string; projectNumber?: number } {
    if (
        argRec === undefined ||
        (pinnedWorkspace !== undefined && pinnedProjectNumber !== undefined)
    ) {
        return {}
    }
    const registry = readProjectRegistryPayload(projectRegistryRaw)
    const rawCtx = argRec['context']
    const ctxRec = isPlainRecord(rawCtx)
        ? rawCtx
        : typeof rawCtx === 'string'
          ? (preParsedContext ?? parseStringContextPayload(rawCtx))
          : undefined
    const sources = ctxRec !== undefined ? [argRec, ctxRec] : [argRec]
    let workspaceId =
        pinnedWorkspace === undefined ? readNarrowedWorkspace(sources, registry) : undefined

    let projectNumber: number | undefined
    if (pinnedProjectNumber === undefined) {
        for (const src of sources) {
            for (const key of ['project_number', 'projectNumber', 'project_id', 'projectId', 'project'] as const) {
                const rawProj = src[key]
                if (rawProj === undefined || rawProj === null || rawProj === '') continue
                if (key === 'project' && isProjectStringValue(rawProj)) continue
                const parsed = parseProjectNumberCandidate(rawProj, registry)
                if (parsed !== null) {
                    projectNumber = parsed
                    break
                }
            }
            if (projectNumber !== undefined) break
        }
        if (projectNumber === undefined && workspaceId !== undefined && workspaceId.toLowerCase() !== 'default') {
            const regProj = registry?.[workspaceId]?.project_number
            if (typeof regProj === 'number' && Number.isSafeInteger(regProj) && regProj > 0) {
                projectNumber = regProj
            }
        }
    }
    if (workspaceId === undefined && pinnedWorkspace === undefined) {
        const effectiveProj = projectNumber ?? pinnedProjectNumber
        if (effectiveProj !== undefined) {
            workspaceId = uniqueWorkspaceForProjectNum(effectiveProj, registry)
        }
    }

    return {
        ...(workspaceId !== undefined ? { workspaceId } : {}),
        ...(projectNumber !== undefined ? { projectNumber } : {}),
    }
}
