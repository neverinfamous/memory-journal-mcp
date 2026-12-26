import type { ToolDefinition } from '../../types/index.js'
import { METHOD_ALIASES } from '../api-constants.js'
import type { GroupApiRecord, ProjectRegistryProvider, RegistryOpsConfig } from './types.js'
import { toolNameToMethodName } from './group-factory.js'
import { isRecord } from '../normalizers/shared-utils.js'
import { runWithSilentTeamProbe } from '../rpc-context.js'
import { extractAutoRouteUseTestDb, normalizeAutoRouteArg } from './journal-auto-route-helpers.js'
import {
    createGetConfigFn,
    createRegisterProjectFn,
    createUpdateProjectFn,
    createDeleteProjectFn,
    createListProjectsFn,
    createGetProjectFn,
} from './project-registry-ops.js'

export interface ProjectAndTeamAliasDeps {
    core: GroupApiRecord
    search: GroupApiRecord
    admin: GroupApiRecord
    relationships: GroupApiRecord
    team: GroupApiRecord
    hasDispatcher: boolean
    registryProvider: ProjectRegistryProvider | undefined
    registryOpsConfig?: RegistryOpsConfig
    copyFnSchema: (source: unknown, wrapper: (...args: unknown[]) => unknown) => void
}

function replaceAliasedFn(
    groups: readonly GroupApiRecord[],
    originalFn: unknown,
    wrappedFn: (...args: unknown[]) => Promise<unknown>
): void {
    for (const group of groups) {
        for (const key of Object.keys(group)) {
            if (group[key] === originalFn) {
                group[key] = wrappedFn
            }
        }
    }
}

function checkProjectNameConflict(positionalName: string, options: Record<string, unknown>): Record<string, unknown> | undefined {
    const optName = options['name']
    if (optName !== undefined && optName !== positionalName) {
        return {
            success: false,
            error: `Conflicting project name: positional '${positionalName}' does not match options.name '${typeof optName === 'string' ? optName : JSON.stringify(optName)}'.`,
            code: 'VALIDATION_ERROR',
            category: 'validation',
            recoverable: true,
        }
    }
    return undefined
}

function wireProjectMutationWrappers(deps: ProjectAndTeamAliasDeps): void {
    const { core, search, admin, hasDispatcher, registryOpsConfig, copyFnSchema } = deps

    const existingRegisterProject = admin['registerProject']
    const existingUpdateProject = admin['updateProject']
    const existingDeleteProject = admin['deleteProject']

    if (typeof existingRegisterProject === 'function') {
        const fallbackRegister = hasDispatcher
            ? undefined
            : createRegisterProjectFn(core, undefined, registryOpsConfig)
        const wrappedRegister = async (...args: unknown[]): Promise<unknown> => {
            if (isRecord(args[0])) return await existingRegisterProject(args[0])
            if (typeof args[0] === 'string') {
                if (isRecord(args[1])) {
                    const conflict = checkProjectNameConflict(args[0], args[1])
                    if (conflict !== undefined) return conflict
                    return await existingRegisterProject({ ...args[1], name: args[0] })
                }
                return await existingRegisterProject({
                    name: args[0],
                    absolute_path: typeof args[1] === 'string' ? args[1] : '',
                    ...(args[2] !== undefined && args[2] !== null ? { project_number: args[2] } : {}),
                })
            }
            if (fallbackRegister === undefined) return await existingRegisterProject({})
            return await fallbackRegister(...args)
        }
        copyFnSchema(existingRegisterProject, wrappedRegister)
        admin['registerProject'] = wrappedRegister
        replaceAliasedFn([admin, core, search], existingRegisterProject, wrappedRegister)
    }
    if (typeof existingUpdateProject === 'function') {
        const fallbackUpdate = hasDispatcher
            ? undefined
            : createUpdateProjectFn(undefined, registryOpsConfig)
        const wrappedUpdate = async (...args: unknown[]): Promise<unknown> => {
            if (isRecord(args[0])) return await existingUpdateProject(args[0])
            if (typeof args[0] === 'string') {
                if (isRecord(args[1])) {
                    const conflict = checkProjectNameConflict(args[0], args[1])
                    if (conflict !== undefined) return conflict
                    return await existingUpdateProject({ ...args[1], name: args[0] })
                }
                return await existingUpdateProject({
                    name: args[0],
                    ...(typeof args[1] === 'string' && args[1] !== '' ? { new_name: args[1] } : {}),
                    ...(typeof args[2] === 'string' && args[2] !== '' ? { absolute_path: args[2] } : {}),
                    ...(args[3] !== undefined && args[3] !== null ? { project_number: args[3] } : {}),
                })
            }
            if (fallbackUpdate === undefined) return await existingUpdateProject({})
            return await fallbackUpdate(...args)
        }
        copyFnSchema(existingUpdateProject, wrappedUpdate)
        admin['updateProject'] = wrappedUpdate
        replaceAliasedFn([admin, core, search], existingUpdateProject, wrappedUpdate)
    }
    if (typeof existingDeleteProject === 'function') {
        const fallbackDelete = hasDispatcher
            ? undefined
            : createDeleteProjectFn(registryOpsConfig)
        const wrappedDelete = async (...args: unknown[]): Promise<unknown> => {
            if (isRecord(args[0])) return await existingDeleteProject(args[0])
            if (typeof args[0] === 'string') return await existingDeleteProject({ name: args[0] })
            if (fallbackDelete === undefined) return await existingDeleteProject({})
            return await fallbackDelete(...args)
        }
        copyFnSchema(existingDeleteProject, wrappedDelete)
        admin['deleteProject'] = wrappedDelete
        replaceAliasedFn([admin, core, search], existingDeleteProject, wrappedDelete)
    }
}

function disabledToolStub(toolName: string): () => Promise<unknown> {
    return (): Promise<unknown> =>
        Promise.resolve({
            success: false,
            error: `Tool '${toolName}' is disabled by the active --tool-filter configuration.`,
            code: 'TOOL_DISABLED',
            category: 'authorization',
            recoverable: false,
        })
}

function resolveGetConfigFn(
    hasDispatcher: boolean,
    existingListProjects: unknown,
    listProjectsFn: (...args: unknown[]) => Promise<unknown>,
    registryProvider: ProjectRegistryProvider | undefined,
    registryOpsConfig: RegistryOpsConfig | undefined
): (...args: unknown[]) => Promise<unknown> {
    if (!hasDispatcher) return createGetConfigFn(registryProvider, registryOpsConfig)
    if (typeof existingListProjects !== 'function') return disabledToolStub('list_projects')
    // [INVARIANT] Route through listProjectsFn so --tool-filter, OAuth scopes, and AuditInterceptor apply identically.
    return async (): Promise<unknown> => {
        const res = await listProjectsFn({})
        if (isRecord(res) && res['success'] === false) return res
        const registryPayload = isRecord(res) ? (res['items'] ?? res['projects']) : res
        return { PROJECT_REGISTRY: registryPayload, dbPath: 'memory://internal' }
    }
}

function wireProjectQueryAndTeamAliases(deps: ProjectAndTeamAliasDeps): void {
    const { core, search, admin, team, hasDispatcher, registryProvider, registryOpsConfig, copyFnSchema } = deps
    const existingListProjects = admin['listProjects']
    const existingGetProject = admin['getProject']
    const fallbackListProjectsFn = createListProjectsFn(registryProvider, registryOpsConfig)

    let listProjectsFn: (...args: unknown[]) => Promise<unknown>
    if (hasDispatcher) {
        if (typeof existingListProjects === 'function') {
            const wrappedListProjects = async (...args: unknown[]): Promise<unknown> => {
                if (isRecord(args[0])) return await existingListProjects(args[0])
                return await existingListProjects({})
            }
            copyFnSchema(existingListProjects, wrappedListProjects)
            listProjectsFn = wrappedListProjects
        } else {
            listProjectsFn = disabledToolStub('list_projects')
        }
    } else {
        listProjectsFn = fallbackListProjectsFn
    }

    let getProjectFn: (...args: unknown[]) => Promise<unknown>
    if (hasDispatcher) {
        if (typeof existingGetProject === 'function') {
            const wrappedGetProject = async (...args: unknown[]): Promise<unknown> => {
                if (isRecord(args[0])) return await existingGetProject(args[0])
                if (typeof args[0] === 'string') return await existingGetProject({ name: args[0] })
                if (typeof args[0] === 'number') return await existingGetProject({ project_number: args[0] })
                return await existingGetProject({})
            }
            copyFnSchema(existingGetProject, wrappedGetProject)
            getProjectFn = wrappedGetProject
        } else {
            getProjectFn = disabledToolStub('get_project')
        }
    } else {
        getProjectFn = createGetProjectFn(fallbackListProjectsFn)
    }

    for (const grp of [core, search, admin]) {
        grp['listProjects'] = listProjectsFn
        grp['list_projects'] = listProjectsFn
        grp['getProjects'] = listProjectsFn
        grp['getProject'] = getProjectFn
        grp['get_project'] = getProjectFn
    }
    core['searchProjects'] = listProjectsFn
    search['searchProjects'] = listProjectsFn

    const getConfigFn = resolveGetConfigFn(
        hasDispatcher,
        existingListProjects,
        listProjectsFn,
        registryProvider,
        registryOpsConfig
    )
    admin['getConfig'] = getConfigFn
    core['getConfig'] = getConfigFn

    if (team['teamDeleteEntry']) {
        team['deleteEntry'] = team['teamDeleteEntry']
        team['delete'] = team['teamDeleteEntry']
    }
    if (team['teamUpdateEntry']) {
        team['updateEntry'] = team['teamUpdateEntry']
        team['update'] = team['teamUpdateEntry']
    }
    if (team['teamCreateEntry']) {
        team['createEntry'] = team['teamCreateEntry']
        team['create'] = team['teamCreateEntry']
    }
}

interface TeamAutoRouteOptions {
    primaryGroup: GroupApiRecord
    aliasGroups?: readonly GroupApiRecord[]
    primaryMethod: string
    snakeMethod: string
    teamFn: GroupApiRecord[string] | undefined
    suggestionHint: string
    allowPositionalEntryId?: boolean
    buildTeamArgs: (args: Record<string, unknown>) => Record<string, unknown> | null
    copyFnSchema: (source: unknown, wrapper: (...args: unknown[]) => unknown) => void
}

// [INVARIANT] Explicit `source` suppresses silent personal-to-team fallback; fallback matches RESOURCE_NOT_FOUND + opts.suggestionHint wording.
function wrapTeamAutoRoute(opts: TeamAutoRouteOptions): void {
    const primaryFn = opts.primaryGroup[opts.primaryMethod]
    const teamFn = opts.teamFn
    if (typeof primaryFn !== 'function' || typeof teamFn !== 'function') return

    const wrapped = async (...args: unknown[]): Promise<unknown> => {
        const firstArg = args.length === 1 && isRecord(args[0]) ? args[0] : undefined
        if (firstArg?.['source'] !== undefined) {
            return await primaryFn(...args)
        }
        const res = await runWithSilentTeamProbe(() => primaryFn(...args))
        if (
            isRecord(res) &&
            res['success'] === false &&
            res['code'] === 'RESOURCE_NOT_FOUND' &&
            typeof res['suggestion'] === 'string' &&
            res['suggestion'].includes(opts.suggestionHint)
        ) {
            const normalized = normalizeAutoRouteArg(args, opts.allowPositionalEntryId === true)
            if (normalized !== null && normalized['source'] === undefined) {
                const rawUseTestDb = extractAutoRouteUseTestDb(normalized)
                const teamArgs = opts.buildTeamArgs(normalized)
                if (teamArgs !== null) {
                    const teamRes = await teamFn({
                        ...teamArgs,
                        ...(rawUseTestDb !== undefined ? { use_test_db: rawUseTestDb } : {}),
                    })
                    if (isRecord(teamRes) && teamRes['success'] !== false) {
                        return { ...teamRes, _healed: { routedTo: 'team' } }
                    }
                }
            }
        }
        return res
    }
    opts.copyFnSchema(primaryFn, wrapped)
    opts.primaryGroup[opts.primaryMethod] = wrapped
    if (opts.primaryGroup[opts.snakeMethod] !== undefined) {
        opts.primaryGroup[opts.snakeMethod] = wrapped
    }
    replaceAliasedFn([opts.primaryGroup, ...(opts.aliasGroups ?? [])], primaryFn, wrapped)
}

function wireSilentTeamFallbackRouting(deps: ProjectAndTeamAliasDeps): void {
    const { core, search, admin, relationships, team, copyFnSchema } = deps
    wrapTeamAutoRoute({
        primaryGroup: core,
        aliasGroups: [search, admin, relationships],
        primaryMethod: 'getEntryById',
        snakeMethod: 'get_entry_by_id',
        teamFn: team['teamGetEntryById'],
        suggestionHint: 'team_get_entry_by_id',
        allowPositionalEntryId: true,
        copyFnSchema,
        buildTeamArgs: (p) => ({
            entry_id: p['entry_id'],
            ...(p['include_relationships'] !== undefined
                ? { include_relationships: p['include_relationships'] }
                : {}),
            ...(p['session_id'] !== undefined ? { session_id: p['session_id'] } : {}),
            ...(p['workspace_id'] !== undefined ? { workspace_id: p['workspace_id'] } : {}),
            ...(p['project_number'] !== undefined ? { project_number: p['project_number'] } : {}),
        }),
    })
    wrapTeamAutoRoute({
        primaryGroup: relationships,
        aliasGroups: [core, search, admin],
        primaryMethod: 'visualizeRelationships',
        snakeMethod: 'visualize_relationships',
        teamFn: team['teamVisualizeRelationships'],
        suggestionHint: 'team_visualize_relationships',
        allowPositionalEntryId: true,
        copyFnSchema,
        buildTeamArgs: (p) => {
            const tagsVal = p['tags']
            if (Array.isArray(tagsVal) && tagsVal.length > 1) return null
            const firstTag =
                Array.isArray(tagsVal) && typeof tagsVal[0] === 'string'
                    ? tagsVal[0]
                    : typeof p['tag'] === 'string'
                      ? p['tag']
                      : undefined
            const relType = p['relationship_type'] ?? p['relationshipType']
            const includeContent = p['include_content'] ?? p['includeContent']
            return {
                ...(p['entry_id'] !== undefined ? { entry_id: p['entry_id'] } : {}),
                ...(firstTag !== undefined ? { tag: firstTag } : {}),
                ...(relType !== undefined ? { relationship_type: relType } : {}),
                ...(p['depth'] !== undefined ? { depth: p['depth'] } : {}),
                ...(p['limit'] !== undefined ? { limit: p['limit'] } : {}),
                ...(includeContent !== undefined ? { include_content: includeContent } : {}),
                ...(p['format'] !== undefined ? { format: p['format'] } : {}),
                ...(p['session_id'] !== undefined ? { session_id: p['session_id'] } : {}),
                ...(p['workspace_id'] !== undefined ? { workspace_id: p['workspace_id'] } : {}),
                ...(p['project_number'] !== undefined ? { project_number: p['project_number'] } : {}),
            }
        },
    })
}

/** Wires positional project management wrappers, project listing helpers, and team aliases. */
export function wireProjectAndTeamAliasesHelper(deps: ProjectAndTeamAliasDeps): void {
    wireProjectMutationWrappers(deps)
    wireProjectQueryAndTeamAliases(deps)
    wireSilentTeamFallbackRouting(deps)
}

function collectGroupObjectSchemas(
    val: Record<string, unknown>,
    fnSchemas: WeakMap<object, string>
): Record<string, string> | undefined {
    const out: Record<string, string> = {}
    let hasEntries = false
    for (const [mName, mVal] of Object.entries(val)) {
        if (typeof mVal !== 'function') continue
        const s = fnSchemas.get(mVal)
        if (s !== undefined) {
            out[mName] = s
            hasEntries = true
        }
    }
    return hasEntries ? out : undefined
}

export interface SandboxSchemaDeps {
    toolsByGroup: Map<string, ToolDefinition[]>
    bindings: Record<string, unknown>
    fnSchemas: WeakMap<object, string>
    getToolSchemaString: (tool: ToolDefinition) => string
    healingEnabled?: boolean
}

/** Builds schema help maps across registered tool groups, aliases, and sandbox bindings. */
export function buildSandboxSchemasMap(deps: SandboxSchemaDeps): Record<string, Record<string, string>> {
    const { toolsByGroup, bindings, fnSchemas, getToolSchemaString, healingEnabled = true } = deps
    const schemas: Record<string, Record<string, string>> = {}
    for (const [groupName, tools] of toolsByGroup.entries()) {
        const groupSchemas: Record<string, string> = {}
        for (const tool of tools) {
            const methodName = toolNameToMethodName(tool.name, groupName)
            const typeStr = getToolSchemaString(tool)
            groupSchemas[methodName] = typeStr
            if (tool.name !== methodName) groupSchemas[tool.name] = typeStr
        }
        const aliases = healingEnabled ? METHOD_ALIASES[groupName] : undefined
        if (aliases) {
            for (const [aliasName, canonicalName] of Object.entries(aliases)) {
                if (groupSchemas[canonicalName] !== undefined) groupSchemas[aliasName] = groupSchemas[canonicalName]
            }
        }
        schemas[groupName] = groupSchemas
    }

    for (const [key, val] of Object.entries(bindings)) {
        if (typeof val === 'function') {
            const s = fnSchemas.get(val)
            if (s !== undefined) (schemas['_topLevel'] ??= {})[key] = s
            continue
        }
        if (!isRecord(val)) continue
        const groupEntries = collectGroupObjectSchemas(val, fnSchemas)
        if (groupEntries !== undefined) {
            schemas[key] = { ...schemas[key], ...groupEntries }
        }
    }
    return schemas
}
