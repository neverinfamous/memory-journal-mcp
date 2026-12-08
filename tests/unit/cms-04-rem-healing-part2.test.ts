import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { postProcessNormalizedKeys } from '../../src/codemode/api/key-normalizer-postprocess.js'
import { MarkAnchorsStaleSchema } from '../../src/handlers/tools/core/staleness-tools.js'
import {
    HOST_FILESYSTEM_PATH_RE,
    sanitizeErrorMessageForResponse,
} from '../../src/utils/error-helpers.js'
import { evaluateWorkspaceAnchors } from '../../src/handlers/tools/git-staleness.js'
import {
    normalizeRelationshipTypeInput,
    preprocessRelationshipItem,
} from '../../src/handlers/tools/schemas/entry-constants.js'
import { isRecord } from '../../src/utils/type-guards.js'
import type { ToolHandlerConfig } from '../../src/types/index.js'

describe('CMS-04 REM Self-Healing Regressions (Part 2)', () => {
    let db: DatabaseAdapter

    beforeEach(async () => {
        db = new DatabaseAdapter(':memory:')
        await db.initialize()
    })

    afterEach(() => {
        db.close()
    })

    it('does not inject workspace_id/project_number into mark_anchors_stale updates[] items', () => {
        const markPayload: Record<string, unknown> = {
            workspace_id: 'memory-journal-mcp',
            project_number: 5,
            updates: [
                { id: 101, status: 'stale' },
                { id: 102, status: 'valid' },
            ],
        }
        postProcessNormalizedKeys(markPayload, 'markanchorsstale')
        const parsed = MarkAnchorsStaleSchema.parse(markPayload)
        expect(parsed.updates).toEqual([
            { id: 101, status: 'stale' },
            { id: 102, status: 'valid' },
        ])

        const batchUpdatePayload: Record<string, unknown> = {
            workspace_id: 'memory-journal-mcp',
            project_number: 5,
            updates: [{ entry_id: 10, content: 'updated' }],
        }
        postProcessNormalizedKeys(batchUpdatePayload, 'batchupdateentries')
        const rawBatchItems = batchUpdatePayload['updates']
        expect(Array.isArray(rawBatchItems)).toBe(true)
        const firstBatchItem = Array.isArray(rawBatchItems) ? rawBatchItems[0] : undefined
        expect(isRecord(firstBatchItem)).toBe(true)
        if (isRecord(firstBatchItem)) {
            expect(firstBatchItem['workspace_id']).toBe('memory-journal-mcp')
            expect(firstBatchItem['project_number']).toBe(5)
        }
    })

    it('preserves memory:// and https:// URIs while sanitizing host filesystem paths', () => {
        const uriMsg =
            'Read memory://briefing/<repo>, check memory://agent-context/<project-name>, or see https://github.com/org/repo.'
        expect(uriMsg.replace(HOST_FILESYSTEM_PATH_RE, '<sanitized_path>')).toBe(uriMsg)
        expect(sanitizeErrorMessageForResponse(uriMsg)).toBe(uriMsg)

        const winPath = 'Failed to open C:\\Users\\dev\\repo\\file.ts and D:/work/db.sqlite'
        expect(winPath.replace(HOST_FILESYSTEM_PATH_RE, '<sanitized_path>')).toBe(
            'Failed to open <sanitized_path> and <sanitized_path>'
        )
        expect(sanitizeErrorMessageForResponse(winPath)).toBe(
            'Failed to open <sanitized_path> and <sanitized_path>'
        )

        const unixPath = "ENOENT: open '/var/data/journal.db' or /Users/dev/app/index.ts"
        expect(unixPath.replace(HOST_FILESYSTEM_PATH_RE, '<sanitized_path>')).toBe(
            "ENOENT: open '<sanitized_path>' or <sanitized_path>"
        )
        expect(sanitizeErrorMessageForResponse(unixPath)).toBe(
            "ENOENT: open '<sanitized_path>' or <sanitized_path>"
        )

        const uncPath = 'Cannot read \\\\fileserver\\share\\journal.db'
        expect(uncPath.replace(HOST_FILESYSTEM_PATH_RE, '<sanitized_path>')).toBe(
            'Cannot read <sanitized_path>'
        )
    })

    it('resolves companion .wiki repo anchors in evaluateWorkspaceAnchors without false invalidation', async () => {
        const tmpBase = path.join(os.tmpdir(), `mj-cms04-wiki-${crypto.randomUUID()}`)
        const mainRepo = path.join(tmpBase, 'sample-repo')
        const wikiRepo = `${mainRepo}.wiki`
        fs.mkdirSync(path.join(mainRepo, '.git'), { recursive: true })
        fs.mkdirSync(path.join(wikiRepo, '.git'), { recursive: true })
        fs.writeFileSync(path.join(mainRepo, 'README.md'), '# Main\n', 'utf8')
        fs.writeFileSync(path.join(wikiRepo, 'Automations.md'), '# Wiki\n', 'utf8')

        try {
            const entry = db.createEntry({
                content: 'Updated Automations.md in companion wiki repo',
                entryType: 'technical_note',
                workspaceId: 'sample-repo',
                projectNumber: 77,
                anchors: [
                    { anchorPath: 'README.md', anchorType: 'file', status: 'pending' },
                    { anchorPath: 'Automations.md', anchorType: 'file', status: 'pending' },
                    { anchorPath: 'Deleted.md', anchorType: 'file', status: 'pending' },
                ],
            })

            const registry: NonNullable<ToolHandlerConfig['projectRegistry']> = {
                'sample-repo': { path: mainRepo, project_number: 77 },
            }
            const seenCwds = new Map<string, string>()
            const outcome = await evaluateWorkspaceAnchors({
                db,
                wsId: 'sample-repo',
                rawWs: 'sample-repo',
                rawProj: 77,
                resolvedEntryId: entry.id,
                registry,
                countCommitsSince: (anchorPath, _since, cwd) => {
                    seenCwds.set(anchorPath, cwd)
                    return Promise.resolve(anchorPath === 'Automations.md' ? 1 : 0)
                },
            })

            expect(outcome.skipped).toBe(false)
            const byPath = new Map(outcome.rows.map((r) => [r.path, r]))
            expect(byPath.get('README.md')?.newStatus).toBe('valid')
            expect(byPath.get('README.md')?.isDeleted).toBe(false)
            expect(byPath.get('Automations.md')?.newStatus).toBe('stale')
            expect(byPath.get('Automations.md')?.isDeleted).toBe(false)
            expect(byPath.get('Automations.md')?.commitsSince).toBe(1)
            expect(seenCwds.get('Automations.md')).toBe(path.resolve(wikiRepo))
            expect(byPath.get('Deleted.md')?.newStatus).toBe('invalidated')
            expect(byPath.get('Deleted.md')?.isDeleted).toBe(true)
        } finally {
            fs.rmSync(tmpBase, { recursive: true, force: true })
        }
    })

    it('normalizes relationship type synonyms like documents and follows_up while preserving caused_by', () => {
        expect(normalizeRelationshipTypeInput('documents')).toBe('clarifies')
        expect(normalizeRelationshipTypeInput('explains')).toBe('clarifies')
        expect(normalizeRelationshipTypeInput('summarizes')).toBe('clarifies')
        expect(normalizeRelationshipTypeInput('follows_up')).toBe('evolves_from')
        expect(normalizeRelationshipTypeInput('related-to')).toBe('references')
        expect(normalizeRelationshipTypeInput('supersedes')).toBe('evolves_from')
        expect(normalizeRelationshipTypeInput('duplicates')).toBe('references')
        expect(normalizeRelationshipTypeInput('depends_on')).toBe('blocked_by')
        expect(normalizeRelationshipTypeInput('resolves')).toBe('resolved')
        expect(normalizeRelationshipTypeInput('builds_on')).toBe('evolves_from')
        expect(normalizeRelationshipTypeInput('caused_by')).toBe('caused_by')

        expect(
            preprocessRelationshipItem({ target_id: 17337, relation_type: 'documents' })
        ).toEqual({
            targetId: 17337,
            relationType: 'clarifies',
        })
    })
})
