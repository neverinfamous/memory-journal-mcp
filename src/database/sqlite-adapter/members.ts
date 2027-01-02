import { MemoryJournalMcpError, QueryError } from '../../types/errors.js'
import { logger } from '../../utils/logger.js'
import { isMissingTableError } from './schema-errors.js'
import { getSingleRow, runImmediateWriteTx } from './row-helpers.js'
import type { IDatabaseConnection, TeamMember, TeamRole } from '../core/interfaces.js'

const TEAM_ROLES: readonly TeamRole[] = ['admin', 'member', 'viewer']
const TEAM_MEMBER_COLUMNS = 'id, author, role, display_name, added_by, created_at, updated_at'

function parseTeamRole(raw: unknown): TeamRole {
    if (typeof raw === 'string') {
        const matched = TEAM_ROLES.find((r) => r === raw)
        if (matched !== undefined) return matched
    }
    throw new QueryError(`Invalid team member role in database: ${String(raw)}`)
}

function duplicateMemberError(author: string): MemoryJournalMcpError {
    return new MemoryJournalMcpError(
        `Failed to add team member: Member already exists (${author})`,
        'CONFLICT',
        'conflict',
        {
            suggestion: 'Use team_update_member_role to change an existing member role.',
            recoverable: false,
        }
    )
}

export class MembersManager {
    private db: IDatabaseConnection
    private rbacActiveCache: { db: object; active: boolean; dataVersion: number } | null = null

    constructor(db: IDatabaseConnection) {
        this.db = db
    }

    private readDataVersion(
        nativeDb: NonNullable<ReturnType<NonNullable<IDatabaseConnection['getNativeDb']>>>
    ): number | null {
        if (typeof nativeDb.pragma !== 'function') return null
        try {
            const dv = nativeDb.pragma('data_version', { simple: true })
            return typeof dv === 'number' && Number.isSafeInteger(dv) ? dv : null
        } catch (error: unknown) {
            logger.debug('PRAGMA data_version unavailable; falling back to uncached RBAC check', {
                module: 'MembersManager',
                error: error instanceof Error ? error.message : String(error),
            })
            return null
        }
    }

    private mapToTeamMember(row: Record<string, unknown>): TeamMember {
        return {
            id: Number(row['id']),
            author: String(row['author']),
            role: parseTeamRole(row['role']),
            displayName: typeof row['display_name'] === 'string' ? row['display_name'] : null,
            addedBy: typeof row['added_by'] === 'string' ? row['added_by'] : null,
            createdAt: String(row['created_at']),
            updatedAt: String(row['updated_at']),
        }
    }

    addMember(author: string, role: TeamRole, addedBy?: string, displayName?: string): TeamMember {
        try {
            const nativeDb = this.db.getNativeDb?.()
            let insertedRow: Record<string, unknown> | undefined
            if (nativeDb !== undefined && typeof nativeDb.transaction === 'function') {
                runImmediateWriteTx(nativeDb, () => {
                    const activeRow = nativeDb
                        .prepare<unknown[], { '1'?: unknown }>(
                            `SELECT 1 FROM team_members LIMIT 1`
                        )
                        .get()
                    const isActive = activeRow !== undefined
                    if (!isActive && role !== 'admin') {
                        throw new QueryError(
                            `First team member must be bootstrapped with the 'admin' role (received '${role}')`
                        )
                    }
                    const existing = nativeDb
                        .prepare<unknown[], { id?: unknown }>(
                            `SELECT id FROM team_members WHERE author = ? COLLATE NOCASE`
                        )
                        .get(author)
                    if (existing !== undefined) {
                        throw duplicateMemberError(author)
                    }
                    insertedRow = nativeDb
                        .prepare<unknown[], Record<string, unknown>>(
                            `INSERT INTO team_members (author, role, added_by, display_name)
                             VALUES (?, ?, ?, ?)
                             RETURNING ${TEAM_MEMBER_COLUMNS}`
                        )
                        .get(author, role, addedBy ?? null, displayName ?? null)
                })
            } else {
                if (!this.isRbacActive() && role !== 'admin') {
                    throw new QueryError(
                        `First team member must be bootstrapped with the 'admin' role (received '${role}')`
                    )
                }
                const existing = this.getMember(author)
                if (existing) {
                    throw duplicateMemberError(author)
                }
                if (nativeDb !== undefined) {
                    insertedRow = nativeDb
                        .prepare<unknown[], Record<string, unknown>>(
                            `INSERT INTO team_members (author, role, added_by, display_name)
                             VALUES (?, ?, ?, ?)
                             RETURNING ${TEAM_MEMBER_COLUMNS}`
                        )
                        .get(author, role, addedBy ?? null, displayName ?? null)
                } else {
                    this.db.run(
                        `INSERT INTO team_members (author, role, added_by, display_name)
                         VALUES (?, ?, ?, ?)`,
                        [author, role, addedBy ?? null, displayName ?? null]
                    )
                }
            }

            this.invalidateCache()

            const member =
                insertedRow !== undefined ? this.mapToTeamMember(insertedRow) : this.getMember(author)
            if (!member) {
                throw new QueryError(`Failed to retrieve newly added member: ${author}`)
            }
            return member
        } catch (error) {
            if (error instanceof MemoryJournalMcpError) throw error
            if (error instanceof Error && error.message.includes('UNIQUE constraint failed')) {
                throw duplicateMemberError(author)
            }
            if (error instanceof Error) {
                throw new QueryError(`Failed to add team member: ${error.message}`)
            }
            throw error
        }
    }

    removeMember(author: string): boolean {
        try {
            const nativeDb = this.db.getNativeDb?.()
            if (nativeDb !== undefined) {
                const runDelete = (): boolean => {
                    const current = nativeDb
                        .prepare<unknown[], { role: string }>(
                            `SELECT role FROM team_members WHERE author = ? COLLATE NOCASE`
                        )
                        .get(author)
                    if (current === undefined) return false
                    if (current.role === 'admin') {
                        const counts = nativeDb
                            .prepare<[], { total: number; admins: number }>(
                                `SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE role = 'admin') AS admins FROM team_members`
                            )
                            .get()
                        if ((counts?.admins ?? 0) <= 1 && (counts?.total ?? 0) > 1) {
                            throw new QueryError(
                                'Cannot remove the last admin member while other team members exist. Promote another admin first.'
                            )
                        }
                    }
                    const info = nativeDb
                        .prepare(`DELETE FROM team_members WHERE author = ? COLLATE NOCASE`)
                        .run(author)
                    return info.changes > 0
                }
                const deleted =
                    typeof nativeDb.transaction === 'function'
                        ? runImmediateWriteTx(nativeDb, runDelete)
                        : runDelete()
                if (!deleted) return false
                this.invalidateCache()
                return true
            }
            const existing = this.getMember(author)
            if (existing === null) {
                return false
            }
            if (existing.role === 'admin') {
                const all = this.listMembers()
                const admins = all.filter((m) => m.role === 'admin')
                if (admins.length <= 1 && all.length > 1) {
                    throw new QueryError(
                        'Cannot remove the last admin member while other team members exist. Promote another admin first.'
                    )
                }
            }

            this.db.run(`DELETE FROM team_members WHERE author = ? COLLATE NOCASE`, [author])
            this.invalidateCache()
            return true
        } catch (error) {
            if (error instanceof MemoryJournalMcpError) throw error
            if (error instanceof Error) {
                throw new QueryError(`Failed to remove team member: ${error.message}`)
            }
            throw error
        }
    }

    updateRole(author: string, newRole: TeamRole): TeamMember | null {
        try {
            const nativeDb = this.db.getNativeDb?.()
            if (nativeDb !== undefined) {
                const doUpdate = (): Record<string, unknown> | undefined => {
                    if (newRole !== 'admin') {
                        const current = nativeDb
                            .prepare<unknown[], { role: string }>(
                                `SELECT role FROM team_members WHERE author = ? COLLATE NOCASE`
                            )
                            .get(author)
                        if (current?.role === 'admin') {
                            const adminCount = nativeDb
                                .prepare<[], { cnt: number }>(
                                    `SELECT COUNT(*) AS cnt FROM team_members WHERE role = 'admin'`
                                )
                                .get()
                            if ((adminCount?.cnt ?? 0) <= 1) {
                                throw new QueryError(
                                    'Cannot demote the last admin member. Promote another admin first.'
                                )
                            }
                        }
                    }
                    return nativeDb
                        .prepare<unknown[], Record<string, unknown>>(
                            `UPDATE team_members
                             SET role = ?, updated_at = datetime('now')
                             WHERE author = ? COLLATE NOCASE
                             RETURNING ${TEAM_MEMBER_COLUMNS}`
                        )
                        .get(newRole, author)
                }
                const row =
                    typeof nativeDb.transaction === 'function'
                        ? runImmediateWriteTx(nativeDb, doUpdate)
                        : doUpdate()
                return row ? this.mapToTeamMember(row) : null
            }
            if (newRole !== 'admin') {
                const current = this.getMember(author)
                if (current?.role === 'admin') {
                    const admins = this.listMembers().filter((m) => m.role === 'admin')
                    if (admins.length <= 1) {
                        throw new QueryError(
                            'Cannot demote the last admin member. Promote another admin first.'
                        )
                    }
                }
            }
            const sql = `UPDATE team_members 
                 SET role = ?, updated_at = datetime('now') 
                 WHERE author = ? COLLATE NOCASE`
            this.db.run(sql, [newRole, author])
            return this.getMember(author)
        } catch (error) {
            if (error instanceof MemoryJournalMcpError) {
                throw error
            }
            if (error instanceof Error) {
                throw new QueryError(`Failed to update member role: ${error.message}`)
            }
            throw error
        }
    }

    getMember(author: string): TeamMember | null {
        try {
            const sql = `SELECT ${TEAM_MEMBER_COLUMNS} FROM team_members WHERE author = ? COLLATE NOCASE`
            const nativeDb = this.db.getNativeDb?.()
            if (nativeDb !== undefined) {
                const row = nativeDb
                    .prepare<unknown[], Record<string, unknown>>(sql)
                    .get(author)
                return row ? this.mapToTeamMember(row) : null
            }
            const results = this.db.exec(sql, [author])
            const row = getSingleRow(results)
            if (!row) return null
            return this.mapToTeamMember(row)
        } catch (error) {
            if (isMissingTableError(error)) {
                // Table might not exist yet if legacy DB or schema not fully applied
                return null
            }
            if (error instanceof Error) {
                throw new QueryError(`Failed to get team member: ${error.message}`)
            }
            throw error
        }
    }

    listMembers(): TeamMember[] {
        try {
            const sql = `SELECT ${TEAM_MEMBER_COLUMNS} FROM team_members ORDER BY author ASC`
            const nativeDb = this.db.getNativeDb?.()
            if (nativeDb !== undefined) {
                const rows = nativeDb.prepare<unknown[], Record<string, unknown>>(sql).all()
                return rows.map((row) => this.mapToTeamMember(row))
            }
            const results = this.db.exec(sql)
            if (results.length === 0 || (results[0]?.values.length ?? 0) === 0 || (results[0]?.columns.length ?? 0) === 0) {
                return []
            }

            const firstResult = results[0]
            if (!firstResult) return []

            return firstResult.values.map(row => {
                const mappedRow: Record<string, unknown> = {}
                for (let i = 0; i < firstResult.columns.length; i++) {
                    const col = firstResult.columns[i]
                    if (col) mappedRow[col] = row[i]
                }
                return this.mapToTeamMember(mappedRow)
            })
        } catch (error) {
            if (isMissingTableError(error)) {
                return []
            }
            if (error instanceof Error) {
                throw new QueryError(`Failed to list team members: ${error.message}`)
            }
            throw error
        }
    }

    getMemberCount(): number {
        try {
            const sql = `SELECT COUNT(*) as count FROM team_members`
            const nativeDb = this.db.getNativeDb?.()
            if (nativeDb !== undefined) {
                const row = nativeDb.prepare<unknown[], { count?: unknown }>(sql).get()
                return typeof row?.count === 'number' ? row.count : 0
            }
            const results = this.db.exec(sql)
            const row = getSingleRow(results)
            return typeof row?.['count'] === 'number' ? row['count'] : 0
        } catch (error) {
             if (isMissingTableError(error)) {
                return 0
            }
            if (error instanceof Error) {
                throw new QueryError(`Failed to count team members: ${error.message}`)
            }
            throw error
        }
    }

    // [INVARIANT] SQLite PRAGMA data_version only increments on cross-connection writes;
    // same-connection mutations (addMember/removeMember/applyTeamSchema/close) must call invalidateCache().
    isRbacActive(): boolean {
        const nativeDb = this.db.getNativeDb?.()
        const dv = nativeDb !== undefined ? this.readDataVersion(nativeDb) : null
        if (
            dv !== null &&
            nativeDb !== undefined &&
            this.rbacActiveCache?.db === nativeDb &&
            this.rbacActiveCache.dataVersion === dv
        ) {
            return this.rbacActiveCache.active
        }
        let isActive: boolean
        try {
            const sql = `SELECT 1 FROM team_members LIMIT 1`
            if (nativeDb !== undefined) {
                const row = nativeDb.prepare<unknown[], { '1'?: unknown }>(sql).get()
                isActive = row !== undefined
            } else {
                const results = this.db.exec(sql)
                isActive = getSingleRow(results) !== null
            }
        } catch (error) {
            if (isMissingTableError(error)) {
                return false
            }
            if (error instanceof Error) {
                throw new QueryError(`Failed to check RBAC status: ${error.message}`)
            }
            throw error
        }
        if (dv !== null && nativeDb !== undefined) {
            this.rbacActiveCache = { db: nativeDb, active: isActive, dataVersion: dv }
        }
        return isActive
    }

    invalidateCache(): void {
        this.rbacActiveCache = null
    }

    resolveRole(author: string, defaultRole: TeamRole | 'denied' = 'denied'): TeamRole | null {
        // [BOUNDARY] Empty or missing `team_members` table fails open to `'admin'` for legacy compatibility.
        if (!this.isRbacActive()) {
            return 'admin'
        }

        const member = this.getMember(author)
        if (member) {
            return member.role
        }

        return defaultRole === 'denied' ? null : defaultRole
    }
}
