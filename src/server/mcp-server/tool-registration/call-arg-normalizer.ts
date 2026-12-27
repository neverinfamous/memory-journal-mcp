import {
    DUMMY_DIR_LIST_TOOL_NAMES,
    DUMMY_FILE_VIEW_TOOL_NAMES,
    DUMMY_GET_PROMPT_TOOL_NAMES,
    DUMMY_GREP_SEARCH_TOOL_NAMES,
    DUMMY_SQL_EXECUTION_TOOL_NAMES,
    projectAliasTarget,
} from '../../../handlers/tools/core/dummy-healing.js'
import {
    isPromptDispatchToolName,
    promoteGetPromptArgAliases,
} from '../../../audit/audit-prompt-codemode-scope.js'
import { applyArgInterceptions } from '../../../handlers/tools/arg-interceptions.js'
import {
    captureActiveProjectRegistryState,
    restoreActiveProjectRegistryState,
    setActiveProjectRegistry,
    WORKSPACE_ONLY_NO_PROJECT_NUMBER_TOOLS,
} from '../../../codemode/normalizers/project-alias-helpers.js'
import type { BriefingConfig } from '../../../handlers/resources/shared.js'
import type { ToolHandlerConfig } from '../../../types/index.js'
import { logAgentIssue } from '../../../utils/issue-logger.js'
import { parseCanonicalPositiveInt } from '../../../utils/safe-positive-int.js'
import type { ServerRuntime } from '../../../utils/maintenance-lock.js'
import {
    findCanonicalRegistryKey,
    isEffectiveNetworkTransport,
    loadProjectRegistryFromConfig,
} from '../../../utils/workspace-resolver.js'
import type { ServerOptions } from '../types.js'
import { formatTokenEstimatedError, type ToolCallParams } from './call-interceptor-helpers.js'
import {
    isCreateWorkspaceScopeTool,
    resolveMcpCreateWorkspaceScope,
} from './create-scope-interceptor.js'
import type { resolveActiveBriefingConfig } from './register-tools-helpers.js'
import { ALREADY_HEALED_ARGS } from './healed-args-marker.js'
import { toSnakeCaseKey } from '../../../utils/snake-case-key.js'
import { deepCamelToSnake, FORBIDDEN_KEYS, isPlainRecord } from './call-arg-snake.js'

export { ALREADY_HEALED_ARGS, deepCamelToSnake }

const ALIASED_EXECUTE_CODE_NAMES = new Set([
    'mysql_execute_code',
    'mysqlExecuteCode',
    'execute_code',
    'executeCode',
    'mjExecuteCode',
    'mj_eval',
    'eval_code',
    'run_code',
    'exec_code',
    'code_execute',
])

const EXECUTE_CODE_TOOL_NAMES = new Set([
    'mj_execute_code',
    ...ALIASED_EXECUTE_CODE_NAMES,
    ...DUMMY_SQL_EXECUTION_TOOL_NAMES,
])
const GET_PROMPT_TOOL_NAMES = new Set(DUMMY_GET_PROMPT_TOOL_NAMES)

const ALIASED_LIST_PROJECTS_NAMES = new Set([
    'listProjects',
    'list-projects',
    'get_projects',
    'getProjects',
    'get-projects',
    'mj_list_projects',
    'mjListProjects',
    'mj_get_projects',
    'mjGetProjects',
    'mj_admin_list_projects',
    'mj_admin_get_projects',
])

const ALIASED_GET_PROJECT_NAMES = new Set([
    'getProject',
    'get-project',
    'mj_get_project',
    'mjGetProject',
    'mj_admin_get_project',
])

const ALIASED_GREP_SEARCH_NAMES = new Set(DUMMY_GREP_SEARCH_TOOL_NAMES)
const ALIASED_VIEW_FILE_NAMES = new Set(
    DUMMY_FILE_VIEW_TOOL_NAMES.filter((name) => name !== 'cat')
)
const ALIASED_LIST_DIR_NAMES = new Set(
    DUMMY_DIR_LIST_TOOL_NAMES.filter((name) => name !== 'ls' && name !== 'dir')
)

const EXECUTE_CODE_OPAQUE_KEYS = new Set(['context'])
const PROJECT_MUTATION_OPAQUE_KEYS = new Set(['audit_matchers'])

function resolveOpaqueTopLevelKeys(toolName: string | undefined): ReadonlySet<string> | undefined {
    if (toolName === undefined || toolName === '') return undefined
    if (EXECUTE_CODE_TOOL_NAMES.has(toolName)) return EXECUTE_CODE_OPAQUE_KEYS
    const canonical = toSnakeCaseKey(toolName)
    if (canonical === 'register_project' || canonical === 'update_project') {
        return PROJECT_MUTATION_OPAQUE_KEYS
    }
    return undefined
}

function isSingleSlashRepoSlug(value: string): boolean {
    if (
        value.includes('\\') ||
        value.startsWith('/') ||
        value.startsWith('./') ||
        value.startsWith('../') ||
        /^[A-Za-z]:/.test(value)
    ) {
        return false
    }
    const parts = value.split('/')
    return parts.length === 2 && parts[0] !== '' && parts[1] !== ''
}

function safeRegistryLookup(
    registry: Record<string, { path?: string | undefined; project_number?: number | undefined } | undefined>,
    key: string
): { path?: string | undefined; project_number?: number | undefined } | undefined {
    return Object.hasOwn(registry, key) && !FORBIDDEN_KEYS.has(key) ? registry[key] : undefined
}

function trimTrailingSeparators(value: string): string {
    let end = value.length
    while (end > 0) {
        const ch = value.charCodeAt(end - 1)
        if (ch !== 0x2f && ch !== 0x5c) break
        end--
    }
    return end === value.length ? value : value.slice(0, end)
}

function resolveRegistryCandidate(
    strVal: string,
    registry: Record<string, { path?: string | undefined; project_number?: number | undefined } | undefined>
): { canonicalKey: string; entry: { path?: string | undefined; project_number?: number | undefined } | undefined } {
    const trimmedPath = trimTrailingSeparators(strVal.trim())
    if (isSingleSlashRepoSlug(trimmedPath)) {
        const directSlugKey = findCanonicalRegistryKey(trimmedPath, registry)
        const canonicalKey = directSlugKey ?? trimmedPath
        return { canonicalKey, entry: safeRegistryLookup(registry, canonicalKey) }
    }
    const candidate =
        trimmedPath.includes('/') || trimmedPath.includes('\\')
            ? (trimmedPath.split(/[\\/]/).pop() ?? strVal)
            : trimmedPath || strVal
    const canonicalKey = findCanonicalRegistryKey(candidate, registry) ?? candidate
    return {
        canonicalKey,
        entry: safeRegistryLookup(registry, canonicalKey) ?? safeRegistryLookup(registry, strVal),
    }
}

const REPO_HINT_KEYS = ['repo', 'repo_name', 'repoName', 'repository'] as const
const PROJECT_HINT_KEYS = ['project', 'project_name', 'projectName'] as const

function pickNonEmptyHint(
    toolArgs: Record<string, unknown>,
    keys: readonly string[]
): string | undefined {
    for (const k of keys) {
        const v = toolArgs[k]
        if (typeof v === 'string' && v.trim() !== '') return v
    }
    return undefined
}

function resolveProjectNumberFromHint(
    toolArgs: Record<string, unknown>,
    projectRegistry: ServerOptions['projectRegistry'],
    suppressConfigFallback = false,
    skipProjectNumberInjection = false
): void {
    // [INVARIANT] A `repo`/`project` string is only a lookup hint: `project_number` is assigned
    // solely after it resolves to a valid positive integer. Unresolved hints never leak
    // into `project_number` as raw strings.
    let repoHint: string | undefined
    if (toolArgs['project_number'] === undefined) {
        const hasExplicitOwner =
            typeof toolArgs['owner'] === 'string' && toolArgs['owner'].trim() !== ''
        repoHint =
            (!hasExplicitOwner ? pickNonEmptyHint(toolArgs, REPO_HINT_KEYS) : undefined) ??
            pickNonEmptyHint(toolArgs, PROJECT_HINT_KEYS)
    }
    const rawProject = toolArgs['project_number']
    if (typeof rawProject === 'string') {
        const parsed = parseCanonicalPositiveInt(rawProject)
        if (parsed !== undefined) toolArgs['project_number'] = parsed
        return
    }
    if (repoHint === undefined) return
    const parsedHint = parseCanonicalPositiveInt(repoHint)
    if (parsedHint !== undefined) {
        if (!skipProjectNumberInjection) toolArgs['project_number'] = parsedHint
        return
    }

    const strVal = repoHint
    const registry =
        projectRegistry ?? (suppressConfigFallback ? undefined : loadProjectRegistryFromConfig())
    if (registry === undefined) return

    const { canonicalKey, entry } = resolveRegistryCandidate(strVal, registry)
    const rawWorkspace = toolArgs['workspace_id']
    const workspaceMissing = rawWorkspace === undefined
    const existingWorkspace =
        typeof rawWorkspace === 'string' && rawWorkspace.trim() !== ''
            ? (findCanonicalRegistryKey(rawWorkspace, registry) ?? rawWorkspace.trim())
            : undefined
    const sameWorkspace = existingWorkspace?.toLowerCase() === canonicalKey.toLowerCase()
    // A repo-name project_number may fill a missing workspace, not a different concrete one.
    // Explicit workspace `default` stays on that workspace.
    if (
        !skipProjectNumberInjection &&
        entry?.project_number !== undefined &&
        (workspaceMissing || sameWorkspace)
    ) {
        toolArgs['project_number'] = entry.project_number
    }
    if (workspaceMissing && entry !== undefined) {
        toolArgs['workspace_id'] = canonicalKey
    }
}

export function resolveToolNameAlias(currentName: string | undefined): string | undefined {
    if (currentName === undefined || currentName === '') return undefined
    if (ALIASED_EXECUTE_CODE_NAMES.has(currentName)) return 'mj_execute_code'
    if (currentName === 'create_entry_minimal') return 'create_entry'
    if (ALIASED_LIST_PROJECTS_NAMES.has(currentName)) return 'list_projects'
    if (ALIASED_GET_PROJECT_NAMES.has(currentName)) return 'get_project'
    if (ALIASED_GREP_SEARCH_NAMES.has(currentName)) return 'grep_search'
    if (ALIASED_VIEW_FILE_NAMES.has(currentName)) return 'view_file'
    if (ALIASED_LIST_DIR_NAMES.has(currentName)) return 'list_dir'
    return undefined
}

function applyToolNameAlias(reqParams: ToolCallParams, toolArgs: Record<string, unknown>): void {
    const aliased = resolveToolNameAlias(reqParams.name)
    if (aliased === undefined) return
    if (reqParams.name === 'create_entry_minimal' && toolArgs['entry_type'] === undefined) {
        toolArgs['entry_type'] = 'personal_reflection'
    }
    reqParams.name = aliased
}

const PROJECT_REGISTRY_TOOL_NAMES = new Set([
    'get_project',
    'list_projects',
    'register_project',
    'update_project',
    'delete_project',
])

function shouldSkipProjectHintInjection(toolName: string | undefined): boolean {
    if (toolName === undefined || toolName === '') return false
    return (
        PROJECT_REGISTRY_TOOL_NAMES.has(toolName) ||
        isPromptDispatchToolName(toolName) ||
        projectAliasTarget(toolName) !== undefined
    )
}

function isServerOptions(
    val: ServerOptions | ServerOptions['projectRegistry'] | undefined
): val is ServerOptions {
    return isPlainRecord(val) && 'transport' in val && typeof val['transport'] === 'string'
}

export function normalizeAndAliasToolCall(
    reqParams: ToolCallParams,
    optionsOrRegistry?: ServerOptions | ServerOptions['projectRegistry'],
    suppressConfigFallback = false
): void {
    if (!isPlainRecord(reqParams.arguments)) {
        return
    }
    const toolName = reqParams.name
    if (toolName !== undefined && GET_PROMPT_TOOL_NAMES.has(toolName)) {
        reqParams.arguments = promoteGetPromptArgAliases(reqParams.arguments)
        return
    }
    if (toolName !== undefined && isPromptDispatchToolName(toolName)) {
        return
    }
    const opaqueKeys = resolveOpaqueTopLevelKeys(toolName)
    const normalized = deepCamelToSnake(reqParams.arguments, 0, opaqueKeys)
    if (!isPlainRecord(normalized)) {
        return
    }
    reqParams.arguments = normalized
    applyToolNameAlias(reqParams, normalized)
    if (!shouldSkipProjectHintInjection(reqParams.name)) {
        const registry = isServerOptions(optionsOrRegistry)
            ? optionsOrRegistry.projectRegistry
            : optionsOrRegistry
        const isNetwork =
            isServerOptions(optionsOrRegistry) &&
            (optionsOrRegistry.transport === 'http' || optionsOrRegistry.statelessHttp === true)
        resolveProjectNumberFromHint(
            normalized,
            registry,
            isNetwork || suppressConfigFallback || isEffectiveNetworkTransport(),
            reqParams.name !== undefined && WORKSPACE_ONLY_NO_PROJECT_NUMBER_TOOLS.has(reqParams.name)
        )
    }
}

export function applyCreateWorkspaceScope(
    reqParams: ToolCallParams | undefined,
    customToolHandlerConfig: ToolHandlerConfig,
    liveBriefing: BriefingConfig,
    runtime: ServerRuntime
): void {
    if (
        reqParams === undefined ||
        !isCreateWorkspaceScopeTool(reqParams.name) ||
        !isPlainRecord(reqParams.arguments)
    ) {
        return
    }
    if (reqParams.name === 'create_entry' && reqParams.arguments['workspace_id'] !== undefined) {
        return
    }
    const needsConfigClone =
        customToolHandlerConfig.briefingConfig !== liveBriefing ||
        customToolHandlerConfig.runtime !== runtime ||
        (liveBriefing.projectRegistry !== undefined &&
            customToolHandlerConfig.projectRegistry !== liveBriefing.projectRegistry) ||
        (liveBriefing.defaultProjectNumber !== undefined &&
            customToolHandlerConfig.defaultProjectNumber !== liveBriefing.defaultProjectNumber) ||
        (liveBriefing.defaultWorkspaceId !== undefined &&
            customToolHandlerConfig.defaultWorkspaceId !== liveBriefing.defaultWorkspaceId)
    const resolverConfig = needsConfigClone
        ? {
              ...customToolHandlerConfig,
              briefingConfig: liveBriefing,
              runtime,
              ...(liveBriefing.projectRegistry !== undefined
                  ? { projectRegistry: liveBriefing.projectRegistry }
                  : {}),
              ...(liveBriefing.defaultProjectNumber !== undefined
                  ? { defaultProjectNumber: liveBriefing.defaultProjectNumber }
                  : {}),
              ...(liveBriefing.defaultWorkspaceId !== undefined
                  ? { defaultWorkspaceId: liveBriefing.defaultWorkspaceId }
                  : {}),
          }
        : customToolHandlerConfig
    resolveMcpCreateWorkspaceScope(reqParams.name, reqParams.arguments, resolverConfig)
}

function runArgInterceptionForCall(
    params: ToolCallParams,
    inputArg: unknown,
    projectRegistry?: ServerOptions['projectRegistry'],
    forceBindRegistry = false
): ReturnType<typeof formatTokenEstimatedError> | undefined {
    const toolName = params.name
    if (
        toolName === undefined ||
        toolName === '' ||
        GET_PROMPT_TOOL_NAMES.has(toolName) ||
        isPromptDispatchToolName(toolName)
    ) {
        return undefined
    }

    // [BOUNDARY] applyArgInterceptions must remain synchronous while the module-global registry slot is bound; forceBindRegistry blocks host fallback on network transports.
    const prevRegistryState = captureActiveProjectRegistryState()
    setActiveProjectRegistry(projectRegistry, forceBindRegistry)
    let intercept: ReturnType<typeof applyArgInterceptions>
    try {
        intercept = applyArgInterceptions(toolName, [inputArg])
    } finally {
        restoreActiveProjectRegistryState(prevRegistryState)
    }

    if ('error' in intercept) {
        const errorResult = intercept.error
        const errorMsg =
            typeof errorResult['error'] === 'string' ? errorResult['error'] : 'Validation Error'
        logAgentIssue({
            source: 'MCP',
            action: toolName,
            input: inputArg,
            error: errorMsg,
        })
        return formatTokenEstimatedError(errorResult, true)
    }

    const normalizedArgs = intercept.args?.[0]
    if (isPlainRecord(normalizedArgs)) {
        params.arguments = normalizedArgs
    }
    return undefined
}

/**
 * [INVARIANT]/[SIDE-EFFECT] Coerce/heal incoming MCP `tools/call` params in two passes (array unpacking
 * before interception) and mark normalized objects in `ALREADY_HEALED_ARGS`.
 */
export function healIncomingToolCallParams(
    params: ToolCallParams,
    options: ServerOptions,
    liveBriefing: ReturnType<typeof resolveActiveBriefingConfig>,
    runtimeNetworkTransport = false
): ReturnType<typeof formatTokenEstimatedError> | undefined {
    const isNetwork =
        options.transport === 'http' ||
        options.statelessHttp === true ||
        runtimeNetworkTransport ||
        isEffectiveNetworkTransport()
    const rawArgs: unknown = params.arguments
    if (
        rawArgs === undefined ||
        rawArgs === null ||
        (typeof rawArgs !== 'object' && !Array.isArray(rawArgs))
    ) {
        params.arguments = {}
    }

    if (Array.isArray(params.arguments)) {
        const errResp = runArgInterceptionForCall(
            params,
            params.arguments,
            liveBriefing.projectRegistry,
            isNetwork
        )
        if (errResp !== undefined) return errResp
    }
    normalizeAndAliasToolCall(params, liveBriefing.projectRegistry, isNetwork)
    const argsAfterNormalize = params.arguments
    const errResp = runArgInterceptionForCall(
        params,
        params.arguments,
        liveBriefing.projectRegistry,
        isNetwork
    )
    if (errResp !== undefined) return errResp
    if (isPlainRecord(params.arguments)) {
        if (params.arguments !== argsAfterNormalize && !shouldSkipProjectHintInjection(params.name)) {
            resolveProjectNumberFromHint(
                params.arguments,
                liveBriefing.projectRegistry,
                isNetwork,
                params.name !== undefined && WORKSPACE_ONLY_NO_PROJECT_NUMBER_TOOLS.has(params.name)
            )
        }
        ALREADY_HEALED_ARGS.add(params.arguments)
    }
    return undefined
}
