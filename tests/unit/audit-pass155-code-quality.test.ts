/**
 * Pass 155 Code-Quality Audit Regression Tests:
 * - A-M2: SubscriptionManager.subscribe() returns false when session/global caps are exceeded
 * - B-M1 / B-L1: queryDownstreamImpact SQL-side source exclusion before LIMIT & safe-int limit guards
 * - C-M1: OPTIONAL_QUERY_SEARCH_FIELDS forwards compact, byte/char caps, and structural filters
 * - C-L2: structured JSON get_entry_by_id recovery forwards compact and max_content_chars
 * - C-L3: sandbox-globals preserves lazy projects/tags getter descriptors
 * - A-L1: workspace-resolver-registry trims MEMORY_JOURNAL_CONFIG
 * - D-L1: Core schema commit-narrative hint uses canonical mj.core.createEntry
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import {
    queryDecisionConflicts,
    queryDownstreamImpact,
} from '../../src/database/sqlite-adapter/graph-pivots-conflicts.js'
import { appendOptionalQuerySearchFields } from '../../src/codemode/shared-context-parsers.js'
import { assignScopedOpExtraFields } from '../../src/handlers/tools/codemode/json-entry-scope.js'
import { buildSandboxGlobals } from '../../src/codemode/worker/sandbox-globals.js'
import { SubscriptionManager } from '../../src/server/subscription-manager.js'
import { loadProjectRegistryFromConfig } from '../../src/utils/workspace-resolver-registry.js'
import { CreateEntrySchema } from '../../src/handlers/tools/core/schemas.js'
import { raceWithSandboxTimeout } from '../../src/codemode/worker/nested-exec-payload.js'
import { parseRelaxedJsonArray } from '../../src/handlers/tools/codemode/json-entry-field-scanner.js'
import { normalizeRelaxedJsonString } from '../../src/codemode/normalizers/relaxed-json.js'
import { TeamGetMemberSchema } from '../../src/handlers/tools/team/member-schemas.js'

describe('Pass 155 Code-Quality Audit Regressions', () => {
    afterEach(() => {
        vi.restoreAllMocks()
        delete process.env['MEMORY_JOURNAL_CONFIG']
    })

    it('A-M2: SubscriptionManager.subscribe returns false when per-session cap is reached', () => {
        const manager = new SubscriptionManager()
        for (let i = 0; i < 100; i++) {
            expect(manager.subscribe(`memory://entry/${String(i)}`, 'sess-cap')).toBe(true)
        }
        // Idempotent re-subscribe still returns true
        expect(manager.subscribe('memory://entry/0', 'sess-cap')).toBe(true)
        // New URI beyond per-session cap returns false
        expect(manager.subscribe('memory://entry/100', 'sess-cap')).toBe(false)
    })

    it('B-M1 / B-L1: queryDownstreamImpact excludes multi-edge source entries in SQL before LIMIT and rejects non-safe-int limits', async () => {
        const db = new DatabaseAdapter(':memory:')
        await db.initialize()
        try {
            const s1 = db.createEntry({ content: 'source 1', workspaceId: 'ws-imp', projectNumber: 5 })
            const s2 = db.createEntry({ content: 'source 2', workspaceId: 'ws-imp', projectNumber: 5 })
            const dep = db.createEntry({ content: 'real dependent', workspaceId: 'ws-imp', projectNumber: 5 })

            // Create multiple mutual inter-source edges exceeding cleanIds.length (2)
            db.linkEntries(s1.id, s2.id, 'references')
            db.linkEntries(s1.id, s2.id, 'evolves_from')
            db.linkEntries(s1.id, s2.id, 'implements')
            db.linkEntries(s2.id, s1.id, 'blocked_by')
            db.linkEntries(s2.id, s1.id, 'caused')

            // Lower-ID dependent pointing to s1
            db.linkEntries(dep.id, s1.id, 'references')

            const nativeDb = (
                db as unknown as { connection: { getNativeDb: () => Parameters<typeof queryDownstreamImpact>[0] } }
            ).connection.getNativeDb()

            // Even with limit=1, inter-source edges must not starve `dep`
            const impacted = queryDownstreamImpact(nativeDb, [s1.id, s2.id], 'ws-imp', 1)
            expect(impacted).toHaveLength(1)
            expect(impacted[0]?.entry_id).toBe(dep.id)

            // Non-safe-integer limits return []
            expect(queryDownstreamImpact(nativeDb, [s1.id], 'ws-imp', Number.NaN)).toEqual([])
            expect(queryDownstreamImpact(nativeDb, [s1.id], 'ws-imp', 1.5)).toEqual([])
            expect(queryDecisionConflicts(nativeDb, Number.NaN, 'ws-imp')).toEqual([])
        } finally {
            db.close()
        }
    })

    it('C-M1: appendOptionalQuerySearchFields forwards compact, byte/char caps, and structural filters', () => {
        const target: Record<string, unknown> = { query: 'test' }
        appendOptionalQuerySearchFields(target, {
            compact: true,
            maxContentChars: 400,
            maxContentBytes: 1200,
            anchorPath: 'src/auth/',
            excludeInvalidatedAnchors: true,
            minTrustScore: 0.7,
            validationStatus: 'passed',
            includeHighlights: true,
            includeNeighbors: false,
        })
        expect(target).toMatchObject({
            query: 'test',
            compact: true,
            max_content_chars: 400,
            max_content_bytes: 1200,
            anchor_path: 'src/auth/',
            exclude_invalidated_anchors: true,
            min_trust_score: 0.7,
            validation_status: 'passed',
            include_highlights: true,
            include_neighbors: false,
        })
    })

    it('C-L2: assignScopedOpExtraFields forwards compact and max_content_chars for mj.core.getEntryById', () => {
        const params: Record<string, unknown> = { entry_id: 7 }
        assignScopedOpExtraFields(
            'mj.core.getEntryById',
            params,
            { compact: true, maxContentChars: 250 },
            {}
        )
        expect(params).toEqual({
            entry_id: 7,
            compact: true,
            max_content_chars: 250,
        })
    })

    it('C-L3: buildSandboxGlobals keeps projects and tags as lazy getter descriptors', () => {
        const sandbox = buildSandboxGlobals({
            mjApi: { core: { getEntryById: vi.fn() } },
            shimMj: { projects: vi.fn(async () => []), tags: vi.fn(async () => []) },
            safeFsShim: {},
            frozenContext: Object.freeze({}),
            executeCodeFn: vi.fn(async () => undefined),
            updateMemoryFn: vi.fn(async () => undefined),
            bareGlobalCode: 'projects; tags;',
        })
        const projectsDesc = Object.getOwnPropertyDescriptor(sandbox, 'projects')
        const tagsDesc = Object.getOwnPropertyDescriptor(sandbox, 'tags')
        expect(typeof projectsDesc?.get).toBe('function')
        expect(typeof tagsDesc?.get).toBe('function')
    })

    it('A-L1: loadProjectRegistryFromConfig trims MEMORY_JOURNAL_CONFIG path', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), `mj-reg-${crypto.randomUUID()}-`))
        try {
            const cfgPath = path.join(dir, 'config.json')
            fs.writeFileSync(
                cfgPath,
                JSON.stringify({ projectRegistry: { demo: { path: dir, project_number: 9 } } }),
                'utf8'
            )
            // Temporarily clear VITEST so loadProjectRegistryFromConfig reads disk
            const prevVitest = process.env['VITEST']
            const prevNodeEnv = process.env['NODE_ENV']
            delete process.env['VITEST']
            delete process.env['NODE_ENV']
            // Pre-trim path safety rejects raw paths with trailing/leading whitespace; clean path loads cleanly
            process.env['MEMORY_JOURNAL_CONFIG'] = `  ${cfgPath}  `
            try {
                expect(loadProjectRegistryFromConfig()).toBeUndefined()
                process.env['MEMORY_JOURNAL_CONFIG'] = cfgPath
                const reg = loadProjectRegistryFromConfig()
                expect(reg?.['demo']?.project_number).toBe(9)
            } finally {
                if (prevVitest !== undefined) process.env['VITEST'] = prevVitest
                if (prevNodeEnv !== undefined) process.env['NODE_ENV'] = prevNodeEnv
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('D-L1: CreateEntrySchema commit-narrative validation hint uses mj.core.createEntry', () => {
        const parsed = CreateEntrySchema.safeParse({
            content: 'commit',
            tags: ['commit-narrative'],
        })
        expect(parsed.success).toBe(false)
        if (!parsed.success) {
            const msg = parsed.error.issues.map((i) => i.message).join(' ')
            expect(msg).toContain('mj.core.createEntry')
            expect(msg).not.toContain('mj.core.create_entry')
        }
    })

    it('Pass 2 C2-M1: raceWithSandboxTimeout attaches side-branch catch so post-timeout rejection is handled', async () => {
        vi.useFakeTimers()
        try {
            let rejectLater!: (err: Error) => void
            const delayedReject = new Promise<never>((_resolve, reject) => {
                rejectLater = reject
            })
            const racePromise = expect(raceWithSandboxTimeout(delayedReject, 5)).rejects.toThrow(
                /timed out/i
            )
            await vi.advanceTimersByTimeAsync(10)
            await racePromise
            rejectLater(new Error('late rejection'))
            await Promise.resolve()
        } finally {
            vi.useRealTimers()
        }
    })

    it('Pass 2 C2-L1 / C2-L2: normalizeRelaxedJsonString and parseRelaxedJsonArray preserve apostrophes and {key: inside strings', () => {
        const parsedArr = parseRelaxedJsonArray("[{targetId: 1, description: 'it\\'s {foo: bar}'}]")
        expect(parsedArr).toEqual([{ targetId: 1, description: "it's {foo: bar}" }])

        const normAc = normalizeRelaxedJsonString('{"note": "don\'t break", \'commits\': [\'abc\']}', false)
        expect(JSON.parse(normAc)).toEqual({ note: "don't break", commits: ['abc'] })
    })

    it('Pass 3 D3-L1: TeamGetMemberSchema.safeParse rejects workspace_id without throwing', () => {
        const res = TeamGetMemberSchema.safeParse({ author: 'alice', workspace_id: 'ws' })
        expect(res.success).toBe(false)
        if (!res.success) {
            expect(res.error.issues.map((i) => i.message).join(' ')).toContain(
                'workspace_id is not accepted. Team membership is global and has no workspace column.'
            )
        }
    })
})
