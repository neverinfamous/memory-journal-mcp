import { execFileSync } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createCleanSubprocessEnv } from '../helpers/subprocess-env.js'
import { NUMERIC_ID_KEY_SET } from '../../src/codemode/normalizers/generic-field-alias-tables.js'
import { isCleanCanonicalGenericRecord } from '../../src/codemode/normalizers/generic-interceptions-fastpath.js'
import { applyGenericInterceptions } from '../../src/codemode/normalizers/generic-interceptions.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import {
    buildPrefetchedCommitCounter,
    resolveSafeStalenessAnchorFile,
} from '../../src/handlers/tools/git-staleness-prefetch.js'
import { normalizeBackfillAuditedAt } from '../../scripts/backfill-audit-runs-helpers.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
    const dir = path.join(os.tmpdir(), `${prefix}${crypto.randomUUID()}`)
    fs.mkdirSync(dir, { recursive: true })
    tempDirs.push(dir)
    return dir
}

const FAST_GIT_ENV: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test User',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test User',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'commit.gpgsign',
    GIT_CONFIG_VALUE_0: 'false',
}

function initTempGitRepo(repoDir: string): string {
    execFileSync('git', ['init'], { cwd: repoDir, env: FAST_GIT_ENV, stdio: 'ignore', windowsHide: true })
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# temp repo\n', 'utf8')
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir, env: FAST_GIT_ENV, stdio: 'ignore', windowsHide: true })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, env: FAST_GIT_ENV, stdio: 'ignore', windowsHide: true })
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, env: FAST_GIT_ENV, encoding: 'utf8', windowsHide: true }).trim()
}

afterEach(() => {
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
        fs.rmSync(dir, { recursive: true, force: true })
    }
})

describe('Pass 201 code-quality audit regressions (H1, M1, M2)', () => {
    it('H1: backfill-audit-runs scans all concrete workspaces when --workspace is omitted', async () => {
        const root = makeTempDir('mj-p201-backfill-')
        const repoDir = path.join(root, 'alpha-repo')
        fs.mkdirSync(repoDir, { recursive: true })
        const headSha = initTempGitRepo(repoDir)

        const dbPath = path.join(root, 'test.db')
        const configPath = path.join(root, 'config.json')
        fs.writeFileSync(
            configPath,
            JSON.stringify({
                db: dbPath,
                projectRegistry: {
                    'alpha-repo': { path: repoDir, project_number: 7 },
                },
            }),
            'utf8'
        )

        const db = new DatabaseAdapter(dbPath)
        await db.initialize()
        try {
            db.createEntry({
                content: `Pass 3/3 convergence verified at ${headSha}`,
                entryType: 'project_decision',
                tags: ['code-quality-audit', 'convergence'],
                workspaceId: 'alpha-repo',
                projectNumber: 7,
                autoContext: JSON.stringify({ commits: [headSha] }),
            })
        } finally {
            db.close()
        }

        const childEnv = createCleanSubprocessEnv({ PROJECT_REGISTRY: '{}' })

        const tsxBin = path.resolve(
            process.cwd(),
            'node_modules',
            '.bin',
            process.platform === 'win32' ? 'tsx.cmd' : 'tsx'
        )
        const scriptPath = path.resolve(process.cwd(), 'scripts', 'backfill-audit-runs.ts')
        const rawAll = execFileSync(
            process.platform === 'win32' ? 'cmd.exe' : tsxBin,
            process.platform === 'win32'
                ? ['/c', tsxBin, scriptPath, '--config', configPath, '--db', dbPath, '--json']
                : [scriptPath, '--config', configPath, '--db', dbPath, '--json'],
            { cwd: process.cwd(), env: childEnv, encoding: 'utf8' }
        )
        const parsedAll = JSON.parse(rawAll) as { candidateCount: number; candidates: Array<{ workspaceId: string; headSha: string; auditKind: string }> }
        expect(parsedAll.candidateCount).toBe(1)
        expect(parsedAll.candidates[0]?.workspaceId).toBe('alpha-repo')
        expect(parsedAll.candidates[0]?.headSha).toBe(headSha)
        expect(parsedAll.candidates[0]?.auditKind).toBe('code-quality')

        const rawScoped = execFileSync(
            process.platform === 'win32' ? 'cmd.exe' : tsxBin,
            process.platform === 'win32'
                ? ['/c', tsxBin, scriptPath, '--config', configPath, '--db', dbPath, '--workspace', 'alpha-repo', '--json']
                : [scriptPath, '--config', configPath, '--db', dbPath, '--workspace', 'alpha-repo', '--json'],
            { cwd: process.cwd(), env: childEnv, encoding: 'utf8' }
        )
        const parsedScoped = JSON.parse(rawScoped) as { candidateCount: number }
        expect(parsedScoped.candidateCount).toBe(1)
    }, 60_000)

    it('normalizeBackfillAuditedAt normalizes bare SQLite UTC timestamps and rejects invalid dates', () => {
        expect(normalizeBackfillAuditedAt('2026-03-15 14:22:10')).toBe('2026-03-15T14:22:10.000Z')
        expect(normalizeBackfillAuditedAt('2026-03-15 14:22:10.123')).toBe('2026-03-15T14:22:10.123Z')
        expect(normalizeBackfillAuditedAt('2026-03-15T14:22:10.000Z')).toBe('2026-03-15T14:22:10.000Z')
        expect(normalizeBackfillAuditedAt('not-a-date')).toBeNull()
        expect(normalizeBackfillAuditedAt('2026-02-30T00:00:00Z')).toBeNull()
    })

    it('M1: resolveSafeStalenessAnchorFile normalizes unnormalized relative and absolute paths for prefetch lookup', () => {
        const repoRoot = makeTempDir('mj-p201-staleness-')
        const counter = buildPrefetchedCommitCounter(
            [{ date: '2026-12-22T10:00:00.000Z', files: [{ file: 'src/a.ts' }] }],
            500,
            20
        )

        const variants = [
            'src/./a.ts',
            'src/sub/../a.ts',
            'src//a.ts',
            path.join(repoRoot, 'src', 'a.ts'),
        ]
        for (const variant of variants) {
            const { relAnchorFile } = resolveSafeStalenessAnchorFile(variant, repoRoot)
            expect(relAnchorFile).toBe('src/a.ts')
            expect(counter(relAnchorFile, '2026-12-21T00:00:00.000Z')).toBe(1)
        }
    })

    it('M2: isCleanCanonicalGenericRecord rejects string target_project_number and covers all snake_case numeric ID keys', () => {
        expect(
            isCleanCanonicalGenericRecord(
                {
                    from_entry_id: 1,
                    to_entry_id: 2,
                    target_workspace_id: 'beta-repo',
                    target_project_number: 'p16',
                },
                'link_entries'
            )
        ).toBe(false)
        expect(
            isCleanCanonicalGenericRecord(
                {
                    from_entry_id: 1,
                    to_entry_id: 2,
                    target_workspace_id: 'beta-repo',
                    target_project_number: '0',
                },
                'link_entries'
            )
        ).toBe(false)
        expect(
            isCleanCanonicalGenericRecord(
                {
                    from_entry_id: 1,
                    to_entry_id: 2,
                    target_workspace_id: 'beta-repo',
                    target_project_number: '16',
                },
                'link_entries'
            )
        ).toBe(false)

        for (const key of NUMERIC_ID_KEY_SET) {
            if (/[A-Z]/.test(key)) continue
            expect(
                isCleanCanonicalGenericRecord({ [key]: '123' }, 'link_entries'),
                `Expected fast-path to return false for string ${key}`
            ).toBe(false)
        }
    })

    it('M3: grep_search bypasses generic fast-path so include/regex/path aliases are promoted', () => {
        const raw = { query: 'foo.*bar', path: 'src/', include: '*.ts', regex: true }
        expect(isCleanCanonicalGenericRecord(raw, 'grep_search')).toBe(false)

        const { args } = applyGenericInterceptions('grep_search', [{ ...raw }])
        const first = args[0] as Record<string, unknown>
        expect(first['search_path']).toBe('src/')
        expect(first['file_pattern']).toBe('*.ts')
        expect(first['is_regex']).toBe(true)
    })

    it('M1/L1: fast-path rejects non-string/oversized/control-char workspace_id and overpadded readonly aliases', () => {
        expect(isCleanCanonicalGenericRecord({ workspace_id: 42 }, 'search_entries')).toBe(false)
        expect(
            isCleanCanonicalGenericRecord({ workspace_id: 'a'.repeat(256) }, 'search_entries')
        ).toBe(false)
        expect(isCleanCanonicalGenericRecord({ workspace_id: 'ws\n' }, 'search_entries')).toBe(
            false
        )
        expect(isCleanCanonicalGenericRecord({ workspace_id: '\r\n' }, 'create_entry')).toBe(false)
        expect(
            isCleanCanonicalGenericRecord({ code: 'return 1', read__only: true }, 'mj_execute_code')
        ).toBe(false)
        expect(
            isCleanCanonicalGenericRecord({ code: 'return 1', readonly_: true }, 'mj_execute_code')
        ).toBe(false)
    })

    it('M1 (Pass 202): resolveSafeStalenessAnchorFile rejects trailing dots/spaces and space-padded Win32 reserved device names', () => {
        const repoRoot = makeTempDir('mj-p202-staleness-')
        const rejected = [
            'src/index.ts.',
            'src./index.ts',
            'src /index.ts',
            'NUL .txt',
            'CON /foo',
            'src/LPT1 .log',
        ]
        for (const anchor of rejected) {
            expect(
                () => resolveSafeStalenessAnchorFile(anchor, repoRoot),
                `Expected ${anchor} to be rejected`
            ).toThrow(/Path traversal detected/)
        }

        expect(resolveSafeStalenessAnchorFile('src/index.ts', repoRoot).relAnchorFile).toBe(
            'src/index.ts'
        )
        expect(resolveSafeStalenessAnchorFile('src/.env', repoRoot).relAnchorFile).toBe('src/.env')
    })
})
