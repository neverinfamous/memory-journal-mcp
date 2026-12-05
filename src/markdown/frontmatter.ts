/**
 * memory-journal-mcp — Frontmatter Parser & Serializer
 *
 * Hand-rolled YAML frontmatter parser (~100 lines) for zero-dependency
 * markdown interoperability. Supports scalar values, string arrays,
 * and object arrays (for relationships).
 *
 * Design rationale: Avoids adding a YAML parsing dependency (js-yaml,
 * yaml, etc.) to keep supply-chain surface minimal. The subset of YAML
 * used by MJ frontmatter is simple enough to parse with line splitting.
 */

import { z } from 'zod'
import { isRecord } from '../utils/type-guards.js'
import { parseCanonicalPositiveInt } from '../utils/safe-positive-int.js'
import {
    RELATIONSHIP_TARGET_KEYS,
    RELATIONSHIP_TYPE_KEYS,
    pickRecordField,
} from '../handlers/tools/schemas/constants-and-primitives.js'

function preprocessFrontmatterRelationship(item: unknown): unknown {
    if (!isRecord(item)) return item
    const rawTarget = pickRecordField(item, RELATIONSHIP_TARGET_KEYS)
    const parsedTarget = typeof rawTarget === 'string' ? parseCanonicalPositiveInt(rawTarget) : undefined
    const target_id = parsedTarget ?? rawTarget
    const rawType = pickRecordField(item, RELATIONSHIP_TYPE_KEYS)
    return { type: rawType, target_id }
}

// ============================================================================
// Types
// ============================================================================

export type FrontmatterAnchorStatus =
    | 'pending'
    | 'valid'
    | 'stale'
    | 'invalidated'
    | 'unresolvable'

export type FrontmatterAnchor =
    | string
    | {
          anchor_path: string
          anchor_type?: string | undefined
          status?: FrontmatterAnchorStatus | undefined
      }

/** Parsed frontmatter data structure */
export interface FrontmatterData {
    mj_id?: number | undefined
    entry_type?: string | undefined
    author?: string | undefined
    tags?: string[] | undefined
    timestamp?: string | undefined
    significance?: string | undefined
    workspace_id?: string | undefined
    project_number?: number | undefined
    relationships?: { type: string; target_id: number }[] | undefined
    anchors?: FrontmatterAnchor[] | undefined
    source?: string | undefined
}

/** Result of parsing a frontmattered markdown file */
export interface ParseResult {
    metadata: FrontmatterData
    body: string
}

// ============================================================================
// Validation Schema
// ============================================================================

const FrontmatterAnchorSchema = z.union([
    z.string().trim().min(1).max(500),
    z
        .object({
            anchor_path: z.string().trim().min(1).max(500),
            anchor_type: z.string().min(1).max(50).optional(),
            status: z.enum(['pending', 'valid', 'stale', 'invalidated', 'unresolvable']).optional(),
        })
        .strict(),
])

const FrontmatterSchema = z.object({
    mj_id: z.number().int().positive().optional(),
    entry_type: z.string().max(255).optional(),
    author: z.string().max(255).optional(),
    tags: z.array(z.string().max(100)).max(50).optional(),
    timestamp: z.string().max(255).optional(),
    significance: z.string().max(255).optional(),
    workspace_id: z.string().max(255).optional(),
    project_number: z.number().int().positive().optional(),
    relationships:
        z
            .array(
                z.preprocess(
                    preprocessFrontmatterRelationship,
                    z.object({
                        type: z.string().max(100),
                        target_id: z.number().int().positive(),
                    })
                )
            )
            .max(100)
            .optional(),
    anchors: z.array(FrontmatterAnchorSchema).max(100).optional(),
    source: z.string().max(255).optional(),
})

// ============================================================================
// Serializer
// ============================================================================

/**
 * Serialize frontmatter data into a JSON frontmatter block.
 * Output: `---\n{\n  "key": "value"\n}\n---\n`
 */
export function serializeFrontmatter(data: FrontmatterData | null | undefined): string {
    if (!data || Object.keys(data).length === 0) return ''

    // Create a plain object without circular reference risks
    const cleanData: Partial<FrontmatterData> = {}
    if (data.mj_id !== undefined) cleanData.mj_id = data.mj_id
    if (data.entry_type !== undefined) cleanData.entry_type = data.entry_type
    if (data.author !== undefined) cleanData.author = data.author
    if (data.tags && data.tags.length > 0) cleanData.tags = data.tags
    if (data.timestamp !== undefined) cleanData.timestamp = data.timestamp
    if (data.significance !== undefined) cleanData.significance = data.significance
    if (data.workspace_id !== undefined) cleanData.workspace_id = data.workspace_id
    if (data.project_number !== undefined) cleanData.project_number = data.project_number
    if (data.relationships && data.relationships.length > 0)
        cleanData.relationships = data.relationships
    if (data.anchors && data.anchors.length > 0) cleanData.anchors = data.anchors
    if (data.source !== undefined) cleanData.source = data.source

    if (Object.keys(cleanData).length === 0) return ''

    return `---\n${JSON.stringify(cleanData, null, 2)}\n---\n`
}

// ============================================================================
// Parser
// ============================================================================

/**
 * Parse a markdown file with YAML frontmatter.
 *
 * - First line must be `---`
 * - Frontmatter ends at the next `---` line
 * - Supports: scalar values, string arrays (`- item`), relationship objects
 * - Returns validated metadata + body content
 *
 * @throws Error if frontmatter is malformed or fails validation
 */
const MAX_FM_HEADER_SCAN_CHARS = 200_005

function findFrontmatterClosingFence(
    withoutBom: string,
    firstNl: number
): { closingLineStart: number; closingLineEnd: number } {
    // Scan lines in header only via indexOf to avoid splitting/rejoining multi-MB bodies.
    // Cap scan window at 200_005 raw chars (~2x the 100KB post-CRLF limit) so huge headers fail fast.
    const scanLimit = Math.min(withoutBom.length, firstNl + 1 + MAX_FM_HEADER_SCAN_CHARS)
    let pos = firstNl + 1
    let exceededScanLimit = false
    while (pos <= scanLimit) {
        const nextNl = withoutBom.indexOf('\n', pos)
        if (nextNl === -1 || nextNl > scanLimit) {
            if (nextNl === -1 && withoutBom.length <= scanLimit && withoutBom.slice(pos).trim() === '---') {
                return { closingLineStart: pos, closingLineEnd: withoutBom.length }
            }
            exceededScanLimit = nextNl !== -1 || withoutBom.length > scanLimit
            break
        }
        if (withoutBom.slice(pos, nextNl).trim() === '---') {
            return { closingLineStart: pos, closingLineEnd: nextNl + 1 }
        }
        pos = nextNl + 1
    }
    if (exceededScanLimit) {
        throw new Error('Invalid frontmatter: Frontmatter block exceeds maximum size of 100KB.')
    }
    throw new Error('Invalid frontmatter: Found opening --- fence but no closing --- fence')
}

export function parseFrontmatter(content: string): ParseResult {
    const withoutBom = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content
    const firstNl = withoutBom.indexOf('\n')
    const firstLineRaw = firstNl === -1 ? withoutBom : withoutBom.slice(0, firstNl)
    const firstLine = firstLineRaw.trim()

    // Must start with --- (slice line 1 before full-body CRLF normalization).
    if (firstLine !== '---') {
        const bodyNormalized = withoutBom.includes('\r')
            ? withoutBom.replace(/\r\n?/g, '\n')
            : withoutBom
        return { metadata: {}, body: bodyNormalized }
    }
    if (firstNl === -1) {
        throw new Error('Invalid frontmatter: Found opening --- fence but no closing --- fence')
    }

    const { closingLineStart, closingLineEnd } = findFrontmatterClosingFence(withoutBom, firstNl)

    const rawFmSlice = withoutBom.slice(firstNl + 1, closingLineStart)
    const rawFmText = rawFmSlice.includes('\r') ? rawFmSlice.replace(/\r\n?/g, '\n') : rawFmSlice
    if (rawFmText.length > 100_000) {
        throw new Error('Invalid frontmatter: Frontmatter block exceeds maximum size of 100KB.')
    }
    const fmText = rawFmText.trim()
    let raw: unknown

    if (fmText.startsWith('{') && fmText.endsWith('}')) {
        try {
            raw = JSON.parse(fmText) as unknown
        } catch (err: unknown) {
            if (err instanceof Error) {
                throw new Error(`Invalid JSON frontmatter: ${err.message}`, { cause: err })
            }
            throw err
        }
    } else {
        throw new Error(
            'Invalid frontmatter: Frontmatter must be strict JSON enclosed in { } braces.'
        )
    }

    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        throw new Error('Invalid frontmatter: Parsed frontmatter must be a JSON object.')
    }

    // Validate against schema
    const parseResult = FrontmatterSchema.safeParse(raw)
    if (!parseResult.success) {
        const issues = parseResult.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`)
        throw new Error(`Invalid frontmatter: ${issues.join('; ')}`)
    }

    // Body is everything after the closing ---
    const rawBodySlice = withoutBom.slice(closingLineEnd)
    const normalizedBody = rawBodySlice.includes('\r')
        ? rawBodySlice.replace(/\r\n?/g, '\n')
        : rawBodySlice
    const body = normalizedBody.startsWith('\n') ? normalizedBody.slice(1) : normalizedBody

    return { metadata: parseResult.data, body }
}
