import * as fs from 'node:fs'
import * as path from 'node:path'
import { randomBytes } from 'node:crypto'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import {
    assertSafeConfigAncestorDirsSync,
    assertSafeConfigWriteTargetSync,
    readSafeRegularConfigTextSync,
} from './config-file-safety.js'
import { invalidateRegistryFileCache, RegistryConfigError } from './registry-config-file.js'
import {
    mergeNetworkAwareCliAndDiskRegistry,
    parseStructuralDiskRegistry,
} from './config-manager-layers.js'
import { isRecord } from './type-guards.js'
import {
    filterRegistryForNetworkTransport,
    stripRemovedNetworkDefaultScope,
} from './project-registry-guards.js'
import type { ProjectRegistryEntry } from '../types/index.js'
import {
    BRIEFING_CONFIG_KEY_MAP,
    parseFileDefaultProjectNumber,
    readFileDefaultProjectEntry,
    readFileDefaultWorkspaceEntry,
    sanitizeValidWorkspaceString,
    type DynamicConfig,
} from './config-manager-types.js'
import type {
    PersistProvenanceFlags,
    ProtectedNetworkDiskScopeInfo,
} from './config-manager-update-reducer.js'

export type { PersistProvenanceFlags, ProtectedNetworkDiskScopeInfo }

/**
 * Inspect whether an on-disk config object currently holds an out-of-sandbox host default scope
 * that would be stripped under `registryAllowedRoots` on HTTP/stateless network transport.
 */
export function inspectProtectedNetworkDiskScope(
    parsed: Record<string, unknown>,
    registryAllowedRoots: readonly string[] | undefined,
    cliProjectRegistry?: Record<string, ProjectRegistryEntry>
): ProtectedNetworkDiskScopeInfo {
    const wsEntry = readFileDefaultWorkspaceEntry(parsed)
    const diskWs = sanitizeValidWorkspaceString(wsEntry.value)
    const diskProj = parseFileDefaultProjectNumber(readFileDefaultProjectEntry(parsed).value)
    if (registryAllowedRoots === undefined) {
        return { protected: false, diskWs, diskProj }
    }
    const rawDiskReg = parseStructuralDiskRegistry(parsed['projectRegistry'])
    const combinedUnfilteredReg = mergeNetworkAwareCliAndDiskRegistry(
        cliProjectRegistry,
        rawDiskReg,
        true,
        registryAllowedRoots
    )
    const visibleDiskReg = filterRegistryForNetworkTransport(
        combinedUnfilteredReg,
        true,
        registryAllowedRoots
    )
    const stripped = stripRemovedNetworkDefaultScope(
        combinedUnfilteredReg,
        visibleDiskReg,
        diskWs,
        diskProj
    )
    const isProtected =
        stripped.defaultWorkspaceId !== diskWs || stripped.defaultProjectNumber !== diskProj
    return { protected: isProtected, diskWs, diskProj }
}

// [INVARIANT] Briefing aliases are preserved in-place when canonical keys are absent,
// scope aliases (`workspace`/`defaultProject`) are always canonicalized, and `skipScopeWrite` leaves
// protected host scopes untouched on network transport.
export function applyPersistableConfigKeys(
    parsed: Record<string, unknown>,
    config: DynamicConfig,
    provenance: PersistProvenanceFlags,
    skipScopeWrite = false
): void {
    if (provenance.toolFilter) {
        if (config.rawToolFilter !== undefined && config.rawToolFilter.trim() !== '') {
            parsed['toolFilter'] = config.rawToolFilter
        } else {
            Reflect.deleteProperty(parsed, 'toolFilter')
        }
    }
    if (provenance.codemode && config.codemodeInternalFullAccess !== undefined) {
        parsed['codemodeInternalFullAccess'] = config.codemodeInternalFullAccess
    }
    for (const [fileKey, mapping] of Object.entries(BRIEFING_CONFIG_KEY_MAP)) {
        if (!provenance.briefingKeys.has(mapping.target)) continue
        const val = config.briefingConfig[mapping.target]
        if (val === undefined) continue
        const existingAlias = mapping.aliases?.find((alias) => Object.hasOwn(parsed, alias))
        if (existingAlias !== undefined && !Object.hasOwn(parsed, fileKey)) {
            parsed[existingAlias] = val
        } else {
            parsed[fileKey] = val
            for (const alias of mapping.aliases ?? []) {
                if (alias !== fileKey) Reflect.deleteProperty(parsed, alias)
            }
        }
    }
    if (skipScopeWrite) return
    if (provenance.defaultWorkspaceId) {
        if (config.briefingConfig.defaultWorkspaceId !== undefined) {
            parsed['defaultWorkspaceId'] = config.briefingConfig.defaultWorkspaceId
        } else {
            Reflect.deleteProperty(parsed, 'defaultWorkspaceId')
        }
        Reflect.deleteProperty(parsed, 'workspace')
    }
    if (provenance.defaultProjectNumber) {
        if (config.briefingConfig.defaultProjectNumber !== undefined) {
            parsed['defaultProjectNumber'] = config.briefingConfig.defaultProjectNumber
        } else {
            Reflect.deleteProperty(parsed, 'defaultProjectNumber')
        }
        Reflect.deleteProperty(parsed, 'defaultProject')
    }
}

export function serializeConfigObject(
    parsed: Record<string, unknown>,
    isYaml: boolean
): string {
    if (!isYaml) return `${JSON.stringify(parsed, null, 2)}\n`
    return stringifyYaml(parsed)
}

export interface RawConfigFileReadResult {
    parsed: Record<string, unknown> | null
    rawContent: string | undefined
    missing: boolean
}

export function parseRawConfigFileWithContent(
    configPath: string,
    isYaml: boolean
): RawConfigFileReadResult {
    try {
        assertSafeConfigAncestorDirsSync(path.resolve(configPath))
        const loaded = readSafeRegularConfigTextSync(configPath)
        if (loaded === undefined) {
            return { parsed: null, rawContent: undefined, missing: true }
        }
        const content = loaded.content
        const raw: unknown = isYaml
            ? parseYaml(content, {
                  maxAliasCount: 0,
                  uniqueKeys: true,
                  schema: 'core',
                  prettyErrors: false,
              })
            : JSON.parse(content)
        if (!isRecord(raw)) {
            return { parsed: null, rawContent: content, missing: false }
        }
        return { parsed: raw, rawContent: content, missing: false }
    } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err)
        throw new RegistryConfigError(`Configuration file could not be parsed: ${message}`)
    }
}

export function parseRawConfigObjectFromFile(
    configPath: string,
    isYaml: boolean
): Record<string, unknown> | null {
    return parseRawConfigFileWithContent(configPath, isYaml).parsed
}

/**
 * [INVARIANT] Re-runs ancestor/target safety checks immediately before `fs.renameSync` to guard against TOCTOU symlink swaps;
 * invalidates registry cache prior to rename.
 * [SIDE-EFFECT] Creates `0o600` temp file with `O_EXCL | O_NOFOLLOW`, fsyncs, renames atomically, and best-effort unlinks on failure.
 */
export function writeTempAndRenameConfig(
    targetPath: string,
    serialized: string
): void {
    const resolvedTarget = path.resolve(targetPath)
    assertSafeConfigAncestorDirsSync(resolvedTarget)
    assertSafeConfigWriteTargetSync(resolvedTarget)
    const tmpPath = `${resolvedTarget}.${String(process.pid)}.${randomBytes(8).toString('hex')}.tmp`
    let wroteTemp = false
    try {
        const fd = fs.openSync(
            tmpPath,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0),
            0o600
        )
        wroteTemp = true
        try {
            fs.writeFileSync(fd, serialized, 'utf-8')
            if (process.platform !== 'win32') {
                fs.fchmodSync(fd, 0o600)
            }
            fs.fsyncSync(fd)
        } finally {
            fs.closeSync(fd)
        }
        assertSafeConfigAncestorDirsSync(resolvedTarget)
        assertSafeConfigWriteTargetSync(resolvedTarget)
        invalidateRegistryFileCache(resolvedTarget)
        fs.renameSync(tmpPath, resolvedTarget)
    } catch (writeErr: unknown) {
        if (wroteTemp) {
            try {
                fs.rmSync(tmpPath, { force: true })
            } catch {
                // [SIDE-EFFECT] Best-effort temp cleanup; the original error is reported below.
            }
        }
        throw writeErr
    }
}

export function persistDynamicConfigToFile(
    configPath: string,
    isYaml: boolean,
    config: DynamicConfig,
    provenance: PersistProvenanceFlags,
    onYamlCommentWarning: () => void,
    registryAllowedRoots?: readonly string[],
    onProtectedNetworkScope?: (info: ProtectedNetworkDiskScopeInfo) => void,
    cliProjectRegistry?: Record<string, ProjectRegistryEntry>
): string {
    assertSafeConfigAncestorDirsSync(path.resolve(configPath))
    const loaded = readSafeRegularConfigTextSync(configPath)
    if (loaded === undefined) {
        throw new Error('Configuration file not found')
    }
    const rawParsed: unknown = isYaml
        ? parseYaml(loaded.content, {
              maxAliasCount: 0,
              uniqueKeys: true,
              schema: 'core',
              prettyErrors: false,
          })
        : JSON.parse(loaded.content)
    if (!isRecord(rawParsed)) {
        throw new Error('Configuration file root must be a JSON/YAML object')
    }
    const parsed = rawParsed
    const scopeCheck = inspectProtectedNetworkDiskScope(
        parsed,
        registryAllowedRoots,
        cliProjectRegistry
    )
    applyPersistableConfigKeys(parsed, config, provenance, scopeCheck.protected)
    if (isYaml) onYamlCommentWarning()
    const serialized = serializeConfigObject(parsed, isYaml)
    // [INVARIANT] Atomic temp+rename so a crash or concurrent reader never sees a truncated config.
    writeTempAndRenameConfig(configPath, serialized)
    if (scopeCheck.protected) {
        onProtectedNetworkScope?.(scopeCheck)
    }
    return serialized
}
