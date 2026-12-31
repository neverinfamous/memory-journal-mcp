/**
 * Zod schema parameter introspection helpers for dynamic help resources.
 */

import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { HELP_CONTENT } from '../../constants/server-instructions.js'
import { isRecord } from '../../utils/type-guards.js'
import {
    LANGUAGE_PROFILE_MAP,
    resolveConcreteAuditLanguage,
} from '../prompts/language-profiles/index.js'

/** Human-readable descriptions for each tool group */
export const GROUP_DESCRIPTIONS: Record<string, string> = {
    core: 'Journal entries, tags, entry history, and anchor staleness marking',
    search: 'Full-text search, semantic search, date range queries, and vector index stats',
    analytics: 'Entry analytics, importance scoring, and productivity trends',
    relationships: 'Link and visualize relationships between journal entries',
    io: 'Markdown & external knowledge-base import/export (JSON frontmatter, Notion/Obsidian/Logseq)',
    admin: 'Runtime config, entry mutations, batch operations, auto-pruning, project registry, and audit logs',
    github: 'GitHub integration — issues, PRs, milestones, workflow runs, Kanban boards',
    git: 'Git history mining — commit search, release tracking, pattern analysis, entry anchor staleness checks, and audit-run ledger & dynamic trust scoring',
    backup: 'Create and restore database backups',
    team: 'Team collaboration — shared entries, cross-project insights, team analytics',
    codemode: 'Sandboxed JavaScript execution with access to the journal API',
}

const GITHUB_SLUG_SUBSCRIPTION_TEMPLATES = new Set([
    'memory://github/status/{+repo}',
    'memory://github/milestones/{+repo}',
    'memory://milestones/{+repo}/{number}',
    'memory://kanban/{+repo}/{project_number}',
    'memory://actions/recent/{+repo}',
])
const GITHUB_SUBSCRIPTION_REPO_SLUG_RE = /^@?[a-zA-Z0-9_.-]+(\/[a-zA-Z0-9_.-]+)?$/

/** Validate template-specific `memory://help/*` and GitHub `{+repo}` parameters for `resources/subscribe`. */
export function validateSubscriptionTemplateParam(
    uriTemplate: string,
    paramName: string,
    decoded: string
): void {
    const trimmed = decoded.trim()
    if (uriTemplate === 'memory://help/audit/{lang}') {
        const canonical = resolveConcreteAuditLanguage(trimmed)
        if (canonical === undefined || !LANGUAGE_PROFILE_MAP.has(canonical)) {
            throw new ProtocolError(
                ProtocolErrorCode.InvalidParams,
                'Invalid audit language in resource subscription URI'
            )
        }
        return
    }
    if (uriTemplate === 'memory://help/{group}') {
        const groupName = trimmed === 'export' ? 'io' : trimmed
        if (
            groupName === '' ||
            (groupName !== 'audit' &&
                !HELP_CONTENT.has(groupName) &&
                !Object.hasOwn(GROUP_DESCRIPTIONS, groupName))
        ) {
            throw new ProtocolError(
                ProtocolErrorCode.InvalidParams,
                'Invalid help group in resource subscription URI'
            )
        }
        return
    }
    if (paramName === 'repo' && GITHUB_SLUG_SUBSCRIPTION_TEMPLATES.has(uriTemplate)) {
        const cleanSlug = trimmed.startsWith('@') ? trimmed.slice(1) : trimmed
        if (
            !GITHUB_SUBSCRIPTION_REPO_SLUG_RE.test(trimmed) ||
            cleanSlug.split('/').some((seg) => seg === '.' || seg === '..')
        ) {
            throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid repository name format')
        }
    }
}

export interface ParameterInfo {
    name: string
    type: string
    required: boolean
    description?: string
}

/** Friendly display names for Zod primitive type names */
const ZOD_TYPE_DISPLAY: Record<string, string> = {
    ZodString: 'string',
    ZodStringFormat: 'string',
    ZodNumber: 'number',
    ZodBoolean: 'boolean',
    ZodArray: 'array',
    ZodObject: 'object',
    ZodEnum: 'enum',
    ZodNativeEnum: 'enum',
    ZodLiteral: 'literal',
    ZodUnion: 'union',
    ZodDiscriminatedUnion: 'union',
    ZodIntersection: 'intersection',
    ZodRecord: 'record',
    ZodTuple: 'tuple',
    ZodAny: 'any',
    ZodUnknown: 'unknown',
    ZodNull: 'null',
    ZodUndefined: 'undefined',
    ZodVoid: 'void',
}

/** Wrapper type names that make a field optional or supply a default */
const ZOD_OPTIONAL_WRAPPERS = new Set([
    'ZodOptional',
    'ZodDefault',
    'ZodPrefault',
    'optional',
    'default',
    'prefault',
])

/** Wrapper type names that transform/validate without altering the underlying type */
const ZOD_TRANSPARENT_WRAPPERS = new Set([
    'ZodNullable',
    'nullable',
    'pipe',
    'ZodPipeline',
    'effects',
    'ZodEffects',
    'readonly',
    'ZodReadonly',
    'catch',
    'ZodCatch',
])

function isThunk(fn: unknown): fn is () => unknown {
    return typeof fn === 'function'
}

function getZodDef(node: Record<string, unknown>): Record<string, unknown> | undefined {
    const direct = node['_def'] ?? node['def']
    if (isRecord(direct)) {
        return direct
    }
    const zodProp = node['_zod']
    if (isRecord(zodProp)) {
        const zDef = zodProp['def']
        if (isRecord(zDef)) {
            return zDef
        }
    }
    return undefined
}

function readDefTypeName(def: Record<string, unknown>): string | undefined {
    const raw = def['typeName'] ?? def['type']
    return typeof raw === 'string' && raw.length > 0 ? raw : undefined
}

function isTransformNode(rec: Record<string, unknown>): boolean {
    const ownType = readDefTypeName(rec)
    if (ownType === 'transform' || ownType === 'ZodTransform') return true
    const rawDef = getZodDef(rec)
    if (rawDef !== undefined) {
        const innerType = readDefTypeName(rawDef)
        return innerType === 'transform' || innerType === 'ZodTransform'
    }
    return false
}

function unwrapDefChild(
    def: Record<string, unknown>,
    keys: readonly string[]
): { schema?: Record<string, unknown>; def?: Record<string, unknown> } | null {
    for (const key of keys) {
        const candidate = def[key]
        if (!isRecord(candidate)) {
            continue
        }
        if (isTransformNode(candidate)) {
            continue
        }
        const childDef = getZodDef(candidate)
        if (key === 'in' && 'out' in def && def['out'] !== undefined) {
            const inType = readDefTypeName(childDef ?? candidate)
            if (inType === 'unknown' || inType === 'ZodUnknown' || inType === 'any' || inType === 'ZodAny') {
                continue
            }
        }
        if (childDef !== undefined) {
            return { schema: candidate, def: childDef }
        }
        if (readDefTypeName(candidate) !== undefined || 'shape' in candidate) {
            return { def: candidate }
        }
    }
    return null
}

function resolveUnionDisplayName(
    currentDef: Record<string, unknown>,
    visitedLazy: WeakSet<object>
): string | undefined {
    if (!Array.isArray(currentDef['options'])) return undefined
    const memberTypes = Array.from(
        new Set(
            currentDef['options']
                .filter(
                    (opt): opt is Record<string, unknown> => typeof opt === 'object' && opt !== null
                )
                .map((opt) => {
                    const optDef = getZodDef(opt) ?? opt
                    return peelZodType(optDef, opt, visitedLazy).typeName
                })
                .filter((t) => t.length > 0 && t !== 'unknown')
        )
    )
    return memberTypes.length > 0 ? memberTypes.join(' | ') : undefined
}

function unwrapLazyDef(
    currentDef: Record<string, unknown>
): { schema: Record<string, unknown>; def: Record<string, unknown> } | null {
    const getter = currentDef['getter']
    const lazyNext: unknown = isThunk(getter) ? getter() : undefined
    if (!isRecord(lazyNext)) {
        return null
    }
    const nextDef = getZodDef(lazyNext)
    return nextDef !== undefined ? { schema: lazyNext, def: nextDef } : null
}

type PeelZodStepResult =
    | { kind: 'continue'; schema: Record<string, unknown> | undefined; def: Record<string, unknown>; optionalDecided: boolean | undefined }
    | { kind: 'done'; displayName: string }
    | { kind: 'break' }

function peelSingleZodStep(
    currentDef: Record<string, unknown>,
    currentSchema: Record<string, unknown> | undefined,
    tn: string,
    optionalDecided: boolean | undefined,
    visitedLazy: WeakSet<object>,
    addedLazyKeys: object[]
): PeelZodStepResult {
    if (tn === 'nonoptional' || tn === 'ZodNonOptional' || ZOD_OPTIONAL_WRAPPERS.has(tn)) {
        const next = unwrapDefChild(currentDef, ['innerType'])
        if (!next?.def) return { kind: 'break' }
        const nextOpt = tn === 'nonoptional' || tn === 'ZodNonOptional' ? false : true
        return { kind: 'continue', schema: next.schema, def: next.def, optionalDecided: optionalDecided ?? nextOpt }
    }
    if (tn === 'lazy' || tn === 'ZodLazy') {
        const lazyKey: object = currentSchema ?? currentDef
        if (visitedLazy.has(lazyKey)) return { kind: 'break' }
        const next = unwrapLazyDef(currentDef)
        if (next === null) return { kind: 'break' }
        visitedLazy.add(lazyKey)
        addedLazyKeys.push(lazyKey)
        return { kind: 'continue', schema: next.schema, def: next.def, optionalDecided }
    }
    if (ZOD_TRANSPARENT_WRAPPERS.has(tn)) {
        const next = unwrapDefChild(currentDef, ['in', 'out', 'schema', 'innerType'])
        if (!next?.def) return { kind: 'break' }
        return { kind: 'continue', schema: next.schema, def: next.def, optionalDecided }
    }
    const normalized = tn.replace('Zod', '').toLowerCase()
    const mapped = Object.hasOwn(ZOD_TYPE_DISPLAY, tn) ? ZOD_TYPE_DISPLAY[tn] : undefined
    let displayName = mapped ?? normalized
    if (displayName === 'union') {
        displayName = resolveUnionDisplayName(currentDef, visitedLazy) ?? displayName
    }
    return { kind: 'done', displayName }
}

/**
 * Recursively peel ZodOptional / ZodDefault / ZodNonOptional / ZodLazy / ZodNullable / ZodPipe
 * wrappers from a Zod `_def` (or schema+def pair) to discover the innermost concrete type,
 * whether the field is optional to callers, and the first outer->inner description.
 * [INVARIANT] Handles Zod v3/v4 `_def`/`_zod.def` shapes with outer-wins `optionalDecided`, `WeakSet` cycle cleanup, and a 32-step wrapper peel cap (schema unwrapping/extraction below enforce separate 16-step caps).
 */
export function peelZodType(
    def: Record<string, unknown>,
    outerSchema?: Record<string, unknown>,
    visitedLazy = new WeakSet()
): {
    typeName: string
    isOptional: boolean
    description: string | undefined
} {
    let optionalDecided: boolean | undefined
    let description: string | undefined
    let currentDef = def
    let currentSchema = outerSchema
    const addedLazyKeys: object[] = []

    try {
        for (let depth = 0; depth < 32; depth++) {
            if (description === undefined && typeof currentSchema?.['description'] === 'string') {
                description = currentSchema['description']
            }
            if (description === undefined && typeof currentDef['description'] === 'string') {
                description = currentDef['description']
            }

            const tn = readDefTypeName(currentDef)
            if (tn === undefined) break

            const step = peelSingleZodStep(
                currentDef,
                currentSchema,
                tn,
                optionalDecided,
                visitedLazy,
                addedLazyKeys
            )
            if (step.kind === 'break') break
            if (step.kind === 'done') {
                return {
                    typeName: step.displayName,
                    isOptional: optionalDecided ?? false,
                    description,
                }
            }
            optionalDecided = step.optionalDecided
            currentSchema = step.schema
            currentDef = step.def
        }
    } finally {
        for (const lazyKey of addedLazyKeys) {
            visitedLazy.delete(lazyKey)
        }
    }

    return { typeName: 'unknown', isOptional: optionalDecided ?? false, description }
}

function unwrapSchemaTarget(
    inputObj: Record<string, unknown>
):
    | { kind: 'intersection'; def: Record<string, unknown> }
    | { kind: 'object'; schema: Record<string, unknown> } {
    let schema = inputObj
    for (let loopDepth = 0; loopDepth < 16 && !('shape' in schema); loopDepth++) {
        const innerType = schema['innerType']
        if (isThunk(innerType)) {
            const next: unknown = innerType()
            if (!isRecord(next)) break
            schema = next
            continue
        }
        const defObj = getZodDef(schema)
        if (defObj !== undefined) {
            const defType = readDefTypeName(defObj)
            if (defType === 'ZodIntersection' || defType === 'intersection') {
                return { kind: 'intersection', def: defObj }
            }
            if (defType === 'ZodLazy' || defType === 'lazy') {
                const lazyTarget = unwrapLazyDef(defObj)
                if (lazyTarget !== null) {
                    schema = lazyTarget.schema
                    continue
                }
            }
            const next = unwrapDefChild(defObj, ['schema', 'in', 'out', 'innerType'])
            if (next?.schema !== undefined) {
                schema = next.schema
                continue
            }
        }
        const outProp = schema['out']
        if (isRecord(outProp) && 'shape' in outProp) {
            schema = outProp
            continue
        }
        const inProp = schema['in']
        if (isRecord(inProp)) {
            schema = inProp
            continue
        }
        break
    }
    return { kind: 'object', schema }
}

function extractIntersectionParameters(
    defObj: Record<string, unknown>,
    depth: number
): ParameterInfo[] {
    const merged: ParameterInfo[] = []
    const seen = new Set<string>()
    for (const side of [defObj['left'], defObj['right']]) {
        for (const param of extractParametersImpl(side, depth + 1)) {
            if (!seen.has(param.name)) {
                seen.add(param.name)
                merged.push(param)
            }
        }
    }
    return merged
}

function extractShapeParameters(shape: Record<string, unknown>): ParameterInfo[] {
    const params: ParameterInfo[] = []
    for (const [name, fieldSchema] of Object.entries(shape)) {
        if (!isRecord(fieldSchema)) {
            continue
        }
        const rawDef = getZodDef(fieldSchema)
        if (!rawDef) continue
        const { typeName, isOptional, description } = peelZodType(rawDef, fieldSchema)
        params.push({
            name,
            type: typeName,
            required: !isOptional,
            ...(description !== undefined ? { description } : {}),
        })
    }
    return params
}

function extractParametersImpl(inputSchema: unknown, depth: number): ParameterInfo[] {
    if (depth >= 16 || !isRecord(inputSchema)) {
        return []
    }
    const target = unwrapSchemaTarget(inputSchema)
    if (target.kind === 'intersection') {
        return extractIntersectionParameters(target.def, depth)
    }
    const rawShape: unknown = target.schema['shape']
    if (!isRecord(rawShape)) {
        return []
    }
    return extractShapeParameters(rawShape)
}

const EMPTY_PARAMETERS: readonly ParameterInfo[] = Object.freeze([])
const EXTRACTED_PARAMETERS_CACHE = new WeakMap<object, readonly ParameterInfo[]>()

/**
 * Extract deeply frozen parameter info from a Zod schema's shape (including ZodIntersection and ZodLazy).
 */
export function extractParameters(inputSchema: unknown): readonly ParameterInfo[] {
    if (typeof inputSchema === 'object' && inputSchema !== null) {
        const cached = EXTRACTED_PARAMETERS_CACHE.get(inputSchema)
        if (cached !== undefined) return cached
        const computed = extractParametersImpl(inputSchema, 0)
        for (const param of computed) {
            Object.freeze(param)
        }
        Object.freeze(computed)
        EXTRACTED_PARAMETERS_CACHE.set(inputSchema, computed)
        return computed
    }
    return EMPTY_PARAMETERS
}
