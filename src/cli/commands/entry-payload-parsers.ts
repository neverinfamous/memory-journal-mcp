import * as yaml from 'yaml'
import { z } from 'zod'
import type { RelationshipType } from '../../types/index.js'
import { ENTRY_TYPES, RELATIONSHIP_TYPES } from '../../types/entities.js'
import { ValidationError } from '../../types/errors.js'
import { logger } from '../../utils/logger.js'
import { isRecord } from '../../utils/type-guards.js'
import {
    RELATIONSHIP_TARGET_KEYS,
    RELATIONSHIP_TYPE_KEYS,
    pickRecordField,
} from '../../handlers/tools/schemas/constants-and-primitives.js'
import { normalizeRelationshipTypeInput } from '../../handlers/tools/schemas/entry-constants.js'

const POSITIVE_INT_RE = /^[1-9]\d*$/

export const CLI_MAX_CONTENT_LENGTH = 50_000
export const MAX_ENTRY_RELATIONSHIPS = 100
export const MAX_ENTRY_ANCHORS = 100
export const MAX_ANCHOR_PATH_LENGTH = 500
export const MAX_ANCHOR_TYPE_LENGTH = 64
export const UNKNOWN_RECORD_SCHEMA = z.record(z.string(), z.unknown())
export const relationTypeSchema = z.enum(RELATIONSHIP_TYPES)
export const entryTypeSchema = z.enum(ENTRY_TYPES)

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export function createNullProtoRecord(): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    Object.setPrototypeOf(out, null)
    return out
}

/** [INVARIANT] Recursively reject own forbidden prototype keys before Zod v4 `z.record()` silently strips `__proto__`. */
export function assertNoForbiddenProtoKeys(
    value: unknown,
    source: string,
    depth = 0,
    seen = new WeakSet()
): void {
    if (typeof value !== 'object' || value === null) return
    if (depth > 16) {
        throw new ValidationError(`Nesting depth exceeds maximum limit (16) in ${source}.`)
    }
    if (seen.has(value)) return
    seen.add(value)
    if (Array.isArray(value)) {
        for (const item of value) {
            assertNoForbiddenProtoKeys(item, source, depth + 1, seen)
        }
        return
    }
    for (const key of Object.keys(value)) {
        if (FORBIDDEN_PROTO_KEYS.has(key)) {
            throw new ValidationError(`Forbidden key '${key}' in ${source}.`)
        }
        assertNoForbiddenProtoKeys(
            Object.getOwnPropertyDescriptor(value, key)?.value,
            source,
            depth + 1,
            seen
        )
    }
}

export function sanitizeProtoSafeRecord(
    obj: Record<string, unknown>,
    depth = 0,
    seen = new WeakMap<object, Record<string, unknown>>()
): Record<string, unknown> {
    if (depth > 16) return createNullProtoRecord()
    const cached = seen.get(obj)
    if (cached !== undefined) return cached
    const out = createNullProtoRecord()
    seen.set(obj, out)
    for (const key of Object.keys(obj)) {
        if (!Object.hasOwn(obj, key) || FORBIDDEN_PROTO_KEYS.has(key)) continue
        const val = obj[key]
        if (Array.isArray(val)) {
            out[key] = val.map((item: unknown): unknown => {
                if (isRecord(item)) {
                    return sanitizeProtoSafeRecord(item, depth + 1, seen)
                }
                return item
            })
        } else if (isRecord(val)) {
            out[key] = sanitizeProtoSafeRecord(val, depth + 1, seen)
        } else {
            out[key] = val
        }
    }
    return out
}

const PASSED_STATUSES = ['passed', 'pass', 'success', 'ok', 'validated', 'valid', 'verified', 'true', '1']
const FAILED_STATUSES = ['failed', 'fail', 'error', 'failing', 'false', '0']
const NONE_STATUSES = ['none', 'null', 'undefined', 'skip', 'skipped', 'unknown', 'pending']

/** Enforce 1..50,000 non-empty content bounds matching MCP Create/UpdateEntrySchema. */
export function validateCliEntryContent(content: string): void {
    if (content.trim().length === 0) {
        throw new ValidationError('Entry content cannot be empty.', { minLength: 1 })
    }
    if (content.length > CLI_MAX_CONTENT_LENGTH) {
        throw new ValidationError(
            `Entry content exceeds maximum length of ${String(CLI_MAX_CONTENT_LENGTH)} characters.`,
            { maxLength: CLI_MAX_CONTENT_LENGTH, actualLength: content.length }
        )
    }
}

export function firstNonBlankString(...values: readonly unknown[]): string | undefined {
    for (const val of values) {
        if (typeof val === 'string' && val.trim().length > 0) {
            return val.trim()
        }
    }
    return undefined
}

/** Normalise boolean/string/number validation inputs to passed | failed | none, failing closed on invalid values. */
export function normalizeValidationStatus(
    valStatusRaw: unknown
): 'passed' | 'failed' | 'none' | undefined {
    if (valStatusRaw === undefined || valStatusRaw === null || valStatusRaw === '') return undefined
    if (typeof valStatusRaw === 'boolean') return valStatusRaw ? 'passed' : 'failed'
    if (typeof valStatusRaw === 'string') {
        const lower = valStatusRaw.trim().toLowerCase()
        if (PASSED_STATUSES.includes(lower)) return 'passed'
        if (FAILED_STATUSES.includes(lower)) return 'failed'
        if (NONE_STATUSES.includes(lower)) return 'none'
    } else if (typeof valStatusRaw === 'number') {
        if (valStatusRaw === 1) return 'passed'
        if (valStatusRaw === 0) return 'failed'
    }
    const label =
        typeof valStatusRaw === 'string' || typeof valStatusRaw === 'number'
            ? String(valStatusRaw).trim()
            : typeof valStatusRaw
    throw new ValidationError(
        `Invalid validation_status '${label}'. Expected passed, failed, or none.`,
        { validationStatus: valStatusRaw }
    )
}

/** Parse and validate relationship objects (`target_id` / `targetId` / aliases + `relation_type` / `relationType` / aliases). */
export function parseRelationshipArray(
    raw: unknown[],
    source: string
): { target_id: number; relation_type: RelationshipType }[] {
    if (raw.length > MAX_ENTRY_RELATIONSHIPS) {
        throw new ValidationError(
            `Too many relationships in ${source} (${String(raw.length)}). Maximum allowed is ${String(MAX_ENTRY_RELATIONSHIPS)}.`
        )
    }
    return raw.map((r: unknown, index: number) => {
        if (typeof r !== 'object' || r === null || Array.isArray(r)) {
            throw new ValidationError(
                `Invalid relationship at index ${String(index)} in ${source}: expected an object with target_id and relation_type.`
            )
        }
        assertNoForbiddenProtoKeys(r, `${source}[${String(index)}]`)
        const rec = UNKNOWN_RECORD_SCHEMA.parse(r)
        const rawTarget = pickRecordField(rec, RELATIONSHIP_TARGET_KEYS)
        const trimmedTarget = typeof rawTarget === 'string' ? rawTarget.trim() : undefined
        const targetId =
            typeof rawTarget === 'number'
                ? rawTarget
                : trimmedTarget !== undefined && POSITIVE_INT_RE.test(trimmedTarget)
                  ? Number(trimmedTarget)
                  : Number.NaN
        if (
            !Number.isSafeInteger(targetId) ||
            targetId < 1 ||
            (trimmedTarget !== undefined && String(targetId) !== trimmedTarget)
        ) {
            throw new ValidationError(
                `Invalid relationship target_id '${String(rawTarget)}' at index ${String(index)} in ${source}: expected a positive integer.`
            )
        }
        const rawRelType = pickRecordField(rec, RELATIONSHIP_TYPE_KEYS)
        const normalizedRelType =
            typeof rawRelType === 'string' ? normalizeRelationshipTypeInput(rawRelType) : rawRelType
        const relType = relationTypeSchema.safeParse(normalizedRelType)
        if (!relType.success) {
            throw new ValidationError(
                `Invalid relation_type '${String(rawRelType)}' at index ${String(index)} in ${source}. Expected one of: ${relationTypeSchema.options.join(', ')}`
            )
        }
        return { target_id: targetId, relation_type: relType.data }
    })
}

/** Relationships declared inside a metadata array; throws ValidationError on invalid targets/types. */
export function relationshipsFromMetadata(
    raw: unknown[]
): { target_id: number; relation_type: RelationshipType }[] {
    return parseRelationshipArray(raw, '--metadata relationships')
}

const MAX_FRONTMATTER_BYTES = 64 * 1024

const ANCHOR_PATH_KEYS = [
    'anchor_path', 'anchorPath', 'path', 'file', 'file_path', 'filepath',
    'filePath', 'value', 'target', 'uri', 'location',
] as const

function findFrontmatterClose(content: string, openLen: number): { yamlEnd: number; endOffset: number } | null {
    const emptyCloseEnd = openLen + 3
    if (content.startsWith('---', openLen)) {
        const nextChar = content[emptyCloseEnd]
        const crlfFollow = nextChar === '\r' && content[emptyCloseEnd + 1] === '\n'
        if (emptyCloseEnd === content.length || nextChar === '\n' || crlfFollow) {
            const endOffset = emptyCloseEnd === content.length ? emptyCloseEnd : crlfFollow ? emptyCloseEnd + 2 : emptyCloseEnd + 1
            return { yamlEnd: openLen, endOffset }
        }
    }
    let searchFrom = openLen
    while (searchFrom < content.length) {
        const nlIdx = content.indexOf('\n---', searchFrom)
        if (nlIdx === -1) return null
        const afterDashes = nlIdx + 4
        const nextChar = content[afterDashes]
        const crlfFollow = nextChar === '\r' && content[afterDashes + 1] === '\n'
        if (afterDashes === content.length || nextChar === '\n' || crlfFollow) {
            const endOffset = afterDashes === content.length ? afterDashes : crlfFollow ? afterDashes + 2 : afterDashes + 1
            const yamlEnd = nlIdx > openLen && content[nlIdx - 1] === '\r' ? nlIdx - 1 : nlIdx
            return { yamlEnd, endOffset }
        }
        searchFrom = nlIdx + 4
    }
    return null
}

// [BOUNDARY] Size, YAML alias, and prototype-key violations fail closed via ValidationError; syntax errors and non-object roots return rawContent unstripped; empty frontmatter returns stripped body.
export function parseFrontmatter(rawContent: string): {
    frontmatter: Record<string, unknown>
    body: string
} {
    const content = rawContent.startsWith('\uFEFF') ? rawContent.slice(1) : rawContent
    const openLen = content.startsWith('---\r\n') ? 5 : content.startsWith('---\n') ? 4 : 0
    if (openLen === 0) {
        return { frontmatter: createNullProtoRecord(), body: rawContent }
    }
    const closed = findFrontmatterClose(content, openLen)
    if (closed === null) {
        return { frontmatter: createNullProtoRecord(), body: rawContent }
    }
    const yamlStr = content.slice(openLen, closed.yamlEnd)
    if (Buffer.byteLength(yamlStr, 'utf8') > MAX_FRONTMATTER_BYTES) {
        throw new ValidationError(
            `Frontmatter exceeds maximum size of ${String(MAX_FRONTMATTER_BYTES)} bytes.`
        )
    }
    const body = content.slice(closed.endOffset).trimStart()
    try {
        const parsed: unknown = yaml.parse(yamlStr, { maxAliasCount: 25 })
        if (parsed === null || parsed === undefined) {
            return { frontmatter: createNullProtoRecord(), body }
        }
        assertNoForbiddenProtoKeys(parsed, 'frontmatter')
        const parsedRec = UNKNOWN_RECORD_SCHEMA.safeParse(parsed)
        if (!parsedRec.success) {
            return { frontmatter: createNullProtoRecord(), body: rawContent }
        }
        return { frontmatter: sanitizeProtoSafeRecord(parsedRec.data), body }
    } catch (err) {
        if (err instanceof ValidationError) throw err
        if (err instanceof ReferenceError && /excessive alias count/i.test(err.message)) {
            throw new ValidationError('Frontmatter exceeds maximum YAML alias count.')
        }
        logger.debug('Frontmatter YAML parse failed; treating as body content', {
            module: 'CLIEntryPayload',
            error: err instanceof Error ? err.message : String(err),
        })
    }
    return { frontmatter: createNullProtoRecord(), body: rawContent }
}

function normalizeEntryAnchor(rawPath: string, rawType?: unknown): { anchor_path: string; anchor_type: string } {
    const normalizedPath = rawPath.trim().replace(/\\/g, '/')
    if (normalizedPath.length > MAX_ANCHOR_PATH_LENGTH) {
        throw new ValidationError(
            `Invalid metadata.anchors entry: anchor_path exceeds maximum length of ${String(MAX_ANCHOR_PATH_LENGTH)} characters.`
        )
    }
    const customType = typeof rawType === 'string' && rawType.trim().length > 0 ? rawType.trim() : undefined
    const anchorType = customType ?? (normalizedPath.includes('#') ? 'symbol' : 'file')
    if (anchorType.length > MAX_ANCHOR_TYPE_LENGTH) {
        throw new ValidationError(
            `Invalid metadata.anchors entry: anchor_type exceeds maximum length of ${String(MAX_ANCHOR_TYPE_LENGTH)} characters.`
        )
    }
    return { anchor_path: normalizedPath, anchor_type: anchorType }
}

function extractAnchorPathFromObject(rec: Record<string, unknown>): string | undefined {
    for (const k of ANCHOR_PATH_KEYS) {
        const v = rec[k]
        if (typeof v === 'string' && v.trim().length > 0) {
            return v
        }
    }
    return undefined
}

export function parseMetadataAnchors(
    raw: unknown
): { anchor_path: string; anchor_type: string }[] | undefined {
    if (raw === undefined || raw === null) return undefined
    if (!Array.isArray(raw)) {
        throw new ValidationError('Invalid metadata.anchors: expected an array of anchor strings or objects.')
    }
    if (raw.length === 0) return undefined
    if (raw.length > MAX_ENTRY_ANCHORS) {
        throw new ValidationError(
            `Too many metadata.anchors entries (${String(raw.length)}). Maximum allowed is ${String(MAX_ENTRY_ANCHORS)}.`
        )
    }
    const parsed: { anchor_path: string; anchor_type: string }[] = []
    for (const item of raw) {
        if (typeof item === 'string') {
            if (item.trim().length === 0) {
                throw new ValidationError('Invalid metadata.anchors entry: anchor path cannot be blank.')
            }
            parsed.push(normalizeEntryAnchor(item))
            continue
        }
        if (typeof item !== 'object' || item === null || Array.isArray(item)) {
            throw new ValidationError('Invalid metadata.anchors entry: expected string or object.')
        }
        assertNoForbiddenProtoKeys(item, 'metadata.anchors')
        const parsedRec = UNKNOWN_RECORD_SCHEMA.safeParse(item)
        if (!parsedRec.success) {
            throw new ValidationError('Invalid metadata.anchors entry: malformed anchor object.')
        }
        const rec = parsedRec.data
        const pathRaw = extractAnchorPathFromObject(rec)
        if (pathRaw === undefined) {
            throw new ValidationError('Invalid metadata.anchors entry: missing non-empty anchor path.')
        }
        const typeRaw = rec['anchor_type'] ?? rec['anchorType'] ?? rec['type']
        parsed.push(normalizeEntryAnchor(pathRaw, typeRaw))
    }
    return parsed.length > 0 ? parsed : undefined
}
