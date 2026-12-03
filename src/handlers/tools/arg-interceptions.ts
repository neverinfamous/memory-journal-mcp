/**
 * Tool Argument Interception, Normalization & Instrumentation Helpers
 *
 * Extracted from src/handlers/tools/index.ts to keep module sizes modular (< 420 lines).
 */

import { z } from 'zod'
import type {
    ToolDefinition,
    ToolHandlerConfig,
    ProjectRegistryEntry,
} from '../../types/index.js'
import { ResourceNotFoundError, ValidationError } from '../../types/errors.js'
import { formatHandlerError } from '../../utils/error-helpers.js'
import { invalidateSerializedPayload, wrapWithMetrics } from '../../observability/index.js'
import { requestContextStorage, getRequestContext } from '../../utils/request-context.js'
import { applyArgInterceptions as applyCodeModeArgInterceptions } from '../../codemode/param-normalizer.js'
import {
    setFallbackProjectRegistryLoader,
    setScopedProjectRegistryReader,
} from '../../codemode/normalizers/generic-field-aliases.js'
import { loadProjectRegistryFromConfig } from '../../utils/workspace-resolver.js'
import { isRecord } from '../../utils/type-guards.js'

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
    const rawEntries = Array.isArray(record['entries']) ? (record['entries'] as unknown[]) : undefined
    const cleanedEntries = rawEntries !== undefined ? stripMarkerArray(rawEntries) : undefined
    const rawUpdates = Array.isArray(record['updates']) ? (record['updates'] as unknown[]) : undefined
    const cleanedUpdates = rawUpdates !== undefined ? stripMarkerArray(rawUpdates) : undefined
    if (
        !hasMarker &&
        cleanedEntries === rawEntries &&
        cleanedUpdates === rawUpdates
    ) {
        return val
    }
    const obj: Record<string, unknown> = {}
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
    let reverseMap = projectNumberToNameCache.get(registry)
    if (reverseMap === undefined) {
        reverseMap = new Map<number, string>()
        for (const [name, entry] of Object.entries(registry)) {
            if (entry.project_number !== undefined) {
                reverseMap.set(entry.project_number, name)
            }
        }
        projectNumberToNameCache.set(registry, reverseMap)
    }
    return reverseMap
}

const projectNamesInjected = new WeakSet()

function injectProjectNamesRecursive(
    obj: unknown,
    reverseMap: ReadonlyMap<number, string>,
    depth: number,
    seen: WeakSet<object>
): boolean {
    if (depth > 10 || obj === undefined || obj === null || typeof obj !== 'object') {
        return false
    }
    if (seen.has(obj)) return false
    seen.add(obj)

    let mutated = false
    if (Array.isArray(obj)) {
        for (const item of obj as unknown[]) {
            if (typeof item === 'object' && item !== null) {
                if (injectProjectNamesRecursive(item, reverseMap, depth + 1, seen)) {
                    mutated = true
                }
            }
        }
        return mutated
    }

    if (!isRecord(obj)) return false
    const record = obj
    const pNum =
        typeof record['projectNumber'] === 'number'
            ? record['projectNumber']
            : typeof record['project_number'] === 'number'
              ? record['project_number']
              : undefined

    if (pNum !== undefined && typeof record['projectName'] === 'undefined') {
        const projectName = reverseMap.get(pNum)
        if (projectName !== undefined) {
            record['projectName'] = projectName
            mutated = true
        }
    }
    for (const key of Object.keys(record)) {
        const child = record[key]
        if (typeof child === 'object' && child !== null) {
            if (injectProjectNamesRecursive(child, reverseMap, depth + 1, seen)) {
                mutated = true
            }
        }
    }
    return mutated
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
    if (registry === undefined || obj === undefined || obj === null || typeof obj !== 'object') {
        return
    }
    if (depth === 0 && projectNamesInjected.has(obj)) {
        return
    }
    const reverseMap = getReverseProjectMap(registry)
    if (reverseMap.size > 0) {
        const mutated = injectProjectNamesRecursive(obj, reverseMap, depth, seen ?? new WeakSet())
        if (mutated) {
            invalidateSerializedPayload(obj)
        }
    }
    if (depth === 0) {
        projectNamesInjected.add(obj)
    }
}

interface ToolGroupIconMetadata {
    iconUrl: string
    title: string
    description: string
}

const TOOL_GROUP_ICON_METADATA: Record<string, ToolGroupIconMetadata> = {
    core: {
        iconUrl: 'https://cdn.jsdelivr.net/npm/@mdi/svg@7.4.47/svg/notebook.svg',
        title: 'Journal Core',
        description: 'Core journal operations',
    },
    search: {
        iconUrl: 'https://cdn.jsdelivr.net/npm/@mdi/svg@7.4.47/svg/magnify.svg',
        title: 'Search',
        description: 'Entry search operations',
    },
    analytics: {
        iconUrl: 'https://cdn.jsdelivr.net/npm/@mdi/svg@7.4.47/svg/chart-bar.svg',
        title: 'Analytics',
        description: 'Journal analytics',
    },
    relationships: {
        iconUrl: 'https://cdn.jsdelivr.net/npm/@mdi/svg@7.4.47/svg/graph-outline.svg',
        title: 'Relationships',
        description: 'Entry relationship management',
    },
    io: {
        iconUrl: 'https://cdn.jsdelivr.net/npm/@mdi/svg@7.4.47/svg/swap-horizontal.svg',
        title: 'IO',
        description: 'Import/export operations',
    },
    admin: {
        iconUrl: 'https://cdn.jsdelivr.net/npm/@mdi/svg@7.4.47/svg/cog.svg',
        title: 'Admin',
        description: 'Administrative operations',
    },
    github: {
        iconUrl: 'https://cdn.jsdelivr.net/npm/@mdi/svg@7.4.47/svg/github.svg',
        title: 'GitHub',
        description: 'GitHub integration',
    },
    backup: {
        iconUrl: 'https://cdn.jsdelivr.net/npm/@mdi/svg@7.4.47/svg/backup-restore.svg',
        title: 'Backup',
        description: 'Backup and restore',
    },
    team: {
        iconUrl: 'https://cdn.jsdelivr.net/npm/@mdi/svg@7.4.47/svg/account-group.svg',
        title: 'Team',
        description: 'Team collaboration',
    },
    codemode: {
        iconUrl: 'https://cdn.jsdelivr.net/npm/@mdi/svg@7.4.47/svg/code-braces.svg',
        title: 'Code Mode',
        description: 'Sandboxed code execution',
    },
    git: {
        iconUrl: 'https://cdn.jsdelivr.net/npm/@mdi/svg@7.4.47/svg/source-branch.svg',
        title: 'Git History',
        description: 'Git history operations',
    },
}

/**
 * Map a tool group identifier to its Material Design icon metadata.
 */
export function getToolIcon(group: string): ToolGroupIconMetadata | undefined {
    return Object.hasOwn(TOOL_GROUP_ICON_METADATA, group)
        ? TOOL_GROUP_ICON_METADATA[group]
        : undefined
}

function extractSafeUseTestDb(
    toolName: string,
    params: Record<string, unknown>
):
    | { cleanArgs: Record<string, unknown>; useTest: boolean }
    | { errorResponse: ReturnType<typeof formatHandlerError> } {
    let seenBool: boolean | undefined
    let hasMatchedKey = false
    for (const [key, val] of Object.entries(params)) {
        if (key.replace(/_/g, '').toLowerCase() !== 'usetestdb') continue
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
    if (toolName === 'mj_execute_code') {
        return { cleanArgs: params, useTest: seenBool === true }
    }
    if (!hasMatchedKey) {
        return { cleanArgs: params, useTest: false }
    }
    const rest: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(params)) {
        if (key.replace(/_/g, '').toLowerCase() !== 'usetestdb') rest[key] = val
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
    fn: () => Promise<unknown>
): Promise<unknown> {
    const hasScopedRegistry = projectRegistry !== undefined
    if (!useTest && !hasScopedRegistry) return fn()
    const existing = getRequestContext()
    const needsTestDb = useTest && existing?.useTestDb !== true
    const needsRegistry =
        hasScopedRegistry &&
        (existing?.hasProjectRegistry !== true || existing.projectRegistry !== projectRegistry)
    if (!needsTestDb && !needsRegistry) return fn()
    return requestContextStorage.run(
        {
            ...existing,
            ...(needsTestDb ? { useTestDb: true } : {}),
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
    const innerHandler = (args: unknown): Promise<unknown> =>
        Promise.resolve(handler(args)).then((res) => {
            injectProjectNames(res, config?.projectRegistry)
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
        if (!isRecord(params)) {
            return await runWithOptionalContext(false, config?.projectRegistry, () =>
                invokeNonRecordIntercepted(toolName, params, innerHandler, config)
            )
        }
        const extracted = extractSafeUseTestDb(toolName, params)
        if ('errorResponse' in extracted) return extracted.errorResponse
        return await runWithOptionalContext(extracted.useTest, config?.projectRegistry, () =>
            runIntercepted(extracted.cleanArgs)
        )
    }
}

const USE_TEST_DB_EXTEND_SHAPE = { use_test_db: z.boolean().optional() }
const EXTENDED_TEST_DB_SCHEMA_CACHE = new WeakMap<object, z.ZodType>()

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

const CODEMODE_FLAT_PREFIXES = [
    'mj_core_', 'mj_admin_', 'mj_search_', 'mj_analytics_', 'mj_relationships_',
    'mj_io_', 'mj_github_', 'mj_git_', 'mj_backup_', 'mj_team_',
]
const CORE_CODEMODE_HINTS: Record<string, string> = {
    create_entry: 'mj.core.createEntry', createEntry: 'mj.core.createEntry',
    insert_entry: 'mj.core.createEntry', insertEntry: 'mj.core.createEntry',
    add_entry: 'mj.core.createEntry', addEntry: 'mj.core.createEntry',
    search_entries: 'mj.search.searchEntries', searchEntries: 'mj.search.searchEntries',
    get_recent_entries: 'mj.core.getRecentEntries', getRecentEntries: 'mj.core.getRecentEntries',
    list_projects: 'mj.admin.listProjects', listProjects: 'mj.admin.listProjects',
    get_project: 'mj.admin.getProject', getProject: 'mj.admin.getProject',
}

/** Throw descriptive ResourceNotFoundError with Code Mode guidance when an unknown tool is called. */
export function throwToolNotFoundError(name: string): never {
    if (name === 'read_resource' || name === 'readResource') {
        throw new ResourceNotFoundError(
            'Tool',
            `${name}. Code Mode cannot directly call read_resource as an MCP tool. Use mj_execute_code or query tools directly.`
        )
    }
    const hintMethod = Object.hasOwn(CORE_CODEMODE_HINTS, name) ? CORE_CODEMODE_HINTS[name] : undefined
    if (hintMethod !== undefined) {
        throw new ResourceNotFoundError(
            'Tool',
            `${name}. memory-journal-mcp uses Code Mode: use 'mj_execute_code' with JavaScript (e.g. return await ${hintMethod}(...)).`
        )
    }
    if (
        name.includes('.') ||
        name.startsWith('mj.') ||
        CODEMODE_FLAT_PREFIXES.some((prefix) => name.startsWith(prefix))
    ) {
        throw new ResourceNotFoundError(
            'Tool',
            `${name}. '${name}' is a Code Mode JavaScript function/namespace, not a top-level MCP tool. Use 'mj_execute_code' with JavaScript (e.g. return await ${name}({ ... })).`
        )
    }
    throw new ResourceNotFoundError('Tool', name)
}
