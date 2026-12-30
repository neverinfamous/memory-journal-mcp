import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { Command } from 'commander'
import { CANONICAL_SERVER_ENV_KEYS } from '../server-options-groups.js'
import { ConfigurationError, ValidationError } from '../../types/errors.js'
import { ConfigResolver } from '../../utils/config-resolver.js'
import { isSafeCliPath, MAX_CLI_PATH_LENGTH } from '../../utils/config-file-safety.js'
import {
    parseFileDefaultProjectNumber,
    readFileDefaultProjectEntry,
    readFileDefaultWorkspaceEntry,
} from '../../utils/config-manager-helpers.js'
import {
    findSlugEquivalentKeyConflict,
    findProjectNumberConflict,
    isForbiddenProjectKey,
    isValidProjectPath,
    parseAuditMatchersRecord,
    parseAuditProfileArray,
} from '../../utils/project-registry-guards.js'
import {
    readProjectRegistryFile,
    writeProjectRegistryFile,
} from '../../utils/registry-config-file.js'
import {
    activeProjectRegistry,
    pairStoredScope,
    PROJECT_KEY_CONTROL_CHAR_RE,
} from '../../utils/write-scope.js'
import type { ProjectRegistryEntry } from '../../types/index.js'
import { createNullProtoRecord, isRecord } from '../../utils/type-guards.js'
import { dumpConfigAndExit } from '../dump-config.js'
import { buildServerOptions } from '../server-options-builder.js'
import { formatCliError } from './cli-output.js'
import { PathTraversalError, WIN_DRIVE_PATH_RE } from '../../utils/path-safety.js'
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

/** Narrow a raw `projectRegistry` object into validated entries, dropping forbidden keys, non-string `path`, and invalid `project_number`/`audit_profile`/`audit_matchers`. */
export function extractStoredProjectRegistry(raw: unknown): Record<string, StoredProjectEntry> {
    const out = createNullProtoRecord<StoredProjectEntry>()
    if (!isRecord(raw)) return out
    for (const [k, v] of Object.entries(raw)) {
        if (isForbiddenProjectKey(k) || !isRecord(v) || typeof v['path'] !== 'string') continue
        const entry: StoredProjectEntry = { path: v['path'] }
        if (v['project_number'] !== undefined) {
            if (
                typeof v['project_number'] !== 'number' ||
                !Number.isSafeInteger(v['project_number']) ||
                v['project_number'] <= 0
            ) {
                continue
            }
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

function getDefaultProjectConfigPath(homeDir: string = os.homedir()): string {
    return path.resolve(homeDir, '.gemini', 'config', 'memory-journal.config.json')
}

const AMBIENT_PROJECT_CONFIG_ENV_KEYS = CANONICAL_SERVER_ENV_KEYS

function assertSafeCustomRegistryPath(rawPath: string): void {
    if (!isSafeCliPath(rawPath)) {
        throw new PathTraversalError('Unsafe project registry config path.')
    }
}

function pathsMatchForPlatform(pathA: string, pathB: string): boolean {
    const resolvedA = path.resolve(pathA)
    const resolvedB = path.resolve(pathB)
    if (
        process.platform === 'win32' ||
        WIN_DRIVE_PATH_RE.test(resolvedA) ||
        WIN_DRIVE_PATH_RE.test(resolvedB)
    ) {
        return resolvedA.toLowerCase() === resolvedB.toLowerCase()
    }
    return resolvedA === resolvedB
}

export function resolveProjectConfigPath(
    options?: Record<string, unknown>,
    env: NodeJS.ProcessEnv = process.env,
    cwd: string = process.cwd(),
    homeDir: string = os.homedir()
): string {
    const rawOpt = options?.['config']
    if (typeof rawOpt === 'string') {
        if (rawOpt.trim() === '') {
            throw new ConfigurationError('Invalid blank --config path.')
        }
        assertSafeCustomRegistryPath(rawOpt)
    }
    const cliConfig = typeof rawOpt === 'string' ? rawOpt.trim() : undefined
    const rawEnvConfig = env['MEMORY_JOURNAL_CONFIG']
    let envConfig: string | undefined
    if (rawEnvConfig !== undefined && rawEnvConfig !== '') {
        if (rawEnvConfig.length > MAX_CLI_PATH_LENGTH || PROJECT_KEY_CONTROL_CHAR_RE.test(rawEnvConfig)) {
            throw new PathTraversalError('Unsafe project registry config path.')
        }
        const trimmedEnv = rawEnvConfig.trim()
        if (trimmedEnv !== '') {
            assertSafeCustomRegistryPath(rawEnvConfig)
            envConfig = trimmedEnv
        }
    }
    const custom = cliConfig ?? envConfig
    if (custom !== undefined) {
        return path.resolve(cwd, custom)
    }
    return getDefaultProjectConfigPath(homeDir)
}

/**
 * Isolate an explicit `--config` path from ambient env vars, `.env` defaults,
 * and fallback config discovery (user config directories, `.memory-journal/config.json`).
 * [SIDE-EFFECT] `fn` must be synchronous; `process.env` restoration and temp-dir cleanup run synchronously in `finally`.
 */
export function withIsolatedProjectConfigEnv<T>(
    options: Record<string, unknown>,
    fn: (isolatedConfigPath: string | undefined) => T
): T {
    const rawOpt = options['config']
    let explicitConfig: string | undefined
    if (typeof rawOpt === 'string') {
        const trimmed = rawOpt.trim()
        if (trimmed === '') {
            throw new ConfigurationError('Invalid blank --config path.')
        }
        assertSafeCustomRegistryPath(rawOpt)
        explicitConfig = path.resolve(trimmed)
    }
    if (explicitConfig === undefined) {
        const rawEnvConfig = process.env['MEMORY_JOURNAL_CONFIG']
        if (rawEnvConfig !== undefined && rawEnvConfig !== '') {
            if (rawEnvConfig.length > MAX_CLI_PATH_LENGTH || PROJECT_KEY_CONTROL_CHAR_RE.test(rawEnvConfig)) {
                throw new PathTraversalError('Unsafe project registry config path.')
            }
            const envConfig = rawEnvConfig.trim()
            if (envConfig !== '') {
                assertSafeCustomRegistryPath(rawEnvConfig)
                return fn(path.resolve(envConfig))
            }
        }
        return fn(undefined)
    }

    const savedEnv = new Map<string, string | undefined>()
    let tempDir: string | undefined
    try {
        for (const key of AMBIENT_PROJECT_CONFIG_ENV_KEYS) {
            savedEnv.set(key, process.env[key])
            process.env[key] = ''
        }
        let targetConfigPath = explicitConfig
        if (fs.lstatSync(explicitConfig, { throwIfNoEntry: false }) === undefined) {
            // [INTENT] Temp empty config prevents ambient config discovery when `--config` does not exist yet (removed in finally).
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
    let registry: Record<string, StoredProjectEntry> = {}
    if (rawRegistry !== undefined) {
        try {
            const validated = validateProjectRegistryObject(rawRegistry)
            registry = extractStoredProjectRegistry(validated)
        } catch (e: unknown) {
            process.stderr.write(
                `Invalid project registry entry: ${formatCliError(e)}\n`
            )
            process.exit(1)
        }
    }
    config['projectRegistry'] = registry
    return registry
}

/**
 * Honor `--dump-config` on lightweight non-DB CLI subcommands (`project`, `init`) before executing mutations.
 *
 * [SIDE-EFFECT] Fires `dumpConfigAndExit` (which flushes stdout asynchronously before exiting) and
 * returns `true` immediately; any async stdout write error is logged to `stderr` with `process.exitCode = 1`.
 */
export function handleLightweightDumpConfig(
    options: Record<string, unknown>,
    command: Command
): boolean {
    if (options['dumpConfig'] !== true) return false
    const { dumpConfigPayload, configErrors } = withIsolatedProjectConfigEnv(
        options,
        (cliConfigPath) => {
            let resolver: ConfigResolver
            const errors: string[] = []
            try {
                resolver = new ConfigResolver(command, options, cliConfigPath)
            } catch (err) {
                errors.push(err instanceof Error ? err.message : String(err))
                resolver = new ConfigResolver(command, {}, undefined, { skipConfigFile: true })
            }
            const { dumpConfigPayload: built } = buildServerOptions(
                resolver,
                options,
                command,
                errors
            )
            return { dumpConfigPayload: built, configErrors: errors }
        }
    )
    if (configErrors.length > 0) {
        process.stderr.write('Startup Configuration Errors:\n')
        for (const err of configErrors) {
            process.stderr.write(` - ${formatCliError(err)}\n`)
        }
        process.exit(1)
    }
    const dumpPromise = dumpConfigAndExit(dumpConfigPayload)
    void Promise.resolve(dumpPromise).catch((err: unknown) => {
        process.stderr.write(`Dump config failed: ${formatCliError(err)}\n`)
        process.exitCode = 1
    })
    return true
}

export interface PlannedProjectRegistration {
    readonly status: 'registered' | 'already_registered'
    readonly name: string
    readonly path: string
    readonly projectNumber?: number | undefined
    readonly configPath: string
    readonly nextConfig?: Record<string, unknown> | undefined
}

function validateRegistrationInputs(params: {
    projectName?: string | undefined
    projectPath?: string | undefined
    projectNumber?: number | undefined
}): { resolvedPath: string; trimmedName: string } {
    if (params.projectPath?.trim() === '') {
        throw new ValidationError('Invalid blank project path.')
    }
    const resolvedPath = path.resolve(params.projectPath ?? process.cwd())
    if (!isValidProjectPath(resolvedPath)) {
        throw new ValidationError(`Invalid project path '${resolvedPath}'.`)
    }
    const rawName = params.projectName ?? path.basename(resolvedPath)
    const trimmedName = rawName.trim()
    if (
        trimmedName === '' ||
        trimmedName.length > 128 ||
        isForbiddenProjectKey(trimmedName) ||
        PROJECT_KEY_CONTROL_CHAR_RE.test(rawName)
    ) {
        throw new ValidationError(`Invalid project registration name '${rawName}'.`)
    }
    if (
        params.projectNumber !== undefined &&
        (!Number.isSafeInteger(params.projectNumber) || params.projectNumber <= 0)
    ) {
        throw new ValidationError('project_number must be a positive safe integer.')
    }
    return { resolvedPath, trimmedName }
}

/**
 * [INTENT] Pre-validate `init --register-project` without calling `process.exit()` or writing to `stdout`
 * so `init` preserves validate-before-open, `--dry-run`, idempotency, and single-JSON stdout purity.
 */
export function planProjectRegistration(params: {
    projectName?: string | undefined
    projectPath?: string | undefined
    projectNumber?: number | undefined
    configOption?: string | undefined
    homeDir?: string | undefined
    env?: NodeJS.ProcessEnv | undefined
}): PlannedProjectRegistration {
    const { resolvedPath, trimmedName } = validateRegistrationInputs(params)
    const configPath = resolveProjectConfigPath(
        params.configOption !== undefined ? { config: params.configOption } : undefined,
        params.env ?? process.env,
        resolvedPath,
        params.homeDir
    )
    const { config } = readProjectRegistryFile(configPath)
    const validatedExisting =
        config['projectRegistry'] !== undefined
            ? validateProjectRegistryObject(config['projectRegistry'])
            : undefined
    const registry = extractStoredProjectRegistry(validatedExisting)

    const existingKey = findSlugEquivalentKeyConflict(registry, trimmedName)
    if (existingKey !== undefined) {
        const isCaseInsensitiveSameKey =
            existingKey.trim().toLowerCase() === trimmedName.toLowerCase()
        const existingEntry = registry[existingKey]
        const samePath =
            existingEntry !== undefined &&
            pathsMatchForPlatform(existingEntry.path, resolvedPath)
        const sameProj =
            params.projectNumber === undefined ||
            existingEntry?.project_number === params.projectNumber
        if (isCaseInsensitiveSameKey && existingEntry !== undefined && samePath && sameProj) {
            return {
                status: 'already_registered',
                name: existingKey,
                path: existingEntry.path,
                projectNumber: existingEntry.project_number,
                configPath,
            }
        }
        throw new ConfigurationError(
            isCaseInsensitiveSameKey
                ? `Project '${existingKey}' is already registered in ${configPath} with conflicting path or project_number.`
                : `Project '${existingKey}' conflicts with '${trimmedName}' in ${configPath}.`
        )
    }

    if (params.projectNumber !== undefined) {
        const conflictingProjKey = findProjectNumberConflict(registry, params.projectNumber)
        if (conflictingProjKey !== undefined) {
            throw new ConfigurationError(
                `Project number ${String(params.projectNumber)} is already assigned to '${conflictingProjKey}' in ${configPath}.`
            )
        }
    }

    const nextEntry: StoredProjectEntry = {
        path: resolvedPath,
        ...(params.projectNumber !== undefined ? { project_number: params.projectNumber } : {}),
    }
    const nextRegistry: Record<string, StoredProjectEntry> = { ...registry, [trimmedName]: nextEntry }
    const validatedNextRegistry = validateProjectRegistryObject(nextRegistry)
    const nextConfig: Record<string, unknown> = { ...config, projectRegistry: nextRegistry }
    assertValidCliProjectedFileScope(nextConfig, validatedNextRegistry)

    return {
        status: 'registered',
        name: trimmedName,
        path: resolvedPath,
        projectNumber: params.projectNumber,
        configPath,
        nextConfig,
    }
}

export function applyProjectRegistration(plan: PlannedProjectRegistration): void {
    if (plan.status === 'registered' && plan.nextConfig !== undefined) {
        writeProjectRegistryFile(plan.configPath, plan.nextConfig)
    }
}
