import * as fs from 'node:fs'
import * as path from 'node:path'
import type { Database } from 'better-sqlite3'
import type { OptimizeDatabaseOptions, OptimizeDatabaseResult } from '../core/interfaces.js'
import type { NativeConnectionManager } from './native-connection.js'
import type { VectorOperations } from './vector-operations.js'
import { isMissingTableError } from './schema-errors.js'
import {
    buildConsolidationPlan,
    checkAuditLedgerAnomalies,
    type ConsolidationPlanOptions,
    type ConsolidationPlanResult,
} from './consolidation-plan.js'
import { runImmediateWriteTx } from './row-helpers.js'
import { logger } from '../../utils/logger.js'

const DEFAULT_VACUUM_FREELIST_THRESHOLD = 0.1

function extractRowString(row: unknown, key: string): string {
    if (typeof row === 'object' && row !== null && key in row) {
        return String(Reflect.get(row, key))
    }
    return String(row)
}

function extractRowInt(row: unknown, key: string, fallback = 0): number {
    if (typeof row === 'object' && row !== null && key in row) {
        const val: unknown = Reflect.get(row, key)
        if (typeof val === 'number' && Number.isFinite(val)) return val
        if (typeof val === 'bigint') return Number(val)
    }
    return fallback
}

function readPragmaInt(db: Database, command: string): number {
    const val: unknown = db.pragma(command, { simple: true })
    if (typeof val === 'number' && Number.isFinite(val)) return val
    if (typeof val === 'bigint') return Number(val)
    return 0
}

function readFileSize(dbPath: string, isMemoryDb: boolean): number {
    if (isMemoryDb) return 0
    return fs.statSync(dbPath, { throwIfNoEntry: false })?.size ?? 0
}

function checkIntegrityAndForeignKeys(db: Database): {
    integrityOk: boolean
    integrityErrors?: string[]
    foreignKeysOk: boolean
    foreignKeyViolations: number
} {
    const rawIntegrity: unknown = db.pragma('integrity_check')
    const integrityMessages = Array.isArray(rawIntegrity)
        ? rawIntegrity.map((row) => extractRowString(row, 'integrity_check'))
        : [String(rawIntegrity)]
    const integrityOk =
        integrityMessages.length === 1 && integrityMessages[0]?.toLowerCase() === 'ok'

    const rawFk: unknown = db.pragma('foreign_key_check')
    const foreignKeyViolations = Array.isArray(rawFk) ? rawFk.length : 0

    return {
        integrityOk,
        ...(integrityOk ? {} : { integrityErrors: integrityMessages }),
        foreignKeysOk: foreignKeyViolations === 0,
        foreignKeyViolations,
    }
}

function countDeadTags(db: Database): number {
    try {
        const row = db
            .prepare<unknown[], { c: number }>(
                'SELECT COUNT(*) as c FROM tags WHERE NOT EXISTS (SELECT 1 FROM entry_tags et WHERE et.tag_id = tags.id)'
            )
            .get()
        return row?.c ?? 0
    } catch (err: unknown) {
        if (isMissingTableError(err)) return 0
        throw err
    }
}

function countStaleVectors(db: Database): number {
    try {
        const row = db
            .prepare<unknown[], { c: number }>(
                'SELECT COUNT(*) as c FROM vec_embeddings WHERE NOT EXISTS (SELECT 1 FROM memory_journal mj WHERE mj.id = vec_embeddings.entry_id AND mj.deleted_at IS NULL)'
            )
            .get()
        return row?.c ?? 0
    } catch (err: unknown) {
        if (isMissingTableError(err)) return 0
        throw err
    }
}

function defaultReadFreeBytes(dir: string): number | undefined {
    try {
        const stats = fs.statfsSync(dir)
        const freeBytes = stats.bavail * stats.bsize
        return Number.isFinite(freeBytes) ? freeBytes : undefined
    } catch (err: unknown) {
        logger.debug('statfsSync unavailable before VACUUM; proceeding with caution', {
            module: 'MaintenanceOperations',
            error: err instanceof Error ? err.message : String(err),
        })
        return undefined
    }
}

function shouldRunVacuum(
    mode: 'auto' | 'always' | 'never',
    pageCount: number,
    freelistCount: number,
    freelistThreshold: number,
    dbPath: string,
    isMemoryDb: boolean,
    sizeBytesBefore: number,
    readFreeBytes: (dir: string) => number | undefined
): { run: boolean; skippedReason?: string } {
    if (mode === 'never') {
        return { run: false, skippedReason: 'disabled' }
    }
    if (mode === 'auto') {
        const ratio = pageCount > 0 ? freelistCount / pageCount : 0
        if (ratio < freelistThreshold) {
            return { run: false, skippedReason: 'below_freelist_threshold' }
        }
    }
    if (!isMemoryDb) {
        const freeBytes = readFreeBytes(path.dirname(dbPath))
        if (freeBytes !== undefined && freeBytes < sizeBytesBefore * 2) {
            return { run: false, skippedReason: 'insufficient_disk_space' }
        }
    }
    return { run: true }
}

function cleanDeadTagsAndReconcile(db: Database): { deadTagsPruned: number; tagCountsReconciled: number } {
    return runImmediateWriteTx(db, () => {
        try {
            const pruned = db
                .prepare('DELETE FROM tags WHERE NOT EXISTS (SELECT 1 FROM entry_tags et WHERE et.tag_id = tags.id)')
                .run().changes
            const reconciled = db
                .prepare(
                    `WITH tag_live AS MATERIALIZED (
                         SELECT t.id AS tag_id, COUNT(mj.id) AS cnt
                         FROM tags t
                         LEFT JOIN entry_tags et ON et.tag_id = t.id
                         LEFT JOIN memory_journal mj ON mj.id = et.entry_id AND mj.deleted_at IS NULL
                         GROUP BY t.id
                     )
                     UPDATE tags
                     SET usage_count = tag_live.cnt
                     FROM tag_live
                     WHERE tags.id = tag_live.tag_id
                       AND COALESCE(tags.usage_count, -1) != tag_live.cnt`
                )
                .run().changes
            return { deadTagsPruned: pruned, tagCountsReconciled: reconciled }
        } catch (err: unknown) {
            if (isMissingTableError(err)) return { deadTagsPruned: 0, tagCountsReconciled: 0 }
            throw err
        }
    })
}

function executeVacuumIfPlanned(
    db: Database,
    plan: { run: boolean; skippedReason?: string }
): { vacuumed: boolean; vacuumSkippedReason?: string } {
    if (!plan.run) {
        return {
            vacuumed: false,
            ...(plan.skippedReason !== undefined ? { vacuumSkippedReason: plan.skippedReason } : {}),
        }
    }
    try {
        db.exec('VACUUM')
        return { vacuumed: true }
    } catch (err: unknown) {
        const errCode =
            typeof err === 'object' && err !== null && 'code' in err
                ? String(Reflect.get(err, 'code'))
                : ''
        if (errCode === 'SQLITE_BUSY') {
            return { vacuumed: false, vacuumSkippedReason: 'database_busy' }
        }
        throw err
    }
}

function runWalTruncateCheckpoint(db: Database): {
    walCheckpointed: boolean
    walBusy: number
    walLogPages: number
    walCheckpointedPages: number
} {
    const rawWal: unknown = db.pragma('wal_checkpoint(TRUNCATE)')
    const walRow: unknown = Array.isArray(rawWal) ? rawWal[0] : rawWal
    const walBusy = extractRowInt(walRow, 'busy', -1)
    const walLogPages = extractRowInt(walRow, 'log', -1)
    const walCheckpointedPages = extractRowInt(walRow, 'checkpointed', -1)
    return {
        walCheckpointed: walBusy === 0 && walLogPages >= 0,
        walBusy,
        walLogPages,
        walCheckpointedPages,
    }
}

function executeLiveOptimize(
    db: Database,
    vectorOps: VectorOperations,
    dbPath: string,
    isMemoryDb: boolean,
    before: { sizeBytesBefore: number; pageCountBefore: number; freelistCountBefore: number },
    vacuumPlan: { run: boolean; skippedReason?: string }
): OptimizeDatabaseResult {
    const { deadTagsPruned, tagCountsReconciled } = cleanDeadTagsAndReconcile(db)
    const staleVectorsCleaned = vectorOps.cleanupStaleVectors()

    let ftsOptimized = false
    try {
        db.exec("INSERT INTO fts_content(fts_content) VALUES ('optimize')")
        ftsOptimized = true
    } catch (err: unknown) {
        if (!isMissingTableError(err)) throw err
    }
    try {
        db.exec("INSERT INTO fts_trigram(fts_trigram) VALUES ('optimize')")
    } catch (err: unknown) {
        if (!isMissingTableError(err)) throw err
    }

    db.pragma('optimize')

    let walStatus = runWalTruncateCheckpoint(db)
    const { vacuumed, vacuumSkippedReason } = executeVacuumIfPlanned(db, vacuumPlan)
    // [INVARIANT] VACUUM in WAL mode writes the newly compacted image into the WAL; run a
    // post-VACUUM TRUNCATE checkpoint so `-wal` drops back to 0 bytes in a single call.
    if (vacuumed) {
        walStatus = runWalTruncateCheckpoint(db)
    }

    const pageCountAfter = readPragmaInt(db, 'page_count')
    const freelistCountAfter = readPragmaInt(db, 'freelist_count')
    const sizeBytesAfter = readFileSize(dbPath, isMemoryDb)

    return {
        integrityOk: true,
        foreignKeysOk: true,
        foreignKeyViolations: 0,
        deadTagsPruned,
        tagCountsReconciled,
        staleVectorsCleaned,
        ftsOptimized,
        plannerOptimized: true,
        walCheckpointed: walStatus.walCheckpointed,
        walBusy: walStatus.walBusy,
        walLogPages: walStatus.walLogPages,
        walCheckpointedPages: walStatus.walCheckpointedPages,
        vacuumed,
        ...(vacuumSkippedReason !== undefined ? { vacuumSkippedReason } : {}),
        sizeBytesBefore: before.sizeBytesBefore,
        sizeBytesAfter,
        pageCountBefore: before.pageCountBefore,
        pageCountAfter,
        freelistCountBefore: before.freelistCountBefore,
        freelistCountAfter,
        dryRun: false,
    }
}

function buildFailClosedResult(
    health: ReturnType<typeof checkIntegrityAndForeignKeys>,
    before: { sizeBytesBefore: number; pageCountBefore: number; freelistCountBefore: number },
    dryRun: boolean
): OptimizeDatabaseResult {
    return {
        integrityOk: health.integrityOk,
        ...(health.integrityErrors !== undefined ? { integrityErrors: health.integrityErrors } : {}),
        foreignKeysOk: health.foreignKeysOk,
        foreignKeyViolations: health.foreignKeyViolations,
        deadTagsPruned: 0,
        tagCountsReconciled: 0,
        staleVectorsCleaned: 0,
        ftsOptimized: false,
        plannerOptimized: false,
        walCheckpointed: false,
        walBusy: 0,
        walLogPages: 0,
        walCheckpointedPages: 0,
        vacuumed: false,
        vacuumSkippedReason: 'integrity_or_fk_check_failed',
        sizeBytesBefore: before.sizeBytesBefore,
        sizeBytesAfter: before.sizeBytesBefore,
        pageCountBefore: before.pageCountBefore,
        pageCountAfter: before.pageCountBefore,
        freelistCountBefore: before.freelistCountBefore,
        freelistCountAfter: before.freelistCountBefore,
        dryRun,
    }
}

function buildDryRunResult(
    db: Database,
    before: { sizeBytesBefore: number; pageCountBefore: number; freelistCountBefore: number },
    skippedReason?: string
): OptimizeDatabaseResult {
    return {
        integrityOk: true,
        foreignKeysOk: true,
        foreignKeyViolations: 0,
        deadTagsPruned: countDeadTags(db),
        tagCountsReconciled: 0,
        staleVectorsCleaned: countStaleVectors(db),
        ftsOptimized: false,
        plannerOptimized: false,
        walCheckpointed: false,
        walBusy: 0,
        walLogPages: 0,
        walCheckpointedPages: 0,
        vacuumed: false,
        ...(skippedReason !== undefined ? { vacuumSkippedReason: skippedReason } : {}),
        sizeBytesBefore: before.sizeBytesBefore,
        sizeBytesAfter: before.sizeBytesBefore,
        pageCountBefore: before.pageCountBefore,
        pageCountAfter: before.pageCountBefore,
        freelistCountBefore: before.freelistCountBefore,
        freelistCountAfter: before.freelistCountBefore,
        dryRun: true,
    }
}

/** Executes physical SQLite integrity, tag/vector cleanup, FTS5 compaction, WAL checkpoint, and conditional VACUUM. */
export class MaintenanceOperations {
    constructor(
        private connection: NativeConnectionManager,
        private vectorOps: VectorOperations,
        private readFreeBytes: (dir: string) => number | undefined = defaultReadFreeBytes
    ) {}

    optimizeDatabase(options: OptimizeDatabaseOptions = {}): OptimizeDatabaseResult {
        const vacuumMode = options.vacuum ?? 'auto'
        const rawThreshold = options.freelistThreshold ?? DEFAULT_VACUUM_FREELIST_THRESHOLD
        const freelistThreshold =
            Number.isFinite(rawThreshold) && rawThreshold >= 0 && rawThreshold <= 1
                ? rawThreshold
                : DEFAULT_VACUUM_FREELIST_THRESHOLD
        const dryRun = options.dryRun ?? false

        const db = this.connection.getNativeDb()
        const dbPath = this.connection.getDbPath()
        const isMemoryDb = dbPath === ':memory:' || dbPath.startsWith('file::memory:')

        const before = {
            sizeBytesBefore: readFileSize(dbPath, isMemoryDb),
            pageCountBefore: readPragmaInt(db, 'page_count'),
            freelistCountBefore: readPragmaInt(db, 'freelist_count'),
        }

        const health = checkIntegrityAndForeignKeys(db)
        if (!health.integrityOk || !health.foreignKeysOk) {
            return buildFailClosedResult(health, before, dryRun)
        }

        const vacuumPlan = shouldRunVacuum(
            vacuumMode,
            before.pageCountBefore,
            before.freelistCountBefore,
            freelistThreshold,
            dbPath,
            isMemoryDb,
            before.sizeBytesBefore,
            this.readFreeBytes
        )

        if (dryRun) {
            const dryResult = buildDryRunResult(db, before, vacuumPlan.skippedReason)
            return options.projectRegistry !== undefined
                ? { ...dryResult, auditLedgerHealth: checkAuditLedgerAnomalies(db, options.projectRegistry) }
                : dryResult
        }

        const liveResult = executeLiveOptimize(db, this.vectorOps, dbPath, isMemoryDb, before, vacuumPlan)
        return options.projectRegistry !== undefined
            ? { ...liveResult, auditLedgerHealth: checkAuditLedgerAnomalies(db, options.projectRegistry) }
            : liveResult
    }

    getConsolidationPlan(options?: ConsolidationPlanOptions): ConsolidationPlanResult {
        const db = this.connection.getNativeDb()
        return buildConsolidationPlan(db, options)
    }
}
