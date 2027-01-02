/**
 * Lightweight standalone Commit SHA Remapper (`dist/cli/commands/commit-remap.js`).
 *
 * [INTENT] Atomically remaps rewritten local Git commit SHAs (`--amend` / `--rescore`)
 * across `memory_journal` (`auto_context.commits`, `Commit: <sha>` trailers, and target
 * `commit-narrative` metadata/anchors) and `audit_runs.head_sha` in a single `.immediate()`
 * SQLite transaction so SHA-ancestry audit trust never drops to baseline after local rewrites.
 *
 * [BOUNDARY] Zero ONNX, Commander, or MCP SDK imports, and zero static imports of `audit-trust.ts`
 * so `tsup` never hoists `audit-trust.ts`'s `directCliMode()` or this module's `isDirectCliExecution()` into a shared chunk.
 */

import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { DatabaseAdapter } from '../../database/sqlite-adapter/database-adapter.js'
import { isMissingTableError } from '../../database/sqlite-adapter/schema-errors.js'
import { ValidationError } from '../../types/errors.js'
import { logger } from '../../utils/logger.js'
import { isRecord } from '../../utils/type-guards.js'
import { assertJsonMaxDepth, readBoundedStdin, withScopedSqlCipherEnv } from './audit-trust-env.js'
import { formatCliError } from './cli-output.js'
import {
    parseCommitRemapRequest,
    remapContentCommitTrailers,
    remapShaToken,
    resolveRemapDbAndWorkspace,
    type CommitRemapRequest,
    type CommitRemapResult,
} from './commit-remap-helpers.js'

export {
    parseCommitRemapRequest,
    type CommitRemapRequest,
    type CommitRemapResult,
} from './commit-remap-helpers.js'

interface AutoContextCandidateRow {
    id: number
    entry_type: string
    content: string
    auto_context: string
    version: number
}

function isTargetCommitNarrativeRow(
    db: DatabaseAdapter,
    row: AutoContextCandidateRow,
    parsedCtx: Record<string, unknown>,
    rawCommits: readonly unknown[],
    targetOldSha: string | undefined
): boolean {
    if (targetOldSha === undefined || rawCommits.length !== 1 || typeof rawCommits[0] !== 'string') {
        return false
    }
    const singleOrig = rawCommits[0].trim().toLowerCase()
    const shaMatches =
        singleOrig === targetOldSha ||
        (singleOrig.length >= 7 && targetOldSha.startsWith(singleOrig))
    if (!shaMatches) return false
    const tags = db.getTagsForEntry(row.id)
    if (tags.includes('session-summary')) return false
    return (
        tags.includes('commit-narrative') ||
        (parsedCtx['type'] === 'session-commits' && row.entry_type === 'technical_note')
    )
}

function remapSingleJournalRow(
    db: DatabaseAdapter,
    workspaceId: string,
    row: AutoContextCandidateRow,
    request: CommitRemapRequest,
    exactMap: ReadonlyMap<string, string>
): { updated: boolean; isTarget: boolean } {
    let parsedCtx: unknown
    try {
        parsedCtx = JSON.parse(row.auto_context)
    } catch {
        return { updated: false, isTarget: false }
    }
    if (!isRecord(parsedCtx) || !Array.isArray(parsedCtx['commits'])) {
        return { updated: false, isTarget: false }
    }
    const rawCommits = parsedCtx['commits']
    let commitsChanged = false
    const nextCommits = rawCommits.map((item: unknown) => {
        if (typeof item !== 'string') return item
        const mapped = remapShaToken(item, exactMap, request.mappings)
        if (mapped !== null && mapped !== item) {
            commitsChanged = true
            return mapped
        }
        return item
    })

    if (
        request.updatedTarget !== undefined &&
        isTargetCommitNarrativeRow(db, row, parsedCtx, rawCommits, request.updatedTarget.oldSha)
    ) {
        const target = request.updatedTarget
        const nextContent =
            target.contentBody !== undefined
                ? `${target.contentBody}\n\nCommit: ${target.newSha}`
                : remapContentCommitTrailers(row.content, exactMap, request.mappings).content
        const res = db.updateEntry(row.id, {
            workspaceId,
            expectedVersion: row.version,
            autoContext: JSON.stringify({ ...parsedCtx, commits: [target.newSha] }),
            ...(nextContent !== row.content ? { content: nextContent } : {}),
            ...(target.impactScore !== undefined ? { impactScore: target.impactScore } : {}),
            ...(target.trustScore !== undefined ? { trustScore: target.trustScore } : {}),
            ...(target.validationStatus !== undefined
                ? { validationStatus: target.validationStatus }
                : {}),
            ...(target.anchors !== undefined
                ? { anchors: target.anchors.map((p) => ({ anchorPath: p, anchorType: 'file' })) }
                : {}),
        })
        return { updated: res !== null, isTarget: res !== null }
    }

    const contentRemap = remapContentCommitTrailers(row.content, exactMap, request.mappings)
    if (!commitsChanged && !contentRemap.changed) {
        return { updated: false, isTarget: false }
    }
    const res = db.updateEntry(row.id, {
        workspaceId,
        expectedVersion: row.version,
        ...(commitsChanged
            ? { autoContext: JSON.stringify({ ...parsedCtx, commits: nextCommits }) }
            : {}),
        ...(contentRemap.changed ? { content: contentRemap.content } : {}),
    })
    return { updated: res !== null, isTarget: false }
}

function remapWorkspaceAuditRuns(
    db: DatabaseAdapter,
    workspaceId: string,
    prefixesJson: string,
    request: CommitRemapRequest,
    exactMap: ReadonlyMap<string, string>
): number {
    const nativeDb = db.getNativeDb()
    let remapped = 0
    try {
        // [INVARIANT] Probes `idx_audit_runs_ws_at` on `workspace_id = ?` with 7-char prefix filter, then updates by INTEGER PRIMARY KEY `id = ?`.
        const auditRows = nativeDb
            .prepare<[string, string], { id: number; head_sha: string }>(
                `WITH prefixes(p7) AS MATERIALIZED (
                     SELECT DISTINCT substr(value, 1, 7) FROM json_each(?)
                 )
                 SELECT id, head_sha
                 FROM audit_runs
                 WHERE workspace_id = ?
                   AND EXISTS (
                       SELECT 1 FROM prefixes
                       WHERE instr(lower(audit_runs.head_sha), p7) > 0
                   )`
            )
            .all(prefixesJson, workspaceId)
        if (auditRows.length === 0) return 0
        const updateStmt = nativeDb.prepare<[string, number]>(
            `UPDATE audit_runs SET head_sha = ? WHERE id = ?`
        )
        for (const aRow of auditRows) {
            const mappedSha = remapShaToken(aRow.head_sha, exactMap, request.mappings)
            if (mappedSha !== null && mappedSha !== aRow.head_sha) {
                updateStmt.run(mappedSha, aRow.id)
                remapped++
            }
        }
    } catch (err: unknown) {
        if (!isMissingTableError(err)) throw err
    }
    return remapped
}

function executeInTransactionRemap(
    db: DatabaseAdapter,
    workspaceId: string,
    request: CommitRemapRequest,
    exactMap: ReadonlyMap<string, string>
): { remappedEntries: number; remappedAuditRuns: number; targetEntryUpdated: boolean } {
    const nativeDb = db.getNativeDb()
    const prefixesJson = JSON.stringify(
        Array.from(new Set(request.mappings.map((m) => m.oldSha.slice(0, 7))))
    )
    return db.executeInTransaction(() => {
        // [INVARIANT] Probes partial index `idx_memory_journal_ws_autocontext` (`WHERE deleted_at IS NULL AND auto_context IS NOT NULL`).
        const rows = nativeDb
            .prepare<[string, string], AutoContextCandidateRow>(
                `WITH prefixes(p7) AS MATERIALIZED (
                     SELECT DISTINCT substr(value, 1, 7) FROM json_each(?)
                 )
                 SELECT id, entry_type, content, auto_context, version
                 FROM memory_journal
                 WHERE workspace_id = ?
                   AND deleted_at IS NULL
                   AND auto_context IS NOT NULL
                   AND auto_context LIKE '%"commits"%'
                   AND EXISTS (
                       SELECT 1 FROM prefixes
                       WHERE instr(lower(memory_journal.auto_context), p7) > 0
                          OR (instr(memory_journal.content, 'Commit: ') > 0 AND instr(lower(memory_journal.content), p7) > 0)
                   )
                 ORDER BY id ASC`
            )
            .all(prefixesJson, workspaceId)
        let remappedEntries = 0
        let targetEntryUpdated = false
        for (const row of rows) {
            const rowRes = remapSingleJournalRow(db, workspaceId, row, request, exactMap)
            if (rowRes.updated) remappedEntries++
            if (rowRes.isTarget) targetEntryUpdated = true
        }
        const remappedAuditRuns = remapWorkspaceAuditRuns(db, workspaceId, prefixesJson, request, exactMap)
        return { remappedEntries, remappedAuditRuns, targetEntryUpdated }
    })
}

export async function remapCommitShasInProcess(
    rawRequest: CommitRemapRequest,
    env: NodeJS.ProcessEnv = process.env
): Promise<CommitRemapResult> {
    const request = parseCommitRemapRequest(rawRequest)
    const prevLevel = logger.getLevel()
    logger.setLevel('error')
    try {
        const cwd = path.resolve(request.cwd)
        const { dbPath, workspaceId, registry } = resolveRemapDbAndWorkspace({ ...request, cwd }, env)
        const exactMap = new Map<string, string>(request.mappings.map((m) => [m.oldSha, m.newSha]))
        const restoreCipherEnv = withScopedSqlCipherEnv(dbPath, cwd, env)
        try {
            const db = new DatabaseAdapter(
                dbPath,
                registry !== undefined ? { projectRegistry: registry } : undefined
            )
            try {
                try {
                    await db.initialize()
                } finally {
                    restoreCipherEnv()
                }
                const counts = executeInTransactionRemap(db, workspaceId, request, exactMap)
                db.flushSave()
                return { success: true, workspaceId, ...counts }
            } finally {
                db.close()
            }
        } finally {
            restoreCipherEnv()
        }
    } finally {
        logger.setLevel(prevLevel)
    }
}

async function runStdinJsonCli(): Promise<void> {
    try {
        const raw = await readBoundedStdin()
        assertJsonMaxDepth(raw)
        let parsedJson: unknown
        try {
            parsedJson = JSON.parse(raw)
        } catch {
            throw new ValidationError('Invalid JSON payload on stdin.')
        }
        const validated = parseCommitRemapRequest(parsedJson)
        const result = await remapCommitShasInProcess(validated)
        process.stdout.write(`${JSON.stringify(result)}\n`)
    } catch (err: unknown) {
        const code = err instanceof ValidationError ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR'
        process.stderr.write(`${JSON.stringify({ success: false, error: formatCliError(err), code })}\n`)
        process.exitCode = 1
    }
}

function isDirectCliExecution(): boolean {
    const argv1 = process.argv[1]
    if (argv1 === undefined) return false
    try {
        const selfPath = path.resolve(fileURLToPath(import.meta.url))
        const targetPath = path.resolve(argv1)
        const same =
            process.platform === 'win32'
                ? selfPath.toLowerCase() === targetPath.toLowerCase()
                : selfPath === targetPath
        if (!same) return false
    } catch {
        return false
    }
    try {
        const parsed = parseArgs({
            args: process.argv.slice(2),
            options: {
                'stdin-json': { type: 'boolean' },
                help: { type: 'boolean', short: 'h' },
            },
            strict: true,
            allowPositionals: true,
        })
        if (parsed.values.help === true) {
            process.stdout.write(
                'Usage: commit-remap --stdin-json\n' +
                    'Remap commit SHAs in journal entries and audit_runs from a JSON payload on stdin.\n'
            )
            return false
        }
        if (parsed.positionals.length > 0 || parsed.values['stdin-json'] !== true) {
            process.stderr.write(
                `${JSON.stringify({
                    success: false,
                    error: 'Expected solely --stdin-json when invoking commit-remap CLI directly.',
                    code: 'VALIDATION_ERROR',
                })}\n`
            )
            process.exitCode = 1
            return false
        }
        return true
    } catch {
        process.stderr.write(
            `${JSON.stringify({
                success: false,
                error: 'Unknown argument passed to commit-remap CLI.',
                code: 'VALIDATION_ERROR',
            })}\n`
        )
        process.exitCode = 1
        return false
    }
}

if (isDirectCliExecution()) {
    void runStdinJsonCli()
}
