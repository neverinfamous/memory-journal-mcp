/**
 * Focused regression tests for `/memory-journal-mcp-audit-session-briefing` Round 42 findings.
 */
import fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_BRIEFING_CONFIG } from '../../src/handlers/resources/briefing-config.js'
import { buildGraphLines } from '../../src/handlers/resources/core/briefing/graph-lines.js'
import type { BriefingGraphPivots } from '../../src/handlers/resources/core/briefing/graph-pivots-section.js'
import { getGitHubResourceDefinitions } from '../../src/handlers/resources/github.js'
import * as resourceShared from '../../src/handlers/resources/shared.js'
import type { ResourceContext } from '../../src/handlers/resources/shared.js'
import { lookupRunIdx } from '../../src/handlers/tools/audit-trust-critical-helpers.js'
import type { GitAncestrySnapshot } from '../../src/handlers/tools/audit-trust-git.js'
import {
    createInitialConfigState,
    parseStructuralDiskRegistry,
} from '../../src/utils/config-manager-layers.js'
import { reduceExternalDiskWrite } from '../../src/utils/config-manager-update-reducer.js'
import { isValidProjectPath } from '../../src/utils/project-registry-guards.js'

describe('session-briefing audit round 42 regressions', () => {
    it('D1b: memory://github/status does not leak restricted defaultProjectNumber on network transport', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-r42-gh-'))
        const allowed = path.join(tmpRoot, 'allowed')
        const allowedRepo = path.join(allowed, 'repo')
        const restricted = path.join(tmpRoot, 'restricted')
        fs.mkdirSync(allowedRepo, { recursive: true })
        const getProjectKanban = vi.fn().mockResolvedValue({ columns: [] })
        const getRepoContext = vi.fn().mockResolvedValue({
            commit: 'abc1234',
            issues: [],
            pullRequests: [],
            workflowRuns: [],
            milestones: [],
            degraded: [],
        })
        const resolveSpy = vi.spyOn(resourceShared, 'resolveScopedGitHubRepo').mockResolvedValue({
            owner: 'example',
            repo: 'repo',
            branch: 'main',
            lastModified: undefined,
            registryKey: 'allowed',
            github: {
                getRepoContext,
                getProjectKanban,
            },
        } as unknown as Awaited<ReturnType<typeof resourceShared.resolveScopedGitHubRepo>>)
        try {
            const defs = getGitHubResourceDefinitions()
            const statusDef = defs.find((d) => d.uri === 'memory://github/status/{+repo}')
            expect(statusDef).toBeDefined()

            const ctx = {
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    allowedIoRoots: [allowed],
                    defaultProjectNumber: 99,
                    projectRegistry: {
                        allowed: { path: allowedRepo },
                        restricted: { path: path.join(restricted, 'repo'), project_number: 99 },
                    },
                },
                runtime: { networkTransport: true, dbScopeConfig: { allowedIoRoots: [allowed] } },
            } as unknown as ResourceContext

            await statusDef!.handler('memory://github/status/allowed', ctx)
            expect(getRepoContext).toHaveBeenCalledTimes(1)
            expect(getProjectKanban).not.toHaveBeenCalled()
        } finally {
            resolveSpy.mockRestore()
            fs.rmSync(tmpRoot, { recursive: true, force: true })
        }
    })

    it('A2a: parseStructuralDiskRegistry skips entries with non-string path', () => {
        const parsed = parseStructuralDiskRegistry({
            good: { path: '/tmp/good', project_number: 1 },
            bad: { path: 123, project_number: 2 },
            pathless: { project_number: 3 },
        })
        expect(parsed).toBeDefined()
        expect(Object.keys(parsed ?? {})).toEqual(['good', 'pathless'])
    })

    it('A2a: reduceExternalDiskWrite clears unfilteredProjectRegistry when diskConfig omits projectRegistry', () => {
        const hostPath = path.resolve(os.tmpdir(), 'mj-r42-host')
        const initialConfig = {
            briefingConfig: {
                ...DEFAULT_BRIEFING_CONFIG,
                projectRegistry: {
                    hostRepo: { path: hostPath, project_number: 7 },
                },
            },
            rawToolFilter: undefined,
            codemodeInternalFullAccess: false,
            configFilePath: undefined,
        }
        const diskFile = {
            projectRegistry: {
                hostRepo: { path: hostPath, project_number: 7 },
            },
        }
        const state = createInitialConfigState(initialConfig, diskFile)
        expect(state.disk.unfilteredProjectRegistry?.['hostRepo']).toBeDefined()

        const next = reduceExternalDiskWrite(state, {
            diskConfig: { briefingEntries: 5 },
            visibleRegistry: undefined,
            change: { kind: 'delete', from: 'hostRepo' },
        })
        expect(next.disk.unfilteredProjectRegistry).toBeUndefined()
    })

    it('A2a: isValidProjectPath fails closed on codeless or non-Error lstatSync throws', () => {
        const spy = vi.spyOn(fs, 'lstatSync').mockImplementation(() => {
            throw new Error('synthetic codeless failure')
        })
        try {
            expect(isValidProjectPath(path.resolve(os.tmpdir(), 'mj-r42-codeless'))).toBe(false)
        } finally {
            spy.mockRestore()
        }

        const nonErrSpy = vi.spyOn(fs, 'lstatSync').mockImplementation(() => {
            throw 'string-throw'
        })
        try {
            expect(isValidProjectPath(path.resolve(os.tmpdir(), 'mj-r42-strthrow'))).toBe(false)
        } finally {
            nonErrSpy.mockRestore()
        }
    })

    it('B1a: unindexed lookupRunIdx returns -1 for empty or whitespace runSha', () => {
        const snapshot: GitAncestrySnapshot = {
            headSha: 'a'.repeat(40),
            commits: [
                {
                    sha: 'a'.repeat(40),
                    subject: '',
                    nonSemantic: false,
                    files: [],
                    isFilesTruncated: false,
                },
            ],
            headTreeFiles: new Set(),
            treeBySha: new Map(),
        }
        expect(lookupRunIdx(snapshot, '')).toBe(-1)
        expect(lookupRunIdx(snapshot, '   ')).toBe(-1)
        expect(lookupRunIdx(snapshot, 'a'.repeat(8))).toBe(0)
    })

    it('B2a: buildGraphLines falls back to memory://graph for whitespace or forbidden workspaceId', () => {
        const summary = {
            totalRelationships: 10,
            causalMetrics: {},
            topHubs: [],
        }
        const pivots: BriefingGraphPivots = {
            windowDays: 14,
            degrees: {},
            commitRefs: {},
            recentEntries: 0,
            unlinkedEntries: 0,
            activeThreads: [],
        }
        const wsBlank = buildGraphLines(summary, { graphPivots: pivots, workspaceId: '   ' }).join('\n')
        const wsProto = buildGraphLines(summary, { graphPivots: pivots, workspaceId: '__proto__' }).join('\n')
        const wsValid = buildGraphLines(summary, { graphPivots: pivots, workspaceId: 'demo-repo' }).join('\n')

        expect(wsBlank).toContain('Neighborhood: `memory://graph`')
        expect(wsBlank).not.toContain('memory://graph/')
        expect(wsProto).toContain('Neighborhood: `memory://graph`')
        expect(wsProto).not.toContain('__proto__')
        expect(wsValid).toContain('Neighborhood: `memory://graph/demo-repo`')
    })
})
