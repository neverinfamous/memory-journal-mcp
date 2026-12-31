/**
 * Nested Code Mode `executeCode` scope guardrails and argument/NL extraction helpers.
 * Worker-thread safe (no host DB or config-file imports).
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import type * as vm from 'node:vm'
import {
    parseNestedStringContextPayload,
} from '../shared-context-parsers.js'
import { runWithNestedRpcOverrides, type ScopedRpcOverrides } from './nested-exec-runner.js'
import type { ExecutionLifecycleState } from './sandbox-globals.js'
import { getOrCompileVmScript, validateAndWrapNestedCode } from './script-and-metadata-cache.js'
import {
    dispatchSynthesizedNestedEntry,
    enforceNestedResultLimit,
    extractNestedContextRecord,
    extractNestedMaxResultSize,
    extractNestedSessionId,
    hasExplicitNestedEntryId,
    invokeShimGroupMethod,
    mergeNestedSynthesizedScope,
    naturalLanguageEntry,
    raceWithSandboxTimeout,
    readExecutableCode,
    readNestedQuerySearch,
} from './nested-exec-payload.js'
import { resolveSnapshottedNestedArgs } from './nested-exec-snapshot-helpers.js'
import {
    extractNestedTimeoutMs,
    resolveNestedBooleanFlag,
    resolveNestedNarrowedScope,
    resolveOptionalNestedBooleanFlag,
} from './nested-exec-flags.js'
import {
    validateNestedExecScope,
} from './nested-exec-validation.js'

export { readExecutableCode, naturalLanguageEntry, validateNestedExecScope }

export interface NestedExecIsolationOverrides {
    timeoutMs?: number
    workspaceId?: string
    projectNumber?: number
    contextObj?: Record<string, unknown>
    sessionId?: string
    autoVersion?: boolean
    maxResultSize?: number
    nestedDepth?: number
}

export type RunIsolatedNestedFn = (
    wrapped: string,
    nestedReadonly: boolean,
    nestedDryRun: boolean,
    nestedUseTestDb: boolean,
    overrides?: NestedExecIsolationOverrides
) => Promise<unknown>

export interface SandboxExecutorOptions {
    shimMj: Record<string, unknown>
    vmContextRef: { current?: vm.Context }
    timeoutMs: number
    maxResultSize?: number | undefined
    readonlyMode: boolean | undefined
    dryRunMode: boolean | undefined
    useTestDbMode?: boolean | undefined
    pinnedWorkspaceRaw: unknown
    pinnedProjectRaw: unknown
    projectRegistryRaw: unknown
    runIsolatedNestedCode: RunIsolatedNestedFn
    activeTimers?: Set<NodeJS.Timeout>
    executionLifecycle?: ExecutionLifecycleState
    healingEnabled?: boolean | undefined
    nestedDepth?: number
}

function buildIsolationOverrides(
    argRec: Record<string, unknown> | undefined,
    timeoutMs: number,
    outerMaxResultSize: number | undefined,
    narrowed: { workspaceId?: string; projectNumber?: number },
    autoVersion: boolean | undefined,
    preParsedContext?: Record<string, unknown>
): NestedExecIsolationOverrides | undefined {
    const nestedTimeout = extractNestedTimeoutMs(argRec, timeoutMs)
    const nestedContext = extractNestedContextRecord(argRec, preParsedContext)
    const sessionId = extractNestedSessionId(argRec, preParsedContext)
    const maxResultSize = extractNestedMaxResultSize(argRec, outerMaxResultSize, preParsedContext)
    const res: NestedExecIsolationOverrides = {
        ...(nestedTimeout !== undefined ? { timeoutMs: nestedTimeout } : {}),
        ...(narrowed.workspaceId !== undefined ? { workspaceId: narrowed.workspaceId } : {}),
        ...(narrowed.projectNumber !== undefined ? { projectNumber: narrowed.projectNumber } : {}),
        ...(nestedContext !== undefined ? { contextObj: nestedContext } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(autoVersion !== undefined ? { autoVersion } : {}),
        ...(maxResultSize !== undefined ? { maxResultSize } : {}),
    }
    return Object.keys(res).length > 0 ? res : undefined
}

interface ShortcutDispatchInput {
    arg: unknown
    argRec: Record<string, unknown> | undefined
    rawNestedCode: string | null
    narrowed: { workspaceId?: string; projectNumber?: number }
    pinnedWorkspace: string | undefined
    pinnedProjectNumber: number | undefined
    effectiveReadonly: boolean
    effectiveDryRun: boolean
    effectiveUseTestDb: boolean
    shimMj: Record<string, unknown>
    runIsolatedNestedCode: RunIsolatedNestedFn
    isolation: NestedExecIsolationOverrides | undefined
    healingEnabled?: boolean | undefined
    currentDepth: number
    preParsedContext?: Record<string, unknown> | undefined
}

const MAX_NESTED_FASTPATH_DEPTH = 4

function makeNestedError(
    error: string,
    code: 'VALIDATION_ERROR' | 'SECURITY_VIOLATION' = 'VALIDATION_ERROR'
): { success: false; error: string; code: 'VALIDATION_ERROR' | 'SECURITY_VIOLATION'; category: string; recoverable: boolean } {
    return {
        success: false,
        error,
        code,
        category: 'validation',
        recoverable: code === 'VALIDATION_ERROR',
    }
}

function dispatchNestedEntryPayload(
    payload: unknown,
    opts: Pick<
        ShortcutDispatchInput,
        | 'shimMj'
        | 'runIsolatedNestedCode'
        | 'isolation'
        | 'effectiveReadonly'
        | 'effectiveDryRun'
        | 'effectiveUseTestDb'
        | 'currentDepth'
    >
): unknown {
    const isUpdate = hasExplicitNestedEntryId(payload)
    if (isUpdate && opts.isolation?.autoVersion === false) {
        return opts.runIsolatedNestedCode(
            '"use strict";\n(async () => {\nreturn await mj.admin.updateEntry(context.synthPayload)\n})()',
            opts.effectiveReadonly,
            opts.effectiveDryRun,
            opts.effectiveUseTestDb,
            {
                ...opts.isolation,
                nestedDepth: opts.currentDepth,
                contextObj: {
                    ...(opts.isolation.contextObj ?? {}),
                    synthPayload: payload,
                },
            }
        )
    }
    return invokeShimGroupMethod(opts.shimMj, isUpdate ? 'admin' : 'core', isUpdate ? 'updateEntry' : 'createEntry', payload)
}

async function tryDispatchNestedShortcut(
    input: ShortcutDispatchInput
): Promise<{ handled: true; value: unknown } | { handled: false; codeToExec: string; isQueryOnlyArg: boolean }> {
    const {
        arg, argRec, rawNestedCode, narrowed, pinnedWorkspace, pinnedProjectNumber,
        effectiveReadonly, effectiveDryRun, effectiveUseTestDb, shimMj, healingEnabled,
        preParsedContext,
    } = input
    if (healingEnabled === false) {
        const strictCode =
            typeof arg === 'string'
                ? arg.trim()
                : typeof argRec?.['code'] === 'string'
                  ? argRec['code'].trim()
                  : ''
        if (strictCode === '') {
            return { handled: true, value: makeNestedError('No code was executed') }
        }
        return { handled: false, codeToExec: strictCode, isQueryOnlyArg: false }
    }
    const nestedQuerySearch = readNestedQuerySearch(arg)
    if (nestedQuerySearch !== undefined) {
        const effWs = narrowed.workspaceId ?? pinnedWorkspace
        const effProj = narrowed.projectNumber ?? pinnedProjectNumber
        const scopedSearch = {
            ...nestedQuerySearch,
            ...(nestedQuerySearch.workspace_id === undefined && effWs !== undefined ? { workspace_id: effWs } : {}),
            ...(nestedQuerySearch.project_number === undefined && effProj !== undefined ? { project_number: effProj } : {}),
            ...(effectiveUseTestDb ? { use_test_db: true } : {}),
        }
        return {
            handled: true,
            value: await Promise.resolve(invokeShimGroupMethod(shimMj, 'search', 'searchEntries', scopedSearch)),
        }
    }
    const hasCode = typeof argRec?.['code'] === 'string' && argRec['code'].trim() !== ''
    const hasScript = typeof argRec?.['script'] === 'string' && argRec['script'].trim() !== ''
    const isQueryOnlyArg =
        argRec !== undefined && !hasCode && !hasScript && typeof argRec['query'] === 'string' && argRec['query'].trim() !== ''
    const codeToExec = rawNestedCode
    const dispatchEntry = (payload: unknown): unknown => dispatchNestedEntryPayload(payload, input)
    if (codeToExec === null) {
        const scoped = mergeNestedSynthesizedScope(
            arg, argRec, narrowed, pinnedWorkspace, pinnedProjectNumber, preParsedContext
        )
        return {
            handled: true,
            value: await Promise.resolve(
                dispatchSynthesizedNestedEntry(scoped, effectiveReadonly, effectiveDryRun, effectiveUseTestDb, dispatchEntry)
            ),
        }
    }
    if (codeToExec === '') {
        return { handled: true, value: makeNestedError('No code was executed') }
    }
    if (!isQueryOnlyArg) {
        const natural = naturalLanguageEntry(codeToExec)
        if (natural !== undefined) {
            const scoped = mergeNestedSynthesizedScope(
                natural, argRec, narrowed, pinnedWorkspace, pinnedProjectNumber, preParsedContext
            )
            return {
                handled: true,
                value: await Promise.resolve(
                    dispatchSynthesizedNestedEntry(scoped, effectiveReadonly, effectiveDryRun, effectiveUseTestDb, dispatchEntry)
                ),
            }
        }
    }
    return { handled: false, codeToExec, isQueryOnlyArg }
}

interface ExecuteValidatedNestedParams {
    arg: unknown
    argRec: Record<string, unknown> | undefined
    rawNestedCode: string | null
    currentDepth: number
    timeoutMs: number
    maxResultSize: number | undefined
    readonlyMode: boolean | undefined
    dryRunMode: boolean | undefined
    useTestDbMode: boolean | undefined
    pinnedWorkspace: string | undefined
    pinnedProjectNumber: number | undefined
    projectRegistryRaw: unknown
    shimMj: Record<string, unknown>
    vmContextRef: { current?: vm.Context }
    runIsolatedNestedCode: RunIsolatedNestedFn
    activeTimers: Set<NodeJS.Timeout> | undefined
    executionLifecycle: ExecutionLifecycleState | undefined
    healingEnabled: boolean | undefined
}

function assertLifecycleActive(lifecycle?: ExecutionLifecycleState): void {
    if (lifecycle?.ended === true) {
        lifecycle.postCloseActivity = true
        throw new Error('Sandbox execution has already ended')
    }
}

const fastPathDepthStorage = new AsyncLocalStorage<number>()

function buildFastPathRpcOverrides(
    p: ExecuteValidatedNestedParams,
    narrowed: { workspaceId?: string; projectNumber?: number },
    effectiveReadonly: boolean,
    effectiveDryRun: boolean,
    effectiveUseTestDb: boolean,
    isolation: NestedExecIsolationOverrides | undefined
): ScopedRpcOverrides | undefined {
    const ws = p.pinnedWorkspace ?? narrowed.workspaceId
    const proj = p.pinnedProjectNumber ?? narrowed.projectNumber
    const raw: ScopedRpcOverrides = {
        ...(effectiveReadonly ? { readonly: true } : {}),
        ...(effectiveDryRun ? { dryRun: true } : {}),
        ...(effectiveUseTestDb ? { useTestDb: true } : {}),
        ...(ws !== undefined ? { workspaceId: ws } : {}),
        ...(proj !== undefined ? { projectNumber: proj } : {}),
        ...(isolation?.sessionId !== undefined ? { sessionId: isolation.sessionId } : {}),
        ...(isolation?.autoVersion !== undefined ? { autoVersion: isolation.autoVersion } : {}),
    }
    return Object.keys(raw).length > 0 ? raw : undefined
}

// [BOUNDARY] Reuses parent vm.Context only when no mode flag escalates and isolation is undefined; otherwise spawns isolated child vm.Context.
async function runValidatedNestedCall(p: ExecuteValidatedNestedParams): Promise<unknown> {
    const rawCtx = p.argRec?.['context']
    const parsedCtx = typeof rawCtx === 'string' ? parseNestedStringContextPayload(rawCtx) : undefined
    if (parsedCtx !== undefined && !parsedCtx.ok) {
        return makeNestedError(parsedCtx.error)
    }
    const preParsedContext = parsedCtx?.value
    const scopeErr = validateNestedExecScope(
        p.argRec, p.pinnedWorkspace, p.pinnedProjectNumber, p.projectRegistryRaw, preParsedContext
    )
    if (scopeErr !== null) return makeNestedError(scopeErr.error)

    const roRes = resolveNestedBooleanFlag(
        p.argRec, 'readonly', "Conflicting values provided for 'readonly', 'readOnly', or 'read_only'."
    )
    if ('error' in roRes) return makeNestedError(roRes.error)
    const dryRes = resolveNestedBooleanFlag(
        p.argRec, 'dryrun', "Conflicting values provided for 'dry_run' and 'dryRun'."
    )
    if ('error' in dryRes) return makeNestedError(dryRes.error)
    const testDbRes = resolveNestedBooleanFlag(
        p.argRec, 'usetestdb', "Conflicting values provided for 'use_test_db' and 'useTestDb'."
    )
    if ('error' in testDbRes) return makeNestedError(testDbRes.error)
    const autoVerRes = resolveOptionalNestedBooleanFlag(
        p.argRec, 'autoversion', "Conflicting values provided for 'auto_version' and 'autoVersion'."
    )
    if ('error' in autoVerRes) return makeNestedError(autoVerRes.error)
    const effectiveReadonly = p.readonlyMode === true || roRes.value
    const effectiveDryRun = p.dryRunMode === true || dryRes.value
    const effectiveUseTestDb = p.useTestDbMode === true || testDbRes.value
    if (p.rawNestedCode !== null && p.rawNestedCode !== '' && Buffer.byteLength(p.rawNestedCode, 'utf-8') > 50 * 1024) {
        return makeNestedError('Code exceeds maximum length of 51200 bytes', 'SECURITY_VIOLATION')
    }
    const narrowed = resolveNestedNarrowedScope(
        p.argRec, p.pinnedWorkspace, p.pinnedProjectNumber, p.projectRegistryRaw, preParsedContext
    )
    const isolation = buildIsolationOverrides(p.argRec, p.timeoutMs, p.maxResultSize, narrowed, autoVerRes.value, preParsedContext)
    const fastPathRpcOverrides = buildFastPathRpcOverrides(
        p, narrowed, effectiveReadonly, effectiveDryRun, effectiveUseTestDb, isolation
    )
    assertLifecycleActive(p.executionLifecycle)
    const shortcutTimeoutMs = isolation?.timeoutMs ?? p.timeoutMs
    const shortcutMaxResult = isolation?.maxResultSize ?? p.maxResultSize
    const shortcut = await runWithNestedRpcOverrides(fastPathRpcOverrides, () =>
        raceWithSandboxTimeout(
            tryDispatchNestedShortcut({
                arg: p.arg, argRec: p.argRec, rawNestedCode: p.rawNestedCode, narrowed,
                pinnedWorkspace: p.pinnedWorkspace, pinnedProjectNumber: p.pinnedProjectNumber,
                effectiveReadonly, effectiveDryRun, effectiveUseTestDb, shimMj: p.shimMj,
                runIsolatedNestedCode: p.runIsolatedNestedCode, isolation, healingEnabled: p.healingEnabled,
                currentDepth: p.currentDepth, preParsedContext,
            }),
            shortcutTimeoutMs,
            p.activeTimers
        )
    )
    assertLifecycleActive(p.executionLifecycle)
    if (shortcut.handled) return enforceNestedResultLimit(shortcut.value, shortcutMaxResult, p.healingEnabled !== false)

    const compiled = validateAndWrapNestedCode(shortcut.codeToExec, shortcut.isQueryOnlyArg, p.healingEnabled !== false)
    if (!compiled.ok) return compiled.errorResult
    const currentVmCtx = p.vmContextRef.current
    if (currentVmCtx === undefined) return makeNestedError('No code was executed')

    const escalates =
        (effectiveReadonly && p.readonlyMode !== true) ||
        (effectiveDryRun && p.dryRunMode !== true) ||
        (effectiveUseTestDb && p.useTestDbMode !== true)
    if (escalates || isolation !== undefined) {
        const escalatedOverrides: NestedExecIsolationOverrides | undefined =
            p.currentDepth > 0 || isolation !== undefined
                ? { ...(isolation ?? {}), nestedDepth: p.currentDepth }
                : undefined
        return p.runIsolatedNestedCode(
            compiled.wrapped, effectiveReadonly, effectiveDryRun, effectiveUseTestDb, escalatedOverrides
        )
    }
    return runFastPathNestedVm(p, compiled.wrapped, currentVmCtx, fastPathRpcOverrides)
}

async function runFastPathNestedVm(
    p: ExecuteValidatedNestedParams,
    wrapped: string,
    currentVmCtx: vm.Context,
    fastPathRpcOverrides: ScopedRpcOverrides | undefined
): Promise<unknown> {
    assertLifecycleActive(p.executionLifecycle)
    const rawResult: unknown = await runWithNestedRpcOverrides(fastPathRpcOverrides, () =>
        fastPathDepthStorage.run(p.currentDepth + 1, () =>
            raceWithSandboxTimeout<unknown>(
                Promise.resolve(
                    getOrCompileVmScript(wrapped).runInContext(currentVmCtx, { timeout: p.timeoutMs })
                ),
                p.timeoutMs,
                p.activeTimers
            )
        )
    )
    return enforceNestedResultLimit(rawResult, p.maxResultSize, p.healingEnabled !== false)
}

/**
 * Builds the sandboxed nested `executeCode` dispatcher enforcing pinned scope,
 * readonly/dryRun/useTestDb invariants, and code-security checks before `vm.runInContext`.
 */
export function createSandboxExecutor(options: SandboxExecutorOptions): (...args: unknown[]) => Promise<unknown> {
    const {
        shimMj, vmContextRef, timeoutMs, maxResultSize, readonlyMode, dryRunMode, useTestDbMode,
        pinnedWorkspaceRaw, pinnedProjectRaw, projectRegistryRaw, runIsolatedNestedCode, activeTimers,
        executionLifecycle, healingEnabled, nestedDepth,
    } = options
    const baseDepth = nestedDepth ?? 0
    const pinnedWorkspace =
        typeof pinnedWorkspaceRaw === 'string' && pinnedWorkspaceRaw.trim() !== '' && pinnedWorkspaceRaw.trim() !== '*'
            ? pinnedWorkspaceRaw.trim()
            : undefined
    const pinnedProjectNumber =
        typeof pinnedProjectRaw === 'number' && Number.isSafeInteger(pinnedProjectRaw) && pinnedProjectRaw > 0
            ? pinnedProjectRaw
            : undefined

    return async (...rawArgs: unknown[]): Promise<unknown> => {
        assertLifecycleActive(executionLifecycle)
        const currentDepth = Math.max(fastPathDepthStorage.getStore() ?? 0, baseDepth)
        if (currentDepth >= MAX_NESTED_FASTPATH_DEPTH) {
            throw new Error(
                `Nested executeCode exceeded maximum recursion depth of ${String(MAX_NESTED_FASTPATH_DEPTH)}`
            )
        }
        const snap = resolveSnapshottedNestedArgs(rawArgs)
        if ('error' in snap) return makeNestedError(snap.error)
        return runValidatedNestedCall({
            arg: snap.arg, argRec: snap.argRec, rawNestedCode: readExecutableCode(snap.arg),
            currentDepth, timeoutMs, maxResultSize, readonlyMode, dryRunMode, useTestDbMode,
            pinnedWorkspace, pinnedProjectNumber, projectRegistryRaw, shimMj, vmContextRef,
            runIsolatedNestedCode, activeTimers, executionLifecycle, healingEnabled,
        })
    }
}
