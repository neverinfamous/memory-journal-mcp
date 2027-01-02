import type { ProjectRegistryEntry } from '../../types/index.js'
import { ICON_PROMPT } from '../../constants/icons.js'
import type { InternalPromptDef, PromptMessage } from './index.js'
import {
    resolveOwnedDefaultProjectNumber,
    resourceProjectNumber,
    resourceWorkspace,
    type BriefingConfig,
} from '../resources/shared.js'
import {
    findCanonicalRegistryKey,
    isEffectiveNetworkTransport,
    resolveEffectiveProjectRegistry,
    sanitizeScopeConfigForNetwork,
    setActiveSessionProject,
} from '../../utils/workspace-resolver.js'
import { exactRegistryKey, uniqueWorkspaceForProject } from '../../utils/write-scope.js'
import { redactHomePaths } from '../resources/core/briefing/preview-helpers.js'
import { parseCanonicalPositiveInt } from '../../utils/safe-positive-int.js'
import { fenceNonCanonicalRefOrKey } from '../../utils/untrusted-fencing.js'
import { ValidationError } from '../../types/errors.js'
import { escapeCell } from '../resources/fencing-helpers.js'
import { sanitizePromptTarget } from './adversarial-helpers.js'

const MAX_BRIEFING_PROJECTS_PER_CALL = 25

function getProjectNumber(entry: unknown): number | undefined {
    if (
        typeof entry === 'object' &&
        entry !== null &&
        'project_number' in entry &&
        typeof entry.project_number === 'number'
    ) {
        return entry.project_number
    }
    return undefined
}

function buildInteractiveProjectListResponse(
    registry: Record<string, ProjectRegistryEntry>,
    registryKeys: string[],
    activeWorkspace: string,
    runtime?: object | null
): { messages: PromptMessage[] } {
    if (registryKeys.length === 0) {
        return {
            messages: [
                {
                    role: 'user',
                    content: {
                        type: 'text',
                        text: `No project registry found. Load the default briefing by calling read_resource on: memory://briefing`,
                    },
                },
            ],
        }
    }

    const isNetwork = isEffectiveNetworkTransport(runtime)
    const rows = registryKeys
        .map((key) => {
            const entry = registry[key]
            const rawPath = entry?.path
            const projectPath =
                rawPath === undefined || rawPath.trim() === ''
                    ? '-'
                    : isNetwork
                      ? '<registered>'
                      : fenceNonCanonicalRefOrKey(redactHomePaths(rawPath), true)
            const projectNumber = getProjectNumber(entry)
            const idCell = projectNumber !== undefined ? String(projectNumber) : '-'
            return `| ${idCell} | ${escapeCell(fenceNonCanonicalRefOrKey(key, true))} | ${escapeCell(projectPath)} |`
        })
        .join('\n')

    const activeString = activeWorkspace
        ? `\n**Active**: ${fenceNonCanonicalRefOrKey(sanitizePromptTarget(activeWorkspace), true)}\n`
        : ''

    return {
        messages: [
            {
                role: 'user',
                content: {
                    type: 'text',
                    text: `## Available Projects\n\n| Project # | Name | Path |\n|---|------|------|\n${rows}\n${activeString}\nAsk the user: "Which project(s) would you like to load? (Enter names or project numbers, separated by commas. Append \`--show\` if you would like me to print the briefing in the chat)"\n\n**Agent Directives:**\n1. Call \`read_resource\` for each selected project using: \`memory://briefing/{name}\`.\n2. If the user included \`--show\`, output the loaded markdown table to them.\n3. If they did NOT include \`--show\`, silently ingest the context and reply simply with: "Context loaded. What would you like to work on?"\n4. When planning something significant, complex, or architecture-impacting, search the memory journal database for historical context. Small or simple tasks do not require this.`,
                },
            },
        ],
    }
}

function resolveRequestedProjectUris(
    requestedProjects: string[],
    registry: Record<string, ProjectRegistryEntry>,
    registryKeys: string[]
): { resolvedUris: string[]; notFound: string[]; ambiguous: string[] } {
    const resolvedUris: string[] = []
    const notFound: string[] = []
    const ambiguous: string[] = []

    for (const requested of requestedProjects) {
        const requestedLower = requested.toLowerCase()

        if (registryKeys.includes(requested)) {
            resolvedUris.push(`memory://briefing/${requested}`)
            continue
        }

        const ciExact = registryKeys.find((k) => k.toLowerCase() === requestedLower)
        if (ciExact) {
            resolvedUris.push(`memory://briefing/${ciExact}`)
            continue
        }

        const slugExact = exactRegistryKey(requested, registry)
        if (slugExact !== undefined) {
            resolvedUris.push(`memory://briefing/${slugExact}`)
            continue
        }

        if (/^#?[1-9]\d*$/.test(requested)) {
            const digits = requested.startsWith('#') ? requested.slice(1) : requested
            const requestedNumber = parseCanonicalPositiveInt(digits)
            if (requestedNumber === undefined) {
                notFound.push(requested)
                continue
            }
            const byNumber = registryKeys.filter(
                (k) => getProjectNumber(registry[k]) === requestedNumber
            )
            if (byNumber.length === 1) {
                const matchedKey = byNumber[0]
                if (matchedKey !== undefined) {
                    resolvedUris.push(`memory://briefing/${matchedKey}`)
                }
            } else if (byNumber.length > 1) {
                ambiguous.push(`${requested} (matches: ${byNumber.join(', ')})`)
            } else {
                notFound.push(requested)
            }
            continue
        }

        const partialMatches = registryKeys.filter((k) =>
            k.toLowerCase().includes(requestedLower)
        )
        // [INVARIANT] Unique substring matches fall through to notFound; only ambiguous (>1) matches emit a hint.
        if (partialMatches.length > 1) {
            ambiguous.push(`${requested} (matches: ${partialMatches.join(', ')})`)
            continue
        }

        notFound.push(requested)
    }

    return { resolvedUris, notFound, ambiguous }
}

function resolveActiveBriefingLabel(
    registry: Record<string, ProjectRegistryEntry>,
    registryKeys: string[],
    rawBriefingConfig?: BriefingConfig,
    runtime?: object | null
): string {
    const briefingConfig = sanitizeScopeConfigForNetwork(rawBriefingConfig, runtime)
    const scopeCtx = {
        briefingConfig: {
            ...briefingConfig,
            projectRegistry: registry,
        },
        ...(runtime !== undefined ? { runtime } : {}),
    }
    const resolvedWs = resourceWorkspace(scopeCtx)
    if (
        resolvedWs !== '' &&
        resolvedWs !== '*' &&
        (resolvedWs.toLowerCase() !== 'default' ||
            findCanonicalRegistryKey('default', registry) !== undefined)
    ) {
        const projNum =
            (Object.hasOwn(registry, resolvedWs)
                ? getProjectNumber(registry[resolvedWs])
                : undefined) ?? resourceProjectNumber(scopeCtx, resolvedWs)
        return projNum !== undefined ? `${resolvedWs} (#${String(projNum)})` : resolvedWs
    }
    const defaultWs = briefingConfig?.defaultWorkspaceId?.trim()
    const isUnregisteredDefault =
        defaultWs?.toLowerCase() === 'default' &&
        findCanonicalRegistryKey('default', registry) === undefined
    if (!isUnregisteredDefault && briefingConfig?.defaultProjectNumber !== undefined) {
        const defaultProjNum = briefingConfig.defaultProjectNumber
        const matchingDefaultKey =
            defaultWs !== undefined
                ? registryKeys.find(
                      (key) =>
                          key.toLowerCase() === defaultWs.toLowerCase() &&
                          getProjectNumber(registry[key]) === defaultProjNum
                  )
                : undefined
        const activeKey =
            matchingDefaultKey ?? uniqueWorkspaceForProject(defaultProjNum, registry)
        if (activeKey !== undefined) {
            return `${activeKey} (#${String(defaultProjNum)})`
        }
    }
    return ''
}

function sanitizeBriefingErrorToken(token: string): string {
    return fenceNonCanonicalRefOrKey(sanitizePromptTarget(token).slice(0, 120))
}

function buildBriefingLoadErrorResponse(
    registry: Record<string, ProjectRegistryEntry>,
    registryKeys: string[],
    notFound: string[],
    ambiguous: string[]
): { messages: PromptMessage[] } {
    let errorMsg = `Error resolving requested projects:\n`
    if (notFound.length > 0) {
        errorMsg += `- Not found: ${notFound.map(sanitizeBriefingErrorToken).join(', ')}\n`
    }
    if (ambiguous.length > 0) {
        errorMsg += `- Ambiguous: ${ambiguous.map(sanitizeBriefingErrorToken).join(', ')}\n`
    }
    const availableList = registryKeys
        .map((k) => {
            const safeKey = fenceNonCanonicalRefOrKey(sanitizePromptTarget(k).slice(0, 120))
            const projectNumber = getProjectNumber(registry[k])
            return projectNumber !== undefined ? `${safeKey} (#${String(projectNumber)})` : safeKey
        })
        .join(', ')
    errorMsg += `\nAvailable projects: ${availableList}\nPlease try again with specific names or project numbers.`

    return {
        messages: [
            {
                role: 'user',
                content: {
                    type: 'text',
                    text: errorMsg,
                },
            },
        ],
    }
}

// [SIDE-EFFECT] Invoking load-briefing with explicit `projects` mutates the active session project pin via setActiveSessionProject(primaryKey, primaryProjNum ?? null, runtime) for resolvedUris[0].
function handleLoadBriefingPrompt(
    args: Record<string, string> | undefined,
    briefingConfig?: BriefingConfig,
    runtime?: object | null
): { messages: PromptMessage[] } {
    const projectsArg = args?.['projects']
    const requestedProjects = projectsArg
        ? projectsArg
              .split(',')
              .map((p) => p.trim())
              .filter(Boolean)
        : []
    if (requestedProjects.length > MAX_BRIEFING_PROJECTS_PER_CALL) {
        throw new ValidationError(
            `At most ${String(MAX_BRIEFING_PROJECTS_PER_CALL)} projects may be requested at once.`
        )
    }

    const registry: Record<string, ProjectRegistryEntry> =
        resolveEffectiveProjectRegistry(
            briefingConfig?.projectRegistry,
            runtime,
            briefingConfig?.allowedIoRoots
        ) ?? {}
    const registryKeys = Object.keys(registry)
    const activeWorkspace = resolveActiveBriefingLabel(registry, registryKeys, briefingConfig, runtime)

    if (requestedProjects.length === 0) {
        return buildInteractiveProjectListResponse(registry, registryKeys, activeWorkspace, runtime)
    }

    const { resolvedUris: rawResolvedUris, notFound, ambiguous } = resolveRequestedProjectUris(
        requestedProjects,
        registry,
        registryKeys
    )
    if (notFound.length > 0 || ambiguous.length > 0) {
        return buildBriefingLoadErrorResponse(registry, registryKeys, notFound, ambiguous)
    }
    const resolvedUris = Array.from(new Set(rawResolvedUris))

    const firstResolvedUri = resolvedUris[0]
    if (firstResolvedUri?.startsWith('memory://briefing/')) {
        const primaryKey = firstResolvedUri.slice('memory://briefing/'.length)
        if (primaryKey.length > 0) {
            const safeConfig = sanitizeScopeConfigForNetwork(briefingConfig, runtime)
            const primaryProjNum =
                getProjectNumber(registry[primaryKey]) ??
                resolveOwnedDefaultProjectNumber(safeConfig, primaryKey, registry)
            // [INTENT] `null` clears a stale project number on unnumbered repos.
            setActiveSessionProject(primaryKey, primaryProjNum ?? null, runtime)
        }
    }

    const uriList = resolvedUris
        .map((uri, index) => {
            // [INVARIANT] Secondary multi-project briefings must not overwrite the
            // primary active session project pin established for resolvedUris[0].
            const displayUri =
                index > 0 && uri.startsWith('memory://briefing/')
                    ? `${uri}?pin_session=false`
                    : uri
            return `${String(index + 1)}. ${fenceNonCanonicalRefOrKey(displayUri, true)}`
        })
        .join('\n')

    return {
        messages: [
            {
                role: 'user',
                content: {
                    type: 'text',
                    text: `## Session Briefing Load Instructions\n\nLoad the following project briefing(s) now by calling read_resource for each URI in order:\n\n${uriList}\n\nAfter reading all briefings, present a concise summary of:\n- Active work / recent commits per project\n- Open issues or blockers\n- Any cross-project dependencies\n\nDo NOT skip any of the URIs above.\n\n**Agent Directives:**\n- When planning something significant, complex, or architecture-impacting, search the memory journal database for historical context. Small or simple tasks do not require this.`,
                },
            },
        ],
    }
}

export function getLoadBriefingPromptDefinitions(): InternalPromptDef[] {
    return [
        {
            name: 'load-briefing',
            description:
                'Load one or more project briefings to initialize your session context. Pass project names or leave blank to see the full list and choose interactively.',
            icons: [ICON_PROMPT],
            arguments: [
                {
                    name: 'projects',
                    description:
                        'Optional comma-separated project names or registry project numbers (e.g., memory-journal-mcp, frontend-app, 5, 5,12)',
                    required: false,
                },
            ],
            handler: (
                args: Record<string, string>,
                _db: unknown,
                _teamDb?: unknown,
                _github?: unknown,
                briefingConfig?: BriefingConfig,
                runtime?: object | null
            ) => handleLoadBriefingPrompt(args, briefingConfig, runtime),
        },
    ]
}
