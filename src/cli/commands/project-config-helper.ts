import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { CANONICAL_SERVER_ENV_KEYS } from '../server-options-groups.js'
import { ConfigurationError, ValidationError } from '../../types/errors.js'
import {
    parseFileDefaultProjectNumber,
    readFileDefaultProjectEntry,
    readFileDefaultWorkspaceEntry,
} from '../../utils/config-manager-helpers.js'
import {
    isForbiddenProjectKey,
    parseAuditMatchersRecord,
    parseAuditProfileArray,
} from '../../utils/project-registry-guards.js'
import { activeProjectRegistry, pairStoredScope } from '../../utils/write-scope.js'
import type { ProjectRegistryEntry } from '../../types/index.js'
import { isRecord } from '../../utils/type-guards.js'
import { formatCliError } from './cli-output.js'
import { parsePositiveProjectNumber } from '../../utils/safe-positive-int.js'
import { validateProjectRegistryObject } from '../server-options-parsers.js'

export interface StoredProjectEntry {
    path: string
    project_number?: number
    audit_profile?: string[]
    audit_matchers?: Record<string, string[]>
}

/** Parse a strictly positive integer CLI `--number` flag or exit with status 1. */
export function parsePositiveCliProjectNumber(raw: unknown): number {
    const parsed = parsePositiveProjectNumber(typeof raw === 'string' ? raw.trim() : raw)
    if (parsed === undefined || (typeof raw === 'string' && !/^[1-9]\d*$/.test(raw.trim()))) {
        process.stderr.write('Invalid project number.\n')
        process.exit(1)
    }
    return parsed
}

/** Narrow a raw `projectRegistry` object into validated entries, dropping forbidden keys. */
export function extractStoredProjectRegistry(raw: unknown): Record<string, StoredProjectEntry> {
    const out: Record<string, StoredProjectEntry> = {}
    if (!isRecord(raw)) return out
    for (const [k, v] of Object.entries(raw)) {
        if (isForbiddenProjectKey(k) || !isRecord(v) || typeof v['path'] !== 'string') continue
        const entry: StoredProjectEntry = { path: v['path'] }
        if (typeof v['project_number'] === 'number') {
            entry.project_number = v['project_number']
        }
        if (v['audit_profile'] !== undefined) {
            const profile = parseAuditProfileArray(v['audit_profile'])
            if (profile === undefined) continue
            entry.audit_profile = profile
        }
        if (v['audit_matchers'] !== undefined) {
            const matchers = parseAuditMatchersRecord(v['audit_matchers'])
            if (matchers === undefined) continue
            entry.audit_matchers = matchers
        }
        out[k] = entry
    }
    return out
}

const DEFAULT_PROJECT_CONFIG_PATH = path.resolve(
    os.homedir(),
    '.gemini',
    'config',
    'memory-journal.config.json'
)

const AMBIENT_PROJECT_CONFIG_ENV_KEYS = CANONICAL_SERVER_ENV_KEYS

export function resolveProjectConfigPath(options?: Record<string, unknown>): string {
    const rawOpt = options?.['config']
    if (typeof rawOpt === 'string' && rawOpt.trim() === '') {
        throw new ConfigurationError('Invalid blank --config path.')
    }
    const cliConfig = typeof rawOpt === 'string' ? rawOpt.trim() : undefined
    const envConfig = process.env['MEMORY_JOURNAL_CONFIG']?.trim()
    const custom = cliConfig ?? (envConfig !== undefined && envConfig !== '' ? envConfig : undefined)
    return custom !== undefined ? path.resolve(custom) : DEFAULT_PROJECT_CONFIG_PATH
}

/**
 * Isolate an explicit `--config` path from ambient env vars, `.env` defaults,
 * and fallback config discovery (user config directories, `.memory-journal/config.json`).
 */
export function withIsolatedProjectConfigEnv<T>(
    options: Record<string, unknown>,
    fn: (isolatedConfigPath: string | undefined) => T
): T {
    const rawOpt = options['config']
    if (typeof rawOpt === 'string' && rawOpt.trim() === '') {
        throw new ConfigurationError('Invalid blank --config path.')
    }
    const explicitConfig = typeof rawOpt === 'string' ? path.resolve(rawOpt.trim()) : undefined
    if (explicitConfig === undefined) {
        const envConfig = process.env['MEMORY_JOURNAL_CONFIG']?.trim()
        return fn(envConfig !== undefined && envConfig !== '' ? envConfig : undefined)
    }

    const savedEnv = new Map<string, string | undefined>()
    let tempDir: string | undefined
    try {
        for (const key of AMBIENT_PROJECT_CONFIG_ENV_KEYS) {
            savedEnv.set(key, process.env[key])
            process.env[key] = ''
        }
        let targetConfigPath = explicitConfig
        if (!fs.existsSync(explicitConfig)) {
            tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-proj-cfg-'))
            targetConfigPath = path.join(tempDir, 'memory-journal.config.json')
            fs.writeFileSync(targetConfigPath, '{}', { encoding: 'utf-8', flag: 'wx', mode: 0o600 })
        }
        process.env['MEMORY_JOURNAL_CONFIG'] = targetConfigPath
        return fn(targetConfigPath)
    } finally {
        for (const [key, prev] of savedEnv.entries()) {
            if (prev === undefined) {
                Reflect.deleteProperty(process.env, key)
            } else {
                process.env[key] = prev
            }
        }
        if (tempDir !== undefined) {
            fs.rmSync(tempDir, { recursive: true, force: true })
        }
    }
}

/**
 * Case-insensitively synchronize or clear top-level `defaultWorkspaceId` / `workspace`
 * and `defaultProjectNumber` / `defaultProject` when a project entry is updated or deleted.
 */
export function syncCliTopLevelDefaults(
    config: Record<string, unknown>,
    fromName: string,
    toName: string | undefined,
    prevProjNum?: number,
    nextProjNum?: number
): void {
    const rawWs = readFileDefaultWorkspaceEntry(config).value
    const effectiveWs = typeof rawWs === 'string' ? rawWs : undefined
    const effectiveProj = parseFileDefaultProjectNumber(readFileDefaultProjectEntry(config).value)
    const matchesWs = effectiveWs?.trim().toLowerCase() === fromName.trim().toLowerCase()
    const matchesProj = prevProjNum !== undefined && effectiveProj === prevProjNum
    if (!matchesWs && !matchesProj) return

    if (toName !== undefined) {
        if (matchesWs) {
            config['defaultWorkspaceId'] = toName
            Reflect.deleteProperty(config, 'workspace')
        }
        if (typeof nextProjNum === 'number') {
            config['defaultProjectNumber'] = nextProjNum
            Reflect.deleteProperty(config, 'defaultProject')
        } else if (prevProjNum !== undefined && nextProjNum === undefined) {
            Reflect.deleteProperty(config, 'defaultProjectNumber')
            Reflect.deleteProperty(config, 'defaultProject')
        }
        return
    }

    if (matchesWs) {
        Reflect.deleteProperty(config, 'defaultWorkspaceId')
        Reflect.deleteProperty(config, 'workspace')
    }
    Reflect.deleteProperty(config, 'defaultProjectNumber')
    Reflect.deleteProperty(config, 'defaultProject')
}

/** Validate `config`'s file-level `(defaultWorkspaceId, defaultProjectNumber)` pairing against `validatedRegistry`. */
export function assertValidCliProjectedFileScope(
    config: Record<string, unknown>,
    validatedRegistry: Record<string, ProjectRegistryEntry> | undefined
): void {
    const rawWs = readFileDefaultWorkspaceEntry(config).value
    if (typeof rawWs === 'string' && rawWs.trim() !== '' && isForbiddenProjectKey(rawWs)) {
        throw new ValidationError('Invalid defaultWorkspaceId in configuration file.')
    }
    const fileWs = typeof rawWs === 'string' && rawWs.trim() !== '' ? rawWs.trim() : undefined
    const fileProj = parseFileDefaultProjectNumber(readFileDefaultProjectEntry(config).value)
    pairStoredScope(fileWs, fileProj, activeProjectRegistry(validatedRegistry, true))
}

/** Validate and normalize `config['projectRegistry']`, writing errors and exiting on invalid entries. */
export function loadAndValidateProjectRegistry(
    config: Record<string, unknown>
): Record<string, StoredProjectEntry> {
    const rawRegistry = config['projectRegistry']
    if (rawRegistry !== undefined && !isRecord(rawRegistry)) {
        process.stderr.write('Invalid project registry entry: expected an object\n')
        process.exit(1)
    }
    if (rawRegistry !== undefined) {
        try {
            validateProjectRegistryObject(rawRegistry)
        } catch (e: unknown) {
            process.stderr.write(
                `Invalid project registry entry: ${formatCliError(e)}\n`
            )
            process.exit(1)
        }
    }
    const registry = extractStoredProjectRegistry(rawRegistry)
    config['projectRegistry'] = registry
    return registry
}
