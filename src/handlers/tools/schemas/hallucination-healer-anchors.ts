/**
 * Anchor field healers.
 */

import { isRecord, createNullProtoRecord } from '../../../utils/type-guards.js'

const ANCHOR_STATUS_ALIAS_MAP: Record<
    string,
    'pending' | 'valid' | 'stale' | 'invalidated' | 'unresolvable'
> = {
    pending: 'pending',
    valid: 'valid',
    active: 'valid',
    current: 'valid',
    ok: 'valid',
    verified: 'valid',
    clean: 'valid',
    fresh: 'valid',
    stale: 'stale',
    outdated: 'stale',
    modified: 'stale',
    dirty: 'stale',
    invalidated: 'invalidated',
    invalid: 'invalidated',
    deleted: 'invalidated',
    removed: 'invalidated',
    missing: 'invalidated',
    unresolvable: 'unresolvable',
    unresolved: 'unresolvable',
}

export function coerceAnchorStatusAlias(
    raw: unknown
): 'pending' | 'valid' | 'stale' | 'invalidated' | 'unresolvable' | undefined {
    if (typeof raw !== 'string') return undefined
    const normalized = raw.trim().toLowerCase()
    return Object.hasOwn(ANCHOR_STATUS_ALIAS_MAP, normalized)
        ? ANCHOR_STATUS_ALIAS_MAP[normalized]
        : undefined
}

const ANCHOR_CONTAINER_ALIAS_KEYS = ['anchor', 'file_anchors', 'fileAnchors'] as const
const ANCHOR_GROUP_LIST_KEYS: ReadonlySet<string> = new Set([
    'code_files', 'codeFiles', 'files', 'paths', 'items', 'anchors',
])
const ANCHOR_GROUP_COMMIT_KEYS: ReadonlySet<string> = new Set([
    'head_sha', 'headSha', 'commit_sha', 'commitSha', 'commit', 'sha',
])
const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i

function extractPureGroupedAnchorList(record: Record<string, unknown>): unknown[] | undefined {
    let listKeyCount = 0
    let firstArray: unknown[] | undefined
    let combined: unknown[] | undefined
    let commitSha: string | undefined
    for (const k in record) {
        if (!Object.hasOwn(record, k)) continue
        const val = record[k]
        if (ANCHOR_GROUP_COMMIT_KEYS.has(k)) {
            if (typeof val !== 'string') return undefined
            const trimmed = val.trim()
            if (!COMMIT_SHA_RE.test(trimmed)) return undefined
            const lowered = trimmed.toLowerCase()
            // Fail closed when two commit SHA aliases disagree.
            if (commitSha !== undefined && commitSha !== lowered) return undefined
            commitSha = lowered
            continue
        }
        if (!ANCHOR_GROUP_LIST_KEYS.has(k)) return undefined
        if (!Array.isArray(val)) return undefined
        const items: unknown[] = val
        listKeyCount++
        if (listKeyCount === 1) {
            firstArray = items
        } else {
            combined ??= firstArray !== undefined ? firstArray.slice() : []
            for (const item of items) {
                combined.push(item)
            }
        }
    }
    if (listKeyCount === 0) return undefined
    if (commitSha !== undefined) {
        combined ??= firstArray !== undefined ? firstArray.slice() : []
        combined.push({
            anchor_path: commitSha,
            anchor_type: 'commit',
            status: 'pending',
        })
    }
    return combined ?? firstArray
}

function normalizeAnchorContainer(obj: Record<string, unknown>): boolean {
    let modified = false
    for (const aliasKey of ANCHOR_CONTAINER_ALIAS_KEYS) {
        if (!Object.hasOwn(obj, aliasKey)) continue
        const aliasVal = obj[aliasKey]
        if (obj['anchors'] === undefined && aliasVal !== undefined) {
            obj['anchors'] = aliasVal
            Reflect.deleteProperty(obj, aliasKey)
            modified = true
        } else if (aliasVal === undefined || Object.is(obj['anchors'], aliasVal)) {
            Reflect.deleteProperty(obj, aliasKey)
            modified = true
        }
    }
    if (!Object.hasOwn(obj, 'anchors') || obj['anchors'] === undefined || obj['anchors'] === null) {
        return modified
    }
    if (typeof obj['anchors'] === 'string') {
        const trimmed = obj['anchors'].trim()
        if (trimmed === '') {
            delete obj['anchors']
            return true
        }
        obj['anchors'] = [trimmed]
        modified = true
    }
    const rawAnchors = obj['anchors']
    if (isRecord(rawAnchors)) {
        const grouped = extractPureGroupedAnchorList(rawAnchors)
        obj['anchors'] = grouped ?? [rawAnchors]
        modified = true
    }
    return modified
}

const ANCHOR_PATH_ALIAS_KEYS: ReadonlySet<string> = new Set([
    'anchor_path', 'anchorPath', 'path', 'file', 'file_path', 'filepath', 'filePath',
    'value', 'target', 'uri', 'location',
])
const ANCHOR_TYPE_ALIAS_KEYS: ReadonlySet<string> = new Set([
    'anchor_type', 'anchorType', 'type', 'kind',
])
const ANCHOR_SYMBOL_ALIAS_KEYS: ReadonlySet<string> = new Set([
    'symbol_name', 'symbolName', 'symbol',
])

function isCanonicalAnchorItem(itemObj: Record<string, unknown>): boolean {
    const directPath = itemObj['anchor_path']
    const directType = itemObj['anchor_type']
    if (
        typeof directPath !== 'string' ||
        directPath === '' ||
        directPath !== directPath.trim() ||
        directPath.includes('\\') ||
        typeof directType !== 'string' ||
        directType === '' ||
        directType !== directType.trim()
    ) {
        return false
    }
    const rawStatus = itemObj['status']
    const mappedDirectStatus =
        rawStatus !== undefined ? (coerceAnchorStatusAlias(rawStatus) ?? rawStatus) : undefined
    if (mappedDirectStatus !== rawStatus) return false
    for (const k in itemObj) {
        if (!Object.hasOwn(itemObj, k)) continue
        if (
            k === 'role' ||
            (k !== 'anchor_path' && ANCHOR_PATH_ALIAS_KEYS.has(k)) ||
            (k !== 'anchor_type' && ANCHOR_TYPE_ALIAS_KEYS.has(k)) ||
            ANCHOR_SYMBOL_ALIAS_KEYS.has(k)
        ) {
            return false
        }
    }
    return true
}

// [INVARIANT] Preserve non-matching path/type/symbol alias keys on `rebuilt` so downstream `.strict()`
// validation fails closed; suppress file-only path and `type: 'file'` aliases when a symbol folds into `anchor_path#symbol`.
function copyNormalizedAnchorFields(
    itemObj: Record<string, unknown>,
    rebuilt: Record<string, unknown>,
    normalizedPath: string,
    normalizedType: string,
    normalizedSymbol: string | undefined,
    existingHashIdx: number,
    canFoldSymbol: boolean,
    effectiveSymbol: string | undefined
): void {
    for (const k in itemObj) {
        if (!Object.hasOwn(itemObj, k)) continue
        const v: unknown = itemObj[k]
        if (ANCHOR_PATH_ALIAS_KEYS.has(k)) {
            const normV = typeof v === 'string' ? v.trim().replace(/\\/g, '/') : undefined
            if (normV !== undefined ? normV !== normalizedPath : v !== undefined) {
                const foldedMatch =
                    canFoldSymbol &&
                    normalizedSymbol !== undefined &&
                    existingHashIdx < 0 &&
                    normV !== undefined &&
                    `${normV}#${normalizedSymbol}` === normalizedPath
                if (!foldedMatch) rebuilt[k] = v
            }
            continue
        }
        if (ANCHOR_TYPE_ALIAS_KEYS.has(k)) {
            if (typeof v === 'string' && v.trim() !== '' ? v.trim() !== normalizedType : v !== undefined) {
                if (!(canFoldSymbol && normalizedType === 'symbol' && typeof v === 'string' && v.trim() === 'file')) {
                    rebuilt[k] = v
                }
            }
            continue
        }
        if (ANCHOR_SYMBOL_ALIAS_KEYS.has(k)) {
            if (v === undefined) continue
            const candidate = typeof v === 'string' ? v.trim().replace(/^#/, '') : undefined
            if (candidate === undefined || candidate === '' || candidate !== effectiveSymbol) {
                rebuilt[k] = v
            }
            continue
        }
        if (k === 'status') continue
        // [INVARIANT] Strip benign string `role` metadata without mapping `role: "modified"` to `status: "stale"`.
        if (k === 'role' && typeof v === 'string') continue
        rebuilt[k] = v
    }
}

function inferAnchorTypeFromPath(p: string): 'url' | 'symbol' | 'file' {
    if (/^https?:\/\//i.test(p)) return 'url'
    return p.includes('#') ? 'symbol' : 'file'
}

function countOwnKeys(obj: Record<string, unknown>): number {
    let count = 0
    for (const k in obj) {
        if (Object.hasOwn(obj, k)) count++
    }
    return count
}

function normalizeSingleAnchorItem(
    item: unknown
): { drop?: boolean; value?: unknown; changed: boolean } {
    if (typeof item === 'string') {
        const trimmed = item.trim()
        if (trimmed === '') return { drop: true, changed: true }
        const normalizedAnchor = trimmed.replace(/\\/g, '/')
        return {
            value: {
                anchor_path: normalizedAnchor,
                anchor_type: inferAnchorTypeFromPath(normalizedAnchor),
                status: 'pending',
            },
            changed: true,
        }
    }
    if (!isRecord(item)) return { value: item, changed: false }
    const itemObj = item
    if (isCanonicalAnchorItem(itemObj)) return { value: itemObj, changed: false }
    const rawPath =
        itemObj['anchor_path'] ?? itemObj['anchorPath'] ?? itemObj['path'] ??
        itemObj['file'] ?? itemObj['file_path'] ?? itemObj['filepath'] ??
        itemObj['filePath'] ?? itemObj['value'] ?? itemObj['target'] ??
        itemObj['uri'] ?? itemObj['location']
    const rawType =
        itemObj['anchor_type'] ?? itemObj['anchorType'] ?? itemObj['type'] ?? itemObj['kind']
    const rawSymbol = itemObj['symbol_name'] ?? itemObj['symbolName'] ?? itemObj['symbol']
    const rawStatus = itemObj['status']
    let normalizedPath =
        typeof rawPath === 'string' ? rawPath.trim().replace(/\\/g, '/') : undefined
    if (normalizedPath === undefined || normalizedPath === '') {
        return { value: item, changed: false }
    }
    const normalizedSymbol =
        typeof rawSymbol === 'string' ? rawSymbol.trim().replace(/^#/, '') : undefined
    const existingHashIdx = normalizedPath.indexOf('#')
    const existingSymbol =
        existingHashIdx >= 0 ? normalizedPath.slice(existingHashIdx + 1) : undefined
    const canFoldSymbol = normalizedSymbol !== undefined && normalizedSymbol !== ''
    if (canFoldSymbol && existingHashIdx < 0) {
        normalizedPath = `${normalizedPath}#${normalizedSymbol}`
    }
    const baseType =
        typeof rawType === 'string' && rawType.trim() !== '' ? rawType.trim() : undefined
    const normalizedType =
        canFoldSymbol && (baseType === undefined || baseType === 'file')
            ? 'symbol'
            : (baseType ?? inferAnchorTypeFromPath(normalizedPath))
    const mappedStatus =
        rawStatus !== undefined ? (coerceAnchorStatusAlias(rawStatus) ?? rawStatus) : undefined
    const rebuilt = createNullProtoRecord()
    rebuilt['anchor_path'] = normalizedPath
    rebuilt['anchor_type'] = normalizedType
    if (mappedStatus !== undefined) rebuilt['status'] = mappedStatus
    const effectiveSymbol = existingSymbol ?? (canFoldSymbol ? normalizedSymbol : undefined)
    copyNormalizedAnchorFields(
        itemObj, rebuilt, normalizedPath, normalizedType,
        normalizedSymbol, existingHashIdx, canFoldSymbol, effectiveSymbol
    )
    const changed =
        itemObj['anchor_path'] !== rebuilt['anchor_path'] ||
        itemObj['anchor_type'] !== rebuilt['anchor_type'] ||
        itemObj['status'] !== rebuilt['status'] ||
        countOwnKeys(itemObj) !== countOwnKeys(rebuilt)
    return { value: rebuilt, changed }
}

function appendNormalizedGroupItems(target: unknown[], grouped: unknown[]): void {
    for (const subItem of grouped) {
        const subOutcome = normalizeSingleAnchorItem(subItem)
        if (subOutcome.drop !== true) {
            target.push(subOutcome.value)
        }
    }
}

/** Normalize container aliases (`anchor`/`file_anchors`/`fileAnchors`), pure grouped lists (`code_files`/`codeFiles`/`files`/`paths`/`items`/`anchors`, optionally paired with commit SHA keys `head_sha`/`headSha`/`commit_sha`/`commitSha`/`commit`/`sha`), and string/aliased anchor items; synthesizes `status: 'pending'` for string items and `anchor_type: 'commit'` with `status: 'pending'` for grouped commit SHA keys. */
export function healAnchorsField(obj: Record<string, unknown>): boolean {
    let modified = normalizeAnchorContainer(obj)
    const anchors = obj['anchors']
    if (!Array.isArray(anchors)) return modified

    let healedAnchors: unknown[] | undefined
    for (let i = 0; i < anchors.length; i++) {
        const rawItem: unknown = anchors[i]
        const grouped =
            isRecord(rawItem) && !Object.hasOwn(rawItem, 'anchor_path')
                ? extractPureGroupedAnchorList(rawItem)
                : undefined
        if (grouped !== undefined) {
            healedAnchors ??= anchors.slice(0, i)
            modified = true
            appendNormalizedGroupItems(healedAnchors, grouped)
            continue
        }
        const outcome = normalizeSingleAnchorItem(rawItem)
        if (outcome.changed || outcome.drop === true) {
            healedAnchors ??= anchors.slice(0, i)
            modified = true
        }
        if (healedAnchors !== undefined && outcome.drop !== true) {
            healedAnchors.push(outcome.value)
        }
    }
    if (healedAnchors !== undefined) {
        obj['anchors'] = healedAnchors
    }
    return modified
}
