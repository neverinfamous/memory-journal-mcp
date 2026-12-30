import type { CliCommandLike, ConfigResolver } from '../utils/config-resolver.js'
import { logger } from '../utils/logger.js'
import {
    PROJECT_KEY_CONTROL_CHAR_RE,
    filterRegistryForNetworkTransport,
    isForbiddenProjectKey,
    mergeLiveAndDiskRegistry,
    stripRemovedNetworkDefaultScope,
} from '../utils/project-registry-guards.js'
import { parsePositiveProjectNumber } from '../utils/safe-positive-int.js'
import { activeProjectRegistry, pairStoredScope } from '../utils/write-scope.js'
import type { ServerOptions } from '../server/mcp-server/types.js'
import type { CatchConfig } from './server-options-groups.js'
import { resolveRawWithWhitespaceEnvGuard } from './server-options-paths.js'
import {
    resolveUnconflictedDefaultProject,
    resolveUnconflictedDefaultWorkspace,
    validateProjectRegistryObject,
} from './server-options-parsers.js'

function resolveRawDefaultProjectCandidate(resolver: ConfigResolver): {
    raw: string | number | undefined
    rejectBlank: boolean
} {
    if (resolver.isCliProvided('defaultProject')) {
        return { raw: resolver.resolveStringOrNumber('defaultProject'), rejectBlank: true }
    }
    if (resolver.isCliProvided('defaultProjectNumber')) {
        return { raw: resolver.resolveStringOrNumber('defaultProjectNumber'), rejectBlank: true }
    }
    const rawEnv = (resolver.env ?? process.env)['DEFAULT_PROJECT_NUMBER']
    if (rawEnv !== undefined && rawEnv.trim() !== '') {
        return {
            raw: resolver.resolveStringOrNumber('defaultProject', 'DEFAULT_PROJECT_NUMBER'),
            rejectBlank: false,
        }
    }
    if (resolver.hasConfigFileKey('defaultProjectNumber')) {
        const cfgPrimary = resolver.resolveStringOrNumber('defaultProjectNumber')
        if (cfgPrimary !== undefined && cfgPrimary !== null) {
            return { raw: cfgPrimary, rejectBlank: true }
        }
    }
    if (resolver.hasConfigFileKey('defaultProject')) {
        return { raw: resolver.resolveStringOrNumber('defaultProject'), rejectBlank: true }
    }
    return { raw: undefined, rejectBlank: false }
}

export function resolveDefaultProjectNumberOption(
    resolver: ConfigResolver,
    catchConfig: CatchConfig
): number | undefined {
    return catchConfig(() => {
        const { raw, rejectBlank } = resolveRawDefaultProjectCandidate(resolver)
        if (raw === undefined || raw === null) return undefined
        const str = String(raw).trim()
        if (str === '') {
            if (rejectBlank) throw new Error('Invalid blank --default-project / defaultProjectNumber.')
            return undefined
        }
        const parsed = parsePositiveProjectNumber(str.replace(/^p/i, ''))
        if (parsed === undefined || !/^p?[1-9]\d*$/i.test(str)) {
            throw new Error(
                `Invalid defaultProjectNumber '${str}'. Expected a positive integer.`
            )
        }
        return parsed
    }, undefined)
}

function validateWorkspaceCandidate(
    raw: unknown,
    label: string,
    rejectBlank: boolean
): string | undefined {
    if (raw === undefined || raw === null) return undefined
    if (typeof raw !== 'string') {
        throw new Error(`Invalid ${label}: expected string, got ${typeof raw}.`)
    }
    const trimmed = raw.trim()
    if (trimmed === '') {
        if (rejectBlank) throw new Error(`Invalid ${label} '': cannot be empty or whitespace.`)
        return undefined
    }
    if (isForbiddenProjectKey(raw)) {
        throw new Error(`Invalid ${label} '${trimmed}': cannot be '*' or a reserved key.`)
    }
    return trimmed
}

function resolveWorkspaceFromCliEnvConfig(
    resolver: ConfigResolver,
    allowWorkspaceAsDefault: boolean
): string | undefined {
    if (allowWorkspaceAsDefault && resolver.isCliProvided('workspace')) {
        const ws = validateWorkspaceCandidate(resolver.resolve('workspace'), 'workspace', true)
        if (ws !== undefined) return ws
    }
    if (resolver.isCliProvided('defaultWorkspaceId')) {
        const cliDefWs = validateWorkspaceCandidate(resolver.resolve('defaultWorkspaceId'), 'defaultWorkspaceId', true)
        if (cliDefWs !== undefined) return cliDefWs
    }
    const rawEnv = (resolver.env ?? process.env)['DEFAULT_WORKSPACE_ID']
    if (rawEnv !== undefined && rawEnv !== '') {
        return validateWorkspaceCandidate(rawEnv, 'DEFAULT_WORKSPACE_ID', true)
    }
    if (resolver.hasConfigFileKey('defaultWorkspaceId')) {
        const cfgDefWs = validateWorkspaceCandidate(resolver.resolve('defaultWorkspaceId'), 'defaultWorkspaceId', true)
        if (cfgDefWs !== undefined) return cfgDefWs
    }
    if (allowWorkspaceAsDefault && resolver.hasConfigFileKey('workspace')) {
        const cfgWs = validateWorkspaceCandidate(resolver.resolve('workspace'), 'workspace', true)
        if (cfgWs !== undefined) return cfgWs
    }
    return undefined
}

/**
 * Resolve default workspace with strict CLI > Env > Config precedence:
 * `--workspace` (when allowed) -> `--default-workspace-id` -> `DEFAULT_WORKSPACE_ID` ->
 * `config.defaultWorkspaceId` -> `config.workspace` (when allowed).
 */
export function resolveDefaultWorkspaceIdOption(
    resolver: ConfigResolver,
    catchConfig: CatchConfig,
    allowWorkspaceAsDefault: boolean
): string | undefined {
    return catchConfig(() => resolveWorkspaceFromCliEnvConfig(resolver, allowWorkspaceAsDefault), undefined)
}

function pairConfiguredScope(
    catchConfig: CatchConfig,
    defaultWorkspaceId: string | undefined,
    defaultProjectNumber: number | undefined,
    projectRegistry: ServerOptions['projectRegistry'],
    suppressRegistryFallback = false
): { defaultWorkspaceId: string | undefined; defaultProjectNumber: number | undefined } {
    if (defaultWorkspaceId === undefined || defaultProjectNumber === undefined) {
        return { defaultWorkspaceId, defaultProjectNumber }
    }
    let nextWs: string | undefined = defaultWorkspaceId
    let nextProj: number | undefined = defaultProjectNumber
    catchConfig(() => {
        const paired = pairStoredScope(
            defaultWorkspaceId,
            defaultProjectNumber,
            activeProjectRegistry(projectRegistry, suppressRegistryFallback)
        )
        nextWs = paired.workspaceId
        if (typeof paired.projectNumber === 'number') nextProj = paired.projectNumber
    }, undefined)
    return { defaultWorkspaceId: nextWs, defaultProjectNumber: nextProj }
}

// [INVARIANT] Ranks cli=3 > env=2 > config=1 > unset=0 and strips HTTP-filtered default scopes before conflict clearing and pairStoredScope().
export function resolveConfiguredDefaultScope(
    resolver: ConfigResolver,
    command: CliCommandLike,
    catchConfig: CatchConfig,
    projectRegistry: ServerOptions['projectRegistry'],
    options?: {
        unfilteredProjectRegistry?: ServerOptions['projectRegistry']
        isHttpTransport?: boolean
    }
): { defaultWorkspaceId: string | undefined; defaultProjectNumber: number | undefined } {
    const commandName = command.name()
    const allowWorkspaceAsDefault = commandName === 'serve' || commandName === 'memory-journal-mcp'
    const initialProj = resolveDefaultProjectNumberOption(resolver, catchConfig)
    const initialWs = resolveDefaultWorkspaceIdOption(resolver, catchConfig, allowWorkspaceAsDefault)
    const isHttp = options?.isHttpTransport === true
    const strippedInitial = isHttp
        ? stripRemovedNetworkDefaultScope(
              options.unfilteredProjectRegistry,
              projectRegistry,
              initialWs,
              initialProj
          )
        : { defaultWorkspaceId: initialWs, defaultProjectNumber: initialProj }
    const effInitialWs = strippedInitial.defaultWorkspaceId
    const effInitialProj = strippedInitial.defaultProjectNumber
    const wsFromCli =
        resolver.isCliProvided('defaultWorkspaceId') ||
        (allowWorkspaceAsDefault && resolver.isCliProvided('workspace'))
    const projFromCli =
        resolver.isCliProvided('defaultProject') || resolver.isCliProvided('defaultProjectNumber')
    const wsRank =
        effInitialWs === undefined
            ? 0
            : wsFromCli
              ? 3
              : ((resolver.env ?? process.env)['DEFAULT_WORKSPACE_ID']?.trim() ?? '') !== ''
                ? 2
                : 1
    const projRank =
        effInitialProj === undefined
            ? 0
            : projFromCli
              ? 3
              : ((resolver.env ?? process.env)['DEFAULT_PROJECT_NUMBER']?.trim() ?? '') !== ''
                ? 2
                : 1
    const unconflictedWs = resolveUnconflictedDefaultWorkspace(
        effInitialWs, effInitialProj, projectRegistry, wsRank > projRank, projRank > wsRank
    )
    const unconflictedProj = resolveUnconflictedDefaultProject(
        unconflictedWs, effInitialProj, projectRegistry, wsRank > projRank, projRank > wsRank
    )
    return pairConfiguredScope(catchConfig, unconflictedWs, unconflictedProj, projectRegistry, isHttp)
}

export function resolveStartupProjectRegistry(
    resolver: ConfigResolver,
    catchConfig: CatchConfig,
    buildOptions: { preValidatedProjectRegistry?: ServerOptions['projectRegistry'] } | undefined,
    envUpdates: Record<string, string>,
    httpAllowedRoots?: readonly string[]
): {
    projectRegistry: ServerOptions['projectRegistry']
    cliEnvProjectRegistry: ServerOptions['projectRegistry']
    unfilteredProjectRegistry: ServerOptions['projectRegistry']
} {
    const isHttp = httpAllowedRoots !== undefined
    const filterHttp = (
        reg: ServerOptions['projectRegistry']
    ): ServerOptions['projectRegistry'] =>
        filterRegistryForNetworkTransport(reg, isHttp, httpAllowedRoots)
    const hasCliOrEnvReg =
        resolver.isCliProvided('projectRegistry') ||
        ((resolver.env ?? process.env)['PROJECT_REGISTRY']?.trim() ?? '') !== ''
    if (buildOptions?.preValidatedProjectRegistry !== undefined) {
        const rawPre = buildOptions.preValidatedProjectRegistry
        const filteredPre = filterHttp(rawPre)
        if (filteredPre !== undefined) {
            envUpdates['PROJECT_REGISTRY'] = JSON.stringify(filteredPre)
        } else if (isHttp) {
            envUpdates['PROJECT_REGISTRY'] = '{}'
        }
        return {
            projectRegistry: filteredPre,
            cliEnvProjectRegistry: rawPre,
            unfilteredProjectRegistry: rawPre,
        }
    }
    let cliEnvRegistry: ServerOptions['projectRegistry']
    const rejectBlankProjectRegistry =
        resolver.isCliProvided('projectRegistry') ||
        (resolver.hasConfigFileKey('projectRegistry') &&
            ((resolver.env ?? process.env)['PROJECT_REGISTRY']?.trim() ?? '') === '')
    const rawProjectRegistry = catchConfig(() => {
        if (hasCliOrEnvReg) {
            cliEnvRegistry = validateProjectRegistryObject(
                resolver.resolve('projectRegistry', 'PROJECT_REGISTRY'),
                { rejectBlank: resolver.isCliProvided('projectRegistry') }
            )
            let fileReg: ServerOptions['projectRegistry']
            if (resolver.hasConfigFileKey('projectRegistry')) {
                try {
                    fileReg = validateProjectRegistryObject(
                        resolver.getConfigFileValue('projectRegistry'),
                        { rejectBlank: true }
                    )
                } catch (err) {
                    logger.warning('Ignoring invalid projectRegistry in startup config file', {
                        module: 'ServerOptions',
                        error: err instanceof Error ? err.message : String(err),
                    })
                }
            }
            return cliEnvRegistry !== undefined && fileReg !== undefined
                ? mergeLiveAndDiskRegistry(cliEnvRegistry, fileReg)
                : (cliEnvRegistry ?? fileReg)
        }
        return validateProjectRegistryObject(
            resolveRawWithWhitespaceEnvGuard(resolver, 'projectRegistry', 'PROJECT_REGISTRY'),
            { rejectBlank: rejectBlankProjectRegistry }
        )
    }, undefined)
    const projectRegistry = filterHttp(rawProjectRegistry)
    if (projectRegistry !== undefined) {
        envUpdates['PROJECT_REGISTRY'] = JSON.stringify(projectRegistry)
    // [INVARIANT] Persist '{}' when HTTP filtering drops every entry or parsing fails so ambient env/config fallback cannot re-expose projects.
    } else if (isHttp) {
        envUpdates['PROJECT_REGISTRY'] = '{}'
    }
    return {
        projectRegistry,
        cliEnvProjectRegistry: hasCliOrEnvReg ? cliEnvRegistry : undefined,
        unfilteredProjectRegistry: rawProjectRegistry,
    }
}

const MAX_SERVER_HOST_LENGTH = 255
const SERVER_HOST_BIDI_RE = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/

function validateServerHostValue(raw: string, label: string): string {
    if (raw.length > MAX_SERVER_HOST_LENGTH) {
        throw new Error(
            `Invalid ${label}: exceeds maximum length of ${String(MAX_SERVER_HOST_LENGTH)} characters.`
        )
    }
    if (PROJECT_KEY_CONTROL_CHAR_RE.test(raw) || SERVER_HOST_BIDI_RE.test(raw)) {
        throw new Error(`Invalid ${label}: contains control characters.`)
    }
    const trimmed = raw.replace(/^ +| +$/g, '')
    if (trimmed === '') {
        throw new Error(`Invalid blank ${label}.`)
    }
    if (/\s/.test(trimmed)) {
        throw new Error(`Invalid ${label}: contains whitespace.`)
    }
    return trimmed
}

// [INVARIANT] Precedence: --server-host > MCP_HOST > config serverHost > ambient HOST.
// Ambient HOST is only consulted on network transports so stdio / --dump-config stays loopback-clean.
export function resolveServerHostOption(
    resolver: ConfigResolver,
    catchConfig: CatchConfig,
    isNetworkTransport = false
): string | undefined {
    return catchConfig(() => {
        if (resolver.isCliProvided('serverHost')) {
            const explicitHost = resolver.resolveString('serverHost')
            if (explicitHost !== undefined) {
                return validateServerHostValue(explicitHost, '--server-host')
            }
        }
        const rawMcpHost = (resolver.env ?? process.env)['MCP_HOST']
        if (rawMcpHost !== undefined && rawMcpHost !== '') {
            return validateServerHostValue(rawMcpHost, 'MCP_HOST')
        }
        if (resolver.hasConfigFileKey('serverHost')) {
            const configHost = resolver.resolveString('serverHost')
            if (configHost !== undefined) {
                return validateServerHostValue(configHost, 'serverHost in configuration file')
            }
        }
        if (isNetworkTransport) {
            const rawHostEnv = (resolver.env ?? process.env)['HOST']
            if (rawHostEnv !== undefined && rawHostEnv !== '' && !/^ +$/.test(rawHostEnv)) {
                return validateServerHostValue(rawHostEnv, 'HOST')
            }
        }
        return undefined
    }, undefined)
}

export function resolveToolFilterOption(
    resolver: ConfigResolver,
    catchConfig: CatchConfig
): string | undefined {
    return catchConfig(() => {
        if (resolver.isCliProvided('toolFilter')) {
            const cliVal = resolver.resolveString('toolFilter')
            if (cliVal !== undefined) {
                const trimmed = cliVal.trim()
                if (trimmed === '') throw new Error('Invalid blank --tool-filter.')
                return trimmed
            }
        }
        const rawEnv = (resolver.env ?? process.env)['MEMORY_JOURNAL_MCP_TOOL_FILTER']
        if (rawEnv !== undefined && rawEnv !== '') {
            const trimmed = rawEnv.trim()
            if (trimmed === '') {
                throw new Error('Invalid blank MEMORY_JOURNAL_MCP_TOOL_FILTER environment variable.')
            }
            return trimmed
        }
        if (resolver.hasConfigFileKey('toolFilter')) {
            const cfgVal = resolver.resolveString('toolFilter')
            if (cfgVal !== undefined) {
                const trimmed = cfgVal.trim()
                if (trimmed === '') throw new Error('Invalid blank toolFilter in configuration file.')
                return trimmed
            }
        }
        return undefined
    }, undefined)
}

export { resolveCorsOriginsOption, resolveOAuthJwksUriOption } from './server-options-paths.js'
