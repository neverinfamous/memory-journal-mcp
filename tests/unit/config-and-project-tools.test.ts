/**
 * Unit Tests for ConfigManager, update_configuration, and Project Registry Admin Tools
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { ConfigManager } from '../../src/utils/config-manager.js'
import { readSafeRegularConfigTextSync } from '../../src/utils/config-file-safety.js'
import { RegistryConfigError } from '../../src/utils/registry-config-file.js'
import { DEFAULT_BRIEFING_CONFIG } from '../../src/handlers/resources/shared.js'
import {
    handleUpdateConfiguration,
    updateConfigurationSchema,
} from '../../src/handlers/tools/admin/update_configuration.js'
import { getProjectTools } from '../../src/handlers/tools/admin/project-tools.js'
import { sanitizeRegistryPathsForEgress } from '../../src/handlers/tools/admin/project-registry-merge.js'
import { injectProjectNames } from '../../src/handlers/tools/arg-interceptions.js'
import { mergeLiveAndDiskRegistry } from '../../src/utils/project-registry-guards.js'
import { getLifecycleTools } from '../../src/handlers/tools/admin/lifecycle-tools.js'
import { getMiscTools } from '../../src/handlers/tools/admin/misc-tools.js'
import {
    RegisterProjectSchemaMcp,
    UpdateProjectSchemaMcp,
} from '../../src/handlers/tools/admin/schemas/project-schemas.js'
import { SearchAuditLogSchema } from '../../src/handlers/tools/admin/schemas/project-and-ops-schemas.js'
import { callTool } from '../../src/handlers/tools/index.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import {
    getActiveSessionProject,
    setActiveSessionProject,
} from '../../src/utils/workspace-resolver.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import type { ToolContext, ToolHandlerConfig } from '../../src/types/index.js'

describe('ConfigManager & Configuration Tools', () => {
    let tmpDir: string
    let originalConfigEnv: string | undefined

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-config-test-'))
        originalConfigEnv = process.env['MEMORY_JOURNAL_CONFIG']
    })

    afterEach(() => {
        if (originalConfigEnv !== undefined) {
            process.env['MEMORY_JOURNAL_CONFIG'] = originalConfigEnv
        } else {
            delete process.env['MEMORY_JOURNAL_CONFIG']
        }
        try {
            fs.rmSync(tmpDir, { recursive: true, force: true })
        } catch {
            // ignore cleanup errors
        }
    })

    describe('ConfigManager', () => {
        it('should manage in-memory config when no configFilePath is provided', () => {
            const mgr = new ConfigManager({
                rawToolFilter: 'starter',
                toolFilterConfig: null,
                briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
            })
            expect(mgr.getConfig().rawToolFilter).toBe('starter')

            const listener = vi.fn()
            mgr.on('changed', listener)

            mgr.updateConfig({ rawToolFilter: 'full', codemodeInternalFullAccess: true }, false)
            expect(mgr.getConfig().rawToolFilter).toBe('full')
            expect(mgr.getConfig().toolFilterConfig).not.toBeNull()
            expect(mgr.getConfig().codemodeInternalFullAccess).toBe(true)
            expect(listener).toHaveBeenCalledTimes(1)

            // Clearing rawToolFilter sets toolFilterConfig to null
            mgr.updateConfig({ rawToolFilter: '' }, false)
            expect(mgr.getConfig().toolFilterConfig).toBeNull()

            mgr.close()
        })

        it('should persist and reload JSON configuration files', () => {
            const jsonPath = path.join(tmpDir, 'config.json')
            fs.writeFileSync(jsonPath, JSON.stringify({ toolFilter: 'core' }), 'utf-8')

            const mgr = new ConfigManager(
                {
                    rawToolFilter: 'core',
                    toolFilterConfig: null,
                    briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
                },
                jsonPath
            )
            // Immediately close watcher to avoid EPERM on Windows when temp directory is deleted
            mgr.close()

            mgr.updateConfig(
                {
                    rawToolFilter: 'full',
                    codemodeInternalFullAccess: true,
                    briefingConfig: {
                        ...DEFAULT_BRIEFING_CONFIG,
                        entryCount: 10,
                        summaryCount: 2,
                        includeTeam: true,
                        issueCount: 5,
                        prCount: 4,
                        prStatusBreakdown: true,
                        milestoneCount: 2,
                        workflowCount: 3,
                        workflowStatusBreakdown: true,
                        copilotReviews: true,
                    },
                },
                true
            )

            const savedRaw = JSON.parse(fs.readFileSync(jsonPath, 'utf-8')) as Record<
                string,
                unknown
            >
            expect(savedRaw['toolFilter']).toBe('full')
            expect(savedRaw['briefingEntries']).toBe(10)
            expect(savedRaw['briefingIncludeTeam']).toBe(true)

            // Modify file externally and invoke private reloadFromFile directly
            fs.writeFileSync(
                jsonPath,
                JSON.stringify({
                    toolFilter: 'starter',
                    codemodeInternalFullAccess: false,
                    briefingEntries: 4,
                    briefingSummaries: 1,
                    briefingIncludeTeam: false,
                    briefingIssues: 2,
                    briefingPrs: 1,
                    briefingPrStatus: false,
                    briefingMilestones: 1,
                    briefingWorkflows: 1,
                    briefingWorkflowStatus: false,
                    briefingCopilot: false,
                }),
                'utf-8'
            )

            const changeListener = vi.fn()
            mgr.on('changed', changeListener)
            ;(mgr as unknown as { reloadFromFile: () => void }).reloadFromFile()

            expect(mgr.getConfig().rawToolFilter).toBe('starter')
            expect(mgr.getConfig().briefingConfig.entryCount).toBe(4)
            expect(mgr.getConfig().briefingConfig.includeTeam).toBe(false)
            expect(changeListener).toHaveBeenCalledTimes(1)
        })

        it('should persist and reload YAML configuration files', () => {
            const yamlPath = path.join(tmpDir, 'config.yaml')
            fs.writeFileSync(yamlPath, 'toolFilter: starter\n', 'utf-8')

            const mgr = new ConfigManager(
                {
                    rawToolFilter: 'starter',
                    toolFilterConfig: null,
                    briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
                },
                yamlPath
            )
            mgr.close()

            mgr.updateConfig({ rawToolFilter: 'full' }, true)

            const yamlText = fs.readFileSync(yamlPath, 'utf-8')
            expect(yamlText).toContain('toolFilter: full')

            fs.writeFileSync(yamlPath, 'toolFilter: core\nbriefingEntries: 6\n', 'utf-8')
            ;(mgr as unknown as { reloadFromFile: () => void }).reloadFromFile()
            expect(mgr.getConfig().rawToolFilter).toBe('core')
            expect(mgr.getConfig().briefingConfig.entryCount).toBe(6)
        })

        it('should handle reloadFromFile and persistToFile errors gracefully', () => {
            const missingPath = path.join(tmpDir, 'nonexistent.json')
            const mgr = new ConfigManager(
                {
                    rawToolFilter: 'core',
                    toolFilterConfig: null,
                    briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
                },
                missingPath
            )
            mgr.close()

            // Persist when file doesn't exist catches error gracefully
            expect(() => mgr.updateConfig({ rawToolFilter: 'full' }, true)).not.toThrow()
            expect(() =>
                (mgr as unknown as { reloadFromFile: () => void }).reloadFromFile()
            ).not.toThrow()

            const badJsonPath = path.join(tmpDir, 'bad.json')
            fs.writeFileSync(badJsonPath, '{ invalid json ', 'utf-8')
            expect(
                () =>
                    new ConfigManager(
                        {
                            rawToolFilter: 'core',
                            toolFilterConfig: null,
                            briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
                        },
                        badJsonPath
                    )
            ).toThrow(RegistryConfigError)

            const goodPath = path.join(tmpDir, 'good.json')
            fs.writeFileSync(goodPath, '{}\n', 'utf-8')
            const mgr2 = new ConfigManager(
                {
                    rawToolFilter: 'core',
                    toolFilterConfig: null,
                    briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
                },
                goodPath
            )
            fs.writeFileSync(goodPath, '{ invalid json ', 'utf-8')
            expect(() =>
                (mgr2 as unknown as { reloadFromFile: () => void }).reloadFromFile()
            ).not.toThrow()
            expect(mgr2.getConfig().rawToolFilter).toBe('core')
            mgr2.close()
        })

        it('preserves startup CLI/env briefing overrides when unrelated config keys change and ignores >100 reload values', () => {
            const cfgPath = path.join(tmpDir, 'briefing-reload.json')
            fs.writeFileSync(
                cfgPath,
                JSON.stringify({ toolFilter: 'starter', briefingEntries: 4, briefingCommits: 5 }),
                'utf-8'
            )
            const mgr = new ConfigManager(
                {
                    rawToolFilter: 'starter',
                    toolFilterConfig: null,
                    briefingConfig: {
                        ...DEFAULT_BRIEFING_CONFIG,
                        entryCount: 9,
                        commitCount: 5,
                    },
                },
                cfgPath,
                { briefingOverrides: { entryCount: 9, commitCount: 5 } }
            )
            try {
                // Edit only toolFilter in config.json; unchanged briefingEntries=4 must not clobber CLI/env entryCount=9
                fs.writeFileSync(
                    cfgPath,
                    JSON.stringify({ toolFilter: 'full', briefingEntries: 4, briefingCommits: 5 }),
                    'utf-8'
                )
                ;(mgr as unknown as { reloadFromFile: () => void }).reloadFromFile()
                expect(mgr.getConfig().rawToolFilter).toBe('full')
                expect(mgr.getConfig().briefingConfig.entryCount).toBe(9)
                expect(mgr.getConfig().briefingConfig.commitCount).toBe(5)

                // Explicit file edit to briefingCommits promotes it to file-owned (5 -> 7)
                fs.writeFileSync(
                    cfgPath,
                    JSON.stringify({ toolFilter: 'full', briefingEntries: 4, briefingCommits: 7 }),
                    'utf-8'
                )
                ;(mgr as unknown as { reloadFromFile: () => void }).reloadFromFile()
                expect(mgr.getConfig().briefingConfig.commitCount).toBe(7)

                // Out-of-range (>100) value on hot-reload is ignored, and removing briefingCommits reverts from 7 to CLI/env override (5), not default (3)
                fs.writeFileSync(
                    cfgPath,
                    JSON.stringify({ toolFilter: 'full', briefingEntries: 500 }),
                    'utf-8'
                )
                ;(mgr as unknown as { reloadFromFile: () => void }).reloadFromFile()
                expect(mgr.getConfig().briefingConfig.entryCount).toBe(9)
                expect(mgr.getConfig().briefingConfig.commitCount).toBe(5)
            } finally {
                mgr.close()
            }
        })

        it('hot-reloads external file edits made immediately after updateConfig(persist=true)', async () => {
            const cfgPath = path.join(tmpDir, 'immediate-reload.json')
            fs.writeFileSync(
                cfgPath,
                JSON.stringify({ toolFilter: 'starter', briefingEntries: 2 }),
                'utf-8'
            )
            const mgr = new ConfigManager(
                {
                    rawToolFilter: 'starter',
                    toolFilterConfig: null,
                    briefingConfig: { ...DEFAULT_BRIEFING_CONFIG, entryCount: 2 },
                },
                cfgPath
            )
            try {
                mgr.updateConfig(
                    {
                        rawToolFilter: 'full,-github',
                        briefingConfig: { ...DEFAULT_BRIEFING_CONFIG, entryCount: 5 },
                    },
                    true,
                    { mutatedFields: { rawToolFilter: true, briefingKeys: ['entryCount'] } }
                )
                const disk = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as Record<string, unknown>
                expect(disk['briefingEntries']).toBe(5)

                fs.writeFileSync(
                    cfgPath,
                    JSON.stringify(
                        { ...disk, toolFilter: 'codemode', briefingEntries: 9 },
                        null,
                        2
                    ),
                    'utf-8'
                )

                await vi.waitFor(
                    () => {
                        expect(mgr.getConfig().rawToolFilter).toBe('codemode')
                        expect(mgr.getConfig().briefingConfig.entryCount).toBe(9)
                    },
                    { timeout: 4000, interval: 50 }
                )
            } finally {
                mgr.close()
            }
        })
    })

    describe('update_configuration Tool & Schema', () => {
        it('should preprocess nested config, filter alias, string project_number, and strip hallucinated keys', () => {
            const parsed = updateConfigurationSchema.parse({
                config: {
                    filter: 'starter',
                    project_number: '#5',
                    briefing_entries: 7,
                },
                session_id: 'ignored-session',
                notes: 'ignored-note',
            })
            expect(parsed.tool_filter).toBe('starter')
            expect(parsed.project_number).toBe(5)
            expect(parsed.briefing_entries).toBe(7)
        })

        it('should reject unparseable string project_number in preprocessor', () => {
            expect(() =>
                updateConfigurationSchema.parse({
                    project_number: 'invalid-num',
                    briefing_include_team: false,
                })
            ).toThrow()
        })

        it('should throw when Runtime or ConfigManager is not available', () => {
            expect(() =>
                handleUpdateConfiguration({ tool_filter: 'starter' }, {} as ToolHandlerConfig)
            ).toThrow('Runtime is not available')

            expect(() =>
                handleUpdateConfiguration(
                    { tool_filter: 'starter' },
                    { runtime: {} as never } as ToolHandlerConfig
                )
            ).toThrow('ConfigManager is not initialized')
        })

        it('should update all briefing and tool_filter fields via ConfigManager', async () => {
            const mgr = new ConfigManager({
                rawToolFilter: 'starter',
                toolFilterConfig: null,
                briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
            })
            const config: ToolHandlerConfig = {
                runtime: { configManager: mgr } as never,
            }

            const res = await handleUpdateConfiguration(
                {
                    tool_filter: 'full',
                    briefing_entries: 8,
                    briefing_summaries: 2,
                    briefing_include_team: true,
                    briefing_issues: 5,
                    briefing_prs: 3,
                    briefing_pr_status: true,
                    briefing_milestones: 4,
                    briefing_workflows: 2,
                    briefing_workflow_status: true,
                    briefing_copilot: true,
                },
                config
            )
            expect(res.success).toBe(true)
            expect(res.updated).toContain('tool_filter')
            expect(res.updated).toContain('briefing_entries')
            expect(res.updated).toContain('briefing_copilot')
            expect(mgr.getConfig().rawToolFilter).toBe('full')
            expect(mgr.getConfig().briefingConfig.entryCount).toBe(8)
            expect(mgr.getConfig().briefingConfig.copilotReviews).toBe(true)
        })

        it('should update briefing_commits, briefing_importance_threshold, briefing_graph and briefing_insights', async () => {
            const mgr = new ConfigManager({
                rawToolFilter: 'starter',
                toolFilterConfig: null,
                briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
            })
            const config: ToolHandlerConfig = { runtime: { configManager: mgr } as never }

            const res = await handleUpdateConfiguration(
                {
                    briefing_commits: 0,
                    briefing_importance_threshold: 0.6,
                    briefing_graph: false,
                    briefing_insights: false,
                },
                config
            )
            expect(res.updated).toEqual([
                'briefing_commits',
                'briefing_importance_threshold',
                'briefing_graph',
                'briefing_insights',
            ])
            const bc = mgr.getConfig().briefingConfig
            expect(bc.commitCount).toBe(0)
            expect(bc.briefingImportanceThreshold).toBe(0.6)
            expect(bc.graphPivots).toBe(false)
            expect(bc.insights).toBe(false)
        })

        it('should reject out-of-range briefing_importance_threshold and non-numeric briefing_entries, and allow empty no-op', async () => {
            expect(() => updateConfigurationSchema.parse({ briefing_importance_threshold: 1.5 })).toThrow()
            expect(() => updateConfigurationSchema.parse({ briefing_entries: 'abc' })).toThrow()

            const mgr = new ConfigManager({
                rawToolFilter: 'full',
                toolFilterConfig: null,
                briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
            })
            try {
                const noop = await handleUpdateConfiguration({}, { runtime: { configManager: mgr } as never })
                expect(noop.success).toBe(true)
                expect(noop.updated).toEqual([])
            } finally {
                mgr.close()
            }
        })

        it('should roll back file provenance when persistToFile fails so unrelated reloads do not clobber in-memory updates', () => {
            const cfgFile = path.join(tmpDir, 'provenance-rollback.json')
            fs.writeFileSync(cfgFile, JSON.stringify({ briefingCommits: 8, briefingEntries: 4 }), 'utf8')
            const mgr = new ConfigManager(
                {
                    rawToolFilter: 'starter',
                    toolFilterConfig: null,
                    briefingConfig: { ...DEFAULT_BRIEFING_CONFIG, commitCount: 8, entryCount: 4 },
                },
                cfgFile,
                undefined,
                { commitCount: 8 }
            )
            // Corrupt file temporarily so persistToFile fails
            fs.writeFileSync(cfgFile, '{ invalid json', 'utf8')
            const persistErr = mgr.updateConfig(
                {
                    briefingConfig: { ...mgr.getConfig().briefingConfig, commitCount: 2 },
                },
                true,
                { mutatedFields: { briefingKeys: ['commitCount'] } }
            )
            expect(persistErr).toBeDefined()
            expect(mgr.getConfig().briefingConfig.commitCount).toBe(2)

            // Restore valid file with an unrelated change (briefingEntries: 6) while briefingCommits stays 8
            fs.writeFileSync(cfgFile, JSON.stringify({ briefingCommits: 8, briefingEntries: 6 }), 'utf8')
            ;(mgr as unknown as { reloadFromFile: () => void }).reloadFromFile()

            // Unrelated change applies, while in-memory commitCount: 2 is preserved (not clobbered by stale 8)
            expect(mgr.getConfig().briefingConfig.entryCount).toBe(6)
            expect(mgr.getConfig().briefingConfig.commitCount).toBe(2)

            // Persisting an unrelated key must NOT flush failed commitCount: 2 onto disk (proves rollback removed commitCount from briefingKeysFromFile)
            const unrelatedPersistErr = mgr.updateConfig(
                { briefingConfig: { ...mgr.getConfig().briefingConfig, entryCount: 7 } },
                true,
                { mutatedFields: { briefingKeys: ['entryCount'] } }
            )
            expect(unrelatedPersistErr).toBeUndefined()
            const persistedDisk = JSON.parse(fs.readFileSync(cfgFile, 'utf8')) as Record<string, unknown>
            expect(persistedDisk['briefingEntries']).toBe(7)
            expect(persistedDisk['briefingCommits']).toBe(8)

            // Removing briefingCommits from valid JSON keeps in-memory commitCount: 2 rather than reverting to baseline
            fs.writeFileSync(cfgFile, JSON.stringify({ briefingEntries: 7 }), 'utf8')
            ;(mgr as unknown as { reloadFromFile: () => void }).reloadFromFile()
            expect(mgr.getConfig().briefingConfig.commitCount).toBe(2)
            mgr.close()
        })

        it('preserves in-memory briefing overrides for both absent and file-originated keys across unrelated config.json edits', () => {
            const cfgFile = path.join(tmpDir, 'in-memory-overrides.json')
            fs.writeFileSync(cfgFile, JSON.stringify({ toolFilter: 'starter', briefingEntries: 5 }), 'utf8')
            const mgr = new ConfigManager(
                {
                    rawToolFilter: 'starter',
                    toolFilterConfig: null,
                    briefingConfig: { ...DEFAULT_BRIEFING_CONFIG, entryCount: 5 },
                },
                cfgFile
            )
            try {
                // Apply in-memory overrides: entryCount (file-originated) and graphPivots (absent from file)
                mgr.updateConfig(
                    {
                        briefingConfig: {
                            ...mgr.getConfig().briefingConfig,
                            entryCount: 9,
                            graphPivots: false,
                        },
                    },
                    false
                )

                // Edit unrelated key in config.json; briefingEntries remains 5 and briefingGraph stays absent
                fs.writeFileSync(cfgFile, JSON.stringify({ toolFilter: 'full', briefingEntries: 5 }), 'utf8')
                ;(mgr as unknown as { reloadFromFile: () => void }).reloadFromFile()

                expect(mgr.getConfig().rawToolFilter).toBe('full')
                expect(mgr.getConfig().briefingConfig.entryCount).toBe(9)
                expect(mgr.getConfig().briefingConfig.graphPivots).toBe(false)

                // Explicit file change to briefingEntries itself still takes effect
                fs.writeFileSync(cfgFile, JSON.stringify({ toolFilter: 'full', briefingEntries: 7 }), 'utf8')
                ;(mgr as unknown as { reloadFromFile: () => void }).reloadFromFile()
                expect(mgr.getConfig().briefingConfig.entryCount).toBe(7)

                // Persisting a change updates lastFileBriefingValues (7 -> 12) so reverting disk back to 7 reloads instead of matching stale 7
                mgr.updateConfig(
                    {
                        briefingConfig: { ...mgr.getConfig().briefingConfig, entryCount: 12 },
                    },
                    true,
                    { mutatedFields: { briefingKeys: ['entryCount'] } }
                )
                fs.writeFileSync(cfgFile, JSON.stringify({ toolFilter: 'full', briefingEntries: 7 }), 'utf8')
                ;(mgr as unknown as { reloadFromFile: () => void }).reloadFromFile()
                expect(mgr.getConfig().briefingConfig.entryCount).toBe(7)

                // Removing file-originated briefingEntries reverts it to default baseline (3), while absent-key graphPivots stays false
                fs.writeFileSync(cfgFile, JSON.stringify({ toolFilter: 'full' }), 'utf8')
                ;(mgr as unknown as { reloadFromFile: () => void }).reloadFromFile()
                expect(mgr.getConfig().briefingConfig.entryCount).toBe(3)
                expect(mgr.getConfig().briefingConfig.graphPivots).toBe(false)

                // Re-establish file-originated briefingEntries (7), then test transient invalid edit preserves briefingKeysFromFile provenance
                fs.writeFileSync(cfgFile, JSON.stringify({ toolFilter: 'full', briefingEntries: 7 }), 'utf8')
                ;(mgr as unknown as { reloadFromFile: () => void }).reloadFromFile()
                expect(mgr.getConfig().briefingConfig.entryCount).toBe(7)

                fs.writeFileSync(cfgFile, JSON.stringify({ toolFilter: 'full', briefingEntries: 999 }), 'utf8')
                ;(mgr as unknown as { reloadFromFile: () => void }).reloadFromFile()
                expect(mgr.getConfig().briefingConfig.entryCount).toBe(7)

                fs.writeFileSync(cfgFile, JSON.stringify({ toolFilter: 'full' }), 'utf8')
                ;(mgr as unknown as { reloadFromFile: () => void }).reloadFromFile()
                expect(mgr.getConfig().briefingConfig.entryCount).toBe(3)
            } finally {
                mgr.close()
            }
        })
    })

    describe('Project Registry Admin Tools (project-tools.ts)', () => {
        let configPath: string
        let db: DatabaseAdapter
        let context: ToolContext

        beforeEach(async () => {
            configPath = path.join(tmpDir, 'mj-projects.json')
            process.env['MEMORY_JOURNAL_CONFIG'] = configPath
            db = new DatabaseAdapter(':memory:')
            await db.initialize()
            context = {
                db,
                config: {
                    projectRegistry: {},
                },
            }
        })

        afterEach(() => {
            db.close()
        })

        it('should register, get, list, update (including rename), and delete projects in the registry', async () => {
            const tools = getProjectTools(context)
            const registerTool = tools.find((t) => t.name === 'register_project')!
            const updateTool = tools.find((t) => t.name === 'update_project')!
            const deleteTool = tools.find((t) => t.name === 'delete_project')!
            const listTool = tools.find((t) => t.name === 'list_projects')!
            const getTool = tools.find((t) => t.name === 'get_project')!

            // 1. Register project
            const regRes = (await registerTool.handler({
                name: 'test-proj',
                absolute_path: '/workspace/test-proj',
                project_number: 10,
            })) as {
                success: boolean
                project: { name: string; path: string; project_number: number }
            }
            expect(regRes.success).toBe(true)
            expect(regRes.project.name).toBe('test-proj')
            expect(regRes.project.project_number).toBe(10)

            // 2. Get project by name and by project_number
            const getRes = (await getTool.handler({ name: 'test-proj' })) as {
                success: boolean
                project: { name: string; path: string; project_number: number }
            }
            expect(getRes.success).toBe(true)
            expect(getRes.project.path).toBe('/workspace/test-proj')

            const getByNum = (await getTool.handler({ project_number: 10 })) as {
                success: boolean
                project: { name: string }
            }
            expect(getByNum.success).toBe(true)
            expect(getByNum.project.name).toBe('test-proj')

            // 3. Get nonexistent project (structured RESOURCE_NOT_FOUND payload)
            const getMissing = (await getTool.handler({ name: 'missing' })) as {
                success: boolean
                error: string
                code?: string
                category?: string
                recoverable?: boolean
                suggestion?: string
            }
            expect(getMissing.success).toBe(false)
            expect(getMissing.error).toContain('Project not found')
            expect(getMissing.code).toBe('RESOURCE_NOT_FOUND')
            expect(getMissing.category).toBe('resource')
            expect(getMissing.recoverable).toBe(true)
            expect(getMissing.suggestion).toBeDefined()

            // 3b. Register validation & conflict structured errors
            const regBadPath = (await registerTool.handler({
                name: 'bad-path',
                absolute_path: 'relative/path',
            })) as { success: boolean; code?: string; category?: string; recoverable?: boolean }
            expect(regBadPath.success).toBe(false)
            expect(regBadPath.code).toBe('VALIDATION_ERROR')
            expect(regBadPath.category).toBe('validation')
            expect(regBadPath.recoverable).toBe(true)

            const regCaseConflict = (await registerTool.handler({
                name: 'TEST-PROJ',
                absolute_path: '/workspace/test-proj-dup',
            })) as { success: boolean; code?: string; category?: string; recoverable?: boolean }
            expect(regCaseConflict.success).toBe(false)
            expect(regCaseConflict.code).toBe('CONFLICT')
            expect(regCaseConflict.category).toBe('conflict')
            expect(regCaseConflict.recoverable).toBe(true)

            const regNumConflict = (await registerTool.handler({
                name: 'other-proj',
                absolute_path: '/workspace/other-proj',
                project_number: 10,
            })) as { success: boolean; code?: string; category?: string; recoverable?: boolean }
            expect(regNumConflict.success).toBe(false)
            expect(regNumConflict.code).toBe('CONFLICT')
            expect(regNumConflict.category).toBe('conflict')
            expect(regNumConflict.recoverable).toBe(true)

            // 4. List projects
            const listRes = (await listTool.handler({})) as {
                success: boolean
                items: { name: string; projectNumber?: number }[]
            }
            expect(listRes.success).toBe(true)
            expect(listRes.items).toHaveLength(1)
            expect(listRes.items[0]?.projectNumber).toBe(10)

            // 5. Update project (including new_name rename)
            const updRes = (await updateTool.handler({
                name: 'test-proj',
                new_name: 'renamed-proj',
                absolute_path: '/workspace/updated-proj',
                project_number: 20,
            })) as {
                success: boolean
                project: { name: string; path: string; project_number: number }
            }
            expect(updRes.success).toBe(true)
            expect(updRes.project.name).toBe('renamed-proj')
            expect(updRes.project.path).toBe('/workspace/updated-proj')
            expect(updRes.project.project_number).toBe(20)

            // 6. Update nonexistent project
            const updMissing = (await updateTool.handler({
                name: 'missing',
                absolute_path: '/foo',
            })) as { success: boolean; error: string; code?: string; category?: string; recoverable?: boolean }
            expect(updMissing.success).toBe(false)
            expect(updMissing.error).toContain('Project not found')
            expect(updMissing.code).toBe('RESOURCE_NOT_FOUND')
            expect(updMissing.category).toBe('resource')
            expect(updMissing.recoverable).toBe(true)

            // 7. Delete project
            const delRes = (await deleteTool.handler({ name: 'renamed-proj' })) as {
                success: boolean
                message: string
            }
            expect(delRes.success).toBe(true)
            expect(delRes.message).toContain('deleted')

            // 8. Delete already-deleted project
            const delMissing = (await deleteTool.handler({ name: 'renamed-proj' })) as {
                success: boolean
                error: string
                code?: string
                category?: string
                recoverable?: boolean
            }
            expect(delMissing.success).toBe(false)
            expect(delMissing.error).toContain('Project not found')
            expect(delMissing.code).toBe('RESOURCE_NOT_FOUND')
            expect(delMissing.category).toBe('resource')
            expect(delMissing.recoverable).toBe(true)
        })

        it('does not overwrite a truncated project registry', async () => {
            const truncated = '{ "projectRegistry": { "kept": { "path": "C:/kept" } '
            fs.writeFileSync(configPath, truncated, 'utf-8')
            const tools = getProjectTools(context)
            const registerTool = tools.find((t) => t.name === 'register_project')
            if (registerTool === undefined) {
                throw new Error('register_project tool missing')
            }
            const regRes = (await registerTool.handler({
                name: 'test-proj',
                absolute_path: path.join(tmpDir, 'test-proj'),
                project_number: 10,
            })) as { success: boolean; error?: string }
            expect(regRes.success).toBe(false)
            expect(regRes.error).toContain('invalid JSON')
            expect(fs.readFileSync(configPath, 'utf-8')).toBe(truncated)
        })

        it('updates active session workspaceId and projectNumber when update_project renames or changes project_number', async () => {
            const runtime = new ServerRuntime()
            const runtimeContext: ToolContext = {
                db,
                config: {
                    projectRegistry: {},
                    runtime,
                },
            }
            const tools = getProjectTools(runtimeContext)
            const registerTool = tools.find((t) => t.name === 'register_project')!
            const updateTool = tools.find((t) => t.name === 'update_project')!
            const deleteTool = tools.find((t) => t.name === 'delete_project')!

            await registerTool.handler({
                name: 'session-proj',
                absolute_path: path.join(tmpDir, 'session-proj'),
                project_number: 10,
            })
            setActiveSessionProject('session-proj', 10, runtime)
            expect(getActiveSessionProject(runtime)).toEqual({
                workspaceId: 'session-proj',
                projectNumber: 10,
            })

            await updateTool.handler({
                name: 'session-proj',
                project_number: 25,
            })
            expect(getActiveSessionProject(runtime)).toEqual({
                workspaceId: 'session-proj',
                projectNumber: 25,
            })

            await updateTool.handler({
                name: 'session-proj',
                new_name: 'session-proj-v2',
            })
            expect(getActiveSessionProject(runtime)).toEqual({
                workspaceId: 'session-proj-v2',
                projectNumber: 25,
            })

            await deleteTool.handler({ name: 'session-proj-v2' })
            expect(getActiveSessionProject(runtime)).toEqual({})
        })

        it('rejects strict unknown keys, control chars, out-of-bounds lengths, and non-positive numbers across project tools', async () => {
            const tools = getProjectTools(context)
            const registerTool = tools.find((t) => t.name === 'register_project')!
            const updateTool = tools.find((t) => t.name === 'update_project')!
            const deleteTool = tools.find((t) => t.name === 'delete_project')!
            const listTool = tools.find((t) => t.name === 'list_projects')!
            const getTool = tools.find((t) => t.name === 'get_project')!
            const validPath = path.join(tmpDir, 'valid-proj')

            for (const [tool, args] of [
                [listTool, { unknown_key_xyz: 123 }],
                [getTool, { name: 'valid-proj', unknown_key_xyz: 123 }],
                [registerTool, { name: 'valid-proj', absolute_path: validPath, unknown_key_xyz: 123 }],
                [updateTool, { name: 'valid-proj', unknown_key_xyz: 123 }],
                [deleteTool, { name: 'valid-proj', unknown_key_xyz: 123 }],
            ] as const) {
                const res = (await tool.handler(args)) as { success: boolean; code?: string; error?: string }
                expect(res.success).toBe(false)
                expect(res.code).toBe('VALIDATION_ERROR')
                expect(res.error).toContain('unknown_key_xyz')
            }

            const regCtrlName = (await registerTool.handler({
                name: 'bad\nproj',
                absolute_path: validPath,
            })) as { success: boolean; code?: string; error?: string }
            expect(regCtrlName.success).toBe(false)
            expect(regCtrlName.code).toBe('VALIDATION_ERROR')
            expect(regCtrlName.error).not.toContain('\n')
            expect(regCtrlName.error).toContain('control characters')

            const regCtrlPath = (await registerTool.handler({
                name: 'good-proj',
                absolute_path: `${validPath}\u0001`,
            })) as { success: boolean; code?: string; error?: string }
            expect(regCtrlPath.success).toBe(false)
            expect(regCtrlPath.code).toBe('VALIDATION_ERROR')
            expect(regCtrlPath.error).not.toContain('\u0001')
            expect(regCtrlPath.error).toContain('control characters')

            const updCtrlNewName = (await updateTool.handler({
                name: 'good-proj',
                new_name: 'bad\r\nproj',
            })) as { success: boolean; code?: string }
            expect(updCtrlNewName.success).toBe(false)
            expect(updCtrlNewName.code).toBe('VALIDATION_ERROR')

            const delCtrlName = (await deleteTool.handler({ name: 'bad\u0007proj' })) as {
                success: boolean
                code?: string
                error?: string
            }
            expect(delCtrlName.success).toBe(false)
            expect(delCtrlName.code).toBe('VALIDATION_ERROR')
            expect(delCtrlName.error).toContain('control characters')

            const getCtrlName = (await getTool.handler({ name: 'bad\nproj' })) as {
                success: boolean
                code?: string
                error?: string
            }
            expect(getCtrlName.success).toBe(false)
            expect(getCtrlName.code).toBe('VALIDATION_ERROR')
            expect(getCtrlName.error).toContain('control characters')

            const getTooLong = (await getTool.handler({ name: 'x'.repeat(256) })) as {
                success: boolean
                code?: string
            }
            expect(getTooLong.success).toBe(false)
            expect(getTooLong.code).toBe('VALIDATION_ERROR')

            const updEmpty = (await updateTool.handler({})) as { success: boolean; code?: string }
            expect(updEmpty.success).toBe(false)
            expect(updEmpty.code).toBe('VALIDATION_ERROR')

            const updNonString = (await updateTool.handler({ name: 123 })) as {
                success: boolean
                code?: string
            }
            expect(updNonString.success).toBe(false)
            expect(updNonString.code).toBe('VALIDATION_ERROR')

            const delEmpty = (await deleteTool.handler({})) as { success: boolean; code?: string }
            expect(delEmpty.success).toBe(false)
            expect(delEmpty.code).toBe('VALIDATION_ERROR')

            const delNonString = (await deleteTool.handler({ name: 123 })) as {
                success: boolean
                code?: string
            }
            expect(delNonString.success).toBe(false)
            expect(delNonString.code).toBe('VALIDATION_ERROR')
        })

        it('registers exact-case duplicates idempotently while preserving project_number', async () => {
            const tools = getProjectTools(context)
            const registerTool = tools.find((t) => t.name === 'register_project')!
            const pathA = path.join(tmpDir, 'idem-a')
            const pathB = path.join(tmpDir, 'idem-b')

            const first = (await registerTool.handler({
                name: 'idem-proj',
                absolute_path: pathA,
                project_number: 777,
            })) as { success: boolean; project?: { path: string; project_number?: number } }
            expect(first.success).toBe(true)
            expect(first.project?.project_number).toBe(777)

            const second = (await registerTool.handler({
                name: 'idem-proj',
                absolute_path: pathB,
            })) as { success: boolean; project?: { path: string; project_number?: number } }
            expect(second.success).toBe(true)
            expect(second.project?.path).toBe(pathB)
            expect(second.project?.project_number).toBe(777)
        })
    })

    describe('Lifecycle & Misc Admin Tools', () => {
        let db: DatabaseAdapter
        let context: ToolContext

        beforeEach(async () => {
            db = new DatabaseAdapter(':memory:')
            await db.initialize()
            context = { db, config: {} }
        })

        afterEach(() => {
            db.close()
        })

        it('should run run_auto_prune in dry_run and live modes', async () => {
            db.createEntry({ content: 'Entry for lifecycle test', tags: ['keep-me'] })

            const tools = getLifecycleTools(context)
            const pruneTool = tools.find((t) => t.name === 'run_auto_prune')!

            const dryRes = (await pruneTool.handler({
                archive_older_than_days: 30,
                prune_older_than_days: 90,
                hard_delete_older_than_days: 30,
                importance_threshold: 0.5,
                dry_run: true,
            })) as { success: boolean; dryRun: boolean; archivedCount: number }

            expect(dryRes.success).toBe(true)
            expect(dryRes.dryRun).toBe(true)

            const zeroCandidateRes = (await pruneTool.handler({
                archive_older_than_days: 30,
                prune_older_than_days: 90,
                hard_delete_older_than_days: 30,
                importance_threshold: 0.5,
                dry_run: false,
            })) as {
                success: boolean
                dryRun: boolean
                archivedCount: number
                backupFile?: string
            }

            expect(zeroCandidateRes.success).toBe(true)
            expect(zeroCandidateRes.dryRun).toBe(false)
            expect(zeroCandidateRes.archivedCount).toBe(0)
            expect(zeroCandidateRes.backupFile).toBeUndefined()

            const emptyDefaultsRes = (await pruneTool.handler({})) as {
                success: boolean
                dryRun: boolean
                archivedCount: number
                prunedCount: number
                hardDeletedCount: number
            }
            expect(emptyDefaultsRes.success).toBe(true)
            expect(emptyDefaultsRes.dryRun).toBe(false)
            expect(emptyDefaultsRes.archivedCount).toBe(0)

            const negDaysRes = (await pruneTool.handler({
                prune_older_than_days: -1,
                dry_run: true,
            })) as { success: boolean; code?: string }
            expect(negDaysRes.success).toBe(false)
            expect(negDaysRes.code).toBe('VALIDATION_ERROR')

            const oldEntry = db.createEntry({
                content: 'Old candidate entry',
                entryType: 'personal_reflection',
                timestamp: new Date(Date.now() - 45 * 86_400_000).toISOString(),
            })

            const abortRes = (await pruneTool.handler({
                archive_older_than_days: 30,
                prune_older_than_days: 90,
                hard_delete_older_than_days: 30,
                importance_threshold: 0.5,
                dry_run: false,
            })) as { success: boolean; dryRun: boolean; error?: string }

            expect(abortRes.success).toBe(false)
            expect(abortRes.error).toContain('backup')
            expect(abortRes.dryRun).toBe(false)
            expect(db.getEntryById(oldEntry.id)?.isArchived).toBe(false)
        })

        it('should handle search_audit_log when auditLogger is disabled or enabled', async () => {
            const tools = getMiscTools(context)
            const searchAuditTool = tools.find((t) => t.name === 'search_audit_log')!

            // Disabled fallback
            const disabledRes = (await searchAuditTool.handler({ limit: 10 })) as {
                success: boolean
                count: number
                warning?: string
            }
            expect(disabledRes.success).toBe(false)
            expect(disabledRes.count).toBe(0)
            expect(disabledRes.warning).toContain('disabled')

            // Enabled mock
            const mockSearch = vi.fn().mockResolvedValue([
                {
                    timestamp: new Date().toISOString(),
                    requestId: 'req-1',
                    tool: 'create_entry',
                    category: 'write',
                    scope: 'write',
                    user: null,
                    scopes: [],
                    durationMs: 5,
                    success: true,
                },
            ])
            const enabledTools = getMiscTools({
                db,
                config: {
                    runtime: {
                        auditLogger: { search: mockSearch } as never,
                    } as never,
                },
            })
            const enabledAuditTool = enabledTools.find((t) => t.name === 'search_audit_log')!
            const enabledRes = (await enabledAuditTool.handler({
                tool_name: 'create_entry',
                limit: 5,
            })) as { success: boolean; count: number }
            expect(enabledRes.success).toBe(true)
            expect(enabledRes.count).toBe(1)
        })

        it('enforces StrictWorkspaceIdSchema and strict boundary validation on search_audit_log and get_project via callTool', async () => {
            expect(SearchAuditLogSchema.safeParse({ workspace_id: '' }).success).toBe(false)
            expect(SearchAuditLogSchema.safeParse({ workspace_id: '   ' }).success).toBe(false)
            expect(SearchAuditLogSchema.safeParse({ workspace_id: '*' }).success).toBe(true)

            const runtime = new ServerRuntime()
            const mockSearch = vi.fn().mockResolvedValue([])
            Object.assign(runtime, { auditLogger: { search: mockSearch } })
            const toolCfg: ToolHandlerConfig = {
                runtime,
                projectRegistry: {
                    'memory-journal-mcp': { path: tmpDir, project_number: 5 },
                },
            }

            const defaultAudit = (await callTool(
                'search_audit_log',
                {},
                db,
                undefined,
                undefined,
                toolCfg
            )) as { success: boolean; count?: number }
            expect(defaultAudit.success).toBe(true)
            expect(defaultAudit.count).toBe(0)
            expect(mockSearch).toHaveBeenCalledWith(expect.objectContaining({ limit: 100 }))

            for (const badAuditArgs of [
                { limit: 1001 },
                { limit: 0 },
                { limit: 'abc' },
                { project_number: 'abc' },
                { workspace_id: '   ' },
                { unknown_key_xyz: 123 },
            ] as Record<string, unknown>[]) {
                const res = (await callTool(
                    'search_audit_log',
                    badAuditArgs,
                    db,
                    undefined,
                    undefined,
                    toolCfg
                )) as { success: boolean; code?: string }
                expect(res.success).toBe(false)
                expect(res.code).toBe('VALIDATION_ERROR')
            }

            for (const badProjArgs of [
                {},
                { name: 123 },
                { name: 'bad\nproj' },
                { project_number: 'abc' },
                { name: 'memory-journal-mcp', unknown_key_xyz: 123 },
                { name: 'memory-journal-mcp', workspace_id: 'other-repo' },
            ] as Record<string, unknown>[]) {
                const res = (await callTool(
                    'get_project',
                    badProjArgs,
                    db,
                    undefined,
                    undefined,
                    toolCfg
                )) as { success: boolean; code?: string }
                expect(res.success).toBe(false)
                expect(res.code).toBe('VALIDATION_ERROR')
            }

            for (const healedProjArgs of [
                { workspace_id: 'memory-journal-mcp' },
                { workspaceId: 'memory-journal-mcp' },
                { workspace: 'memory-journal-mcp' },
                { name: 'memory-journal-mcp', workspace_id: 'memory-journal-mcp' },
            ] as Record<string, unknown>[]) {
                const res = (await callTool(
                    'get_project',
                    healedProjArgs,
                    db,
                    undefined,
                    undefined,
                    toolCfg
                )) as { success: boolean; project?: { name?: string } }
                expect(res.success).toBe(true)
                expect(res.project?.name).toBe('memory-journal-mcp')
            }
        })

        it('M1-security: readSafeRegularConfigTextSync rejects mismatched bigint dev/ino on Win32 TOCTOU swap', () => {
            const cfgPath = path.join(tmpDir, 'toctou.json')
            fs.writeFileSync(cfgPath, '{"ok":true}', 'utf-8')
            const realStat = fs.lstatSync(cfgPath, { bigint: true })
            if ((fs.constants.O_NOFOLLOW ?? 0) === 0) {
                const swappedPreStat = Object.assign(Object.create(Object.getPrototypeOf(realStat)), realStat, {
                    ino: realStat.ino + 1n,
                }) as fs.BigIntStats
                expect(() =>
                    readSafeRegularConfigTextSync(cfgPath, undefined, {
                        skipPreLstat: true,
                        preLstat: swappedPreStat,
                    })
                ).toThrow(/TOCTOU/i)
            }
            const loaded = readSafeRegularConfigTextSync(cfgPath, undefined, {
                skipPreLstat: true,
                preLstat: realStat,
            })
            expect(loaded?.content).toBe('{"ok":true}')
        })
        it('M2: writeProjectRegistryFile caches Math.trunc(mtimeMs) for post-TTL cache parity', async () => {
            const cfgPath = path.join(tmpDir, 'mtime-parity.json')
            const resolvedCfgPath = path.resolve(cfgPath)
            const baseNow = Date.now()
            const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow)
            let openCallsAfterWrite = 0
            let countingOpens = false
            vi.resetModules()
            vi.doMock('node:fs', async () => {
                const actual = await vi.importActual<typeof import('node:fs')>('node:fs')
                return {
                    ...actual,
                    statSync: ((p: fs.PathLike, opts?: fs.StatSyncOptions) => {
                        const st = actual.statSync(p, opts)
                        if (
                            typeof p === 'string' &&
                            path.resolve(p) === resolvedCfgPath &&
                            st instanceof actual.Stats
                        ) {
                            Object.defineProperty(st, 'mtimeMs', {
                                value: Math.trunc(st.mtimeMs) + 0.75,
                                configurable: true,
                            })
                        }
                        return st
                    }) as typeof fs.statSync,
                    openSync: ((p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null) => {
                        if (
                            countingOpens &&
                            typeof p === 'string' &&
                            path.resolve(p) === resolvedCfgPath
                        ) {
                            openCallsAfterWrite++
                        }
                        return actual.openSync(p, flags, mode)
                    }) as typeof fs.openSync,
                }
            })
            try {
                const mod = await import('../../src/utils/registry-config-file.js')
                mod.writeProjectRegistryFile(cfgPath, {
                    projectRegistry: { alpha: { path: tmpDir, project_number: 1 } },
                })
                countingOpens = true
                // Advance past REGISTRY_STAT_TTL_MS so readCachedConfigObject validates against lstatSync(bigint: true).
                nowSpy.mockReturnValue(baseNow + 60_000)
                const loaded = mod.readProjectRegistryFile(cfgPath)
                expect(loaded.registry['alpha']).toEqual({ path: tmpDir, project_number: 1 })
                expect(openCallsAfterWrite).toBe(0)
            } finally {
                vi.doUnmock('node:fs')
                vi.resetModules()
                nowSpy.mockRestore()
            }
        })

        it('emits normalized 2-space LF-terminated JSON from serializeConfigObject and writeProjectRegistryFile', async () => {
            const { serializeConfigObject } = await import('../../src/utils/config-manager-persist.js')
            const { writeProjectRegistryFile } = await import('../../src/utils/registry-config-file.js')
            const payload = { projectRegistry: { alpha: { path: tmpDir, project_number: 1 } } }

            const serializedJson = serializeConfigObject(payload, false)
            expect(serializedJson).toBe(`${JSON.stringify(payload, null, 2)}\n`)
            expect(serializedJson.includes('\r')).toBe(false)

            const jsonPath = path.join(tmpDir, 'normalized-registry.json')
            writeProjectRegistryFile(jsonPath, payload)
            const diskJson = fs.readFileSync(jsonPath, 'utf-8')
            expect(diskJson).toBe(`${JSON.stringify(payload, null, 2)}\n`)
            expect(diskJson.includes('\r')).toBe(false)

            const yamlPath = path.join(tmpDir, 'normalized-registry.yaml')
            writeProjectRegistryFile(yamlPath, payload)
            const diskYaml = fs.readFileSync(yamlPath, 'utf-8')
            expect(diskYaml).toContain('projectRegistry:')
            expect(diskYaml.endsWith('\n')).toBe(true)
        })

        it('defers empty audit_matchers to handler validation and rejects oversized maps in MCP schemas (<= 32 keys)', async () => {
            const { validateOptionalAuditMatchers } = await import(
                '../../src/handlers/tools/admin/project-validation-helpers.js'
            )
            // Empty `{}` passes MCP schema so handler-side validateOptionalAuditMatchers returns a structured VALIDATION_ERROR.
            expect(
                RegisterProjectSchemaMcp.safeParse({
                    name: 'alpha',
                    absolute_path: tmpDir,
                    audit_matchers: {},
                }).success
            ).toBe(true)
            expect(
                UpdateProjectSchemaMcp.safeParse({
                    name: 'alpha',
                    audit_matchers: {},
                }).success
            ).toBe(true)
            const emptyCheck = validateOptionalAuditMatchers({})
            expect(emptyCheck.matchers).toBeUndefined()
            expect(emptyCheck.error?.['success']).toBe(false)
            expect(emptyCheck.error?.['code']).toBe('VALIDATION_ERROR')

            const tooMany: Record<string, string[]> = {}
            for (let i = 0; i < 33; i++) {
                tooMany[`custom-audit-${String(i)}`] = ['src']
            }
            expect(
                RegisterProjectSchemaMcp.safeParse({
                    name: 'alpha',
                    absolute_path: tmpDir,
                    audit_matchers: tooMany,
                }).success
            ).toBe(false)
            expect(
                UpdateProjectSchemaMcp.safeParse({
                    name: 'alpha',
                    audit_matchers: { 'doc-audit': ['docs'] },
                }).success
            ).toBe(true)
            expect(validateOptionalAuditMatchers({ 'doc-audit': ['docs'] }).matchers).toEqual({
                'doc-audit': ['docs'],
            })
        })

        it('strips legacy id when updating project_number so get_project does not match stale id', async () => {
            const cfgPath = path.join(tmpDir, 'legacy-id.json')
            const repoDir = path.join(tmpDir, 'foo-repo')
            fs.mkdirSync(repoDir, { recursive: true })
            fs.writeFileSync(
                cfgPath,
                JSON.stringify({
                    projectRegistry: {
                        foo: { path: repoDir, id: 5 },
                    },
                }),
                'utf-8'
            )
            process.env['MEMORY_JOURNAL_CONFIG'] = cfgPath
            const db = new DatabaseAdapter(':memory:')
            await db.initialize()
            try {
                const mgr = new ConfigManager(
                    {
                        rawToolFilter: 'full',
                        toolFilterConfig: null,
                        briefingConfig: {
                            ...DEFAULT_BRIEFING_CONFIG,
                            projectRegistry: {
                                foo: { path: repoDir, id: 5 } as never,
                            },
                        },
                    },
                    cfgPath
                )
                mgr.close()
                const toolCfg = {
                    runtime: new ServerRuntime(),
                } as unknown as ToolHandlerConfig
                ;(toolCfg.runtime as unknown as { configManager: ConfigManager }).configManager = mgr
                const res = await callTool(
                    'update_project',
                    { name: 'foo', project_number: 10 },
                    db,
                    undefined,
                    undefined,
                    toolCfg
                )
                expect((res as { success?: boolean }).success).toBe(true)
                const saved = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as {
                    projectRegistry: Record<string, Record<string, unknown>>
                }
                expect(saved.projectRegistry['foo']?.['project_number']).toBe(10)
                expect(saved.projectRegistry['foo']?.['id']).toBeUndefined()

                const staleGet = (await callTool(
                    'get_project',
                    { name: 'foo', project_number: 5 },
                    db,
                    undefined,
                    undefined,
                    toolCfg
                )) as { success?: boolean }
                expect(staleGet.success).toBe(false)

                const okGet = (await callTool(
                    'get_project',
                    { name: 'foo', project_number: 10 },
                    db,
                    undefined,
                    undefined,
                    toolCfg
                )) as { success?: boolean }
                expect(okGet.success).toBe(true)
            } finally {
                db.close()
            }
        })

        it('clones frozen mergeLiveAndDiskRegistry entries on egress and skips frozen objects in injectProjectNames', () => {
            const frozenMerged = mergeLiveAndDiskRegistry(
                { foo: { path: path.join(tmpDir, 'foo'), project_number: 5 } },
                { bar: { path: path.join(tmpDir, 'bar'), project_number: 9 } }
            )
            expect(Object.isFrozen(frozenMerged)).toBe(true)
            expect(Object.isFrozen(frozenMerged['foo'])).toBe(true)

            const egress = sanitizeRegistryPathsForEgress(frozenMerged, { networkTransport: false })
            expect(Object.isExtensible(egress)).toBe(true)
            expect(Object.isExtensible(egress['foo'])).toBe(true)
            expect(egress['foo']?.path).toBe(path.join(tmpDir, 'foo'))

            const result: Record<string, unknown> = {
                success: true,
                projects: egress,
            }
            expect(() => injectProjectNames(result, frozenMerged)).not.toThrow()
            expect((egress['foo'] as Record<string, unknown>)['projectName']).toBe('foo')
            expect((egress['bar'] as Record<string, unknown>)['projectName']).toBe('bar')
            expect((frozenMerged['foo'] as Record<string, unknown>)['projectName']).toBeUndefined()

            const frozenPayload: Record<string, unknown> = {
                success: true,
                item: Object.freeze({ project_number: 5 }),
            }
            expect(() => injectProjectNames(frozenPayload, frozenMerged)).not.toThrow()
            expect((frozenPayload['item'] as Record<string, unknown>)['projectName']).toBeUndefined()
        })
    })
})
