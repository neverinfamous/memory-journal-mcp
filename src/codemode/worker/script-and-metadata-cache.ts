/**
 * Worker Script & Metadata Cache — caches compiled `vm.Script` instances and
 * retains unchanged method/schema metadata across warm worker reuse.
 *
 * [BOUNDARY] Imports only Node built-ins (`node:vm`, `node:crypto`, `node:worker_threads`, and transitively
 * `node:v8` via `security.ts`) and worker-safe helpers so `dist/worker-script.js` stays free of external deps.
 */

import * as vm from 'node:vm'
import { createHash } from 'node:crypto'
import type { MessagePort } from 'node:worker_threads'
import { transformAutoReturn } from '../auto-return.js'
import { validateSandboxCode } from '../security.js'
import { hasUnbalancedClosingDelimiter, stripCommentsAndStrings } from '../security-stripper.js'
import type { ProjectRegistryEntry } from '../../types/index.js'
import { createNullProtoRecord } from '../../utils/type-guards.js'
import { readProjectRegistryPayload } from './registry-state.js'
import { DEFAULT_SECURITY_CONFIG, type SandboxResult } from '../types.js'
import { isCallable } from './result-proxy-aliases.js'

const rawNativeErrorIsError: unknown = Reflect.get(Error, 'isError')
const nativeErrorIsError = isCallable(rawNativeErrorIsError) ? rawNativeErrorIsError : undefined

/**
 * Cross-realm `Error` guard using ES2025 `Error.isError` when available (avoiding deprecated
 * `util.types.isNativeError`) with `instanceof Error` fallback on older runtimes.
 */
export function isCrossRealmError(value: unknown): value is Error {
    return nativeErrorIsError !== undefined
        ? nativeErrorIsError.call(Error, value) === true
        : value instanceof Error
}

export interface ExecuteWorkerMessage {
    type: 'EXECUTE'
    id: number
    code: string
    methodList?: Record<string, string[]>
    schemaList?: Record<string, Record<string, string>>
    projectRegistry?: Record<string, unknown> | undefined
    pinnedWorkspace?: string | undefined
    pinnedProject?: number | undefined
    timeoutMs?: number
    maxResultSize?: number
    rpcPort: MessagePort
    contextObj?: Record<string, unknown>
    readonlyMode?: boolean
    dryRunMode?: boolean
    useTestDbMode?: boolean
    healingEnabled?: boolean
}

export function isExecuteMessage(msg: unknown): msg is ExecuteWorkerMessage {
    return (
        msg !== null &&
        msg !== undefined &&
        typeof msg === 'object' &&
        'type' in msg &&
        Reflect.get(msg, 'type') === 'EXECUTE'
    )
}

const MAX_ERROR_STRING_CHARS = 16_384
const REFERENCE_NOT_DEFINED_RE = /^([A-Za-z_$][A-Za-z0-9_$]*) is not defined$/

function boundErrorText(text: string): string {
    return text.length > MAX_ERROR_STRING_CHARS
        ? `${text.slice(0, MAX_ERROR_STRING_CHARS)}...[truncated]`
        : text
}

/**
 * Safely extracts error message and stack without throwing on `Object.create(null)` rejection values
 * and caps error/stack payload sizes prior to structured-clone egress.
 */
export function safeFormatSandboxError(reason: unknown): { message: string; stack?: string } {
    if (isCrossRealmError(reason)) {
        let message: string
        try {
            message = typeof reason.message === 'string' ? reason.message : String(reason.message)
        } catch {
            message = 'Error'
        }
        let stack: string | undefined
        try {
            if (typeof reason.stack === 'string') stack = boundErrorText(reason.stack)
        } catch {
            stack = undefined
        }
        return { message: boundErrorText(message), ...(stack !== undefined ? { stack } : {}) }
    }
    try {
        return { message: boundErrorText(String(reason)) }
    } catch {
        return { message: 'Unknown non-primitive sandbox error' }
    }
}

export function formatVmErrorResult(
    err: unknown,
    startTime: number,
    startCpu: NodeJS.CpuUsage,
    contextObj?: Record<string, unknown>,
    healingEnabled?: boolean
): SandboxResult {
    const endTime = performance.now()
    const endCpu = process.cpuUsage(startCpu)
    const formatted = safeFormatSandboxError(err)
    let message = formatted.message
    const refMatch =
        healingEnabled !== false && contextObj !== undefined
            ? REFERENCE_NOT_DEFINED_RE.exec(message)
            : null
    const missingIdent = refMatch?.[1]
    if (
        missingIdent !== undefined &&
        !missingIdent.startsWith('__mj_') &&
        contextObj !== undefined &&
        Object.hasOwn(contextObj, missingIdent)
    ) {
        message = boundErrorText(
            `🛠️ AUTONOMOUS HEALING: '${missingIdent}' is not a top-level global — it was passed inside the \`context\` parameter. Reference it as \`context.${missingIdent}\` (or destructure \`const { ${missingIdent} } = context\`).`
        )
    } else if (
        healingEnabled !== false &&
        (message.includes('missing ) after argument list') ||
            message.includes('is not a function') ||
            message.includes('Invalid or unexpected token') ||
            message.includes('Unexpected token') ||
            message.includes('Unexpected identifier') ||
            message.includes('Cannot use import statement'))
    ) {
        message = boundErrorText(
            `🛠️ AUTONOMOUS HEALING: Syntax error in Code Mode execution (${message}). Code Mode requires valid JavaScript code (e.g., 'return await mj.core.getRecentEntries({ limit: 10 })' or 'return await mj.core.createEntry(...)'), not raw SQL statements or unquoted text.\n\n💡 Tip: When querying the journal, use Code Mode methods like 'return await mj.core.getRecentEntries({ limit: 10 })' or 'return await mj.search.searchEntries({ query: "..." })'. When passing long multi-line strings or markdown with embedded quotes/backticks, pass them safely via the \`context\` parameter and reference them as \`context.myParam\`.`
        )
    }
    return {
        success: false,
        error: message,
        metrics: {
            wallTimeMs: Math.round(endTime - startTime),
            cpuTimeMs: Math.round((endCpu.user + endCpu.system) / 1000),
            memoryUsedMb: 0,
        },
    }
}

const MAX_COMPILED_SCRIPTS = 64
const compiledScriptCache = new Map<string, vm.Script>()
const BARE_IDENT_GLOBAL_RE = /[A-Za-z_$][A-Za-z0-9_$]*/g
export const DYNAMIC_GLOBAL_EVAL_RE = /\b(?:eval|Function|globalThis|self|window|Reflect)\b|\bthis\s*\[/

function computeBareIdentSet(code: string): ReadonlySet<string> | null {
    if (DYNAMIC_GLOBAL_EVAL_RE.test(code)) return null
    const matches = code.match(BARE_IDENT_GLOBAL_RE)
    return matches !== null ? new Set(matches) : new Set<string>()
}

export type RawSandboxCacheEntry =
    | { ok: true; script: vm.Script; bareIdentSet: ReadonlySet<string> | null }
    | { ok: false; error: string }

const rawSandboxCache = new Map<string, RawSandboxCacheEntry>()

export function getCachedRawSandboxScript(rawCode: string): RawSandboxCacheEntry | undefined {
    const cached = rawSandboxCache.get(rawCode)
    if (cached !== undefined) {
        rawSandboxCache.delete(rawCode)
        rawSandboxCache.set(rawCode, cached)
    }
    return cached
}

export function setCachedRawSandboxScript(rawCode: string, entry: RawSandboxCacheEntry): void {
    if (rawSandboxCache.has(rawCode)) {
        rawSandboxCache.delete(rawCode)
    } else if (rawSandboxCache.size >= MAX_COMPILED_SCRIPTS) {
        const oldestKey = rawSandboxCache.keys().next().value
        if (oldestKey !== undefined) {
            rawSandboxCache.delete(oldestKey)
        }
    }
    rawSandboxCache.set(rawCode, entry)
}

/**
 * Resolve a compiled `vm.Script` or cached validation error for raw Code Mode input.
 * [INVARIANT] `rawSandboxCache` is keyed solely by `code`; `prepareFn` must be pure and deterministic across all callers.
 */
export function resolveCompiledSandboxEntry(
    code: string,
    prepareFn: (raw: string) => { transformed: string } | { error: string }
): RawSandboxCacheEntry {
    const cached = getCachedRawSandboxScript(code)
    if (cached !== undefined) return cached
    const prepared = prepareFn(code)
    const entry: RawSandboxCacheEntry =
        'error' in prepared
            ? { ok: false, error: prepared.error }
            : {
                  ok: true,
                  script: getOrCompileVmScript(
                      `"use strict";\n(async () => {\n${prepared.transformed}\n})()`
                  ),
                  bareIdentSet: computeBareIdentSet(code),
              }
    setCachedRawSandboxScript(code, entry)
    return entry
}

let cachedMethodList: Record<string, string[]> = Object.freeze({})
let cachedSchemaList: Record<string, Record<string, string>> | undefined
let cachedProjectRegistry: Record<string, ProjectRegistryEntry> | undefined

function freezeProjectRegistryPayload(
    raw: unknown
): Record<string, ProjectRegistryEntry> | undefined {
    const parsed = readProjectRegistryPayload(raw)
    if (parsed === undefined) return undefined
    for (const key of Object.keys(parsed)) {
        const entry = parsed[key]
        if (entry !== undefined) Object.freeze(entry)
    }
    return Object.freeze(parsed)
}

function freezeMethodList(raw: Record<string, string[]>): Record<string, string[]> {
    const frozen = createNullProtoRecord<string[]>()
    for (const group of Object.keys(raw)) {
        const methods = Reflect.get(raw, group)
        const copy: string[] = Array.isArray(methods) ? [...methods] : []
        Object.freeze(copy)
        frozen[group] = copy
    }
    return Object.freeze(frozen)
}

function freezeSchemaList(
    raw: Record<string, Record<string, string>> | undefined
): Record<string, Record<string, string>> | undefined {
    if (raw === undefined) return undefined
    const frozen = createNullProtoRecord<Record<string, string>>()
    for (const group of Object.keys(raw)) {
        const schemas = Reflect.get(raw, group)
        const groupFrozen = createNullProtoRecord<string>()
        if (schemas !== null && schemas !== undefined && typeof schemas === 'object') {
            for (const key of Object.keys(schemas)) {
                const desc = Reflect.get(schemas, key)
                if (typeof desc === 'string') groupFrozen[key] = desc
            }
        }
        frozen[group] = Object.freeze(groupFrozen)
    }
    return Object.freeze(frozen)
}

export interface WorkerExecuteMetadataMsg {
    methodList?: Record<string, string[]>
    schemaList?: Record<string, Record<string, string>>
    projectRegistry?: Record<string, unknown> | undefined
}

/**
 * Retrieve a cached compiled `vm.Script` for `wrappedSource` (LRU capacity 64),
 * or compile and insert it when absent.
 */
export function getOrCompileVmScript(wrappedSource: string): vm.Script {
    const cached = compiledScriptCache.get(wrappedSource)
    if (cached !== undefined) {
        compiledScriptCache.delete(wrappedSource)
        compiledScriptCache.set(wrappedSource, cached)
        return cached
    }
    const script = new vm.Script(wrappedSource, {
        filename: 'codemode-execution.js',
    })
    if (compiledScriptCache.size >= MAX_COMPILED_SCRIPTS) {
        const oldestKey = compiledScriptCache.keys().next().value
        if (oldestKey !== undefined) {
            compiledScriptCache.delete(oldestKey)
        }
    }
    compiledScriptCache.set(wrappedSource, script)
    return script
}

/**
 * Resolve execution `methodList`, `schemaList`, and `projectRegistry`, freezing and retaining
 * unchanged metadata on warm worker `EXECUTE` messages so untrusted VM code cannot mutate shared caches.
 */
export function resolveWorkerMetadata(msg: WorkerExecuteMetadataMsg): {
    methodList: Record<string, string[]>
    schemaList: Record<string, Record<string, string>> | undefined
    projectRegistry: Record<string, ProjectRegistryEntry> | undefined
} {
    if ('methodList' in msg && msg.methodList !== undefined) {
        cachedMethodList = freezeMethodList(msg.methodList)
    }
    // [INVARIANT] Check property presence (`in msg`) so explicit `undefined` clears warm-worker caches while omitted keys retain prior metadata.
    if ('schemaList' in msg) {
        cachedSchemaList = freezeSchemaList(msg.schemaList)
    }
    if ('projectRegistry' in msg) {
        cachedProjectRegistry = freezeProjectRegistryPayload(msg.projectRegistry)
    }
    return {
        methodList: cachedMethodList,
        schemaList: cachedSchemaList,
        projectRegistry: cachedProjectRegistry,
    }
}

const MAX_NESTED_VALIDATION_CACHE = 128
const MAX_NESTED_CACHE_SOURCE_CHARS = 50_000
const DIRECT_NESTED_CACHE_KEY_LIMIT = 16_384
type NestedValidationResult =
    | { ok: true; wrapped: string }
    | { ok: false; errorResult: Record<string, unknown> }
const validatedNestedCodeCache = new Map<string, NestedValidationResult>()

function getNestedValidationCacheKey(
    codeToExec: string,
    isQueryOnlyArg: boolean,
    healingEnabled: boolean
): string {
    const prefix = `${isQueryOnlyArg ? '1' : '0'}:${healingEnabled ? '1' : '0'}:`
    if (codeToExec.length <= DIRECT_NESTED_CACHE_KEY_LIMIT) return `${prefix}${codeToExec}`
    return `${prefix}sha256:${createHash('sha256').update(codeToExec).digest('hex')}`
}

/**
 * Validate and wrap nested `executeCode` source with bounded LRU+hash memoization.
 * The cache key partitions on `(isQueryOnlyArg, healingEnabled)` so autonomous-healing
 * error prefixes never bleed between cached results.
 * @param healingEnabled - When `true` (default), prefixes blocked-pattern errors with `🛠️ AUTONOMOUS HEALING: `.
 */
export function validateAndWrapNestedCode(
    codeToExec: string,
    isQueryOnlyArg: boolean,
    healingEnabled = true
): NestedValidationResult {
    const cacheable = codeToExec.length <= MAX_NESTED_CACHE_SOURCE_CHARS
    const cacheKey = cacheable ? getNestedValidationCacheKey(codeToExec, isQueryOnlyArg, healingEnabled) : ''
    if (cacheable) {
        const cached = validatedNestedCodeCache.get(cacheKey)
        if (cached !== undefined) {
            validatedNestedCodeCache.delete(cacheKey)
            validatedNestedCodeCache.set(cacheKey, cached)
            return cached.ok ? cached : { ok: false, errorResult: { ...cached.errorResult } }
        }
    }
    const transformedCode = transformAutoReturn(codeToExec)
    const validation = validateSandboxCode(
        transformedCode,
        {
            ...DEFAULT_SECURITY_CONFIG,
            maxCodeLength: DEFAULT_SECURITY_CONFIG.maxCodeLength + 32,
        },
        healingEnabled
    )
    let outcome: NestedValidationResult
    if (!validation.valid) {
        outcome = {
            ok: false,
            errorResult: {
                success: false,
                error: validation.errors.join('; '),
                code: 'SECURITY_VIOLATION',
                category: 'validation',
                recoverable: false,
            },
        }
    } else if (hasUnbalancedClosingDelimiter(validation.strippedCode ?? stripCommentsAndStrings(transformedCode))) {
        outcome = {
            ok: false,
            errorResult: {
                success: false,
                error: 'Security validation failed: unbalanced closing delimiter',
                code: 'SECURITY_VIOLATION',
                category: 'validation',
                recoverable: false,
            },
        }
    } else if (isQueryOnlyArg && !/^(?:return\s+|await\s+mj\.)/.test(codeToExec.trim())) {
        outcome = {
            ok: false,
            errorResult: {
                success: false,
                error: 'Nested executeCode query could not be executed as a read-only search.',
                code: 'VALIDATION_ERROR',
                category: 'validation',
                recoverable: true,
            },
        }
    } else {
        outcome = { ok: true, wrapped: `"use strict";\n(async () => {\n${transformedCode}\n})()` }
    }
    if (cacheable) {
        if (validatedNestedCodeCache.size >= MAX_NESTED_VALIDATION_CACHE) {
            const oldestKey = validatedNestedCodeCache.keys().next().value
            if (oldestKey !== undefined) validatedNestedCodeCache.delete(oldestKey)
        }
        validatedNestedCodeCache.set(cacheKey, outcome)
    }
    return outcome.ok ? outcome : { ok: false, errorResult: { ...outcome.errorResult } }
}
