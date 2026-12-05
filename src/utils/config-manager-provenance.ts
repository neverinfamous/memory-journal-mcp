/**
 * [INTENT] Extracted from `config-manager.ts` (file-size headroom): pure snapshot/restore
 * and mutation-provenance helpers for `ConfigManager` transactional file persistence.
 */

import type {
    BriefingConfigurableKey,
    DynamicConfig,
    UpdateConfigOptions,
} from './config-manager-helpers.js'
import { applyMutatedProvenance, type ConfigProvenanceState } from './config-manager-reload.js'

export interface ProvenanceSnapshot {
    toolFilterFromFile: boolean
    codemodeFromFile: boolean
    defaultWorkspaceIdFromFile: boolean
    defaultProjectNumberFromFile: boolean
    briefingKeysFromFile: Set<BriefingConfigurableKey>
}

/** Capture a defensive snapshot of file-origin provenance flags before persisting updates. */
export function snapshotProvenance(state: ConfigProvenanceState): ProvenanceSnapshot {
    return {
        toolFilterFromFile: state.toolFilterFromFile,
        codemodeFromFile: state.codemodeFromFile,
        defaultWorkspaceIdFromFile: state.defaultWorkspaceIdFromFile,
        defaultProjectNumberFromFile: state.defaultProjectNumberFromFile,
        briefingKeysFromFile: new Set(state.briefingKeysFromFile),
    }
}

/** Restore file-origin provenance flags when a disk persist fails after in-memory update. */
export function restoreProvenance(
    target: ConfigProvenanceState,
    snapshot: ProvenanceSnapshot
): void {
    target.toolFilterFromFile = snapshot.toolFilterFromFile
    target.codemodeFromFile = snapshot.codemodeFromFile
    target.defaultWorkspaceIdFromFile = snapshot.defaultWorkspaceIdFromFile
    target.defaultProjectNumberFromFile = snapshot.defaultProjectNumberFromFile
    target.briefingKeysFromFile.clear()
    for (const key of snapshot.briefingKeysFromFile) {
        target.briefingKeysFromFile.add(key)
    }
}

/** Record mutated fields as file-persisted provenance on a live state object. */
export function recordPersistableMutations(
    state: ConfigProvenanceState,
    prevConfig: DynamicConfig,
    newConfig: Partial<DynamicConfig>,
    nextConfig: DynamicConfig,
    options?: UpdateConfigOptions
): void {
    applyMutatedProvenance(state, prevConfig, newConfig, nextConfig, options)
}
