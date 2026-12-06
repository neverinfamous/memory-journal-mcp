import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { normalizeAnchorFilePath } from '../../src/database/sqlite-adapter/repo-map-anchors.js'

describe('Repo Map Anchor Aggregation (queryRepoMapAnchors)', () => {
    let tmpDir: string
    let db: DatabaseAdapter

    beforeAll(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `mj-repo-map-anchors-${crypto.randomUUID()}-`))
        db = new DatabaseAdapter(path.join(tmpDir, 'test.db'))
        await db.initialize()
    })

    afterAll(() => {
        db.close()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('normalizes Windows slashes, leading ./, :line ranges, and #symbol suffixes while rejecting traversal, UNC, drives, ADS, and Win32 devices', () => {
        expect(normalizeAnchorFilePath('./src\\handlers\\repo.ts#buildMap')).toBe('src/handlers/repo.ts')
        expect(normalizeAnchorFilePath('src/handlers/repo.ts:L10-L20')).toBe('src/handlers/repo.ts')
        expect(normalizeAnchorFilePath('src/handlers/repo.ts:42')).toBe('src/handlers/repo.ts')
        expect(normalizeAnchorFilePath('/src/index.ts/')).toBe('src/index.ts')
        expect(normalizeAnchorFilePath('')).toBeNull()
        expect(normalizeAnchorFilePath('../secret.ts')).toBeNull()
        expect(normalizeAnchorFilePath('src/../escape.ts')).toBeNull()
        expect(normalizeAnchorFilePath('\\\\server\\share\\a.ts')).toBeNull()
        expect(normalizeAnchorFilePath('//server/share/a.ts')).toBeNull()
        expect(normalizeAnchorFilePath('C:\\repo\\a.ts')).toBeNull()
        expect(normalizeAnchorFilePath('src/a.ts:stream')).toBeNull()
        expect(normalizeAnchorFilePath('src/CON')).toBeNull()
        expect(normalizeAnchorFilePath('src/NUL.txt')).toBeNull()
    })

    it('aggregates active and stale anchors per file, rolls up ancestor directories, and enforces workspace/project isolation', () => {
        const e1 = db.createEntry({
            content: 'Decision on repo map scanner',
            workspaceId: 'repo-alpha',
            projectNumber: 10,
            anchors: [
                { anchorPath: 'src/handlers/repo-map/scanner.ts', anchorType: 'file' },
                { anchorPath: 'src/handlers/repo-map/scanner.ts#scanRepositoryTree', anchorType: 'symbol' },
            ],
        })
        const e2 = db.createEntry({
            content: 'Older note on scanner',
            workspaceId: 'repo-alpha',
            projectNumber: 10,
            anchors: [
                { anchorPath: 'src/handlers/repo-map/scanner.ts', anchorType: 'file' },
                { anchorPath: 'src/handlers/repo-map/labels.ts', anchorType: 'file' },
            ],
        })
        // Mark e2's labels.ts anchor stale
        const e2Anchors = db.getAnchorsByEntryId(e2.id, 'repo-alpha')
        const labelsAnchor = e2Anchors.find((a) => a.anchorPath.endsWith('labels.ts'))
        expect(labelsAnchor).toBeDefined()
        if (labelsAnchor !== undefined) {
            db.updateAnchorStatus(labelsAnchor.id, 'stale', 'repo-alpha', 10)
        }

        // Soft-deleted entry should be excluded
        const deleted = db.createEntry({
            content: 'Deleted entry',
            workspaceId: 'repo-alpha',
            projectNumber: 10,
            anchors: [{ anchorPath: 'src/handlers/repo-map/deleted.ts', anchorType: 'file' }],
        })
        db.deleteEntry(deleted.id, false, 'repo-alpha')

        // Different workspace and different project_number should be isolated
        db.createEntry({
            content: 'Other workspace entry',
            workspaceId: 'repo-beta',
            projectNumber: 20,
            anchors: [{ anchorPath: 'src/handlers/repo-map/scanner.ts', anchorType: 'file' }],
        })
        db.createEntry({
            content: 'Same workspace other project',
            workspaceId: 'repo-alpha',
            projectNumber: 99,
            anchors: [{ anchorPath: 'src/handlers/repo-map/other-project.ts', anchorType: 'file' }],
        })

        const summary = db.getRepoMapAnchors('repo-alpha', 10)
        expect(summary.distinctPaths).toBe(2)
        expect(summary.totalActive).toBe(3) // 2 on e1 + 1 on e2
        expect(summary.totalStale).toBe(1)

        const scannerStats = summary.byPath.get('src/handlers/repo-map/scanner.ts')
        expect(scannerStats?.totalCount).toBe(2) // deduplicated per entry
        expect(scannerStats?.recentIds).toContain(e1.id)
        expect(scannerStats?.recentIds).toContain(e2.id)

        const labelsStats = summary.byPath.get('src/handlers/repo-map/labels.ts')
        expect(labelsStats?.staleCount).toBe(1)

        // Ancestor directory roll-up
        const dirStats = summary.byPath.get('src/handlers/repo-map')
        expect(dirStats?.totalCount).toBe(2)
        const srcStats = summary.byPath.get('src')
        expect(srcStats?.totalCount).toBe(2)

        // Deleted and cross-project/cross-workspace paths excluded
        expect(summary.byPath.has('src/handlers/repo-map/deleted.ts')).toBe(false)
        expect(summary.byPath.has('src/handlers/repo-map/other-project.ts')).toBe(false)

        // NaN limit falls back safely to bounded default rather than unbounded LIMIT NULL
        const nanSummary = db.getRepoMapAnchors('repo-alpha', 10, Number.NaN)
        expect(nanSummary.distinctPaths).toBe(2)
        expect(nanSummary.totalActive).toBe(3)
    })
})
