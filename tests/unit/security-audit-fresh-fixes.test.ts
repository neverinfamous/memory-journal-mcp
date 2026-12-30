import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { extractSafeHostHeader } from '../../src/utils/network-safety.js'
import { isWinReservedDeviceName } from '../../src/utils/path-safety.js'
import { GitHubClient } from '../../src/github/github-integration/client.js'
import { preprocessRelationshipItem } from '../../src/handlers/tools/schemas/entry-constants.js'
import { getTeamBackupTools } from '../../src/handlers/tools/team/backup-tools.js'
import { AuthorizationServerDiscovery } from '../../src/auth/authorization-server-discovery.js'
import { partitionDiskRegistryForNetwork } from '../../src/codemode/api/types.js'
import { createFactoryFnProxy } from '../../src/codemode/proxy-helpers.js'
import { getOptimizerPromptDefinitions } from '../../src/handlers/prompts/optimizer.js'
import type { IDatabaseAdapter } from '../../src/database/core/interfaces.js'

describe('Fresh security audit fixes', () => {
    it('extractSafeHostHeader validates and normalizes host headers safely', () => {
        expect(extractSafeHostHeader('localhost:3000')).toBe('localhost')
        expect(extractSafeHostHeader('127.0.0.1:9465')).toBe('127.0.0.1')
        expect(extractSafeHostHeader('[::1]:9465')).toBe('::1')
        expect(extractSafeHostHeader('::1')).toBe('::1')
        expect(extractSafeHostHeader('user@evil.com')).toBeNull()
        expect(extractSafeHostHeader('evil.com/path')).toBeNull()
        expect(extractSafeHostHeader('evil.com?x=1')).toBeNull()
        expect(extractSafeHostHeader(['localhost'])).toBeNull()
        expect(extractSafeHostHeader('')).toBeNull()
    })

    it('isWinReservedDeviceName rejects CONIN$, CONOUT$, COM0, LPT0, and superscript variants', () => {
        expect(isWinReservedDeviceName('CONIN$')).toBe(true)
        expect(isWinReservedDeviceName('conout$.txt')).toBe(true)
        expect(isWinReservedDeviceName('COM0')).toBe(true)
        expect(isWinReservedDeviceName('lpt0.log')).toBe(true)
        expect(isWinReservedDeviceName('COM\u00b9')).toBe(true)
        expect(isWinReservedDeviceName('normal-file.txt')).toBe(false)
    })

    it('GitHubClient disables git instance when disableLocalGit is true', () => {
        const client = new GitHubClient('.', undefined, true)
        expect(client.localGitDisabled).toBe(true)
        expect(client.git).toBeNull()
    })

    it('preprocessRelationshipItem preserves own __proto__ key without mutating prototype', () => {
        const raw = JSON.parse('{"targetId": 42, "relationType": "references", "__proto__": {"polluted": true}}') as unknown
        const rebuilt = preprocessRelationshipItem(raw) as Record<string, unknown>
        expect(Object.hasOwn(rebuilt, '__proto__')).toBe(true)
        expect((rebuilt as { polluted?: unknown }).polluted).toBeUndefined()
    })

    it('team_list_backups requires admin scope', async () => {
        const { SCOPES, TOOL_SCOPE_OVERRIDES } = await import('../../src/auth/scopes.js')
        const tools = getTeamBackupTools({ db: {} as IDatabaseAdapter, config: {} })
        const listBackups = tools.find((t) => t.name === 'team_list_backups')
        expect(listBackups?.capabilities?.requiresAdminScope).toBe(true)
        expect(TOOL_SCOPE_OVERRIDES['team_list_backups']).toBe(SCOPES.ADMIN)
    })

    it('AuthorizationServerDiscovery rejects credentials before protocol check without leaking secrets', async () => {
        const discovery = new AuthorizationServerDiscovery({
            authServerUrl: 'http://admin:supersecret@auth.example.com',
        })
        await expect(discovery.discover()).rejects.toThrow(/must not contain credentials/)
        await expect(discovery.discover()).rejects.not.toThrow(/supersecret/)
    })

    it('partitionDiskRegistryForNetwork strips prototype keys in non-network mode', () => {
        const raw = JSON.parse('{"__proto__": {"path": "/x"}, "constructor": {"path": "/y"}, "app": {"path": "/app"}}') as Record<string, unknown>
        const { visibleRegistry } = partitionDiskRegistryForNetwork(raw, false, undefined)
        expect(Object.hasOwn(visibleRegistry, '__proto__')).toBe(false)
        expect(Object.hasOwn(visibleRegistry, 'constructor')).toBe(false)
        expect(Object.hasOwn(visibleRegistry, 'app')).toBe(true)
    })

    it('createFactoryFnProxy blocks prototype-key lookups', () => {
        const api: Record<string, unknown> = { entries: { ok: true } }
        const proxy = createFactoryFnProxy(api) as Record<string, unknown>
        expect(proxy['__proto__']).toBeUndefined()
        expect(proxy['constructor']).toBeUndefined()
        expect(proxy['prototype']).toBeUndefined()
        expect(proxy['entries']).toEqual({ ok: true })
    })

    it('optimize-journal prompt rejects unknown keys on direct handler calls', () => {
        const mockDb = { getRawDb: () => ({}) } as unknown as IDatabaseAdapter
        const prompts = getOptimizerPromptDefinitions(mockDb)
        const optimize = prompts.find((p) => p.name === 'optimize-journal')
        expect(optimize).toBeDefined()
        expect(() => optimize!.handler({ unexpected_key: '1' })).toThrow(/Unknown argument/)
    })

    it('no test or benchmark treats RFC 5737 documentation IPs as public in isPrivateOrLoopbackAddress', () => {
        const testsRoot = path.resolve(import.meta.dirname, '..')
        const rfc5737FalseRe =
            /isPrivateOrLoopbackAddress\(['"`](?:192\.0\.2|198\.51\.100|203\.0\.113)\.\d+['"`]\)\s*\)\.toBe\(false\)/
        const rfc5737PubRe =
            /const\s+pub\s*=\s*isPrivateOrLoopbackAddress\(['"`](?:192\.0\.2|198\.51\.100|203\.0\.113)\.\d+['"`]\)/
        const violations: string[] = []
        const walk = (dir: string): void => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, entry.name)
                if (entry.isDirectory()) {
                    walk(full)
                } else if (entry.isFile() && /\.(?:test|spec|bench)\.ts$/.test(entry.name)) {
                    const text = fs.readFileSync(full, 'utf8')
                    if (rfc5737FalseRe.test(text) || rfc5737PubRe.test(text)) {
                        violations.push(path.relative(testsRoot, full))
                    }
                }
            }
        }
        walk(testsRoot)
        expect(violations).toEqual([])
    })
})
