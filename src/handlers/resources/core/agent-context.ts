import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { ICON_BRIEFING } from '../../../constants/icons.js'
import { isFilterEffectivelyReadOnly } from '../../../filtering/tool-filter.js'
import { logger } from '../../../utils/logger.js'
import { filterRegistryForNetworkTransport } from '../../../utils/project-registry-guards.js'
import {
    isEffectiveNetworkTransport,
    loadProjectRegistryFromConfig,
    sanitizeScopeConfigForNetwork,
    setActiveSessionProject,
} from '../../../utils/workspace-resolver.js'
import {
    exactRegistryKey,
    hasInvalidRepoPathSegments,
    isForbiddenProjectKey,
    sameWorkspaceScope,
    uniqueWorkspaceForProject,
} from '../../../utils/write-scope.js'
import {
    getBaseUri,
    parsePinSessionOption,
    resolveOwnedDefaultProjectNumber,
    resourceProjectNumber,
    resourceWorkspace,
    safeDecodeUriSegment,
    type InternalResourceDef,
    type ResourceContext,
    type ResourceResult,
} from '../shared.js'
import { withCacheHints, withPriority, ASSISTANT_FOCUSED } from '../../../utils/resource-annotations.js'
import { parseCanonicalPositiveInt } from '../../../utils/safe-positive-int.js'
import { previewLabelText, resolveToolHintName } from './briefing/graph-pivots-section.js'
import { resolveHintCodemodeAccess } from './instructions.js'
import { fenceUntrustedList, sanitizeDisplayIdentifier } from '../fencing-helpers.js'

function extractQueryString(uri: string): string | undefined {
    const hashIdx = uri.indexOf('#')
    const withoutHash = hashIdx === -1 ? uri : uri.slice(0, hashIdx)
    const queryIdx = withoutHash.indexOf('?')
    return queryIdx === -1 ? undefined : withoutHash.slice(queryIdx + 1)
}

const YAML_RESERVED_SCALAR_RE =
    /^(?:$|@.*|-.*|\.\.\.|~|true|false|null|[+-]?\.inf|\.nan|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|0x[0-9a-f]+|0o[0-7]+)$/i

/** Quote YAML 1.2 reserved scalars, leading indicators (`@`, `-`), markers (`...`), and numeric literals. */
function formatYamlIdentifier(value: string): string {
    return YAML_RESERVED_SCALAR_RE.test(value) ? JSON.stringify(value) : value
}

const AGENT_CONTEXT_URI_RE = /^memory:\/\/(?:journal\/)?(?:agent-context|agent-id)(?:\/([\s\S]+))?$/

function parseValidatedAgentContextRepo(uri: string): string | undefined {
    const match = AGENT_CONTEXT_URI_RE.exec(getBaseUri(uri))
    if (match === null) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Invalid repository name in memory://agent-context/{+repo}.'
        )
    }
    const rawRepo = match[1] !== undefined ? safeDecodeUriSegment(match[1]) : undefined
    if (rawRepo !== undefined && rawRepo.length > 255) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Repository name exceeds maximum length of 255 characters for memory://agent-context/{+repo}.'
        )
    }
    const trimmedRepo = rawRepo?.trim()
    if (trimmedRepo === '*') {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            "Wildcard '*' is not supported for memory://agent-context/{+repo}. Specify a concrete repository name."
        )
    }
    if (
        rawRepo !== undefined &&
        (isForbiddenProjectKey(rawRepo) || hasInvalidRepoPathSegments(rawRepo))
    ) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Invalid repository name in memory://agent-context/{+repo}.'
        )
    }
    return rawRepo
}

// [SIDE-EFFECT] Mutates server-global active session state via setActiveSessionProject when pinSession is true.
function formatDefaultAgentContext(
    uri: string,
    context: ResourceContext,
    config: ResourceContext['briefingConfig'],
    fallbackRegistry: ReturnType<typeof loadProjectRegistryFromConfig>,
    runtime: ResourceContext['runtime'],
    pinSession: boolean
): ResourceResult {
    const defaultProjNum = resolveOwnedDefaultProjectNumber(config, 'default', fallbackRegistry)
    if (pinSession) {
        setActiveSessionProject(
            'default',
            defaultProjNum !== undefined && defaultProjNum > 0 ? defaultProjNum : null,
            runtime
        )
    }
    return {
        data: [
            'Project: default',
            `Project Number: ${defaultProjNum !== undefined && defaultProjNum > 0 ? String(defaultProjNum) : 'unresolved'}`,
            'Workspace ID: default',
            'Instructions: Use your Conversation ID as the session_id for all tool calls.',
            ...buildSessionEntryLines(uri, context, 'default'),
        ].join('\n'),
    }
}

function resolveExplicitTarget(
    rawRepo: string,
    config: ResourceContext['briefingConfig'],
    registry: ReturnType<typeof loadProjectRegistryFromConfig>,
    isRestrictedNetworkProjectSlug?: ResourceContext['isRestrictedNetworkProjectSlug']
): { workspaceId?: string | undefined; projectNumber?: number | undefined; unresolvedRepo?: string | undefined } {
    const trimmed = rawRepo.trim()
    if (
        rawRepo.length > 255 ||
        trimmed === '*' ||
        isForbiddenProjectKey(rawRepo) ||
        hasInvalidRepoPathSegments(rawRepo)
    ) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            trimmed === '*'
                ? "Wildcard '*' is not supported for memory://agent-context/{+repo}. Specify a concrete repository name."
                : rawRepo.length > 255
                  ? 'Repository name exceeds maximum length of 255 characters for memory://agent-context/{+repo}.'
                  : `Invalid repository name '${sanitizeDisplayIdentifier(trimmed, 64)}' for memory://agent-context/{+repo}.`
        )
    }
    const numericMatch = /^#?(\d+)$/.exec(trimmed)
    const numericRepo =
        numericMatch?.[1] !== undefined ? parseCanonicalPositiveInt(numericMatch[1]) : undefined
    const exactRepo = exactRegistryKey(trimmed, registry)
    const numericWorkspace =
        numericRepo !== undefined ? uniqueWorkspaceForProject(numericRepo, registry) : undefined
    const matched = exactRepo ?? numericWorkspace
    if (matched !== undefined) {
        const projectNumber =
            (registry !== undefined && Object.hasOwn(registry, matched)
                ? registry[matched]?.project_number
                : undefined) ??
            resolveOwnedDefaultProjectNumber(config, matched, registry)
        return { workspaceId: matched, projectNumber }
    }
    if (
        isRestrictedNetworkProjectSlug?.(trimmed) === true ||
        (numericRepo !== undefined && isRestrictedNetworkProjectSlug?.(String(numericRepo)) === true)
    ) {
        return { unresolvedRepo: trimmed }
    }
    const rawConfiguredWs = config?.defaultWorkspaceId
    const configuredDefaultWs = rawConfiguredWs?.trim()
    if (
        rawConfiguredWs !== undefined &&
        configuredDefaultWs !== undefined &&
        configuredDefaultWs !== '' &&
        !isForbiddenProjectKey(rawConfiguredWs) &&
        sameWorkspaceScope(configuredDefaultWs, trimmed, registry)
    ) {
        return {
            workspaceId: configuredDefaultWs,
            projectNumber: resolveOwnedDefaultProjectNumber(config, configuredDefaultWs, registry),
        }
    }
    const hasRegistry = registry !== undefined && Object.keys(registry).length > 0
    if (hasRegistry) {
        return { unresolvedRepo: trimmed }
    }
    return { workspaceId: trimmed }
}

function formatUnresolvedAgentContext(
    trimmedRepo: string,
    context: ResourceContext,
    uri?: string
): ResourceResult {
    const safeRepo = sanitizeDisplayIdentifier(trimmedRepo, 255)
    const listHint = resolveToolHintName(
        context?.filterConfig,
        'list_projects',
        'mj.admin.listProjects',
        'list_projects',
        resolveHintCodemodeAccess(context)
    )
    const discoveryGuidance =
        listHint !== ''
            ? `Use ${listHint} (or the project registry) to find the correct repo`
            : 'Check the project registry to find the correct repo'
    const instructionsText = `'${safeRepo}' is not a registered project. ${discoveryGuidance}, then re-read memory://agent-context/{repo}.`
    const invalidSessionLines = uri !== undefined ? validateInvalidSessionIdLine(uri) : []
    return {
        data: [
            `Project: ${formatYamlIdentifier(safeRepo)}`,
            'Project Number: unresolved',
            'Workspace ID: unresolved',
            `Instructions: ${JSON.stringify(instructionsText)}`,
            ...invalidSessionLines,
        ].join('\n'),
    }
}

const ALLOWED_AGENT_CONTEXT_QUERY_KEYS = new Set(['pin_session', 'session_id'])

// [SIDE-EFFECT] Mutates server-global active session state via setActiveSessionProject when rawRepo is set and pinSession is true.
function resolveAgentContextScope(
    rawRepo: string | undefined,
    config: ResourceContext['briefingConfig'],
    fallbackRegistry: NonNullable<ResourceContext['briefingConfig']>['projectRegistry'],
    isNetwork: boolean,
    pinSession: boolean,
    context: ResourceContext
): { workspaceId: string; projectNumber: number | undefined } | { unresolvedRepo: string } {
    if (rawRepo !== undefined) {
        const target = resolveExplicitTarget(
            rawRepo,
            config,
            fallbackRegistry,
            isNetwork ? context?.isRestrictedNetworkProjectSlug : undefined
        )
        if (target.unresolvedRepo !== undefined) {
            return { unresolvedRepo: target.unresolvedRepo }
        }
        const workspaceId = target.workspaceId ?? 'default'
        const projectNumber = target.projectNumber
        if (pinSession) {
            setActiveSessionProject(
                workspaceId,
                projectNumber !== undefined && projectNumber > 0 ? projectNumber : null,
                context?.runtime
            )
        }
        return { workspaceId, projectNumber }
    }
    // [INVARIANT] Bare memory://agent-context uses resourceWorkspace (session/config before CWD).
    const scopeCtx = {
        ...(config !== undefined ? { briefingConfig: config } : {}),
        ...(context?.runtime !== undefined ? { runtime: context.runtime } : {}),
    }
    const workspaceId = resourceWorkspace(scopeCtx)
    return { workspaceId, projectNumber: resourceProjectNumber(scopeCtx, workspaceId) }
}

function handleAgentContextResource(uri: string, context: ResourceContext): ResourceResult {
    const config = sanitizeScopeConfigForNetwork(context?.briefingConfig, context?.runtime)
    const isNetwork = isEffectiveNetworkTransport(context?.runtime)
    const fallbackRegistry = filterRegistryForNetworkTransport(
        config?.projectRegistry ?? (isNetwork ? undefined : loadProjectRegistryFromConfig()),
        isNetwork,
        isNetwork ? (config?.allowedIoRoots ?? []) : config?.allowedIoRoots
    )
    const pinSession = parsePinSessionOption(
        uri,
        ALLOWED_AGENT_CONTEXT_QUERY_KEYS,
        'memory://agent-context'
    )

    const rawRepo = parseValidatedAgentContextRepo(uri)
    const trimmedRepo = rawRepo?.trim()
    if (
        trimmedRepo?.toLowerCase() === 'default' &&
        exactRegistryKey(trimmedRepo, fallbackRegistry) === undefined
    ) {
        if (isNetwork && context?.isRestrictedNetworkProjectSlug?.(trimmedRepo) === true) {
            return formatUnresolvedAgentContext(trimmedRepo, context, uri)
        }
        return formatDefaultAgentContext(
            uri,
            context,
            config,
            fallbackRegistry,
            context?.runtime,
            pinSession
        )
    }

    const resolved = resolveAgentContextScope(
        rawRepo,
        config,
        fallbackRegistry,
        isNetwork,
        pinSession,
        context
    )
    if ('unresolvedRepo' in resolved) {
        return formatUnresolvedAgentContext(resolved.unresolvedRepo, context, uri)
    }
    const { workspaceId, projectNumber } = resolved

    const safeWorkspace = sanitizeDisplayIdentifier(workspaceId, 255)
    const yamlWorkspace = formatYamlIdentifier(safeWorkspace)
    return {
        data: [
            `Project: ${yamlWorkspace}`,
            `Project Number: ${projectNumber !== undefined && projectNumber > 0 ? String(projectNumber) : 'unresolved'}`,
            `Workspace ID: ${yamlWorkspace}`,
            'Instructions: Use your Conversation ID as the session_id for all tool calls.',
            ...buildSessionEntryLines(uri, context, workspaceId),
        ].join('\n'),
    }
}

/** Maximum session entries listed by `?session_id=`. */
const SESSION_ENTRY_LIMIT = 10
/** Maximum UTF-16 character length (`rawParam.length`) accepted for `?session_id=` before querying SQLite (matches 255-char schema contract). */
const MAX_SESSION_ID_LENGTH = 255
// eslint-disable-next-line no-control-regex -- explicit C0/C1 + line/paragraph separator validation on untrusted query param
const SESSION_ID_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/

function parseValidatedSessionId(
    uri: string
): { kind: 'absent' } | { kind: 'invalid' } | { kind: 'valid'; sessionId: string } {
    const rawQuery = extractQueryString(uri)
    if (rawQuery === undefined) return { kind: 'absent' }
    const rawParam = new URLSearchParams(rawQuery).get('session_id')
    if (rawParam === null) return { kind: 'absent' }
    if (rawParam.length > MAX_SESSION_ID_LENGTH || SESSION_ID_CONTROL_CHAR_RE.test(rawParam)) {
        return { kind: 'invalid' }
    }
    const sessionId = rawParam.trim()
    return sessionId === '' ? { kind: 'invalid' } : { kind: 'valid', sessionId }
}

function validateInvalidSessionIdLine(uri: string): string[] {
    return parseValidatedSessionId(uri).kind === 'invalid'
        ? ['Session Entries: invalid session_id']
        : []
}

/**
 * [INTENT] After context compaction an agent loses the ids of entries it already wrote, so it
 * cannot link new entries to them. `?session_id=<id>` lists them (newest first) with link degrees.
 */
function buildSessionEntryLines(uri: string, context: ResourceContext, workspaceId: string): string[] {
    const parsedSession = parseValidatedSessionId(uri)
    if (parsedSession.kind === 'absent') return []
    if (parsedSession.kind === 'invalid') return ['Session Entries: invalid session_id']
    const { sessionId } = parsedSession
    const db = context?.db
    if (db === undefined || db === null || typeof db.getEntriesBySession !== 'function') {
        return []
    }
    try {
        const entries = db.getEntriesBySession(sessionId, SESSION_ENTRY_LIMIT, workspaceId)
        if (entries.length === 0) return ['Session Entries: none yet (no entries written with this session_id)']
        let degrees = new Map<number, number>()
        if (typeof db.getRelationshipDegrees === 'function') {
            try {
                degrees = db.getRelationshipDegrees(
                    entries.map((e) => e.id),
                    workspaceId
                )
            } catch (degErr) {
                logger.warning('Agent context relationship-degrees query failed (degraded)', {
                    module: 'RESOURCES',
                    operation: 'agent-context-session-degrees',
                    error: degErr instanceof Error ? degErr.message : String(degErr),
                })
            }
        }
        const items = entries.map((e) => {
            const deg = degrees.get(e.id)
            const suffix = deg === undefined ? '' : deg > 0 ? ` ↔${String(deg)}` : ' ⚪'
            return `#${String(e.id)} (${e.entryType})${suffix} ${previewLabelText(e.content)}`
        })
        const isReadonly = context?.filterConfig ? isFilterEffectivelyReadOnly(context.filterConfig) : false
        const linkBlocked =
            isReadonly ||
            resolveToolHintName(
                context?.filterConfig,
                'link_entries',
                'mj.relationships.linkEntries',
                'link_entries',
                resolveHintCodemodeAccess(context)
            ) === ''
        const label = linkBlocked
            ? 'Session Entries (newest first)'
            : 'Session Entries (newest first; link targets)'
        return [`${label}: ${JSON.stringify(fenceUntrustedList(items))}`]
    } catch (error) {
        logger.warning('Agent context session-entries query failed (degraded)', {
            module: 'RESOURCES',
            operation: 'agent-context-session',
            error: error instanceof Error ? error.message : String(error),
        })
        return ['Session Entries: unavailable (database query failed)']
    }
}

export function getAgentContextResource(): InternalResourceDef {
    return {
        uri: 'memory://agent-context/{+repo}',
        name: 'Agent Context',
        title: 'Agent Context',
        description:
            'Lightweight context for mid-thread agent reorientation. Returns project number, workspace ID, and session rules. Append ?session_id=<conversation-id> to list entries written this session, or ?pin_session=false to inspect without re-pinning.',
        mimeType: 'text/yaml',
        icons: [ICON_BRIEFING],
        annotations: withCacheHints(0, 'none', withPriority(1.0, ASSISTANT_FOCUSED)),
        handler: handleAgentContextResource,
    }
}

export function getAgentIdResource(): InternalResourceDef {
    const base = getAgentContextResource()
    return {
        ...base,
        uri: 'memory://agent-id/{+repo}',
        name: 'Agent ID Context (alias)',
    }
}
