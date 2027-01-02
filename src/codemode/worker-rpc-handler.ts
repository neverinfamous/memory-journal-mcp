/**
 * Main-thread RPC handler for Code Mode worker sandboxes.
 */

import type { MessagePort } from 'node:worker_threads'
import type { RpcRequest, RpcResponse } from './types.js'
import { runWithRpcExecutionOverrides, type RpcExecutionOverrides } from './rpc-context.js'
import {
    markValidatedToolInput,
    resolveEffectiveMaxToolInputElements,
} from '../utils/tool-input-bounds.js'
import { createNullProtoRecord, isRecord } from '../utils/type-guards.js'
import { sanitizeErrorForLogging } from '../utils/security-utils.js'
import { isCallable } from './worker/result-proxy-aliases.js'
import { METHOD_ALIASES } from './constants/method-aliases.js'
import { applyArgInterceptions } from './param-normalizer.js'
import { markFreshNormalizedRecord } from './api/key-normalizer.js'
import { checkSerializedByteLimit } from './serialized-byte-bounds.js'
import type { RpcLifecycleHooks } from './worker-sandbox-helpers.js'

// [INVARIANT] Must stay in sync with worker `src/codemode/worker/execution-rpc-bridge.ts` (`MAX_CONCURRENT_RPC_CALLS`).
export const MAX_CONCURRENT_RPC_CALLS = 32
export const MAX_RPC_ARGS_BYTES = 5 * 1024 * 1024

function safePostRpcResponse(hostPort: MessagePort, response: RpcResponse): void {
    try {
        hostPort.postMessage(response)
    } catch (postErr) {
        const fallbackMsg = sanitizeErrorForLogging(
            postErr instanceof Error ? postErr.message : String(postErr)
        )
        try {
            hostPort.postMessage({
                id: response.id,
                error: `RPC response serialization failed: ${fallbackMsg}`,
            } satisfies RpcResponse)
        } catch {
            // Host port already closed/terminated; swallow to avoid unhandled rejection on host thread.
        }
    }
}

function resolveRpcTarget(req: RpcRequest, apiBindings: Record<string, unknown>): unknown {
    if (req.group === '_topLevel') {
        return Object.hasOwn(apiBindings, req.method) ? apiBindings[req.method] : undefined
    }
    if (!Object.hasOwn(apiBindings, req.group)) return undefined
    const groupApi = apiBindings[req.group]
    if (groupApi === undefined || groupApi === null || typeof groupApi !== 'object') {
        return undefined
    }
    return Object.hasOwn(groupApi, req.method)
        ? (Reflect.get(groupApi, req.method) as unknown)
        : undefined
}

export interface HostBaselineRpcFlags {
    readonly?: boolean
    dryRun?: boolean
    useTestDb?: boolean
    interceptArgs?: boolean
}

// [INVARIANT] readonly/dryRun/useTestDb are monotonic true-only flags that worker RPCs cannot downgrade below hostBaselineFlags; workspaceId '*' is rejected to prevent wildcard escalation.
function buildRpcOverrides(
    req: RpcRequest,
    hostBaselineFlags?: HostBaselineRpcFlags
): RpcExecutionOverrides | undefined {
    const overrides: RpcExecutionOverrides = {}
    let hasOverride = false
    if (req.readonly === true || hostBaselineFlags?.readonly === true) {
        overrides.readonly = true
        hasOverride = true
    }
    if (req.dryRun === true || hostBaselineFlags?.dryRun === true) {
        overrides.dryRun = true
        hasOverride = true
    }
    if (req.useTestDb === true || hostBaselineFlags?.useTestDb === true) {
        overrides.useTestDb = true
        hasOverride = true
    }
    if (
        typeof req.workspaceId === 'string' &&
        req.workspaceId.trim() !== '' &&
        req.workspaceId.trim() !== '*'
    ) {
        overrides.workspaceId = req.workspaceId.trim()
        hasOverride = true
    }
    if (
        typeof req.projectNumber === 'number' &&
        Number.isSafeInteger(req.projectNumber) &&
        req.projectNumber > 0
    ) {
        overrides.projectNumber = req.projectNumber
        hasOverride = true
    }
    if (typeof req.sessionId === 'string' && req.sessionId.trim() !== '') {
        overrides.sessionId = req.sessionId.trim()
        hasOverride = true
    }
    if (typeof req.autoVersion === 'boolean') {
        overrides.autoVersion = req.autoVersion
        hasOverride = true
    }
    return hasOverride ? overrides : undefined
}

export interface CachedAllowedMethods {
    methodList: Record<string, string[]>
    methodListKey: string
    methodSets: Record<string, ReadonlySet<string>>
}

const ALLOWED_METHODS_CACHE = new WeakMap<Record<string, unknown>, CachedAllowedMethods>()

function collectCallableKeys(obj: object): string[] {
    const methods: string[] = []
    for (const [methodName, methodValue] of Object.entries(obj)) {
        if (typeof methodValue === 'function') methods.push(methodName)
    }
    return methods
}

export function getAllowedMethodMetadata(apiBindings: Record<string, unknown>): CachedAllowedMethods {
    const cached = ALLOWED_METHODS_CACHE.get(apiBindings)
    if (cached !== undefined) return cached
    const methodList: Record<string, string[]> = {}
    const methodSets = createNullProtoRecord<ReadonlySet<string>>()
    const topLevel: string[] = []
    for (const [key, value] of Object.entries(apiBindings)) {
        if (typeof value === 'function') {
            topLevel.push(key)
        } else if (typeof value === 'object' && value !== null) {
            const methods = collectCallableKeys(value)
            if (methods.length > 0) {
                methodList[key] = methods
                methodSets[key] = new Set(methods)
            }
        }
    }
    if (topLevel.length > 0) {
        methodList['_topLevel'] = topLevel
        methodSets['_topLevel'] = new Set(topLevel)
    }
    const entry: CachedAllowedMethods = {
        methodList,
        methodListKey: JSON.stringify(methodList),
        methodSets,
    }
    ALLOWED_METHODS_CACHE.set(apiBindings, entry)
    return entry
}

function isRpcMethodAllowed(
    methodList: Record<string, string[] | ReadonlySet<string>>,
    group: string,
    method: string
): boolean {
    const allowedMethods = Object.hasOwn(methodList, group) ? methodList[group] : undefined
    if (allowedMethods === undefined) return false
    return Array.isArray(allowedMethods)
        ? allowedMethods.includes(method)
        : allowedMethods.has(method)
}

function countOwnKeys(obj: Record<string, unknown>): number {
    let count = 0
    for (const k in obj) {
        if (Object.hasOwn(obj, k)) count++
    }
    return count
}

// [INVARIANT] Reuse pre-validated input bounds mark only when own-key count did not increase
// and no new nested object references were introduced by interception.
function canReuseRpcBoundsMark(rawArg: unknown, interceptedArg: unknown): boolean {
    if (rawArg === interceptedArg) return true
    if (!isRecord(rawArg) || !isRecord(interceptedArg)) return false
    if (countOwnKeys(interceptedArg) > countOwnKeys(rawArg)) return false
    for (const k in interceptedArg) {
        if (!Object.hasOwn(interceptedArg, k)) continue
        const val = interceptedArg[k]
        if (val !== null && typeof val === 'object') {
            if (!Object.hasOwn(rawArg, k) || rawArg[k] !== val) return false
        }
    }
    return true
}

function prepareSafeRpcArgs(
    req: RpcRequest,
    configuredMaxToolInputElements?: number,
    hostBaselineFlags?: HostBaselineRpcFlags
): { ok: true; args: unknown[] } | { ok: false; result: unknown } {
    const rawArgs = Array.isArray(req.args) ? req.args : []
    if (rawArgs.length === 0) return { ok: true, args: rawArgs }
    const maxElements = resolveEffectiveMaxToolInputElements(configuredMaxToolInputElements)
    const byteLimitErr = checkSerializedByteLimit(
        rawArgs,
        MAX_RPC_ARGS_BYTES,
        `Tool input exceeds maximum serialized size of ${String(MAX_RPC_ARGS_BYTES)} bytes.`,
        {
            maxElements,
            errorMsg: `Tool input exceeds maximum of ${String(maxElements)} elements.`,
        }
    )
    if (byteLimitErr !== null) {
        return {
            ok: false,
            result: {
                success: false,
                error: byteLimitErr,
                code: 'VALIDATION_ERROR',
                category: 'validation',
                recoverable: false,
            },
        }
    }
    if (rawArgs.length === 1 && rawArgs[0] !== null && typeof rawArgs[0] === 'object') {
        markValidatedToolInput(rawArgs[0], maxElements)
        markFreshNormalizedRecord(rawArgs[0])
    }
    if (hostBaselineFlags?.interceptArgs !== true) return { ok: true, args: rawArgs }
    const canonicalMethod = METHOD_ALIASES[req.group]?.[req.method] ?? req.method
    const intercept = applyArgInterceptions(canonicalMethod, rawArgs, {
        deferTeamProjectCheck: true,
    })
    if ('error' in intercept) return { ok: false, result: intercept.error }
    if (intercept.args.length === 1 && intercept.args[0] !== rawArgs[0]) {
        if (canReuseRpcBoundsMark(rawArgs[0], intercept.args[0])) {
            markValidatedToolInput(intercept.args[0], maxElements)
        }
        markFreshNormalizedRecord(intercept.args[0])
    }
    return { ok: true, args: intercept.args }
}

export async function handleRpcRequest(
    req: RpcRequest,
    apiBindings: Record<string, unknown>,
    hostPort: MessagePort,
    methodList: Record<string, string[] | ReadonlySet<string>>,
    configuredMaxToolInputElements?: number,
    hostBaselineFlags?: HostBaselineRpcFlags,
    rpcLifecycle?: RpcLifecycleHooks
): Promise<void> {
    if (typeof req !== 'object' || req === null || typeof req.id !== 'number' || !Number.isSafeInteger(req.id)) return
    const response: RpcResponse = { id: req.id }
    try {
        if (typeof req.group !== 'string' || typeof req.method !== 'string') {
            response.error = 'Malformed RPC request: group and method must be strings'
            safePostRpcResponse(hostPort, response)
            return
        }
        if (!isRpcMethodAllowed(methodList, req.group, req.method)) {
            response.error = `Unauthorized method invocation: ${req.group}.${req.method}`
            safePostRpcResponse(hostPort, response)
            return
        }
        const prepared = prepareSafeRpcArgs(req, configuredMaxToolInputElements, hostBaselineFlags)
        if (!prepared.ok) {
            response.result = prepared.result
            safePostRpcResponse(hostPort, response)
            return
        }
        const target = resolveRpcTarget(req, apiBindings)
        if (isCallable(target)) {
            const label = req.group === '_topLevel' ? req.method : `mj.${req.group}.${req.method}`
            rpcLifecycle?.onStart(req.id, label)
            try {
                const callFn = (): Promise<unknown> => Promise.resolve(target(...prepared.args))
                const overrides = buildRpcOverrides(req, hostBaselineFlags)
                response.result =
                    overrides !== undefined
                        ? await runWithRpcExecutionOverrides(overrides, callFn)
                        : await callFn()
            } finally {
                rpcLifecycle?.onEnd(req.id)
            }
        } else {
            response.error = `Unknown method: ${req.group}.${req.method}`
        }
    } catch (err) {
        response.error = sanitizeErrorForLogging(err instanceof Error ? err.message : String(err))
    }
    safePostRpcResponse(hostPort, response)
}

export function createHostRpcMessageHandler(
    apiBindings: Record<string, unknown>,
    hostPort: MessagePort,
    methodList: Record<string, string[] | ReadonlySet<string>>,
    configuredMaxToolInputElements?: number,
    hostBaselineFlags?: HostBaselineRpcFlags,
    rpcLifecycle?: RpcLifecycleHooks
): (msg: RpcRequest) => void {
    let inFlightCount = 0
    return (msg: RpcRequest): void => {
        if (typeof msg !== 'object' || msg === null || typeof msg.id !== 'number' || !Number.isSafeInteger(msg.id)) return
        if (inFlightCount >= MAX_CONCURRENT_RPC_CALLS) {
            const prefix = hostBaselineFlags?.interceptArgs === true ? '🛠️ AUTONOMOUS HEALING: ' : ''
            safePostRpcResponse(hostPort, {
                id: msg.id,
                result: {
                    success: false,
                    error: `${prefix}Too many concurrent RPC calls: exceeds maximum of ${String(MAX_CONCURRENT_RPC_CALLS)} in-flight requests. Chunk Promise.all batches to <= 16 concurrent mj.* calls (or iterate sequentially).`,
                    code: 'VALIDATION_ERROR',
                    category: 'validation',
                    recoverable: true,
                },
            })
            return
        }
        inFlightCount++
        void handleRpcRequest(
            msg,
            apiBindings,
            hostPort,
            methodList,
            configuredMaxToolInputElements,
            hostBaselineFlags,
            rpcLifecycle
        )
            .catch((err: unknown) => {
                safePostRpcResponse(hostPort, {
                    id: msg.id,
                    error: sanitizeErrorForLogging(err instanceof Error ? err.message : String(err)),
                })
            })
            .finally(() => {
                inFlightCount = Math.max(0, inFlightCount - 1)
            })
    }
}
