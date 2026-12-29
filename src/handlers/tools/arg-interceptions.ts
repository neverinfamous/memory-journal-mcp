/**
 * Tool Argument Interception, Normalization & Instrumentation Helpers
 */

import { z } from 'zod'
import type {
    ToolDefinition,
    ToolHandlerConfig,
    ProjectRegistryEntry,
} from '../../types/index.js'
import { ValidationError } from '../../types/errors.js'
import { formatHandlerError } from '../../utils/error-helpers.js'
import { classifyUseTestDbKey, isUseTestDbKey } from '../../utils/use-test-db-key.js'
export { getToolIcon, throwToolNotFoundError } from './arg-interceptions-icons.js'
import { invalidateSerializedPayload, wrapWithMetrics } from '../../observability/index.js'
import { requestContextStorage, getRequestContext } from '../../utils/request-context.js'
import { applyArgInterceptions as applyCodeModeArgInterceptions } from '../../codemode/param-normalizer.js'
import {
    setFallbackProjectRegistryLoader,
    setScopedProjectRegistryReader,
} from '../../codemode/normalizers/generic-field-aliases.js'
import {
    isEffectiveNetworkTransport,
    loadProjectRegistryFromConfig,
    resolveEffectiveProjectRegistry,
} from '../../utils/workspace-resolver.js'
import { isRegistryDeeplyFrozen } from '../../utils/workspace-registry-match.js'
import { createNullProtoRecord, isRecord, isUnknownArray } from '../../utils/type-guards.js'
import { SDK_PREPROCESSED_ARGS } from '../../server/mcp-server/tool-registration/healed-args-marker.js'

// [SIDE-EFFECT] Module-init registration wires fallback config loader and ALS reader into generic-field-aliases to break circular imports.
setFallbackProjectRegistryLoader(loadProjectRegistryFromConfig)
setScopedProjectRegistryReader(() => {
    const reqCtx = getRequestContext()
    return reqCtx?.hasProjectRegistry === true
        ? { bound: true, registry: reqCtx.projectRegistry }
        : undefined
})

function stripMarkerArray(items: unknown[]): unknown[] {
    let next: unknown[] | undefined
    for (let i = 0; i < items.length; i++) {
        const item = items[i]
        const cleaned = stripInternalNormalizerMarkers(item)
        if (cleaned !== item) {
            next ??= items.slice(0, i)
            next.push(cleaned)
        } else if (next !== undefined) {
            next.push(item)
        }
    }
    return next ?? items
}

function stripInternalNormalizerMarkers(val: unknown): unknown {
    if (Array.isArray(val)) return stripMarkerArray(val)
    if (!isRecord(val)) return val
    const record = val
    const hasMarker = '_alias_derived_workspace' in record
    const rawEntries = isUnknownArray(record['entries']) ? record['entries'] : undefined
    const cleanedEntries = rawEntries !== undefined ? stripMarkerArray(rawEntries) : undefined
    const rawUpdates = isUnknownArray(record['updates']) ? record['updates'] : undefined
    const cleanedUpdates = rawUpdates !== undefined ? stripMarkerArray(rawUpdates) : undefined
    if (
        !hasMarker &&
        cleanedEntries === rawEntries &&
        cleanedUpdates === rawUpdates
    ) {
        return val
    }
    const obj: Record<string, unknown> = createNullProtoRecord()
    for (const k of Object.keys(record)) {
        if (k !== '_alias_derived_workspace') obj[k] = record[k]
    }
    if (cleanedEntries !== rawEntries && cleanedEntries !== undefined) {
        obj['entries'] = cleanedEntries
    }
    if (cleanedUpdates !== rawUpdates && cleanedUpdates !== undefined) {
        obj['updates'] = cleanedUpdates
    }
    return obj
}

/** Apply argument interceptions and hallucination healing for MCP tool calls. */
export function applyArgInterceptions(
    methodName: string,
    args: unknown[]
): { args: unknown[] } | { error: Record<string, unknown> } {
    const res = applyCodeModeArgInterceptions(methodName, args)
    if ('error' in res) return res
    const cleaned = stripMarkerArray(res.args)
    return cleaned === res.args ? res : { args: cleaned }
}

const projectNumberToNameCache = new WeakMap<
    Record<string, ProjectRegistryEntry>,
    Map<number, string>
>()

function getReverseProjectMap(
    registry: Record<string, ProjectRegistryEntry>
): Map<number, string> {
    const canCache = isRegistryDeeplyFrozen(registry)
    let reverseMap = canCache ? projectNumberToNameCache.get(registry) : undefined
    if (reverseMap === undefined) {
        reverseMap = new Map<number, string>()
        for (const [name, entry] of Object.entries(registry)) {
            if (entry.project_number !== undefined) {
                reverseMap.set(entry.project_number, name)
            }
        }
        if (canCache) {
            projectNumberToNameCache.set(registry, reverseMap)
        }
    }
    return reverseMap
}

const projectNamesInjected = new WeakSet()
const SKIP_PROJECT_INJECT_KEYS = new Set([
    'tags',
    '_meta',
    'highlights',
    'facets',
    'importanceBreakdown',
])

export function isProjectNamesInjected(obj: unknown): boolean {
    return obj !== undefined && obj !== null && typeof obj === 'object' && projectNamesInjected.has(obj)
}

interface InjectProjectNamesState {
    mutated: boolean
    seen: WeakSet<object> | undefined
}

function injectProjectNamesRecursive(
    obj: unknown,
    reverseMap: ReadonlyMap<number, string>,
    depth: number,
    state: InjectProjectNamesState
): void {
    if (depth > 10 || obj === undefined || obj === null || typeof obj !== 'object') {
        return
    }
    if (state.seen !== undefined) {
        if (state.seen.has(obj)) return
        state.seen.add(obj)
    }

    if (isUnknownArray(obj)) {
        for (const item of obj) {
            if (typeof item === 'object' && item !== null) {
                state.seen ??= new WeakSet([obj])
                injectProjectNamesRecursive(item, reverseMap, depth + 1, state)
            }
        }
        return
    }

    if (!isRecord(obj)) return
    const record = obj
    const pNum =
        typeof record['projectNumber'] === 'number'
            ? record['projectNumber']
            : typeof record['project_number'] === 'number'
              ? record['project_number']
              : undefined

    if (
        pNum !== undefined &&
        typeof record['projectName'] === 'undefined' &&
        Object.isExtensible(record)
    ) {
        const projectName = reverseMap.get(pNum)
        if (projectName !== undefined) {
            record['projectName'] = projectName
            state.mutated = true
        }
    }
    for (const key in record) {
        if (!Object.hasOwn(record, key) || SKIP_PROJECT_INJECT_KEYS.has(key)) continue
        const child = record[key]
        if (typeof child === 'object' && child !== null) {
            state.seen ??= new WeakSet([obj])
            injectProjectNamesRecursive(child, reverseMap, depth + 1, state)
        }
    }
}

/**
 * Inject resolved project names from the project registry into tool responses.
 */
export function injectProjectNames(
    obj: unknown,
    registry?: Record<string, ProjectRegistryEntry>,
    depth = 0,
    seen?: WeakSet<object>
): void {
    if (obj === undefined || obj === null || typeof obj !== 'object') {
        return
    }
    if (depth === 0 && projectNamesInjected.has(obj)) {
        return
    }
    if (registry !== undefined) {
        const reverseMap = getReverseProjectMap(registry)
        if (reverseMap.size > 0) {
            const state: InjectProjectNamesState = { mutated: false, seen }
            injectProjectNamesRecursive(obj, reverseMap, depth, state)
            if (state.mutated) {
                invalidateSerializedPayload(obj)
            }
        }
    }
    if (depth === 0) {
        projectNamesInjected.add(obj)
    }
}

function extractSafeUseTestDb(
    toolName: string,
    params: Record<string, unknown>
):
    | { cleanArgs: Record<string, unknown>; useTest: boolean }
    | { errorResponse: ReturnType<typeof formatHandlerError> } {
    let seenBool: boolean | undefined
    let hasMatchedKey = false
    for (const key in params) {
        if (!Object.hasOwn(params, key)) continue
        const kind = classifyUseTestDbKey(key)
        if (kind === 'none') continue
        const val = params[key]
        if (kind === 'overpadded') {
            if (val === undefined) continue
            return {
                errorResponse: formatHandlerError(
                    new ValidationError(
                        `Invalid over-padded control flag key '${key.slice(0, 32)}…'.`
                    )
                ),
            }
        }
        hasMatchedKey = true
        if (val === undefined) continue
        if (typeof val !== 'boolean') {
            return {
                errorResponse: formatHandlerError(
                    new ValidationError(`Invalid value for '${key}': must be a boolean.`)
                ),
            }
        }
        if (seenBool !== undefined && seenBool !== val) {
            return {
                errorResponse: formatHandlerError(
                    new ValidationError(
                        "Conflicting values provided for 'use_test_db' and 'useTestDb'."
                    )
                ),
            }
        }
        seenBool = val
    }
    // [INVARIANT] mj_execute_code retains use_test_db; other tools strip control keys and preserve SDK_PREPROCESSED_ARGS WeakSet membership.
    if (toolName === 'mj_execute_code') {
        return { cleanArgs: params, useTest: seenBool === true }
    }
    if (!hasMatchedKey) {
        return { cleanArgs: params, useTest: false }
    }
    const rest: Record<string, unknown> = createNullProtoRecord()
    for (const key in params) {
        if (Object.hasOwn(params, key) && !isUseTestDbKey(key)) rest[key] = params[key]
    }
    if (SDK_PREPROCESSED_ARGS.has(params)) {
        SDK_PREPROCESSED_ARGS.add(rest)
    }
    return { cleanArgs: rest, useTest: seenBool === true }
}

function invokeNonRecordIntercepted(
    toolName: string,
    rawParams: unknown,
    innerHandler: (args: unknown) => Promise<unknown>,
    config?: ToolHandlerConfig
): Promise<unknown> {
    const metricsInstance = config?.runtime?.metrics
    const metricsCall =
        metricsInstance !== undefined
            ? (): Promise<unknown> =>
                  wrapWithMetrics(toolName, () => innerHandler(rawParams), metricsInstance)({})
            : (): Promise<unknown> => innerHandler(rawParams)
    const interceptor = config?.runtime?.auditInterceptor ?? null
    return interceptor !== null && interceptor !== undefined
        ? interceptor.around(toolName, {}, metricsCall)
        : metricsCall()
}

function runWithOptionalContext(
    useTest: boolean,
    projectRegistry: ToolHandlerConfig['projectRegistry'],
    forceBindNetwork: boolean,
    fn: () => Promise<unknown>
): Promise<unknown> {
    const hasScopedRegistry = projectRegistry !== undefined || forceBindNetwork
    if (!useTest && !hasScopedRegistry) return fn()
    const existing = getRequestContext()
    const needsTestDb = useTest && existing?.useTestDb !== true
    const needsNet = forceBindNetwork && existing?.networkTransport !== true
    const needsRegistry =
        hasScopedRegistry &&
        (existing?.hasProjectRegistry !== true || existing.projectRegistry !== projectRegistry)
    if (!needsTestDb && !needsRegistry && !needsNet) return fn()
    return requestContextStorage.run(
        {
            ...existing,
            ...(needsTestDb ? { useTestDb: true } : {}),
            ...(forceBindNetwork ? { networkTransport: true } : {}),
            ...(needsRegistry ? { hasProjectRegistry: true, projectRegistry } : {}),
        },
        fn
    )
}

/** Wrap a tool handler with metrics, audit interceptor, and `use_test_db` context isolation. */
export function wrapToolHandlerWithInterceptors(
    toolName: string,
    handler: (params: unknown) => unknown,
    config?: ToolHandlerConfig
): (params: unknown) => Promise<unknown> {
    const resolveReg = (): ToolHandlerConfig['projectRegistry'] =>
        resolveEffectiveProjectRegistry(
            config?.projectRegistry,
            config?.runtime,
            config?.allowedIoRoots
        )
    const innerHandler = (args: unknown): Promise<unknown> =>
        Promise.resolve(handler(args)).then((res) => {
            injectProjectNames(res, getRequestContext()?.projectRegistry ?? resolveReg())
            return res
        })
    const metricsInstance = config?.runtime?.metrics
    const metricsWrapped =
        metricsInstance !== undefined
            ? wrapWithMetrics(
                  toolName,
                  (args: Record<string, unknown>) => innerHandler(args),
                  metricsInstance
              )
            : innerHandler
    const interceptor = config?.runtime?.auditInterceptor ?? null
    const runIntercepted = (args: Record<string, unknown>): Promise<unknown> =>
        interceptor !== null && interceptor !== undefined
            ? interceptor.around(toolName, args, () => metricsWrapped(args))
            : metricsWrapped(args)

    return async (params: unknown): Promise<unknown> => {
        const isNet = isEffectiveNetworkTransport(config?.runtime)
        const effReg = resolveReg()
        if (!isRecord(params)) {
            return await runWithOptionalContext(false, effReg, isNet, () =>
                invokeNonRecordIntercepted(toolName, params, innerHandler, config)
            )
        }
        const extracted = extractSafeUseTestDb(toolName, params)
        if ('errorResponse' in extracted) return extracted.errorResponse
        return await runWithOptionalContext(extracted.useTest, effReg, isNet, () =>
            runIntercepted(extracted.cleanArgs)
        )
    }
}

const USE_TEST_DB_EXTEND_SHAPE = { use_test_db: z.boolean().optional() }
const EXTENDED_TEST_DB_SCHEMA_CACHE = new WeakMap<object, z.ZodType>()

// [INVARIANT] ZodPipe schemas with a ZodObject input wrap origOut in preserveTestDbOut so use_test_db survives transforms.
function extendSchemaWithUseTestDb(rawSchema: z.ZodType): z.ZodType
function extendSchemaWithUseTestDb(rawSchema: unknown): unknown
function extendSchemaWithUseTestDb(rawSchema: unknown): unknown {
    if (typeof rawSchema !== 'object' || rawSchema === null) return rawSchema
    const cached = EXTENDED_TEST_DB_SCHEMA_CACHE.get(rawSchema)
    if (cached !== undefined) return cached
    let extended = rawSchema
    if (rawSchema instanceof z.ZodObject) {
        extended = rawSchema.extend(USE_TEST_DB_EXTEND_SHAPE)
    } else if (
        rawSchema instanceof z.ZodPipe &&
        rawSchema.out instanceof z.ZodObject &&
        rawSchema.in instanceof z.ZodType
    ) {
        extended = z.pipe(rawSchema.in, rawSchema.out.extend(USE_TEST_DB_EXTEND_SHAPE))
    } else if (rawSchema instanceof z.ZodPipe && rawSchema.in instanceof z.ZodObject) {
        const extendedIn: z.ZodType = rawSchema.in.extend(USE_TEST_DB_EXTEND_SHAPE)
        const origOut = rawSchema.out
        const preserveTestDbOut = z.unknown().transform((val: unknown, ctx) => {
            const hasTestDb = isRecord(val) && Object.hasOwn(val, 'use_test_db')
            const testDbVal: unknown = hasTestDb ? val['use_test_db'] : undefined
            const parsed = z.safeParse(origOut, val)
            if (!parsed.success) {
                for (const issue of parsed.error.issues) {
                    ctx.addIssue({
                        code: 'custom',
                        path: issue.path,
                        message: issue.message,
                    })
                }
                return z.NEVER
            }
            if (
                hasTestDb &&
                testDbVal !== undefined &&
                isRecord(parsed.data) &&
                !Object.hasOwn(parsed.data, 'use_test_db')
            ) {
                return { ...parsed.data, use_test_db: testDbVal }
            }
            return parsed.data
        })
        extended = z.pipe(extendedIn, preserveTestDbOut)
    }
    if (extended !== rawSchema && extended instanceof z.ZodType) {
        EXTENDED_TEST_DB_SCHEMA_CACHE.set(rawSchema, extended)
    }
    return extended
}

/** Instrument raw tool definitions with `use_test_db` schema extension and metrics/audit wrappers. */
export function instrumentToolDefinitions(
    rawDefs: ToolDefinition[],
    config?: ToolHandlerConfig
): ToolDefinition[] {
    return rawDefs.map((t) => ({
        ...t,
        inputSchema: extendSchemaWithUseTestDb(t.inputSchema),
        handler: wrapToolHandlerWithInterceptors(t.name, t.handler, config),
    }))
}
