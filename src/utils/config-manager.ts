import * as fs from 'node:fs'
import { EventEmitter } from 'node:events'
import { logger } from './logger.js'
import { validateProjectRegistryObject } from '../cli/server-options-parsers.js'
import { parseToolFilter } from '../filtering/tool-filter.js'
import { activeProjectRegistry, pairStoredScope } from './write-scope.js'
import { isForbiddenProjectKey } from './project-registry-guards.js'
import type { BriefingConfig } from '../handlers/resources/shared.js'
import {
    buildInitialBaselines,
    seedInitialBriefingScopeFromFile,
    type BriefingBaselineMap,
    type BriefingConfigurableKey,
    type ConfigCliEnvBaseline,
    type DynamicConfig,
    type LastFileScopeAndFilterValues,
    type MutatedConfigFields,
    type UpdateConfigOptions,
} from './config-manager-helpers.js'
import {
    applyMutatedProvenance,
    type ConfigProvenanceState,
    type ReloadedBriefingScopeResult,
} from './config-manager-reload.js'
import {
    commitReloadNonBriefingValues,
    computeReloadUpdates,
    restoreProvenance,
    snapshotProvenance,
    syncPersistedLastFileValues,
    type ProvenanceSnapshot,
} from './config-manager-provenance.js'
import {
    parseRawConfigFileWithContent,
    parseRawConfigObjectFromFile,
    persistDynamicConfigToFile,
    type RawConfigFileReadResult,
} from './config-manager-persist.js'

export type {
    BriefingConfigurableKey,
    ConfigCliEnvBaseline,
    DynamicConfig,
    MutatedConfigFields,
    UpdateConfigOptions,
}

/** Delay before a config-file change is reloaded, so bursts of writes collapse into one reload. */
const CONFIG_RELOAD_DEBOUNCE_MS = 500

export class ConfigManager extends EventEmitter {
    private config: DynamicConfig
    private readonly initialCodemodeFullAccess: boolean
    private readonly codemodeBaseline: boolean | undefined
    private readonly cliEnvBaseline: ConfigCliEnvBaseline
    private readonly initialBriefingBaseline: BriefingBaselineMap
    private configFilePath?: string | undefined
    private watcher: fs.FSWatcher | undefined
    private debounceTimer?: ReturnType<typeof setTimeout> | undefined
    private lastPersistedContent: string | undefined
    private closed = false
    /** True when the current rawToolFilter originated from the config file or was explicitly mutated. */
    private toolFilterFromFile = false
    private codemodeFromFile = false
    private defaultWorkspaceIdFromFile = false
    private defaultProjectNumberFromFile = false
    private readonly briefingKeysFromFile: Set<BriefingConfigurableKey>
    private readonly lastFileBriefingValues: Map<BriefingConfigurableKey, number | boolean>
    private readonly lastFileNonBriefing: LastFileScopeAndFilterValues

    constructor(
        initialConfig: DynamicConfig,
        configFilePath?: string,
        cliEnvBaseline?: ConfigCliEnvBaseline,
        explicitBriefingOverrides?: Partial<Record<BriefingConfigurableKey, number | boolean>>
    ) {
        super()
        this.initialCodemodeFullAccess = Boolean(initialConfig.codemodeInternalFullAccess)
        this.configFilePath = configFilePath

        const initialFile =
            configFilePath !== undefined ? this.readRawConfigObject() : null
        const effectiveInitial = seedInitialBriefingScopeFromFile(initialConfig, initialFile)
        this.config = { ...effectiveInitial }
        const baselines = buildInitialBaselines(
            effectiveInitial,
            initialFile,
            cliEnvBaseline,
            explicitBriefingOverrides
        )
        this.cliEnvBaseline = baselines.cliEnvBaseline
        this.toolFilterFromFile = baselines.toolFilterFromFile
        this.codemodeBaseline = baselines.codemodeBaseline
        this.initialBriefingBaseline = baselines.initialBriefingBaseline
        this.briefingKeysFromFile = new Set(baselines.briefingKeysFromFile)
        this.lastFileBriefingValues = new Map(baselines.lastFileBriefingValues)
        this.lastFileNonBriefing = { ...baselines.lastFileNonBriefing }
        this.codemodeFromFile = baselines.codemodeFromFile
        this.defaultWorkspaceIdFromFile = baselines.defaultWorkspaceIdFromFile
        this.defaultProjectNumberFromFile = baselines.defaultProjectNumberFromFile

        if (
            this.configFilePath &&
            (initialFile !== null ||
                fs.lstatSync(this.configFilePath, { throwIfNoEntry: false }) !== undefined)
        ) {
            this.watchFile()
        }
    }

    private isYamlConfigPath(): boolean {
        return this.configFilePath !== undefined && /\.ya?ml$/i.test(this.configFilePath)
    }

    private readRawConfigObject(): Record<string, unknown> | null {
        if (!this.configFilePath) return null
        try {
            return parseRawConfigObjectFromFile(this.configFilePath, this.isYamlConfigPath())
        } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err)
            logger.error('Configuration file could not be parsed', {
                module: 'ConfigManager',
                path: this.configFilePath,
                error: message,
            })
            throw err
        }
    }

    private readRawConfigWithContent(): RawConfigFileReadResult {
        if (!this.configFilePath) {
            return { parsed: null, rawContent: undefined, missing: true }
        }
        return parseRawConfigFileWithContent(this.configFilePath, this.isYamlConfigPath())
    }

    public getConfig(): DynamicConfig {
        return this.config
    }

    public getConfigFilePath(): string | undefined {
        return this.configFilePath
    }

    /**
     * Fill missing scope defaults from `ServerOptions` for in-memory `ConfigManager` instances
     * (when no config file is watched/reloaded, preserving file hot-reload clearing).
     */
    public seedMissingScopeDefaults(defaults: ConfigCliEnvBaseline): void {
        if (this.configFilePath !== undefined) return
        const currentBc = this.config.briefingConfig
        const rawWs = defaults.defaultWorkspaceId?.trim()
        const validWs =
            rawWs !== undefined && !isForbiddenProjectKey(rawWs) ? rawWs : undefined
        const setProject =
            currentBc.defaultProjectNumber === undefined && defaults.defaultProjectNumber !== undefined
        const setWorkspace =
            currentBc.defaultWorkspaceId === undefined && validWs !== undefined
        const setRegistry =
            currentBc.projectRegistry === undefined && defaults.projectRegistry !== undefined
        if (!setProject && !setWorkspace && !setRegistry) return

        const bc = { ...currentBc }
        if (setProject) {
            bc.defaultProjectNumber = defaults.defaultProjectNumber
            this.cliEnvBaseline.defaultProjectNumber ??= defaults.defaultProjectNumber
        }
        if (setWorkspace) {
            bc.defaultWorkspaceId = validWs
            this.cliEnvBaseline.defaultWorkspaceId ??= validWs
        }
        if (setRegistry) {
            bc.projectRegistry = defaults.projectRegistry
            this.cliEnvBaseline.projectRegistry ??= defaults.projectRegistry
        }
        this.config = { ...this.config, briefingConfig: bc }
    }

    /**
     * Apply a config update. When `persist` is set and a config file is in use, the change is
     * also written to disk; the returned string is the write error, or undefined on success.
     */
    public updateConfig(
        newConfig: Partial<DynamicConfig>,
        persist = false,
        options?: UpdateConfigOptions
    ): string | undefined {
        if (!persist) {
            this.lastPersistedContent = undefined
        }
        const prevConfig = this.config
        let nextConfig: DynamicConfig = { ...this.config, ...newConfig }
        if ('rawToolFilter' in newConfig) {
            const trimmedFilter = newConfig.rawToolFilter?.trim()
            nextConfig.toolFilterConfig =
                trimmedFilter !== undefined && trimmedFilter !== '' ? parseToolFilter(trimmedFilter) : null
        }
        if ('briefingConfig' in newConfig) {
            const registry = activeProjectRegistry(nextConfig.briefingConfig.projectRegistry)
            const paired = pairStoredScope(
                nextConfig.briefingConfig.defaultWorkspaceId,
                nextConfig.briefingConfig.defaultProjectNumber,
                registry
            )
            const nextBc: BriefingConfig = {
                ...nextConfig.briefingConfig,
                defaultWorkspaceId: paired.workspaceId,
                defaultProjectNumber:
                    typeof paired.projectNumber === 'number' ? paired.projectNumber : undefined,
            }
            nextConfig = { ...nextConfig, briefingConfig: nextBc }
        }
        const prevProvenance =
            persist && this.configFilePath ? snapshotProvenance(this.provenanceView()) : undefined
        if (persist) {
            const provenance = this.provenanceView()
            applyMutatedProvenance(provenance, prevConfig, newConfig, nextConfig, options)
            this.applyProvenanceFlags(provenance)
        }
        this.config = nextConfig

        const persistError = persist && this.configFilePath ? this.persistToFile() : undefined
        if (persistError !== undefined && prevProvenance !== undefined) {
            const provenance = this.provenanceView()
            restoreProvenance(provenance, prevProvenance)
            this.applyProvenanceFlags(provenance)
        } else if (persist && this.configFilePath && persistError === undefined) {
            syncPersistedLastFileValues(
                nextConfig,
                this.provenanceView(),
                this.lastFileBriefingValues,
                this.lastFileNonBriefing
            )
        } else if (!persist && options !== undefined && 'syncedDiskProjectRegistry' in options) {
            try {
                const validated =
                    options.syncedDiskProjectRegistry !== undefined &&
                    options.syncedDiskProjectRegistry !== null
                        ? validateProjectRegistryObject(options.syncedDiskProjectRegistry)
                        : undefined
                const nextJson = validated !== undefined ? JSON.stringify(validated) : undefined
                this.lastFileNonBriefing.projectRegistryJson = nextJson
                this.lastFileNonBriefing.projectRegistryFromFile =
                    nextJson !== undefined &&
                    this.cliEnvBaseline.projectRegistry === undefined &&
                    JSON.stringify(nextConfig.briefingConfig.projectRegistry) === nextJson
            } catch {
                // Keep previous lastFileNonBriefing snapshot if disk registry payload was invalid
            }
        }

        this.emit('changed', this.config)
        return persistError
    }

    private provenanceView(): ConfigProvenanceState {
        return {
            toolFilterFromFile: this.toolFilterFromFile,
            codemodeFromFile: this.codemodeFromFile,
            defaultWorkspaceIdFromFile: this.defaultWorkspaceIdFromFile,
            defaultProjectNumberFromFile: this.defaultProjectNumberFromFile,
            briefingKeysFromFile: this.briefingKeysFromFile,
        }
    }

    private applyProvenanceFlags(provenance: ProvenanceSnapshot | ConfigProvenanceState): void {
        this.toolFilterFromFile = provenance.toolFilterFromFile
        this.codemodeFromFile = provenance.codemodeFromFile
        this.defaultWorkspaceIdFromFile = provenance.defaultWorkspaceIdFromFile
        this.defaultProjectNumberFromFile = provenance.defaultProjectNumberFromFile
    }

    public close(): void {
        this.closed = true
        if (this.debounceTimer !== undefined) {
            clearTimeout(this.debounceTimer)
            this.debounceTimer = undefined
        }
        this.watcher?.close()
        this.watcher = undefined
    }

    private persistToFile(): string | undefined {
        if (!this.configFilePath) return undefined
        if (this.debounceTimer !== undefined) {
            clearTimeout(this.debounceTimer)
            this.debounceTimer = undefined
        }
        try {
            this.lastPersistedContent = persistDynamicConfigToFile(
                this.configFilePath,
                this.isYamlConfigPath(),
                this.config,
                {
                    toolFilter: this.toolFilterFromFile,
                    codemode: this.codemodeFromFile,
                    defaultWorkspaceId: this.defaultWorkspaceIdFromFile,
                    defaultProjectNumber: this.defaultProjectNumberFromFile,
                    briefingKeys: this.briefingKeysFromFile,
                },
                () => {
                    logger.warning('YAML file updates from update_configuration tool will drop comments.', {
                        module: 'ConfigManager',
                    })
                }
            )
            // [SIDE-EFFECT] rename replaces the inode, so re-arm the watcher on the new file.
            if (!this.closed && this.watcher !== undefined) {
                this.watcher.close()
                this.watcher = undefined
                this.watchFile()
            }
        } catch (e: unknown) {
            const message = e instanceof Error ? e.message : String(e)
            logger.error('Failed to persist configuration to file', { module: 'ConfigManager', error: message })
            return message
        }
        return undefined
    }

    private runDebouncedReload(state: { pendingRename: boolean }): void {
        if (this.closed) return
        const shouldRewatch = state.pendingRename
        state.pendingRename = false
        try {
            const status = this.reloadFromFile()
            if (
                shouldRewatch &&
                status === 'processed' &&
                this.watcher !== undefined &&
                this.configFilePath !== undefined &&
                fs.lstatSync(this.configFilePath, { throwIfNoEntry: false }) !== undefined
            ) {
                this.watcher.close()
                this.watcher = undefined
                this.watchFile()
            }
        } catch (err: unknown) {
            logger.error('Failed to reload config file', {
                module: 'ConfigManager',
                error: err instanceof Error ? err.message : String(err),
            })
        }
    }

    private watchFile(): void {
        if (this.closed || !this.configFilePath) return
        try {
            const state = { pendingRename: false }
            this.watcher = fs.watch(this.configFilePath, { persistent: false }, (eventType) => {
                if ((eventType !== 'change' && eventType !== 'rename') || this.closed) {
                    return
                }
                if (eventType === 'rename') state.pendingRename = true
                if (this.debounceTimer !== undefined) clearTimeout(this.debounceTimer)
                this.debounceTimer = setTimeout(() => {
                    this.runDebouncedReload(state)
                }, CONFIG_RELOAD_DEBOUNCE_MS)
                this.debounceTimer.unref()
            })
            this.watcher.on('error', (err: unknown) => {
                logger.warning('Config file watcher error', {
                    module: 'ConfigManager',
                    path: this.configFilePath,
                    error: err instanceof Error ? err.message : String(err),
                })
            })
            logger.info('Watching configuration file for changes', {
                module: 'ConfigManager',
                path: this.configFilePath,
            })
        } catch (error: unknown) {
            logger.warning('Failed to start configuration file watcher', {
                module: 'ConfigManager',
                error: error instanceof Error ? error.message : String(error),
            })
        }
    }

    private commitReloadProvenance(
        toolFilterFromFile: boolean,
        nextLastFileToolFilter: string | undefined,
        codemodeFromFile: boolean,
        nextLastFileCodemode: boolean | undefined,
        nextBriefingKeysFromFile: ReadonlySet<BriefingConfigurableKey>,
        nextLastFileBriefingValues: ReadonlyMap<BriefingConfigurableKey, number | boolean>,
        scopeOutcome: ReloadedBriefingScopeResult
    ): void {
        this.toolFilterFromFile = toolFilterFromFile
        this.codemodeFromFile = codemodeFromFile
        this.briefingKeysFromFile.clear()
        for (const key of nextBriefingKeysFromFile) this.briefingKeysFromFile.add(key)
        this.lastFileBriefingValues.clear()
        for (const [k, v] of nextLastFileBriefingValues) this.lastFileBriefingValues.set(k, v)
        commitReloadNonBriefingValues(
            this.lastFileNonBriefing,
            nextLastFileToolFilter,
            nextLastFileCodemode,
            scopeOutcome
        )
        if (scopeOutcome.scopeAccepted) {
            this.defaultWorkspaceIdFromFile = scopeOutcome.defaultWorkspaceIdFromFile
            this.defaultProjectNumberFromFile = scopeOutcome.defaultProjectNumberFromFile
        }
    }

    private reloadFromFile(): 'skipped' | 'processed' {
        try {
            const readResult = this.readRawConfigWithContent()
            if (readResult.missing) {
                return 'skipped'
            }
            // [INVARIANT] Deduplicate self-writes by exact serialized content instead of dropping
            // timed watch events so external edits arriving immediately after persistToFile still reload.
            if (
                this.lastPersistedContent !== undefined &&
                readResult.rawContent === this.lastPersistedContent
            ) {
                return 'skipped'
            }
            this.lastPersistedContent = undefined

            const parsed = readResult.parsed
            if (parsed === null) {
                throw new Error('Configuration file root must be a JSON/YAML object')
            }

            const computed = computeReloadUpdates({
                parsed,
                config: this.config,
                cliEnvBaseline: this.cliEnvBaseline,
                toolFilterFromFile: this.toolFilterFromFile,
                initialCodemodeFullAccess: this.initialCodemodeFullAccess,
                codemodeBaseline: this.codemodeBaseline,
                codemodeFromFile: this.codemodeFromFile,
                initialBriefingBaseline: this.initialBriefingBaseline,
                briefingKeysFromFile: this.briefingKeysFromFile,
                lastFileBriefingValues: this.lastFileBriefingValues,
                defaultWorkspaceIdFromFile: this.defaultWorkspaceIdFromFile,
                defaultProjectNumberFromFile: this.defaultProjectNumberFromFile,
                lastFileNonBriefing: this.lastFileNonBriefing,
            })

            if (Object.keys(computed.updates).length > 0) {
                this.updateConfig(computed.updates, false)
                logger.info('Hot-reloaded dynamic configuration from file', { module: 'ConfigManager' })
            }

            // [INVARIANT] Commit reload provenance only after updateConfig succeeds so
            // rejected reloads never wedge briefing keys or filter provenance.
            this.commitReloadProvenance(
                computed.nextToolFilterFromFile,
                computed.nextLastFileToolFilter,
                computed.nextCodemodeFromFile,
                computed.nextLastFileCodemode,
                computed.nextBriefingKeysFromFile,
                computed.nextLastFileBriefingValues,
                computed.scopeOutcome
            )
            return 'processed'
        } catch (e: unknown) {
            this.lastPersistedContent = undefined
            logger.error('Error hot-reloading config file', {
                module: 'ConfigManager',
                error: e instanceof Error ? e.message : String(e),
            })
            return 'processed'
        }
    }
}
