import type { ToolDefinition, ToolContext, ProjectRegistryEntry } from '../../../types/index.js'
import { logger } from '../../../utils/logger.js'
import { formatHandlerError } from '../../../utils/error-helpers.js'
import {
    generateFenceNonce,
    isValidFenceNonce,
    sanitizeErrorForLogging,
} from '../../../utils/security-utils.js'
import { getRequestContext, requestContextStorage } from '../../../utils/request-context.js'
import { getAuthContext } from '../../../auth/auth-context.js'
import { ConfigurationError, ValidationError } from '../../../types/errors.js'
import {
    isEffectiveNetworkTransport,
    loadProjectRegistryFromConfig,
    resolveEffectiveProjectRegistry,
} from '../../../utils/workspace-resolver.js'
import {
    captureActiveProjectRegistryState,
    restoreActiveProjectRegistryState,
    setActiveProjectRegistry,
    setFallbackProjectRegistryLoader,
} from '../../../codemode/normalizers/project-alias-helpers.js'
import type { SandboxResult } from '../../../codemode/types.js'

// [SIDE-EFFECT] Wires the config-backed fallback registry loader into project-alias-helpers.ts at load time to break circular imports.
setFallbackProjectRegistryLoader(loadProjectRegistryFromConfig)

import { ExecuteCodeSchema, ExecuteCodeSchemaMcp } from './schemas.js'
import { getOrCreateCodemodeBundle, getSandboxPool, getSecurityManager } from './singleton-state.js'
import { runWithCodemodeInvocation } from './invocation-store.js'
import { healCodeModeScript, healTemplateBackticksOnRuntimeError, isValidJsScript } from './code-healer.js'
import {
    extractAndRecoverJsonCode,
    extractAndRecoverEntryCode,
    extractFuzzyEntryControlFlags,
} from './json-entry-recovery.js'
import { extractAndRecoverSqlCode, extractAndRecoverPreparedStatementCode } from './sql-recovery.js'
import { resolveExecutionPayload, buildSandboxUserContext, type ExecuteCodeInput } from './payload-synthesizer.js'
import { firstNonBlankString, collectRecoveryContainerFlags, resolveNestedControlFlags } from './json-entry-scope.js'
import { isRecord } from '../../../codemode/normalizers/shared-utils.js'
import { resolveCodeModeSessionContext } from './secure-dispatcher.js'
import { validateRawPayloadSize } from './payload-byte-bounds.js'
import { isFilterEffectivelyReadOnly } from '../../../filtering/tool-filter.js'
import { CODEMODE } from '../../../utils/annotations.js'
import {
    collectAndValidateCodeModeControlFlags,
    isSynthesizedMutatingCode,
} from './session-alias-conflicts.js'

export {
    healCodeModeScript,
    extractAndRecoverJsonCode,
    extractAndRecoverEntryCode,
    extractAndRecoverSqlCode,
    extractAndRecoverPreparedStatementCode,
}

const DROPPED_CONTEXT_ACCESS_RE = /\b(?:context|ctx)\s*(?:\.|\[)/
const DROPPED_CONTEXT_ERROR_RE =
    /(?:is not iterable|cannot read propert|cannot destructure|is not a function|is undefined)/i

function isDroppedNullContext(rawContext: unknown): 'null' | '[null]' | null {
    if (rawContext === null) return 'null'
    if (Array.isArray(rawContext) && rawContext.length > 0 && rawContext.every((item) => item === null)) {
        return '[null]'
    }
    return null
}

function enrichDroppedContextError(
    rawError: string,
    rawContext: unknown,
    executionCode: string,
    healingEnabled: boolean
): string {
    if (!healingEnabled) return rawError
    const droppedKind = isDroppedNullContext(rawContext)
    if (droppedKind === null) return rawError
    if (!DROPPED_CONTEXT_ACCESS_RE.test(executionCode) || !DROPPED_CONTEXT_ERROR_RE.test(rawError)) {
        return rawError
    }
    return (
        `🛠️ AUTONOMOUS HEALING: \`context\` arrived as ${droppedKind} (the MCP client serializer dropped or null-coerced the nested value). ` +
        `Pass nested objects/arrays as a JSON string in \`context\` (Code Mode auto-parses JSON strings into \`context.*\`) or inline the data in \`code\`. ` +
        `Original error: ${rawError}`
    )
}

function isRecoverableSyntaxError(errorMessage: string): boolean {
    const errLower = errorMessage.toLowerCase()
    return (
        errLower.includes('syntax error') ||
        errLower.includes('is not a function') ||
        errLower.includes('unexpected token') ||
        errLower.includes('unexpected identifier') ||
        errLower.includes('missing ) after argument list') ||
        errLower.includes('is not valid json') ||
        errLower.includes('[object object]')
    )
}

interface RecoveryRunOptions {
    pool: ReturnType<typeof getSandboxPool>
    securityManager: ReturnType<typeof getSecurityManager>
    executionCode: string
    originalCode: string | undefined
    apiBindings: Record<string, unknown>
    schemas: Record<string, Record<string, string>>
    timeoutMs: number | undefined
    userContext: Record<string, unknown>
    isSandboxReadonly: boolean
    isDryRun: boolean
    useTestDb: boolean
    sessionId?: string | undefined
    requestedMaxResultSize: number | undefined
    maxToolInputElements?: number | undefined
    pinnedWorkspace?: string | undefined
    pinnedProject?: number | undefined
    sandboxProjectRegistry?: Record<string, unknown> | undefined
    healingEnabled: boolean
    projectRegistry?: Record<string, ProjectRegistryEntry> | undefined
    forceBindRegistry?: boolean | undefined
    rawParams?: unknown
    forbidMutatingRecovery?: boolean | undefined
    onRecoveredDryRun?: (() => void) | undefined
    getMutated: () => boolean
    resetMutated: () => void
}

function runWithScopedRegistry<T>(
    registry: Record<string, ProjectRegistryEntry> | undefined,
    forceBind: boolean,
    fn: () => T
): T {
    const prev = captureActiveProjectRegistryState()
    setActiveProjectRegistry(registry, forceBind)
    try {
        return fn()
    } finally {
        restoreActiveProjectRegistryState(prev)
    }
}

function extractJsonRecoveryControlFlags(
    rawInput: string,
    outerParams?: unknown
): ReturnType<typeof collectRecoveryContainerFlags> | undefined {
    const trimmed = rawInput.trim()
    const outerRec = isRecord(outerParams) ? outerParams : undefined
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        let parsed: unknown
        try {
            parsed = JSON.parse(trimmed)
        } catch {
            parsed = undefined
        }
        if (isRecord(parsed)) return collectRecoveryContainerFlags(parsed, outerRec)
    }
    const fuzzy = extractFuzzyEntryControlFlags(trimmed)
    if (fuzzy === undefined) return undefined
    const fuzzyRec: Record<string, unknown> = {
        ...(fuzzy.readonly !== undefined ? { readonly: fuzzy.readonly } : {}),
        ...(fuzzy.dryRun !== undefined ? { dry_run: fuzzy.dryRun } : {}),
        ...(fuzzy.useTestDb !== undefined ? { use_test_db: fuzzy.useTestDb } : {}),
    }
    return resolveNestedControlFlags(outerRec, fuzzyRec)
}

async function executeSandboxPoolWithOverrides(
    opts: RecoveryRunOptions,
    codeToRun: string,
    effectiveUseTestDb: boolean,
    overrides?: { readonly?: boolean; dryRun?: boolean; useTestDb?: boolean }
): Promise<SandboxResult> {
    opts.resetMutated()
    const nextUseTestDb = effectiveUseTestDb || overrides?.useTestDb === true
    const execPool = (): Promise<SandboxResult> =>
        opts.pool.execute(
            codeToRun, opts.apiBindings, opts.schemas, opts.timeoutMs, opts.userContext,
            opts.isSandboxReadonly || overrides?.readonly === true, opts.requestedMaxResultSize,
            {
                dryRunMode: opts.isDryRun || overrides?.dryRun === true,
                useTestDbMode: nextUseTestDb,
                maxToolInputElements: opts.maxToolInputElements,
                pinnedWorkspace: opts.pinnedWorkspace,
                pinnedProject: opts.pinnedProject,
                projectRegistry: opts.sandboxProjectRegistry,
                healingEnabled: opts.healingEnabled,
            }
        )
    const curCtx = getRequestContext()
    return nextUseTestDb && curCtx?.useTestDb !== true
        ? await requestContextStorage.run({ ...(curCtx ?? {}), useTestDb: true }, execPool)
        : await execPool()
}

async function runSandboxWithAutonomousRecovery(opts: RecoveryRunOptions): Promise<SandboxResult | undefined> {
    let execResult: SandboxResult | undefined
    const reqCtx = getRequestContext()
    const effectiveUseTestDb = opts.useTestDb || reqCtx?.useTestDb === true
    const hasSessionId = opts.sessionId !== undefined && opts.sessionId !== ''
    const needsFenceNonce = !isValidFenceNonce(reqCtx?.fenceNonce)
    const needsTestDbCtx = effectiveUseTestDb && reqCtx?.useTestDb !== true
    const needsSessCtx = hasSessionId && reqCtx?.sessionId !== opts.sessionId
    const needsNetCtx = opts.forceBindRegistry === true && reqCtx?.networkTransport !== true

    const executeAndRecover = async (): Promise<void> => {
        execResult = await executeSandboxPoolWithOverrides(opts, opts.executionCode, effectiveUseTestDb)
        if (opts.forbidMutatingRecovery === true || opts.getMutated() || !opts.healingEnabled || execResult.success || typeof execResult.error !== 'string') return
        if (!isRecoverableSyntaxError(execResult.error)) return
        const originalInput = opts.originalCode ?? opts.executionCode
        const isAlreadyValidJs = isValidJsScript(opts.executionCode)
        const recoveryFlags = isAlreadyValidJs
            ? undefined
            : extractJsonRecoveryControlFlags(originalInput, opts.rawParams)
        const effectiveReadonly = opts.isSandboxReadonly || recoveryFlags?.readonly === true
        const recoveredCode = runWithScopedRegistry(opts.projectRegistry, opts.forceBindRegistry === true, () =>
            isAlreadyValidJs
                ? healTemplateBackticksOnRuntimeError(opts.executionCode)
                : extractAndRecoverSqlCode(originalInput) ??
                  (!effectiveReadonly ? extractAndRecoverEntryCode(originalInput) : null) ??
                  extractAndRecoverJsonCode(originalInput) ??
                  healTemplateBackticksOnRuntimeError(opts.executionCode)
        )
        if (recoveredCode === null || recoveredCode === opts.executionCode) return
        if (effectiveReadonly && isSynthesizedMutatingCode(recoveredCode)) return
        // [BOUNDARY] Recovered code is re-validated before it ever runs.
        const retryValidation = opts.securityManager.validateCode(recoveredCode)
        if (!retryValidation.valid) {
            logger.warning('CODEMODE_RECOVERY_REJECTED', { errors: retryValidation.errors })
            return
        }
        if (recoveryFlags?.dryRun === true) opts.onRecoveredDryRun?.()
        logger.info('CODEMODE_AUTONOMOUS_RECOVERY', {
            originalError: execResult.error,
            recoveredBytes: Buffer.byteLength(recoveredCode, 'utf-8'),
        })
        execResult = await executeSandboxPoolWithOverrides(opts, recoveredCode, effectiveUseTestDb, recoveryFlags)
    }

    if (needsFenceNonce || needsTestDbCtx || needsSessCtx || needsNetCtx) {
        const nextRequestContext = {
            ...(reqCtx ?? {}),
            ...(needsFenceNonce ? { fenceNonce: generateFenceNonce() } : {}),
            ...(effectiveUseTestDb ? { useTestDb: true } : {}),
            ...(hasSessionId ? { sessionId: opts.sessionId } : {}),
            ...(opts.forceBindRegistry === true ? { networkTransport: true } : {}),
        }
        await requestContextStorage.run(nextRequestContext, executeAndRecover)
    } else {
        await executeAndRecover()
    }
    return execResult
}

const SANDBOX_EXECUTION_ERROR_FIELDS = {
    code: 'SANDBOX_EXECUTION_ERROR',
    category: 'internal',
    suggestion: 'Inspect the sandbox error message, fix any script/API issues, and retry.',
    recoverable: true,
} as const

function buildSecurityErrorResult(
    error: string,
    code = 'SECURITY_VIOLATION'
): Record<string, unknown> {
    return {
        success: false,
        error,
        code,
        category: 'validation',
        suggestion: 'Remove blocked patterns or disallowed APIs from the Code Mode script and retry.',
        recoverable: false,
        project_id: undefined,
        executionTimeMs: 0,
    }
}

function resolveCodeModeSessionAndTimeout(input: ExecuteCodeInput): {
    sessionId: string | undefined
    timeoutMs: number | undefined
} {
    return {
        sessionId: firstNonBlankString(input.session_id, input.sessionId),
        timeoutMs: input.timeout ?? input.timeout_ms ?? input.timeoutMs,
    }
}

async function executeSandboxedInvocation(options: {
    context: ToolContext
    securityManager: ReturnType<typeof getSecurityManager>
    input: ExecuteCodeInput
    executionCode: string
    sessionRes: Extract<Awaited<ReturnType<typeof resolveCodeModeSessionContext>>, { sessionContext: ToolContext }>
    timeoutMs: number | undefined
    readonlyRequested: boolean | undefined
    isDryRun: boolean
    useTestDb: boolean
    sessionId: string | undefined
    rawParams?: unknown
    forbidMutatingRecovery?: boolean | undefined
    onRecoveredDryRun?: (() => void) | undefined
}): Promise<SandboxResult | undefined> {
    const {
        context, securityManager, input, executionCode, sessionRes, timeoutMs,
        readonlyRequested, isDryRun, useTestDb, sessionId, rawParams, forbidMutatingRecovery, onRecoveredDryRun,
    } = options
    const { sessionContext, projectId, numericProjectId, workspaceId, explicitWorkspace, explicitProject } = sessionRes
    const { isSandboxReadonly, apiBindings, schemas } = getOrCreateCodemodeBundle(
        sessionContext,
        context,
        readonlyRequested
    )
    if (
        input.auto_version !== undefined &&
        input.autoVersion !== undefined &&
        input.auto_version !== input.autoVersion
    ) {
        throw new ValidationError("Conflicting values provided for 'auto_version' and 'autoVersion'.")
    }
    let mutatedDuringRun = false
    const {
        userContext,
        requestedMaxResultSize,
        pinnedWorkspace,
        pinnedProject,
        rawProjectRegistry,
        projectRegistry,
    } = buildSandboxUserContext(
        input,
        sessionContext,
        projectId,
        numericProjectId,
        workspaceId
    )
    const isNetwork = isEffectiveNetworkTransport(context.config?.runtime)
    return await runWithCodemodeInvocation(
        {
            sessionContext, projectId, workspaceId, explicitWorkspace, explicitProject, sessionId,
            autoVersion: input.auto_version ?? input.autoVersion ?? true,
            dryRun: isDryRun,
            projectRegistry: rawProjectRegistry,
            onMutatingDispatch: () => { mutatedDuringRun = true },
        },
        () =>
            runSandboxWithAutonomousRecovery({
                pool: getSandboxPool(), securityManager, executionCode,
                originalCode: input.code, apiBindings, schemas, timeoutMs,
                userContext, isSandboxReadonly, isDryRun, useTestDb, sessionId,
                requestedMaxResultSize, maxToolInputElements: context.config?.maxToolInputElements,
                pinnedWorkspace, pinnedProject, sandboxProjectRegistry: projectRegistry,
                healingEnabled: context.config?.agentHealing !== false && getRequestContext()?.agentHealing !== false,
                projectRegistry: rawProjectRegistry,
                forceBindRegistry: isNetwork,
                rawParams,
                forbidMutatingRecovery,
                onRecoveredDryRun,
                getMutated: () => mutatedDuringRun,
                resetMutated: () => { mutatedDuringRun = false },
            })
    )
}

async function executeCodeModeHandler(
    context: ToolContext,
    securityManager: ReturnType<typeof getSecurityManager>,
    params: unknown
): Promise<Record<string, unknown>> {
    const start = performance.now()
    try {
        if (context.config?.codemodeEnabled !== true) {
            throw new ConfigurationError('Code Mode is disabled in the server configuration.')
        }
        const clientId = getAuthContext()?.claims?.sub ?? context.auth?.sub ?? context.auth?.subject ?? 'default'
        if (!securityManager.checkRateLimit(clientId)) {
            return buildSecurityErrorResult('Rate limit exceeded: Maximum code executions per minute reached.')
        }
        const sizeErr = validateRawPayloadSize(params, securityManager.getConfig().maxCodeLength, context.config?.maxToolInputElements)
        if (sizeErr !== null) return buildSecurityErrorResult(sizeErr)

        const input: ExecuteCodeInput = ExecuteCodeSchema.parse(params)
        const { readonlyRequested, isDryRun, useTestDb } =
            collectAndValidateCodeModeControlFlags(input, params)
        const { sessionId, timeoutMs } = resolveCodeModeSessionAndTimeout(input)
        const filterConfig = context.config?.filterConfig
        const isGlobalReadonly =
            filterConfig !== null && filterConfig !== undefined
                ? isFilterEffectivelyReadOnly(filterConfig)
                : false
        const effectiveReadonly = readonlyRequested || isGlobalReadonly
        const healingEnabled = context.config?.agentHealing !== false && getRequestContext()?.agentHealing !== false
        const isNetwork = isEffectiveNetworkTransport(context.config?.runtime)
        const effectivePreRegistry = resolveEffectiveProjectRegistry(
            context.config?.projectRegistry,
            context.config?.runtime,
            context.config?.allowedIoRoots
        )
        // [INVARIANT] Pre-session payload recovery must run under the network-filtered registry before resolveCodeModeSessionContext.
        const payloadRes = runWithScopedRegistry(effectivePreRegistry, isNetwork, () =>
            resolveExecutionPayload(input, params, healingEnabled, start, effectiveReadonly, true)
        )
        if ('earlyReturn' in payloadRes) return payloadRes.earlyReturn
        const executionCode = payloadRes.executionCode
        const finalReadonlyRequested = readonlyRequested || payloadRes.nestedFlags?.readonly === true
        const finalIsDryRun = isDryRun || payloadRes.nestedFlags?.dryRun === true
        const finalUseTestDb = useTestDb || payloadRes.nestedFlags?.useTestDb === true

        const validation = securityManager.validateCode(executionCode, healingEnabled)
        if (!validation.valid) return buildSecurityErrorResult(`Security validation failed: ${validation.errors.join(', ')}`)

        const sessionRes = await resolveCodeModeSessionContext(context, input)
        if ('errorResponse' in sessionRes) return sessionRes.errorResponse

        let recoveredDryRun = false
        const execResult = await executeSandboxedInvocation({
            context, securityManager, input, executionCode, sessionRes,
            timeoutMs,
            readonlyRequested: finalReadonlyRequested,
            isDryRun: finalIsDryRun,
            useTestDb: finalUseTestDb,
            sessionId,
            rawParams: params,
            forbidMutatingRecovery: payloadRes.fromQuerySource === true,
            onRecoveredDryRun: () => { recoveredDryRun = true },
        })
        const sanitizedError =
            typeof execResult?.error === 'string'
                ? sanitizeErrorForLogging(
                      enrichDroppedContextError(execResult.error, input.context, executionCode, healingEnabled)
                  )
                : execResult?.error
        const isSuccess = Boolean(execResult?.success)
        return {
            success: isSuccess,
            executionTimeMs: Math.round((performance.now() - start) * 100) / 100,
            result: execResult?.result,
            error: sanitizedError,
            ...(!isSuccess ? SANDBOX_EXECUTION_ERROR_FIELDS : {}),
            metrics: execResult?.metrics,
            simulated: finalIsDryRun || recoveredDryRun ? true : undefined,
            project_id: sessionRes.projectId,
        }
    } catch (err) {
        logger.error('CODEMODE_HANDLER_ERROR', { error: err })
        return { ...formatHandlerError(err) }
    }
}

export function getCodeModeTools(context: ToolContext): ToolDefinition[] {
    const securityManager = getSecurityManager()
    return [
        {
            name: 'mj_execute_code',
            title: 'Execute JS Code (Sandbox)',
            description:
                'Run arbitrary JavaScript to automate tasks in a secure sandbox. IMPORTANT: You MUST use the `mj` object (NOT `api`, `journal`, or `mcp`) to access tools. DO NOT use import() or require(); the `mj` tools are globally available in the sandbox. Available tools are mapped directly from MCP tool names, converted to camelCase (e.g., `create_entry` -> `mj.core.createEntry()`, `search_entries` -> `mj.search.searchEntries()`). Anti-Hallucination Hint: Use canonical `repo` as the top-level repository override parameter (`repo_name` is accepted only as a compatibility alias) and inspect unfamiliar schemas first via `return await mj.core.createEntry.schema()`. Execution limit: 30s. Network access (`fetch`) disabled. Example: `return await mj.search.searchEntries({ query: "PowerShell" })`',
            group: 'codemode',
            inputSchema: ExecuteCodeSchemaMcp,
            outputSchema: undefined,
            annotations: CODEMODE,
            handler: async (params: unknown) => executeCodeModeHandler(context, securityManager, params),
        },
    ]
}
