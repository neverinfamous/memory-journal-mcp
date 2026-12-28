import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { getTools } from '../../src/handlers/tools/index.js'
import { getTeamTools } from '../../src/handlers/tools/team/index.js'
import { READ_ONLY_SENSITIVE } from '../../src/utils/annotations.js'
import { DUMMY_HEALING_TOOL_NAMES } from '../../src/handlers/tools/core/dummy-healing/alias-catalog.js'
import { activeProjectRegistry } from '../../src/utils/write-scope.js'
import { sanitizeScopeConfigForNetwork } from '../../src/utils/workspace-resolver.js'
import { workspaceForProject } from '../../src/utils/workspace-registry-match.js'
import { resolveCwdRegistryProjectNumber } from '../../src/handlers/tools/codemode/session-context-cwd.js'
import {
    findSlugEquivalentKeyConflict,
    stripRemovedNetworkDefaultScope,
} from '../../src/utils/project-registry-guards.js'
import {
    assertNoHiddenScopeCollision,
    validateNetworkDiskScopePersistence,
} from '../../src/handlers/tools/admin/update-configuration-preprocess.js'
import { checkHiddenNetworkConflict } from '../../src/handlers/tools/admin/project-registry-merge.js'
import {
    hasRestrictedNetworkProjectKey,
    type DerivedConfigSnapshot,
} from '../../src/utils/config-manager-deriver.js'
import * as os from 'node:os'
import type { IDatabaseAdapter } from '../../src/database/core/interfaces.js'

const VIEWER_READABLE_SENSITIVE_TEAM_TOOLS = new Set([
    'team_list_members',
    'team_get_member',
])

const AUDIT_TRUST_TOOL_NAMES = new Set([
    'record_audit_run',
    'get_audit_trust',
    'list_audit_runs',
])

interface ZodDefLike {
    type?: unknown
    out?: unknown
    innerType?: unknown
    shape?: unknown
    checks?: unknown
    check?: unknown
    kind?: unknown
}

interface ZodSchemaLike {
    maxLength?: unknown
    shape?: unknown
    _zod?: { def?: ZodDefLike }
    _def?: ZodDefLike
}

function getDef(schema: unknown): ZodDefLike | undefined {
    if (typeof schema !== 'object' || schema === null) return undefined
    const s = schema as ZodSchemaLike
    return s._zod?.def ?? s._def
}

function unwrapSchema(schema: unknown): unknown {
    let cur = schema
    for (let i = 0; i < 8; i++) {
        const def = getDef(cur)
        if (!def) break
        if (def.type === 'pipe' && def.out !== undefined) {
            cur = def.out
            continue
        }
        if (
            (def.type === 'optional' || def.type === 'nullable' || def.type === 'default') &&
            def.innerType !== undefined
        ) {
            cur = def.innerType
            continue
        }
        break
    }
    return cur
}

function hasMaxLengthBound(strSchema: unknown): boolean {
    if (typeof strSchema !== 'object' || strSchema === null) return false
    const s = strSchema as ZodSchemaLike
    if (typeof s.maxLength === 'number') return true
    const checks = getDef(strSchema)?.checks
    if (!Array.isArray(checks)) return false
    return checks.some((c: unknown) => {
        const d = getDef(c) ?? (typeof c === 'object' && c !== null ? (c as ZodDefLike) : undefined)
        return d?.check === 'max_length' || d?.kind === 'max'
    })
}

describe('Security parity invariants', () => {
    const mockDb = { getRawDb: () => ({}) } as unknown as IDatabaseAdapter

    it('every READ_ONLY_SENSITIVE team tool requires admin scope or is explicitly viewer-readable', () => {
        const teamTools = getTeamTools({ db: mockDb, teamDb: mockDb, config: {} })
        const sensitiveTools = teamTools.filter((t) => t.annotations === READ_ONLY_SENSITIVE)
        expect(sensitiveTools.length).toBeGreaterThan(0)

        for (const tool of sensitiveTools) {
            const isAdmin = tool.capabilities?.requiresAdminScope === true
            const isAllowlisted = VIEWER_READABLE_SENSITIVE_TEAM_TOOLS.has(tool.name)
            expect(
                isAdmin || isAllowlisted,
                `READ_ONLY_SENSITIVE team tool '${tool.name}' must set capabilities.requiresAdminScope = true or be added to VIEWER_READABLE_SENSITIVE_TEAM_TOOLS`
            ).toBe(true)
            expect(
                isAdmin && isAllowlisted,
                `Team tool '${tool.name}' sets requiresAdminScope = true and must be removed from VIEWER_READABLE_SENSITIVE_TEAM_TOOLS`
            ).toBe(false)
        }

        const sensitiveNames = new Set(sensitiveTools.map((t) => t.name))
        for (const name of VIEWER_READABLE_SENSITIVE_TEAM_TOOLS) {
            expect(
                sensitiveNames.has(name),
                `Stale entry '${name}' in VIEWER_READABLE_SENSITIVE_TEAM_TOOLS`
            ).toBe(true)
        }
    })

    it('every admin and audit-trust *SchemaMcp top-level string field enforces a .max() bound', () => {
        const tools = getTools(mockDb, null, undefined, undefined, undefined, mockDb, undefined)
        const targetTools = tools.filter(
            (t) =>
                !DUMMY_HEALING_TOOL_NAMES.has(t.name) &&
                (t.group === 'admin' || AUDIT_TRUST_TOOL_NAMES.has(t.name))
        )
        expect(targetTools.length).toBeGreaterThan(0)

        const unbounded: string[] = []
        for (const tool of targetTools) {
            const root = unwrapSchema(tool.inputSchema)
            if (typeof root !== 'object' || root === null) continue
            const shape = (root as ZodSchemaLike).shape ?? getDef(root)?.shape
            if (typeof shape !== 'object' || shape === null) continue
            for (const [fieldName, fieldSchema] of Object.entries(shape)) {
                const inner = unwrapSchema(fieldSchema)
                if (getDef(inner)?.type === 'string' && !hasMaxLengthBound(inner)) {
                    unbounded.push(`${tool.name}.${fieldName}`)
                }
            }
        }
        expect(unbounded).toEqual([])
    })

    it('non-vendor src/ modules reuse isWinReservedDeviceName instead of local regexes', () => {
        const srcRoot = path.resolve(process.cwd(), 'src')
        const canonicalPath = path.join(srcRoot, 'utils', 'path-safety.ts')
        const vendorDir = path.join(srcRoot, 'vendor')
        const duplicateRe = /CON\|PRN\|AUX\|NUL/i
        const offenders: string[] = []

        const walk = (dir: string): void => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, entry.name)
                if (entry.isDirectory()) {
                    if (full === vendorDir) continue
                    walk(full)
                } else if (entry.isFile() && full.endsWith('.ts') && full !== canonicalPath) {
                    if (duplicateRe.test(fs.readFileSync(full, 'utf8'))) {
                        offenders.push(path.relative(process.cwd(), full).replaceAll('\\', '/'))
                    }
                }
            }
        }
        walk(srcRoot)

        expect(
            offenders,
            'Import isWinReservedDeviceName from src/utils/path-safety.ts instead of re-declaring local Win32 reserved-device regexes'
        ).toEqual([])
    })

    it('shallow-frozen projectRegistry mutations are never served stale from WeakMap caches', () => {
        const allowedRoot = path.resolve(process.cwd())
        const outsidePath = path.resolve(allowedRoot, '..', 'outside-sandbox-repo')
        const entry = { path: allowedRoot, project_number: 5 }
        const shallowFrozen = Object.freeze({ proj: entry })
        const networkRuntime = { networkTransport: true as const }
        const scopeConfig = {
            projectRegistry: shallowFrozen,
            defaultWorkspaceId: 'proj',
            defaultProjectNumber: 5,
            allowedIoRoots: [allowedRoot],
        }

        // Prime caches while entry points inside allowedRoot with project_number 5
        expect(
            activeProjectRegistry(shallowFrozen, {
                runtime: networkRuntime,
                allowedIoRoots: [allowedRoot],
            })?.['proj']
        ).toBeDefined()
        expect(sanitizeScopeConfigForNetwork(scopeConfig, networkRuntime).projectRegistry?.['proj']).toBeDefined()
        expect(workspaceForProject(5, shallowFrozen)).toBe('proj')
        expect(resolveCwdRegistryProjectNumber(shallowFrozen)).toBe(5)

        // Mutate nested unfrozen entry in place
        entry.path = outsidePath
        entry.project_number = 99

        expect(
            activeProjectRegistry(shallowFrozen, {
                runtime: networkRuntime,
                allowedIoRoots: [allowedRoot],
            })?.['proj']
        ).toBeUndefined()
        const sanitizedAfter = sanitizeScopeConfigForNetwork(scopeConfig, networkRuntime)
        expect(sanitizedAfter.projectRegistry?.['proj']).toBeUndefined()
        expect(sanitizedAfter.defaultWorkspaceId).toBeUndefined()
        expect(sanitizedAfter.defaultProjectNumber).toBeUndefined()
        expect(workspaceForProject(5, shallowFrozen)).toBeUndefined()
        expect(workspaceForProject(99, shallowFrozen)).toBe('proj')
        expect(resolveCwdRegistryProjectNumber(shallowFrozen)).toBeUndefined()
    })

    it('detects slug-equivalent (_ vs -) hidden host registry collisions without leaking name or project_number', () => {
        const hiddenRegistry = { host_secret: { path: '/outside/secret', project_number: 42 } }
        expect(findSlugEquivalentKeyConflict(hiddenRegistry, 'host-secret')).toBe('host_secret')
        expect(findSlugEquivalentKeyConflict(hiddenRegistry, 'HOST-SECRET')).toBe('host_secret')
        expect(findSlugEquivalentKeyConflict(hiddenRegistry, 'host-secret', 'host_secret')).toBeUndefined()

        const stripped = stripRemovedNetworkDefaultScope(
            {
                host_secret: { path: '/outside/secret', project_number: 42 },
                ...({ empty_entry: undefined } as unknown as Record<string, { path: string; project_number: number }>),
            },
            {
                ...({ empty_visible: undefined } as unknown as Record<string, { path: string; project_number: number }>),
            },
            'host-secret',
            undefined
        )
        expect(stripped.defaultWorkspaceId).toBeUndefined()

        let collisionMessage = ''
        try {
            assertNoHiddenScopeCollision(hiddenRegistry, 'host-secret', 99)
        } catch (err) {
            collisionMessage = err instanceof Error ? err.message : String(err)
        }
        expect(collisionMessage).toContain('restricted host project')
        expect(collisionMessage).not.toContain('host_secret')
        expect(collisionMessage).not.toContain('42')

        const mergeErr = checkHiddenNetworkConflict('host-secret', 99, hiddenRegistry, true)
        expect(mergeErr?.['success']).toBe(false)
        expect(JSON.stringify(mergeErr)).not.toContain('host_secret')
        expect(JSON.stringify(mergeErr)).not.toContain('42')

        const legacyHidden = {
            legacy_host: { path: '/outside/legacy', id: 77 },
        } as unknown as Record<string, { path: string; project_number?: number; id?: number }>
        let legacyErr = ''
        try {
            assertNoHiddenScopeCollision(legacyHidden, undefined, 77)
        } catch (err) {
            legacyErr = err instanceof Error ? err.message : String(err)
        }
        expect(legacyErr).toContain('restricted host project')
        expect(checkHiddenNetworkConflict(undefined, 77, legacyHidden, true)?.['success']).toBe(false)

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-slug-guard-'))
        const prevEnvCfg = process.env['MEMORY_JOURNAL_CONFIG']
        try {
            const allowedDir = path.join(tmpDir, 'allowed')
            const outsideDir = path.join(tmpDir, 'outside')
            fs.mkdirSync(allowedDir, { recursive: true })
            fs.mkdirSync(outsideDir, { recursive: true })
            const cfgPath = path.join(tmpDir, 'config.json')
            fs.writeFileSync(
                cfgPath,
                JSON.stringify({
                    projectRegistry: {
                        host_secret: { path: outsideDir, project_number: 42 },
                    },
                }),
                'utf8'
            )
            process.env['MEMORY_JOURNAL_CONFIG'] = cfgPath

            const snapshot = {
                dynamicConfig: {} as DerivedConfigSnapshot['dynamicConfig'],
                visibleProjectRegistry: undefined,
                hiddenNetworkRegistry: { host_secret: { path: outsideDir, project_number: 42 } },
                unfilteredMergedRegistry: { host_secret: { path: outsideDir, project_number: 42 } },
            } satisfies DerivedConfigSnapshot
            expect(hasRestrictedNetworkProjectKey(snapshot, 'host-secret')).toBe(true)

            let diskErrMessage = ''
            try {
                validateNetworkDiskScopePersistence(
                    undefined,
                    { allowedIoRoots: [allowedDir] },
                    { workspaceId: 'host-secret', projectNumber: 99 }
                )
            } catch (err) {
                diskErrMessage = err instanceof Error ? err.message : String(err)
            }
            expect(diskErrMessage).toContain('restricted host project')
            expect(diskErrMessage).not.toContain('host_secret')
            expect(diskErrMessage).not.toContain('42')
        } finally {
            if (prevEnvCfg === undefined) {
                Reflect.deleteProperty(process.env, 'MEMORY_JOURNAL_CONFIG')
            } else {
                process.env['MEMORY_JOURNAL_CONFIG'] = prevEnvCfg
            }
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })
})
