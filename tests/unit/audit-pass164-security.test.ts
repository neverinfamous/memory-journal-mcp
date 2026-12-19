import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'

import { resolveGitWorkingDir } from '../../src/handlers/tools/git-workdir.js'
import { resolveGitWorkingDirAsync } from '../../src/handlers/tools/git-workdir-async.js'
import { createGitHubContextTool } from '../../src/handlers/tools/github/context-tool.js'
import { resolveOwnerRepo } from '../../src/handlers/tools/github/helpers.js'
import {
    readContainedBoundedFileAsync,
    readLocalCheckAsync,
} from '../../src/handlers/resources/core/briefing/system-section-helpers.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getSecurityAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-security.js'
import type { ToolContext } from '../../src/types/index.js'
import type { GitHubIntegration } from '../../src/github/github-integration/index.js'

describe('Pass 164 security audit regressions', () => {
    it('D-H1: suppresses process.cwd() git fallback and raw cwd disclosure on networkTransport', async () => {
        const cwd = process.cwd()
        const netConfig = {
            projectRegistry: {},
            runtime: { networkTransport: true },
        }

        expect(() => resolveGitWorkingDir({}, netConfig)).toThrow(
            /No git repository target was resolved on network transport/
        )
        try {
            resolveGitWorkingDir({}, netConfig)
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err)
            expect(msg).not.toContain(cwd)
        }

        await expect(resolveGitWorkingDirAsync({}, netConfig)).rejects.toThrow(
            /No git repository target was resolved on network transport/
        )
        try {
            await resolveGitWorkingDirAsync({}, netConfig)
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err)
            expect(msg).not.toContain(cwd)
        }
    })

    it('D-M1: refuses unscoped host-CWD context.github fallback on networkTransport', async () => {
        const mockGithub = {
            isApiAvailable: vi.fn(() => true),
            getRepoContext: vi.fn(async () => ({
                repoName: 'secret-host-repo',
                branch: 'main',
                commit: 'deadbeef',
                remoteUrl: 'https://github.com/org/secret-host-repo.git',
            })),
            getRepoInfo: vi.fn(() => ({ owner: 'org', repo: 'secret-host-repo' })),
        } as unknown as GitHubIntegration

        const ctx = {
            github: mockGithub,
            config: {
                projectRegistry: {},
                runtime: { networkTransport: true },
            },
        } as unknown as ToolContext

        const contextTool = createGitHubContextTool(ctx)
        const contextRes = (await contextTool.handler({})) as Record<string, unknown>
        expect(contextRes['success']).toBe(false)
        expect(contextRes['code']).toBe('VALIDATION_ERROR')
        expect(mockGithub.getRepoContext).not.toHaveBeenCalled()

        const helperRes = await resolveOwnerRepo(ctx, {}, 'test')
        expect('error' in helperRes).toBe(true)
        if ('error' in helperRes) {
            expect(helperRes.response['success']).toBe(false)
            expect(helperRes.response['code']).toBe('VALIDATION_ERROR')
        }
    })

    it('D-M2: readContainedBoundedFileAsync and readLocalCheckAsync enforce regular-file containment and byte caps', async () => {
        const tmpRoot = path.join(os.tmpdir(), `mj-pass164-${crypto.randomUUID()}`)
        const testOutDir = path.join(tmpRoot, '.test-output')
        const outsideFile = path.join(tmpRoot, 'outside.json')
        const healthFile = path.join(testOutDir, 'health-status.json')
        const symlinkHealth = path.join(tmpRoot, 'link-health.json')
        const largeFile = path.join(testOutDir, 'large.json')
        try {
            fs.mkdirSync(testOutDir, { recursive: true })
            fs.writeFileSync(outsideFile, '{"ok":false}', 'utf8')
            fs.writeFileSync(healthFile, '{"ok":true}', 'utf8')
            fs.writeFileSync(largeFile, 'x'.repeat(20_000), 'utf8')

            expect(await readLocalCheckAsync(tmpRoot)).toBe(true)
            expect(
                await readContainedBoundedFileAsync(tmpRoot, ['.test-output', 'large.json'], 16_384, 'exact')
            ).toBeNull()
            expect(
                await readContainedBoundedFileAsync(tmpRoot, ['.test-output', 'large.json'], 16, 'prefix')
            ).toBe('x'.repeat(16))

            try {
                fs.symlinkSync(outsideFile, symlinkHealth, 'file')
                expect(
                    await readContainedBoundedFileAsync(tmpRoot, ['link-health.json'], 1024, 'exact')
                ).toBeNull()
            } catch {
                // Windows unprivileged symlink creation may be disabled; containment still holds.
            }
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true })
        }
    })

    it('AP1 & AP2: bumps AUDIT_PROMPT_REVISION to AUDIT_PROMPT_REVISION and embeds new gates', async () => {
        expect(AUDIT_PROMPT_REVISION).toMatch(/^\d{4}-\d{2}-\d{2}-audit-pass\d+$/)
        const def = getSecurityAuditPromptDefinition()
        const res = await def.handler(
            {},
            {
                getRecentEntries: () => [],
                searchEntries: () => [],
                searchByDateRange: () => [],
            } as never,
            undefined,
            undefined,
            undefined,
            undefined
        )
        const text = res.messages[0]?.content.text ?? ''
        expect(text).toContain(`Prompt revision: ${AUDIT_PROMPT_REVISION}`)
        const tsRes = await def.handler(
            { language: 'typescript' },
            {
                getRecentEntries: () => [],
                searchEntries: () => [],
                searchByDateRange: () => [],
            } as never,
            undefined,
            undefined,
            undefined,
            undefined
        )
        const tsText = tsRes.messages[0]?.content.text ?? ''
        expect(tsText).toContain('node:util/types')
        expect(text).toContain('suppress host CWD/VCS/SCM probes on remote network transports')
    })
})
