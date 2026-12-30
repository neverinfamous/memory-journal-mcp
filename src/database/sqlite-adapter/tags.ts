import type { Database, Statement } from 'better-sqlite3'
import { logger } from '../../utils/logger.js'
import { ResourceNotFoundError, QueryError, ValidationError } from '../../types/errors.js'
import type { Tag } from '../../types/index.js'
import type { NativeConnectionManager } from './native-connection.js'
import { effectiveWorkspace } from '../workspace-scope.js'
import { MAX_TAG_LENGTH, TAG_ALIASES, TAG_CONTROL_CHAR_RE } from '../../types/entities.js'
import { bucketInParams, runImmediateWriteTx, SCOPED_IN_PARAM_BUCKETS } from './row-helpers.js'

const hasDeletedAtCache = new WeakMap<Database, boolean>()

interface TagLinkStatements {
    insertTags: Statement
    insertEntryTags: Statement<unknown[], { tag_id: number }>
    selectIdsByBucket: Map<string, Statement<unknown[], { id: number }>>
    incUsageByBucket: Map<string, Statement>
    selectEntryTagsByBucket: Map<number, Statement<unknown[], { entry_id: number; name: string }>>
}

const tagLinkStmtsCache = new WeakMap<Database, TagLinkStatements>()

function getTagLinkStatements(db: Database): TagLinkStatements {
    let cached = tagLinkStmtsCache.get(db)
    if (cached === undefined) {
        cached = {
            insertTags: db.prepare(
                'INSERT OR IGNORE INTO tags (name, usage_count) SELECT value, 0 FROM json_each(?)'
            ),
            insertEntryTags: db.prepare<unknown[], { tag_id: number }>(
                'INSERT OR IGNORE INTO entry_tags (entry_id, tag_id) SELECT ?, CAST(value AS INTEGER) FROM json_each(?) RETURNING tag_id'
            ),
            selectIdsByBucket: new Map(),
            incUsageByBucket: new Map(),
            selectEntryTagsByBucket: new Map(),
        }
        tagLinkStmtsCache.set(db, cached)
    }
    return cached
}

function getSelectIdsStmt(
    db: Database,
    stmts: TagLinkStatements,
    placeholders: string
): Statement<unknown[], { id: number }> {
    let stmt = stmts.selectIdsByBucket.get(placeholders)
    if (stmt === undefined) {
        stmt = db.prepare<unknown[], { id: number }>(
            `SELECT id FROM tags WHERE name IN (${placeholders})`
        )
        stmts.selectIdsByBucket.set(placeholders, stmt)
    }
    return stmt
}

function getIncUsageStmt(
    db: Database,
    stmts: TagLinkStatements,
    placeholders: string
): Statement {
    let stmt = stmts.incUsageByBucket.get(placeholders)
    if (stmt === undefined) {
        stmt = db.prepare(
            `UPDATE tags SET usage_count = COALESCE(usage_count, 0) + 1 WHERE id IN (${placeholders})`
        )
        stmts.incUsageByBucket.set(placeholders, stmt)
    }
    return stmt
}

const REVERSE_TAG_ALIASES = new Map<string, string[]>()
for (const [alias, canonical] of Object.entries(TAG_ALIASES)) {
    const key = canonical.toLowerCase()
    const list = REVERSE_TAG_ALIASES.get(key) ?? []
    list.push(alias.toLowerCase())
    REVERSE_TAG_ALIASES.set(key, list)
}

/** Expand tag filter inputs with lowercase equivalents and bidirectional TAG_ALIASES synonyms. */
export function expandTagFilterValues(tags: readonly string[]): string[] {
    const expanded = new Set<string>()
    for (const raw of tags) {
        const lower = raw.trim().toLowerCase()
        if (lower === '') continue
        expanded.add(lower)
        const forward = Object.hasOwn(TAG_ALIASES, lower) ? TAG_ALIASES[lower] : undefined
        if (forward !== undefined) {
            const canonical = forward.toLowerCase()
            expanded.add(canonical)
            for (const sib of REVERSE_TAG_ALIASES.get(canonical) ?? []) {
                expanded.add(sib)
            }
        }
        for (const rev of REVERSE_TAG_ALIASES.get(lower) ?? []) {
            expanded.add(rev)
        }
    }
    return Array.from(expanded)
}

export class TagsManager {
    private ctx: NativeConnectionManager

    constructor(ctx: NativeConnectionManager) {
        this.ctx = ctx
    }

    private get db(): Database {
        return this.ctx.getNativeDb()
    }

    linkTagsToEntry(entryId: number, tagNames: string[]): void {
        if (tagNames.length === 0) return

        const runLink = (): void => {
            const db = this.db
            const uniqueTags = Array.from(new Set(tagNames.filter((t) => t.length > 0)))
            if (uniqueTags.length === 0) return

            const stmts = getTagLinkStatements(db)
            stmts.insertTags.run(JSON.stringify(uniqueTags))
            const tagIds: number[] = []
            for (const { placeholders, params } of bucketInParams(uniqueTags)) {
                const rows = getSelectIdsStmt(db, stmts, placeholders).all(...params)
                for (const row of rows) tagIds.push(row.id)
            }
            if (tagIds.length === 0) return

            const newlyLinkedRows = stmts.insertEntryTags.all(entryId, JSON.stringify(tagIds))
            const newlyLinkedTagIds = newlyLinkedRows.map((row) => row.tag_id)

            for (const { placeholders, params } of bucketInParams(newlyLinkedTagIds)) {
                getIncUsageStmt(db, stmts, placeholders).run(...params)
            }
        }

        if (this.db.inTransaction) {
            runLink()
        } else {
            runImmediateWriteTx(this.db, runLink)
        }
    }

    getTagsForEntry(entryId: number): string[] {
        const rows = this.db
            .prepare<unknown[], { name: string }>(
                `SELECT t.name FROM tags t
                 JOIN entry_tags et ON t.id = et.tag_id
                 WHERE et.entry_id = ?`
            )
            .all(entryId)

        return rows.map((r) => r.name)
    }

    batchGetTagsForEntries(ids: number[]): Map<number, string[]> {
        const tagMap = new Map<number, string[]>()
        const validIds = Array.from(new Set(ids.filter((id) => Number.isSafeInteger(id) && id > 0)))
        if (validIds.length === 0) return tagMap

        const stmts = getTagLinkStatements(this.db)
        for (const { placeholders, params } of bucketInParams(validIds)) {
            let stmt = stmts.selectEntryTagsByBucket.get(params.length)
            if (stmt === undefined) {
                stmt = this.db.prepare<unknown[], { entry_id: number; name: string }>(
                    `SELECT et.entry_id, t.name
                     FROM entry_tags et
                     JOIN tags t ON et.tag_id = t.id
                     WHERE et.entry_id IN (${placeholders})`
                )
                stmts.selectEntryTagsByBucket.set(params.length, stmt)
            }
            const rows = stmt.all(...params)

            for (const row of rows) {
                const existing = tagMap.get(row.entry_id)
                if (existing) {
                    existing.push(row.name)
                } else {
                    tagMap.set(row.entry_id, [row.name])
                }
            }
        }
        return tagMap
    }

    private buildTagScopeClause(
        workspaceId?: string,
        projectNumber?: number
    ): { filters: string[]; params: unknown[] } | null {
        const wsId = effectiveWorkspace(workspaceId)
        if (projectNumber !== undefined && (!Number.isSafeInteger(projectNumber) || projectNumber <= 0)) {
            return null
        }
        // [INVARIANT] Cache only true so legacy DBs without deleted_at re-probe pragma_table_info after in-place migration.
        let hasDeletedAt = hasDeletedAtCache.get(this.db)
        if (hasDeletedAt === undefined) {
            hasDeletedAt =
                this.db
                    .prepare(
                        "SELECT 1 FROM pragma_table_info('memory_journal') WHERE name = 'deleted_at'"
                    )
                    .get() !== undefined
            if (hasDeletedAt) hasDeletedAtCache.set(this.db, true)
        }
        const filters = [hasDeletedAt ? 'mj.deleted_at IS NULL' : '1 = 1']
        const params: unknown[] = []
        if (wsId !== '*') {
            filters.push('mj.workspace_id = ?')
            params.push(wsId)
        }
        if (projectNumber !== undefined) {
            filters.push('mj.project_number = ?')
            params.push(projectNumber)
        }
        return { filters, params }
    }

    countTags(workspaceId?: string, projectNumber?: number): number {
        const scope = this.buildTagScopeClause(workspaceId, projectNumber)
        if (scope === null) return 0
        const row = this.db
            .prepare<unknown[], { cnt: number }>(
                `SELECT COUNT(DISTINCT et.tag_id) AS cnt
                 FROM entry_tags et
                 JOIN memory_journal mj ON et.entry_id = mj.id
                 WHERE ${scope.filters.join(' AND ')}`
            )
            .get(...scope.params)
        return row?.cnt ?? 0
    }

    listTags(workspaceId?: string, projectNumber?: number): Tag[] {
        const scope = this.buildTagScopeClause(workspaceId, projectNumber)
        if (scope === null) return []
        const rows = this.db
            .prepare<unknown[], { id: number; name: string; usage_count: number }>(
                `SELECT t.id, t.name, COUNT(et.entry_id) as usage_count
                 FROM tags t
                 JOIN entry_tags et ON t.id = et.tag_id
                 JOIN memory_journal mj ON et.entry_id = mj.id
                 WHERE ${scope.filters.join(' AND ')}
                 GROUP BY t.id, t.name
                 HAVING COUNT(et.entry_id) > 0
                 ORDER BY usage_count DESC, t.name ASC`
            )
            .all(...scope.params)

        return rows.map((r) => ({ id: r.id, name: r.name, usageCount: r.usage_count }))
    }

    mergeTags(
        sourceTag: string,
        targetTag: string,
        workspaceId?: string,
        projectNumber?: number
    ): { entriesUpdated: number; sourceDeleted: boolean } {
        const trimmedSource = sourceTag.trim()
        const trimmedTarget = targetTag.trim()
        if (trimmedSource.length === 0 || trimmedTarget.length === 0) {
            throw new ValidationError('Tag name cannot be empty or whitespace.')
        }
        if (trimmedSource.length > MAX_TAG_LENGTH || trimmedTarget.length > MAX_TAG_LENGTH) {
            throw new ValidationError(
                `Tag name must be at most ${String(MAX_TAG_LENGTH)} characters.`
            )
        }
        if (TAG_CONTROL_CHAR_RE.test(trimmedSource) || TAG_CONTROL_CHAR_RE.test(trimmedTarget)) {
            throw new ValidationError('Tag names must not contain control characters')
        }
        if (trimmedSource.toLowerCase() === trimmedTarget.toLowerCase()) {
            throw new ValidationError(
                `Cannot merge tag '${sourceTag}' into itself ('${targetTag}').`
            )
        }
        if (projectNumber !== undefined && (!Number.isSafeInteger(projectNumber) || projectNumber <= 0)) {
            throw new ValidationError('project_number must be a positive integer')
        }
        const scopeId = effectiveWorkspace(workspaceId)
        const scopedWorkspace = scopeId === '*' ? undefined : scopeId
        const scopedProject = projectNumber

        const result = runImmediateWriteTx(this.db, () => {
            const sourceTagId = this.resolveSourceTagId(trimmedSource)
            const entryIds = this.selectSourceTagEntryIds(
                sourceTagId,
                scopedWorkspace,
                scopedProject
            )
            if (
                (scopedWorkspace !== undefined || scopedProject !== undefined) &&
                entryIds.length === 0
            ) {
                throw new ResourceNotFoundError('Tag', trimmedSource)
            }
            const targetTagId = this.ensureTargetTagId(trimmedTarget)
            const entriesUpdated = this.linkTargetTagToEntries(targetTagId, entryIds)
            const sourceDeleted = this.detachSourceTag(sourceTagId, entryIds)
            return { entriesUpdated, sourceDeleted }
        })

        this.ctx.scheduleSave()
        logger.info('Tags merged', {
            module: 'SqliteAdapter',
            operation: 'mergeTags',
            context: {
                sourceTag: trimmedSource,
                targetTag: trimmedTarget,
                entriesUpdated: result.entriesUpdated,
            },
        })

        return result
    }

    /** Select non-deleted entry ids linked to `sourceTagId` within the optional scope. */
    private selectSourceTagEntryIds(
        sourceTagId: number,
        scopedWorkspace: string | undefined,
        scopedProject: number | undefined
    ): number[] {
        const conditions = ['et.tag_id = ?', 'mj.deleted_at IS NULL']
        const selectParams: unknown[] = [sourceTagId]
        if (scopedWorkspace !== undefined) {
            conditions.push('mj.workspace_id = ?')
            selectParams.push(scopedWorkspace)
        }
        if (scopedProject !== undefined) {
            conditions.push('mj.project_number = ?')
            selectParams.push(scopedProject)
        }
        const entryRows = this.db
            .prepare<unknown[], { entry_id: number }>(
                `SELECT et.entry_id FROM entry_tags et
                 JOIN memory_journal mj ON et.entry_id = mj.id
                 WHERE ${conditions.join(' AND ')}`
            )
            .all(...selectParams)
        return entryRows.map((r) => r.entry_id)
    }

    /** Link entries not already linked to `targetTagId` in one set-based statement and update usage count. */
    private linkTargetTagToEntries(targetTagId: number, entryIds: number[]): number {
        if (entryIds.length === 0) return 0
        const db = this.db
        const insertedCount = db
            .prepare(
                `INSERT OR IGNORE INTO entry_tags (entry_id, tag_id)
                 SELECT CAST(value AS INTEGER), ? FROM json_each(?)`
            )
            .run(targetTagId, JSON.stringify(entryIds)).changes
        if (insertedCount > 0) {
            db.prepare('UPDATE tags SET usage_count = usage_count + ? WHERE id = ?').run(
                insertedCount,
                targetTagId
            )
        }
        return insertedCount
    }

    /** Resolve an existing source tag id, purge orphaned `entry_tags` links, and decrement `tags.usage_count` (clamped at 0 via `MAX(0, ...)`). */
    private resolveSourceTagId(sourceTag: string): number {
        const db = this.db
        const sourceRow = db
            .prepare<unknown[], { id: number }>('SELECT id FROM tags WHERE name = ?')
            .get(sourceTag)
        if (!sourceRow) throw new ResourceNotFoundError('Tag', sourceTag)
        const sourceTagId = sourceRow.id
        const purged = db
            .prepare(
                `DELETE FROM entry_tags WHERE tag_id = ? AND NOT EXISTS (SELECT 1 FROM memory_journal mj WHERE mj.id = entry_tags.entry_id)`
            )
            .run(sourceTagId)
        if (purged.changes > 0) {
            db.prepare('UPDATE tags SET usage_count = MAX(0, usage_count - ?) WHERE id = ?').run(
                purged.changes,
                sourceTagId
            )
        }
        return sourceTagId
    }

    /** Ensure target tag exists after scope checks succeed, purge orphaned `entry_tags` links, and decrement `tags.usage_count` (clamped at 0 via `MAX(0, ...)`). */
    private ensureTargetTagId(targetTag: string): number {
        const db = this.db
        db.prepare('INSERT OR IGNORE INTO tags (name, usage_count) VALUES (?, 0)').run(targetTag)
        const targetRow = db
            .prepare<unknown[], { id: number }>('SELECT id FROM tags WHERE name = ?')
            .get(targetTag)
        if (!targetRow) throw new QueryError(`Failed to get or create target tag: ${targetTag}`)
        const targetTagId = targetRow.id

        const purged = db
            .prepare(
                `DELETE FROM entry_tags WHERE tag_id = ? AND NOT EXISTS (SELECT 1 FROM memory_journal mj WHERE mj.id = entry_tags.entry_id)`
            )
            .run(targetTagId)
        if (purged.changes > 0) {
            db.prepare('UPDATE tags SET usage_count = MAX(0, usage_count - ?) WHERE id = ?').run(
                purged.changes,
                targetTagId
            )
        }
        return targetTagId
    }

    /**
     * Remove `sourceTagId` from the pre-filtered `entryIds`, then delete the source tag if no
     * links remain. Returns whether the source tag was deleted.
     */
    private detachSourceTag(sourceTagId: number, entryIds: number[]): boolean {
        const db = this.db
        if (entryIds.length > 0) {
            let totalDeleted = 0
            for (const { placeholders, params } of bucketInParams(entryIds, SCOPED_IN_PARAM_BUCKETS)) {
                const delResult = db
                    .prepare(
                        `DELETE FROM entry_tags WHERE tag_id = ? AND entry_id IN (${placeholders})`
                    )
                    .run(sourceTagId, ...params)
                totalDeleted += delResult.changes
            }
            db.prepare('UPDATE tags SET usage_count = MAX(0, usage_count - ?) WHERE id = ?').run(
                totalDeleted,
                sourceTagId
            )
        }

        const remaining = db
            .prepare<unknown[], { '1': number }>('SELECT 1 FROM entry_tags WHERE tag_id = ? LIMIT 1')
            .get(sourceTagId)
        const sourceDeleted = remaining === undefined
        if (sourceDeleted) {
            db.prepare('DELETE FROM tags WHERE id = ?').run(sourceTagId)
        }
        return sourceDeleted
    }
}
