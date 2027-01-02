/**
 * GitHub Tool Scope & Slug Helpers
 *
 * Strict URL/filesystem path parsing and project-registry scope pairing for GitHub tools.
 */

import * as path from 'node:path'
import type { ToolContext } from '../../../types/index.js'
import {
    cwdMatchesRegistryPath,
    findCanonicalRegistryKey,
    isEffectiveNetworkTransport,
    resolveEffectiveProjectRegistry,
    resolveWorkspaceFromFilePath,
    sanitizeScopeConfigForNetwork,
    type loadProjectRegistryFromConfig,
} from '../../../utils/workspace-resolver.js'
import { isCrossPlatformAbsolutePath } from '../git-workdir.js'

export interface ParsedRepoSlug {
    owner?: string
    repo?: string
    isFilesystemPath?: boolean
    invalidPath?: boolean
    rawInput?: string
}

type Registry = ReturnType<typeof loadProjectRegistryFromConfig>
export type RegistryEntry = NonNullable<Registry>[string]

export interface RegistryScopeResolution {
    matchedRegistryKey: string | undefined
    registryEntry: RegistryEntry | undefined
    hasRegistry: boolean
    registry: Registry | undefined
    effectiveWorkspaceScope: string | undefined
}

export function githubScopeValidationError(
    error: string,
    requiresUserInput = false
): {
    error: true
    response: Record<string, unknown>
} {
    return {
        error: true,
        response: {
            success: false,
            error,
            code: 'VALIDATION_ERROR',
            category: 'validation',
            suggestion: 'Provide valid owner/repo/workspace_id/project_number parameters and retry.',
            recoverable: true,
            ...(requiresUserInput ? { requiresUserInput: true } : {}),
        },
    }
}

export function rejectWildcardWorkspaceWrite(
    workspaceId: string | undefined,
    action: string
): Record<string, unknown> | undefined {
    if (workspaceId?.trim() !== '*') return undefined
    return {
        success: false,
        error: `workspace_id '*' is a read-only wildcard and cannot be used to ${action}.`,
        code: 'VALIDATION_ERROR',
        category: 'validation',
        suggestion: 'Specify a concrete workspace_id or project_number instead of "*".',
        recoverable: true,
    }
}

export const VALID_GITHUB_SLUG_RE = /^[A-Za-z0-9_.-]{1,100}$/

export function isValidGitHubSlugPart(part: string): boolean {
    return VALID_GITHUB_SLUG_RE.test(part) && part !== '.' && part !== '..'
}

export function isValidGitHubRepoSlug(value: string): boolean {
    if (isValidGitHubSlugPart(value)) return true
    const parts = value.split('/')
    return (
        parts.length === 2 &&
        parts[0] !== undefined &&
        parts[1] !== undefined &&
        isValidGitHubSlugPart(parts[0]) &&
        isValidGitHubSlugPart(parts[1])
    )
}

const GITHUB_SCP_SSH_RE = /^git@([^:]+):([^/]+)\/([^/\s]+?)(?:\.git)?$/i

function isTrustedGitHubHost(host: string): boolean {
    const lower = host.replace(/:\d+$/, '').toLowerCase()
    return lower === 'github.com' || lower === 'www.github.com'
}

function parseGitHubUrl(trimmed: string): ParsedRepoSlug | undefined {
    const lower = trimmed.toLowerCase()
    if (lower.startsWith('http://') || lower.startsWith('https://') || lower.startsWith('ssh://')) {
        let parsed: URL
        try {
            parsed = new URL(trimmed)
        } catch {
            return { invalidPath: true, rawInput: trimmed }
        }
        if (lower.startsWith('ssh://') && (parsed.username !== 'git' || parsed.password !== '')) {
            return { invalidPath: true, rawInput: trimmed }
        }
        if (!lower.startsWith('ssh://') && (parsed.username !== '' || parsed.password !== '')) {
            return { invalidPath: true, rawInput: trimmed }
        }
        const segments = parsed.pathname.split('/').filter(Boolean)
        const owner = segments[0]
        const repoRaw = segments[1]
        const parsedRepo = repoRaw?.replace(/\.git$/i, '')
        if (
            !isTrustedGitHubHost(parsed.hostname) ||
            !owner ||
            !parsedRepo ||
            !isValidGitHubSlugPart(owner) ||
            !isValidGitHubSlugPart(parsedRepo)
        ) {
            return { invalidPath: true, rawInput: trimmed }
        }
        return { owner, repo: parsedRepo, rawInput: trimmed }
    }
    const scpMatch = GITHUB_SCP_SSH_RE.exec(trimmed)
    if (scpMatch?.[1] && scpMatch[2] && scpMatch[3]) {
        const parsedRepo = scpMatch[3].replace(/\.git$/i, '')
        if (
            !isTrustedGitHubHost(scpMatch[1]) ||
            !isValidGitHubSlugPart(scpMatch[2]) ||
            !isValidGitHubSlugPart(parsedRepo)
        ) {
            return { invalidPath: true, rawInput: trimmed }
        }
        return { owner: scpMatch[2], repo: parsedRepo, rawInput: trimmed }
    }
    return undefined
}

/**
 * Parse a `repo` parameter (`owner/repo`, GitHub URL, repo name, or filesystem path)
 * without misinterpreting URLs or relative paths (`./foo`, `../foo`) as `owner/repo`.
 */
export function parseRepoSlug(repo?: string): ParsedRepoSlug {
    if (!repo) return {}
    const trimmed = repo.trim()
    if (trimmed === '') return {}

    const urlResult = parseGitHubUrl(trimmed)
    if (urlResult !== undefined) return urlResult

    const isFilesystemPath =
        /^[a-zA-Z]:[/\\]|^[/\\]|^\.\.?[/\\]|^\.\.?$/.test(trimmed) || trimmed.includes('\\')
    if (isFilesystemPath) {
        if (/^(?:[a-zA-Z]:[/\\]*|[/\\]+|\.\.?[/\\]*)$/.test(trimmed)) {
            return { isFilesystemPath: true, invalidPath: true, rawInput: trimmed }
        }
        const parts = trimmed.split(/[/\\]/).filter(Boolean)
        const leaf = parts.pop()?.replace(/\.git$/i, '')
        if (!leaf || /^[a-zA-Z]:$/.test(leaf) || leaf === '.' || leaf === '..') {
            return { isFilesystemPath: true, invalidPath: true, rawInput: trimmed }
        }
        return { repo: leaf, isFilesystemPath: true, rawInput: trimmed }
    }

    if (trimmed.includes('/')) {
        const parts = trimmed.split('/').filter(Boolean)
        if (parts.length === 2 && parts[0] && parts[1]) {
            const ownerPart = parts[0]
            const repoPart = parts[1].replace(/\.git$/i, '')
            if (!isValidGitHubSlugPart(ownerPart) || !isValidGitHubSlugPart(repoPart)) {
                return { invalidPath: true, rawInput: trimmed }
            }
            return { owner: ownerPart, repo: repoPart, rawInput: trimmed }
        }
        const multiSegment = parts.length > 2
        const leaf = parts.pop()?.replace(/\.git$/i, '')
        if (multiSegment) {
            return leaf
                ? { repo: leaf, isFilesystemPath: true, rawInput: trimmed }
                : { isFilesystemPath: true, invalidPath: true, rawInput: trimmed }
        }
        return leaf ? { repo: leaf, rawInput: trimmed } : { repo: trimmed, rawInput: trimmed }
    }

    return { repo: trimmed.replace(/\.git$/i, ''), rawInput: trimmed }
}

/** Resolve project number explicitly or via ProjectRegistry mapping. */
export function resolveProjectNumber(
    context: ToolContext,
    repo: string | undefined,
    explicitProjectNumber?: number | null,
    owner?: string,
    detectedOwner?: string | null
): number | undefined {
    if (explicitProjectNumber != null) return explicitProjectNumber
    const slug = repo !== undefined ? parseRepoSlug(repo) : undefined
    if (slug?.invalidPath === true) return undefined
    const effectiveOwner = owner ?? slug?.owner
    if (
        effectiveOwner !== undefined &&
        detectedOwner !== undefined &&
        detectedOwner !== null &&
        effectiveOwner.toLowerCase() !== detectedOwner.toLowerCase()
    ) {
        return undefined
    }
    const registry = resolveEffectiveProjectRegistry(
        context.config?.projectRegistry,
        context.config?.runtime,
        context.config?.allowedIoRoots
    )
    if (!registry || !repo) return undefined
    const repoName = slug?.repo ?? repo
    const canonicalKey = findCanonicalRegistryKey(repoName, registry) ?? repoName
    if (Object.hasOwn(registry, canonicalKey)) {
        const entry = registry[canonicalKey]
        if (entry?.project_number != null) {
            return entry.project_number
        }
    }
    return undefined
}

function resolveFilesystemRegistryKey(
    slug: ParsedRepoSlug,
    registry: Registry | undefined,
    inputWorkspaceId: string | undefined,
    networkTransport = false
): { key: string | undefined } | { error: true; response: Record<string, unknown> } {
    if (slug.invalidPath === true) {
        return githubScopeValidationError(
            `Repository path '${slug.rawInput ?? ''}' is not a valid repository directory.`
        )
    }
    const rawPath = slug.rawInput
    if (rawPath === undefined) return { key: undefined }

    if (networkTransport && !isCrossPlatformAbsolutePath(rawPath.trim())) {
        return githubScopeValidationError(
            `Relative repository path '${rawPath}' is not allowed on network transport; pass a registered workspace name, 'owner/repo', or an absolute registered directory path.`
        )
    }

    const resolvedAbs = path.resolve(rawPath)
    if (registry !== undefined && Object.keys(registry).length > 0) {
        const pathMatch = resolveWorkspaceFromFilePath(resolvedAbs, { projectRegistry: registry })
        if (pathMatch !== undefined) {
            return { key: pathMatch.workspaceId }
        }
        const leafKey = slug.repo ? findCanonicalRegistryKey(slug.repo, registry) : undefined
        const leafEntry = leafKey !== undefined ? registry[leafKey] : undefined
        if (leafEntry !== undefined) {
            // [INVARIANT] Registered entries with a non-empty path reject foreign clones of the same folder name;
            // path-less registry entries (`path: ""`) only bind when explicit workspace_id confirms intent.
            if (leafEntry.path !== undefined && leafEntry.path.trim() !== '') {
                const displayLeafPath = networkTransport ? '<registered>' : leafEntry.path
                return githubScopeValidationError(
                    `Repository path '${rawPath}' does not match registered path '${displayLeafPath}' for workspace '${leafKey ?? ''}'.`
                )
            }
            if (
                inputWorkspaceId !== undefined &&
                inputWorkspaceId.trim().toLowerCase() === leafKey?.toLowerCase()
            ) {
                return { key: leafKey }
            }
        }
        return githubScopeValidationError(
            `Repository path '${rawPath}' is not registered in projectRegistry.`
        )
    }

    if (networkTransport) {
        return githubScopeValidationError(
            `Repository path '${rawPath}' is not registered in projectRegistry.`
        )
    }

    if (!cwdMatchesRegistryPath(process.cwd(), resolvedAbs)) {
        return githubScopeValidationError(
            `Repository path '${rawPath}' does not match the current workspace directory.`
        )
    }
    return { key: undefined }
}

function validateProjectNumberScopeConflicts(
    registry: NonNullable<Registry>,
    resolvedRepoName: string | undefined,
    concreteWs: string | undefined,
    wsKey: string | undefined,
    repoKey: string | undefined,
    inputProjectNumber: number
): { error: true; response: Record<string, unknown> } | undefined {
    const matches = Object.entries(registry).filter(
        ([, entry]) => entry.project_number === inputProjectNumber
    )
    if (matches.length > 1) {
        return githubScopeValidationError(
            `project_number ${String(inputProjectNumber)} is registered to more than one workspace.`
        )
    }
    const projectOwner = matches[0]?.[0]
    if (projectOwner !== undefined) {
        if (
            concreteWs !== undefined &&
            (wsKey ?? concreteWs).toLowerCase() !== projectOwner.toLowerCase()
        ) {
            return githubScopeValidationError(
                `project_number ${String(inputProjectNumber)} belongs to workspace "${projectOwner}", not "${concreteWs}".`
            )
        }
        if (
            resolvedRepoName !== undefined &&
            resolvedRepoName !== '' &&
            (repoKey ?? resolvedRepoName).toLowerCase() !== projectOwner.toLowerCase()
        ) {
            return githubScopeValidationError(
                `project_number ${String(inputProjectNumber)} belongs to workspace "${projectOwner}", not repository "${resolvedRepoName}".`
            )
        }
    }
    const targetKey = repoKey ?? wsKey
    const registeredProject = targetKey !== undefined ? registry[targetKey]?.project_number : undefined
    if (registeredProject !== undefined && registeredProject !== inputProjectNumber) {
        return githubScopeValidationError(
            `project_number ${String(inputProjectNumber)} does not match registered project ${String(registeredProject)} for workspace "${targetKey ?? ''}".`
        )
    }
    return undefined
}

function validateRegistryScopeConflicts(
    registry: Registry,
    resolvedRepoName: string | undefined,
    concreteWs: string | undefined,
    inputProjectNumber: number | undefined
): { error: true; response: Record<string, unknown> } | undefined {
    if (!registry) return undefined
    const wsKey =
        concreteWs !== undefined ? findCanonicalRegistryKey(concreteWs, registry) : undefined
    const repoKey = resolvedRepoName
        ? findCanonicalRegistryKey(resolvedRepoName, registry)
        : undefined
    if (
        concreteWs !== undefined &&
        resolvedRepoName !== undefined &&
        resolvedRepoName !== '' &&
        (wsKey ?? concreteWs).toLowerCase() !== (repoKey ?? resolvedRepoName).toLowerCase()
    ) {
        return githubScopeValidationError(
            `workspace_id "${concreteWs}" does not match repository "${resolvedRepoName}".`
        )
    }
    if (inputProjectNumber !== undefined) {
        return validateProjectNumberScopeConflicts(
            registry,
            resolvedRepoName,
            concreteWs,
            wsKey,
            repoKey,
            inputProjectNumber
        )
    }
    return undefined
}

function lookupMatchedRegistryKey(
    registry: Registry | undefined,
    resolvedRepoName: string | undefined,
    concreteWs: string | undefined,
    effectiveWorkspaceScope: string | undefined,
    inputProjectNumber: number | undefined,
    namedDefault: boolean
): string | undefined {
    if (resolvedRepoName || !registry) return undefined
    let matchedRegistryKey: string | undefined
    const lookupWs = concreteWs ?? effectiveWorkspaceScope
    if (lookupWs !== undefined) {
        matchedRegistryKey =
            findCanonicalRegistryKey(lookupWs, registry) ??
            (Object.hasOwn(registry, lookupWs) ? lookupWs : undefined)
    }
    if (matchedRegistryKey === undefined && inputProjectNumber !== undefined && !namedDefault) {
        const matches = Object.entries(registry).filter(
            ([, entry]) => entry.project_number === inputProjectNumber
        )
        const matched = matches[0]
        if (matched !== undefined) matchedRegistryKey = matched[0]
    }
    return matchedRegistryKey
}

/**
 * [BOUNDARY] Sanitizes context.config and rejects relative filesystem paths under network transport.
 * [INVARIANT] Excludes `'*'` and case-insensitive `'default'` from concrete workspace resolution; suppresses defaultWorkspaceId fallback when repo, project_number, `'*'`, or `'default'` is provided.
 */
export function resolveGitHubRegistryScope(
    context: ToolContext,
    effectiveRepo: string | undefined,
    inputWorkspaceId: string | undefined,
    inputProjectNumber: number | undefined,
    slug?: ParsedRepoSlug
): RegistryScopeResolution | { error: true; response: Record<string, unknown> } {
    const safeCfg = sanitizeScopeConfigForNetwork(context.config, context.config?.runtime)
    const registry = resolveEffectiveProjectRegistry(
        safeCfg?.projectRegistry,
        safeCfg?.runtime,
        safeCfg?.allowedIoRoots
    )
    let fsMatchedKey: string | undefined
    if (slug?.isFilesystemPath === true) {
        const fsRes = resolveFilesystemRegistryKey(
            slug,
            registry,
            inputWorkspaceId,
            isEffectiveNetworkTransport(context.config?.runtime)
        )
        if ('error' in fsRes) return fsRes
        fsMatchedKey = fsRes.key
    }

    const trimmedWs = inputWorkspaceId?.trim()
    const namedDefault = trimmedWs?.toLowerCase() === 'default'
    const concreteWs =
        trimmedWs !== undefined && trimmedWs !== '' && trimmedWs !== '*' && !namedDefault
            ? trimmedWs
            : undefined
    const defaultWsRaw = safeCfg?.defaultWorkspaceId?.trim()
    const configuredDefaultWs =
        defaultWsRaw !== undefined &&
        defaultWsRaw !== '' &&
        defaultWsRaw !== '*' &&
        defaultWsRaw.toLowerCase() !== 'default'
            ? defaultWsRaw
            : undefined
    const effectiveWorkspaceScope =
        concreteWs ??
        (!effectiveRepo &&
        inputProjectNumber === undefined &&
        trimmedWs !== '*' &&
        !namedDefault
            ? configuredDefaultWs
            : undefined)

    const resolvedRepoName = fsMatchedKey ?? effectiveRepo
    const conflictError = validateRegistryScopeConflicts(
        registry,
        resolvedRepoName,
        concreteWs,
        inputProjectNumber
    )
    if (conflictError !== undefined) return conflictError

    const matchedRegistryKey = lookupMatchedRegistryKey(
        registry,
        resolvedRepoName,
        concreteWs,
        effectiveWorkspaceScope,
        inputProjectNumber,
        namedDefault
    )
    const registryKey =
        fsMatchedKey ??
        (resolvedRepoName
            ? (findCanonicalRegistryKey(resolvedRepoName, registry) ??
              (registry && Object.hasOwn(registry, resolvedRepoName)
                  ? resolvedRepoName
                  : undefined))
            : matchedRegistryKey)
    const registryEntry = registryKey && registry ? registry[registryKey] : undefined
    const hasRegistry = registry !== undefined && Object.keys(registry).length > 0
    return {
        matchedRegistryKey: fsMatchedKey ?? matchedRegistryKey,
        registryEntry,
        hasRegistry,
        registry,
        effectiveWorkspaceScope,
    }
}
