/**
 * Regression tests for the fresh full-repo adversarial security audit sweep (1 Moderate, 4 Low).
 */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { normalizeSearchAnchorPath } from '../../src/database/sqlite-adapter/entries/search/filter-clauses.js'
import { writeMetricsSnapshotFile } from '../../src/observability/metrics-persistence.js'
import {
    closeCrossTeamAdapters,
    handleCrossTeamSearch,
} from '../../src/handlers/tools/search/cross-team.js'
import { MemoryJournalMcpError, PathTraversalError, ValidationError } from '../../src/types/errors.js'
import { getErrnoCode } from '../../src/utils/type-guards.js'
import { formatHandlerError } from '../../src/utils/error-helpers.js'
import type { IDatabaseAdapter } from '../../src/database/core/interfaces.js'
import type { ToolContext } from '../../src/handlers/tools/types.js'

function createTempDir(prefix: string): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

describe('security audit fresh sweep 4 regressions', () => {
    it('formatHandlerError redacts URL credentials and file:// paths inside error details', () => {
        const err = new MemoryJournalMcpError('upstream failed', 'INTERNAL_ERROR', 'internal', {
            recoverable: false,
            details: {
                bearerUrl: new URL('https://secret_token_value@api.example.com/v1'),
                wssUrl: new URL('wss://alice:s3cr3tpass@ws.example.com/feed'),
                fileUrl: new URL('file:///Users/alice/secret.db'),
            },
        })

        const formatted = formatHandlerError(err)
        const serialized = JSON.stringify(formatted)
        expect(serialized).not.toContain('secret_token_value')
        expect(serialized).not.toContain('s3cr3tpass')
        expect(serialized).not.toContain('/Users/alice/secret.db')
        expect(serialized).toContain('file://<sanitized_path>')
    })

    it('writeMetricsSnapshotFile writes atomically via descriptor and rejects symlink target', async () => {
        const dir = createTempDir('mj-sec-metrics-')
        try {
            const target = path.join(dir, 'metrics.json')
            await writeMetricsSnapshotFile(target, '{"ok":true}')
            expect(fs.readFileSync(target, 'utf8')).toBe('{"ok":true}')

            const realFile = path.join(dir, 'real.json')
            fs.writeFileSync(realFile, '{}', 'utf8')
            const linkPath = path.join(dir, 'link.json')
            let symlinkCreated = false
            try {
                fs.symlinkSync(realFile, linkPath)
                symlinkCreated = true
            } catch (err: unknown) {
                if (getErrnoCode(err) !== 'EPERM') {
                    throw err
                }
                expect(fs.existsSync(linkPath)).toBe(false)
            }
            if (symlinkCreated) {
                await expect(writeMetricsSnapshotFile(linkPath, '{"bad":true}')).rejects.toThrow(
                    /symlink|non-regular/i
                )
            }
        } finally {
            closeCrossTeamAdapters()
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('normalizeSearchAnchorPath and BackupManager reject CONIN$, CONOUT$, COM0, and LPT0', async () => {
        for (const reserved of ['CONIN$', 'CONOUT$', 'COM0', 'LPT0', 'com0.txt', 'lpt0.log']) {
            expect(() => normalizeSearchAnchorPath(`src/${reserved}`)).toThrow(ValidationError)
        }

        const dir = createTempDir('mj-sec-backup-')
        const adapter = new DatabaseAdapter(path.join(dir, 'test.db'))
        try {
            await adapter.initialize()
            for (const reserved of ['CONIN$', 'CONOUT$', 'COM0', 'LPT0']) {
                await expect(adapter.exportToFile(reserved)).rejects.toThrow(PathTraversalError)
            }
        } finally {
            adapter.close()
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('record-bench.mjs prepends -c core.fsmonitor=false in runGit', () => {
        const scriptPath = path.resolve(process.cwd(), 'scripts/record-bench.mjs')
        const source = fs.readFileSync(scriptPath, 'utf8')
        expect(source).toContain("spawnSync('git', ['-c', 'core.fsmonitor=false', ...args]")
    })

    it('cross_team_search excludes unauthorized primary teamDb from neighbor enrichment', async () => {
        const primaryGetRelationshipsForEntries = vi.fn().mockReturnValue([])
        const primaryDb = {
            executeRawQuery: vi.fn(),
            searchEntries: vi.fn().mockImplementation(() => {
                throw Object.assign(new Error('forbidden'), { name: 'AuthorizationError' })
            }),
            getRelationships: vi.fn().mockReturnValue([]),
            getEntriesByIds: vi.fn().mockReturnValue([]),
            getRelationshipsForEntries: primaryGetRelationshipsForEntries,
        } as unknown as IDatabaseAdapter

        const dir = createTempDir('mj-sec-cross-team-')
        const secondaryPath = path.join(dir, 'secondary.db')
        const secondaryAdapter = new DatabaseAdapter(secondaryPath)
        let secondaryClosed = false

        try {
            await secondaryAdapter.initialize()
            secondaryAdapter.createEntry({
                content: 'hello from authorized secondary',
                entryType: 'technical_note',
                workspaceId: 'ws-a',
                projectNumber: 1,
                isPersonal: false,
            })
            secondaryAdapter.close()
            secondaryClosed = true

            const context: ToolContext = {
                db: {} as IDatabaseAdapter,
                teamDb: primaryDb,
                config: {
                    additionalTeamDbs: { secondary: secondaryPath },
                    projectRegistry: {},
                },
            } as unknown as ToolContext

            const res = await handleCrossTeamSearch(
                {
                    query: 'hello',
                    workspace_id: 'ws-a',
                    project_number: 1,
                    limit: 10,
                    sort_by: 'timestamp',
                    include_neighbors: true,
                    include_archived: false,
                    compact: false,
                    team_dbs: ['primary', 'secondary'],
                } as Parameters<typeof handleCrossTeamSearch>[0],
                context
            )
            expect(res.searched_dbs).toEqual(['secondary'])
            expect(primaryGetRelationshipsForEntries).not.toHaveBeenCalled()
            expect(res.degraded).toBe(true)
        } finally {
            if (!secondaryClosed) {
                secondaryAdapter.close()
            }
            closeCrossTeamAdapters()
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })
})
