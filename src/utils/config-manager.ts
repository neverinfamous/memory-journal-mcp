/**
 * [INTENT] Thin I/O, file-watcher, and narrow capability-query shell around the
 * pure 3-layer `ConfigState` reducer/deriver.
 */

import * as fs from 'node:fs'
import { EventEmitter } from 'node:events'
import type { ProjectRegistryEntry } from '../types/index.js'
import { logger } from './logger.js'
import {
    filterRegistryForNetworkTransport,
    mergeLiveAndDiskRegistry,
    stripRemovedNetworkDefaultScope,
} from './project-registry-guards.js'
import { activeProjectRegistry, pairStoredScope } from './write-scope.js'
import {
    createInitialConfigState,
    type BriefingConfigurableKey,
    type ConfigCliEnvBaseline,
    type ConfigState,
    type DynamicConfig,
    type MutatedConfigFields,
    type UpdateConfigOptions,
} from './config-manager-layers.js'
import {
    deriveEffectiveConfig,
    findHiddenNetworkScopeConflict as queryHiddenScopeConflict,
    hasRestrictedNetworkProjectKey as queryRestrictedProjectKey,
    type DerivedConfigSnapshot,
    type HiddenNetworkScopeConflict,
} from './config-manager-deriver.js'
import { reduceFileReload } from './config-manager-reducer.js'
import {
    planRuntimeUpdate,
    reduceExternalDiskWrite,
    reduceSeedMissingScopeDefaults,
    type ExternalDiskWriteParams,
    type ExternalRegistryKeyChange,
    type PersistProvenanceFlags,
    type ProtectedNetworkDiskScopeInfo,
} from './config-manager-update-reducer.js'
import {
    inspectProtectedNetworkDiskScope,
    parseRawConfigFileWithContent,
    parseRawConfigObjectFromFile,
    persistDynamicConfigToFile,
    type RawConfigFileReadResult,
} from './config-manager-persist.js'

export type {
    BriefingConfigurableKey,
    ConfigCliEnvBaseline,
    DynamicConfig,
    ExternalDiskWriteParams,
    ExternalRegistryKeyChange,
    HiddenNetworkScopeConflict,
    MutatedConfigFields,
    UpdateConfigOptions,
}

/** Delay before a config-file change is reloaded, so bursts of writes collapse into one reload. */
const CONFIG_RELOAD_DEBOUNCE_MS = 500

export class ConfigManager extends EventEmitter {
    private state: ConfigState
    private currentSnapshot: DerivedConfigSnapshot
    private configFilePath?: string | undefined
    private watcher: fs.FSWatcher | undefined
    private debounceTimer?: ReturnType<typeof setTimeout> | undefined
    private pendingRename = false
    private lastPersistedContent: string | undefined
    private closed = false

    constructor(
        initialConfig: DynamicConfig,
        configFilePath?: string,
        cliEnvBaseline?: ConfigCliEnvBaseline,
        explicitBriefingOverrides?: Partial<Record<BriefingConfigurableKey, number | boolean>>
    ) {
        super()
        this.configFilePath = configFilePath
        const initialFile = configFilePath !== undefined ? this.readRawConfigObject() : null
        this.state = createInitialConfigState(
            initialConfig,
            initialFile,
            cliEnvBaseline,
            explicitBriefingOverrides
        )
        this.currentSnapshot = deriveEffectiveConfig(this.state)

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
            logger.error('Configuration file could not be parsed', {
                module: 'ConfigManager',
                path: this.configFilePath,
                error: err instanceof Error ? err.message : String(err),
            })
            throw err
        }
    }

    private readRawConfigWithContent(): RawConfigFileReadResult {
        if (!this.configFilePath) return { parsed: null, rawContent: undefined, missing: true }
        return parseRawConfigFileWithContent(this.configFilePath, this.isYamlConfigPath())
    }

    public getConfig(): DynamicConfig {
        return this.currentSnapshot.dynamicConfig
    }

    public getConfigFilePath(): string | undefined {
        return this.configFilePath
    }

    /** Zero-egress capability query: true when `slug` matches a hidden out-of-sandbox host project. */
    public hasRestrictedNetworkProjectKey(slug: string): boolean {
        return queryRestrictedProjectKey(this.currentSnapshot, slug)
    }

    /** Zero-egress capability query: checks hidden out-of-sandbox host project name/number collisions. */
    public findHiddenNetworkScopeConflict(
        workspaceId?: string,
        projectNumber?: number | null
    ): HiddenNetworkScopeConflict | undefined {
        return queryHiddenScopeConflict(this.currentSnapshot, workspaceId, projectNumber)
    }

    /** Fill missing scope defaults from `ServerOptions` for in-memory `ConfigManager` instances. */
    public seedMissingScopeDefaults(defaults: ConfigCliEnvBaseline): void {
        const res = reduceSeedMissingScopeDefaults(this.state, defaults, this.configFilePath !== undefined)
        if (!res.changed) return
        this.state = res.nextState
        this.currentSnapshot = deriveEffectiveConfig(this.state)
    }

    /**
     * Coordinate an external `config.json` project-registry write (`project-tools` / Code Mode)
     * without swallowing concurrent unreloaded external edits.
     */
    public recordExternalDiskWrite(params: {
        diskConfig?: Record<string, unknown> | undefined
        visibleRegistry: Record<string, ProjectRegistryEntry>
        change?: ExternalRegistryKeyChange | undefined
        diskDefaultsChanged?: boolean | undefined
    }): void {
        this.lastPersistedContent = undefined
        const protectedDiskScope =
            params.diskConfig !== undefined
                ? inspectProtectedNetworkDiskScope(
                      params.diskConfig,
                      this.state.cliEnv.registryAllowedRoots,
                      this.state.cliEnv.unfilteredProjectRegistry
                  )
                : undefined
        this.state = reduceExternalDiskWrite(this.state, {
            ...params,
            ...(protectedDiskScope !== undefined ? { protectedDiskScope } : {}),
        })
        this.currentSnapshot = deriveEffectiveConfig(this.state)
        this.rewatchAfterRename()
        this.emit('changed', this.currentSnapshot.dynamicConfig)
    }

    /** Apply a config update, optionally writing to disk; returns the write error or undefined. */
    public updateConfig(
        newConfig: Partial<DynamicConfig>,
        persist = false,
        options?: UpdateConfigOptions
    ): string | undefined {
        // [INVARIANT] Run pre-mutation pairStoredScope validation before planRuntimeUpdate/persistToFile so conflicts fail closed.
        if ('briefingConfig' in newConfig && newConfig.briefingConfig !== undefined) {
            const roots = this.state.cliEnv.registryAllowedRoots
            const isNetwork = roots !== undefined
            const bc = newConfig.briefingConfig
            const explicitRegistry = 'projectRegistry' in bc ? bc.projectRegistry : undefined
            const candidateReg =
                explicitRegistry !== undefined
                    ? this.currentSnapshot.visibleProjectRegistry !== undefined
                        ? mergeLiveAndDiskRegistry(
                              explicitRegistry,
                              this.currentSnapshot.visibleProjectRegistry
                          )
                        : explicitRegistry
                    : this.currentSnapshot.visibleProjectRegistry
            const filteredReg = isNetwork
                ? filterRegistryForNetworkTransport(candidateReg, true, roots)
                : candidateReg
            const stripped = isNetwork
                ? stripRemovedNetworkDefaultScope(
                      candidateReg,
                      filteredReg,
                      bc.defaultWorkspaceId,
                      bc.defaultProjectNumber
                  )
                : {
                      defaultWorkspaceId: bc.defaultWorkspaceId,
                      defaultProjectNumber: bc.defaultProjectNumber,
                  }
            pairStoredScope(
                stripped.defaultWorkspaceId,
                stripped.defaultProjectNumber,
                activeProjectRegistry(filteredReg, isNetwork)
            )
        }
        if (!persist) this.lastPersistedContent = undefined
        const plan = planRuntimeUpdate(this.state, newConfig, persist, options)

        if (persist && this.configFilePath) {
            const optimisticDerived = deriveEffectiveConfig(plan.optimisticPersistedState)
            let protectedDiskScope: ProtectedNetworkDiskScopeInfo | undefined
            const persistError = this.persistToFile(
                optimisticDerived.dynamicConfig,
                plan.persistProvenance,
                (info) => {
                    protectedDiskScope = info
                }
            )
            if (persistError !== undefined) {
                const nextSnapshot = deriveEffectiveConfig(plan.fallbackInMemoryState)
                this.state = plan.fallbackInMemoryState
                this.currentSnapshot = nextSnapshot
                this.emit('changed', this.currentSnapshot.dynamicConfig)
                return persistError
            }
            const nextState =
                protectedDiskScope !== undefined
                    ? planRuntimeUpdate(this.state, newConfig, persist, options, protectedDiskScope)
                          .optimisticPersistedState
                    : plan.optimisticPersistedState
            const nextSnapshot = deriveEffectiveConfig(nextState)
            this.state = nextState
            this.currentSnapshot = nextSnapshot
            this.emit('changed', this.currentSnapshot.dynamicConfig)
            return undefined
        }

        const nextSnapshot = deriveEffectiveConfig(plan.fallbackInMemoryState)
        this.state = plan.fallbackInMemoryState
        this.currentSnapshot = nextSnapshot
        this.emit('changed', this.currentSnapshot.dynamicConfig)
        return undefined
    }

    public close(): void {
        this.closed = true
        this.pendingRename = false
        if (this.debounceTimer !== undefined) {
            clearTimeout(this.debounceTimer)
            this.debounceTimer = undefined
        }
        this.watcher?.close()
        this.watcher = undefined
        this.removeAllListeners()
    }

    /** Flush any pending debounced file-watcher reload immediately before reading or updating config. */
    public flushPendingReload(): void {
        if (this.closed || this.debounceTimer === undefined) return
        clearTimeout(this.debounceTimer)
        this.debounceTimer = undefined
        const shouldRewatch = this.pendingRename
        this.pendingRename = false
        this.reloadFromFile()
        if (shouldRewatch) this.rewatchAfterRename()
    }

    private rewatchAfterRename(): void {
        this.pendingRename = false
        if (!this.closed && this.configFilePath !== undefined) {
            const st = fs.lstatSync(this.configFilePath, { throwIfNoEntry: false })
            if (st !== undefined && !st.isSymbolicLink() && st.isFile()) {
                this.watcher?.close()
                this.watcher = undefined
                this.watchFile()
            }
        }
    }

    private persistToFile(
        configToPersist: DynamicConfig,
        provenance: PersistProvenanceFlags,
        onProtectedNetworkScope?: (info: ProtectedNetworkDiskScopeInfo) => void
    ): string | undefined {
        if (!this.configFilePath) return undefined
        if (this.debounceTimer !== undefined) {
            clearTimeout(this.debounceTimer)
            this.debounceTimer = undefined
        }
        try {
            this.lastPersistedContent = persistDynamicConfigToFile(
                this.configFilePath,
                this.isYamlConfigPath(),
                configToPersist,
                provenance,
                () => {
                    logger.warning('YAML file updates from update_configuration tool will drop comments.', {
                        module: 'ConfigManager',
                    })
                },
                this.state.cliEnv.registryAllowedRoots,
                onProtectedNetworkScope,
                this.state.cliEnv.unfilteredProjectRegistry
            )
            // [SIDE-EFFECT] rename replaces the inode, so re-arm the watcher on the new file.
            this.rewatchAfterRename()
        } catch (e: unknown) {
            const message = e instanceof Error ? e.message : String(e)
            logger.error('Failed to persist configuration to file', { module: 'ConfigManager', error: message })
            if (this.pendingRename) this.rewatchAfterRename()
            return message
        }
        return undefined
    }

    private runDebouncedReload(): void {
        this.debounceTimer = undefined
        if (this.closed) return
        const shouldRewatch = this.pendingRename
        this.pendingRename = false
        try {
            this.reloadFromFile()
            if (shouldRewatch) this.rewatchAfterRename()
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
            this.watcher = fs.watch(this.configFilePath, { persistent: false }, (eventType) => {
                if ((eventType !== 'change' && eventType !== 'rename') || this.closed) return
                if (eventType === 'rename') this.pendingRename = true
                if (this.debounceTimer !== undefined) clearTimeout(this.debounceTimer)
                this.debounceTimer = setTimeout(() => {
                    this.runDebouncedReload()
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

    /** Reload configuration from `configFilePath`; preserved as public contract for watcher & test hooks. */
    public reloadFromFile(): 'skipped' | 'processed' {
        try {
            const readResult = this.readRawConfigWithContent()
            if (readResult.missing) return 'skipped'
            if (this.lastPersistedContent !== undefined && readResult.rawContent === this.lastPersistedContent) {
                this.lastPersistedContent = undefined
                return 'skipped'
            }
            this.lastPersistedContent = undefined
            if (readResult.parsed === null) {
                throw new Error('Configuration file root must be a JSON/YAML object')
            }

            const result = reduceFileReload(this.state, readResult.parsed)
            // [INVARIANT] Derive and validate next snapshot BEFORE committing `this.state` so
            // parseToolFilter / scope errors roll back all disk-layer updates atomically.
            const nextSnapshot = result.changed ? deriveEffectiveConfig(result.nextState) : undefined
            for (const warn of result.warnings) {
                logger.warning(warn.message, { module: 'ConfigManager', ...(warn.meta ?? {}) })
            }
            this.state = result.nextState
            if (nextSnapshot !== undefined) {
                this.currentSnapshot = nextSnapshot
                this.emit('changed', this.currentSnapshot.dynamicConfig)
                logger.info('Hot-reloaded dynamic configuration from file', { module: 'ConfigManager' })
            }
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
