/**
 * Cross-group alias wiring and entry-creation scope enrichment helpers for JournalApi.
 */

import type { ProjectRegistryEntry } from '../../types/index.js'
import { ValidationError } from '../../types/errors.js'
import {
    findCanonicalRegistryKey,
    isEffectiveNetworkTransport,
} from '../../utils/workspace-resolver.js'
import { resolveProjectContextWithRegistry } from '../../utils/workspace-resolver-pure.js'
import {
    activeProjectRegistry,
    pairStoredScope,
} from '../../utils/write-scope.js'
import { isRecord, sanitizeValidationToken } from '../normalizers/shared-utils.js'
import { formatHandlerError } from '../../utils/error-helpers.js'
import { readProjectRegistryPayload } from '../normalizers/generic-field-aliases.js'
import type { GroupApiRecord, ProjectRegistryProvider } from './types.js'

export interface CrossGroupAliasesContext {
    core: GroupApiRecord
    search: GroupApiRecord
    analytics: GroupApiRecord
    relationships: GroupApiRecord
    io: GroupApiRecord
    admin: GroupApiRecord
    backup: GroupApiRecord
    team: GroupApiRecord
    git: GroupApiRecord
    registryProvider?: ProjectRegistryProvider
    /** Skip pre-dispatch enrichment when caller authorizes/RBAC-checks in secure-dispatcher first. */
    deferEntryEnrichment?: boolean
    copyFnSchema(source: (...args: unknown[]) => Promise<unknown>, wrapper: (...args: unknown[]) => Promise<unknown>): void
}

function parseEntryProjectNumber(
    rec: Record<string, unknown>,
    registry?: Record<string, ProjectRegistryEntry>
): number | undefined {
    if (typeof rec['project_number'] === 'string') {
        const cleaned = rec['project_number'].trim()
        const pMatch = /^p-?([1-9]\d*)$/i.exec(cleaned)
        const candidate = pMatch?.[1] ?? cleaned
        const parsed = /^[1-9]\d*$/.test(candidate) ? Number(candidate) : Number.NaN
        if (Number.isSafeInteger(parsed) && parsed > 0 && String(parsed) === candidate) {
            rec['project_number'] = parsed
        } else {
            const regKey = findCanonicalRegistryKey(cleaned, registry)
            const regProj = regKey !== undefined ? registry?.[regKey]?.project_number : undefined
            if (typeof regProj !== 'number' || !Number.isSafeInteger(regProj) || regProj <= 0) {
                throw new ValidationError(
                    `Invalid project_number '${sanitizeValidationToken(rec['project_number'])}'. Expected a positive integer.`
                )
            }
            rec['project_number'] = regProj
        }
    }
    if (typeof rec['project_number'] === 'number') return rec['project_number']
    return typeof rec['projectNumber'] === 'number' ? rec['projectNumber'] : undefined
}

function resolveRepoAliasKey(
    rawRepo: unknown,
    registry?: Record<string, ProjectRegistryEntry>
): { rawLeaf: string; matchedKey?: string } | undefined {
    if (typeof rawRepo !== 'string' || rawRepo.trim() === '') return undefined
    const trimmed = rawRepo.trim()
    const leaf = trimmed.split(/[/\\]/).filter(Boolean).pop()?.trim() ?? trimmed
    if (registry === undefined) return { rawLeaf: leaf }
    const matchedKey =
        findCanonicalRegistryKey(trimmed, registry) ?? findCanonicalRegistryKey(leaf, registry)
    return matchedKey !== undefined ? { rawLeaf: leaf, matchedKey } : { rawLeaf: leaf }
}

function getEffectiveEntryWorkspace(
    rec: Record<string, unknown>,
    itemRepoRaw: unknown,
    activeReg: Record<string, ProjectRegistryEntry> | undefined,
    fallbackWs: unknown,
    fallbackProj: unknown
): { hasExplicitWs: boolean; trimmedWs: string } {
    const itemWs = rec['workspace_id'] ?? rec['workspaceId']
    const repoInfo = itemWs === undefined ? resolveRepoAliasKey(itemRepoRaw, activeReg) : undefined
    const effectiveWs = itemWs ?? repoInfo?.matchedKey
    const itemWsNorm =
        typeof effectiveWs === 'string' && effectiveWs.trim() !== ''
            ? effectiveWs.trim().toLowerCase()
            : repoInfo !== undefined
              ? repoInfo.rawLeaf.toLowerCase()
              : ''
    const fallbackWsNorm = typeof fallbackWs === 'string' ? fallbackWs.trim().toLowerCase() : ''
    const itemNamesOtherWs =
        itemWsNorm !== '' &&
        (itemWsNorm === 'default' ? fallbackWsNorm !== 'default' : itemWsNorm !== fallbackWsNorm)
    if (itemWs === undefined && repoInfo !== undefined) {
        if (repoInfo.matchedKey !== undefined) rec['workspace_id'] = repoInfo.matchedKey
    } else if (itemWs === undefined && fallbackWs !== undefined) {
        rec['workspace_id'] = fallbackWs
    }
    // [INVARIANT] Never propagate the batch root project_number onto an item that names another workspace or repo.
    if (
        rec['project_number'] === undefined &&
        rec['projectNumber'] === undefined &&
        fallbackProj !== undefined &&
        !itemNamesOtherWs &&
        (repoInfo === undefined || repoInfo.matchedKey !== undefined || itemWsNorm === fallbackWsNorm)
    ) {
        rec['project_number'] = fallbackProj
    }
    const currentWsRaw = rec['workspace_id'] ?? rec['workspaceId']
    const hasExplicitWs =
        typeof currentWsRaw === 'string' && currentWsRaw.trim() !== '' && currentWsRaw.trim() !== '*'
    return {
        hasExplicitWs,
        trimmedWs: typeof currentWsRaw === 'string' ? currentWsRaw.trim() : '',
    }
}

export function enrichEntryRecord(
    rec: Record<string, unknown>,
    registryProvider?: ProjectRegistryProvider,
    fallbackWs?: unknown,
    fallbackProj?: unknown,
    preloadedRegistry?: Record<string, ProjectRegistryEntry> | null
): void {
    const itemWs = rec['workspace_id'] ?? rec['workspaceId']
    const itemRepoRaw = rec['repo'] ?? rec['repo_name'] ?? rec['repoName'] ?? rec['repository']
    const hasInitialWs =
        typeof (itemWs ?? fallbackWs) === 'string' &&
        String(itemWs ?? fallbackWs).trim() !== '' &&
        String(itemWs ?? fallbackWs).trim() !== '*'
    const needsRegistry =
        typeof rec['project_number'] === 'string' || hasInitialWs || typeof itemRepoRaw === 'string'
    const providerRegistry = !needsRegistry
        ? undefined
        : preloadedRegistry !== undefined
          ? (preloadedRegistry ?? undefined)
          : readProjectRegistryPayload(registryProvider?.())
    const activeReg = activeProjectRegistry(
        providerRegistry,
        registryProvider !== undefined || preloadedRegistry !== undefined
    )
    const { hasExplicitWs, trimmedWs } = getEffectiveEntryWorkspace(
        rec, itemRepoRaw, activeReg, fallbackWs, fallbackProj
    )
    const projNum = parseEntryProjectNumber(rec, activeReg)
    // [INVARIANT] No content/tag/CWD guessing: defer project-only workspace resolution
    // to `secure-dispatcher` so session scope pair-checking runs first.
    if (!hasExplicitWs) return

    if (projNum !== undefined) {
        pairStoredScope(trimmedWs, projNum, activeReg)
    } else if (
        trimmedWs.toLowerCase() !== 'default' &&
        rec['project_number'] === undefined &&
        rec['projectNumber'] === undefined
    ) {
        const resolved = resolveProjectContextWithRegistry(
            { workspace_id: trimmedWs },
            undefined,
            activeReg,
            isEffectiveNetworkTransport()
        )
        if (resolved.projectNumber !== undefined) {
            rec['project_number'] = resolved.projectNumber
        }
    }
}

export function enrichEntryParamsAndBatch(
    params: Record<string, unknown>,
    registryProvider: ProjectRegistryProvider | undefined
): void {
    const rawEntries = params['entries']
    const entriesList = Array.isArray(rawEntries) ? rawEntries : undefined
    const preloadedRegistry =
        entriesList !== undefined
            ? (readProjectRegistryPayload(registryProvider?.()) ?? null)
            : undefined
    enrichEntryRecord(params, registryProvider, undefined, undefined, preloadedRegistry)
    if (entriesList === undefined) return
    const topWs = params['workspace_id'] ?? params['workspaceId']
    const topProj = params['project_number'] ?? params['projectNumber']
    for (const item of entriesList) {
        if (isRecord(item)) {
            enrichEntryRecord(item, registryProvider, topWs, topProj, preloadedRegistry)
        }
    }
}

function wrapEntryCreatorFn(
    origFn: (...args: unknown[]) => Promise<unknown>,
    ctx: CrossGroupAliasesContext
): (...args: unknown[]) => Promise<unknown> {
    const wrapper = async (...args: unknown[]): Promise<unknown> => {
        const params = args[0]
        if (isRecord(params)) {
            try {
                enrichEntryParamsAndBatch(params, ctx.registryProvider)
            } catch (err: unknown) {
                return formatHandlerError(err)
            }
        }
        return await origFn(...args)
    }
    ctx.copyFnSchema(origFn, wrapper)
    return wrapper
}

function replaceGroupFn(
    group: GroupApiRecord,
    methodName: string,
    ctx: CrossGroupAliasesContext,
    extraAlias?: string
): void {
    const origFn = group[methodName]
    if (!origFn) return
    if (ctx.deferEntryEnrichment === true) {
        if (extraAlias !== undefined) group[extraAlias] = origFn
        return
    }
    const wrappedFn = wrapEntryCreatorFn(origFn, ctx)
    for (const key of Object.keys(group)) {
        if (group[key] === origFn) group[key] = wrappedFn
    }
    if (extraAlias !== undefined) group[extraAlias] = wrappedFn
}

export function wireCrossGroupAliasesHelper(ctx: CrossGroupAliasesContext): void {
    const searchEntriesFn = ctx.search['searchEntries']
    if (searchEntriesFn) {
        ctx.core['searchEntries'] = searchEntriesFn
        ctx.core['search'] = searchEntriesFn
        ctx.core['listEntries'] = searchEntriesFn
        const readQueryFn = async (...args: unknown[]): Promise<unknown> => {
            const res = await searchEntriesFn(...args)
            return isRecord(res) && 'entries' in res ? { ...res, rows: res['entries'] } : res
        }
        ctx.copyFnSchema(searchEntriesFn, readQueryFn)
        ctx.core['readQuery'] = readQueryFn
    }

    replaceGroupFn(ctx.core, 'createEntry', ctx, 'upsert')
    replaceGroupFn(ctx.team, 'teamCreateEntry', ctx)
    replaceGroupFn(ctx.admin, 'batchCreateEntries', ctx)
    replaceGroupFn(ctx.team, 'teamBatchCreateEntries', ctx)

    for (const adminKey of ['deleteEntry', 'updateEntry', 'mergeTags', 'restoreEntry', 'searchAuditLog'] as const) {
        const fn = ctx.admin[adminKey]
        if (fn) ctx.core[adminKey] = fn
    }
    if (ctx.search['listDeletedEntries']) ctx.core['listDeletedEntries'] = ctx.search['listDeletedEntries']
    if (ctx.search['recordSearchFeedback']) ctx.core['recordSearchFeedback'] = ctx.search['recordSearchFeedback']

    const semanticFn = ctx.search['semanticSearch']
    if (semanticFn) {
        const wrappedSemanticFn = async (...args: unknown[]): Promise<unknown> => {
            const res = await semanticFn(...args)
            if (isRecord(res) && Array.isArray(res['entries']) && res['entries'].length === 0) {
                return { ...res, warning: 'Semantic search returned no entries' }
            }
            return res
        }
        ctx.copyFnSchema(semanticFn, wrappedSemanticFn)
        for (const group of [ctx.search, ctx.core]) {
            for (const key of Object.keys(group)) {
                if (group[key] === semanticFn) group[key] = wrappedSemanticFn
            }
        }
        ctx.search['semanticSearch'] = wrappedSemanticFn
        ctx.core['semanticSearch'] = wrappedSemanticFn
    }

    if (ctx.search['getVectorIndexStats']) {
        ctx.core['getVectorIndexStats'] = ctx.search['getVectorIndexStats']
        ctx.core['vectorStats'] = ctx.search['getVectorIndexStats']
    }
    if (ctx.admin['rebuildVectorIndex']) ctx.core['rebuildVectorIndex'] = ctx.admin['rebuildVectorIndex']
    if (ctx.admin['addToVectorIndex']) ctx.core['addToVectorIndex'] = ctx.admin['addToVectorIndex']
    if (ctx.io['exportEntries']) ctx.core['exportEntries'] = ctx.io['exportEntries']
    if (ctx.backup['backupJournal']) {
        ctx.core['backupJournal'] = ctx.backup['backupJournal']
        ctx.admin['backup'] = ctx.backup['backupJournal']
    }
    if (ctx.backup['restoreBackup']) ctx.admin['restoreBackup'] = ctx.backup['restoreBackup']
    if (ctx.analytics['getStatistics']) {
        ctx.core['getStatistics'] = ctx.analytics['getStatistics']
        ctx.core['count'] = ctx.analytics['getStatistics']
        ctx.admin['getStatistics'] = ctx.analytics['getStatistics']
        ctx.admin['analyze'] = ctx.analytics['getStatistics']
    }
    if (ctx.core['getEntryById']) ctx.core['exists'] = ctx.core['getEntryById']
    if (ctx.core['markAnchorsStale']) {
        ctx.git['markAnchorsStale'] = ctx.core['markAnchorsStale']
        ctx.git['mark_anchors_stale'] = ctx.core['markAnchorsStale']
    }
    if (ctx.git['checkEntryStaleness']) ctx.core['checkEntryStaleness'] = ctx.git['checkEntryStaleness']
}
