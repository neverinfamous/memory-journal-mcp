/**
 * [INTENT] Extracted from `config-manager-reload.ts` (file-size headroom): provenance-aware
 * hot-reload resolution for `codemodeInternalFullAccess`.
 */

export interface ReloadedCodemodeResult {
    nextCodemodeFromFile: boolean
    nextLastFileCodemode?: boolean | undefined
    nextCodemode?: boolean | undefined
    hasUpdate: boolean
}

export function resolveReloadedCodemode(
    parsed: Record<string, unknown>,
    currentCodemode: boolean | undefined,
    initialCodemodeFullAccess: boolean,
    codemodeBaseline: boolean | undefined,
    codemodeFromFile = true,
    lastFileCodemode?: boolean
): ReloadedCodemodeResult {
    const rawVal = parsed['codemodeInternalFullAccess']
    if ('codemodeInternalFullAccess' in parsed && rawVal !== null && rawVal !== undefined) {
        const requested = typeof rawVal === 'boolean' ? rawVal : undefined
        if (requested === undefined) {
            return {
                nextCodemodeFromFile: codemodeFromFile,
                nextLastFileCodemode: lastFileCodemode,
                hasUpdate: false,
            }
        }
        // [INVARIANT] Ignore unchanged file entries so unrelated config edits never overwrite in-memory updates.
        if (lastFileCodemode !== undefined && requested === lastFileCodemode) {
            return {
                nextCodemodeFromFile: codemodeFromFile,
                nextLastFileCodemode: requested,
                hasUpdate: false,
            }
        }
        // [INVARIANT] Hot-reload may downgrade `codemodeInternalFullAccess` to false (or restore
        // startup `true`), never escalate runtime access from false -> true.
        const allowed =
            (!requested || (requested && initialCodemodeFullAccess)) &&
            requested !== currentCodemode
        return {
            nextCodemodeFromFile: true,
            nextLastFileCodemode: requested,
            hasUpdate: allowed,
            ...(allowed ? { nextCodemode: requested } : {}),
        }
    }
    const revert = codemodeFromFile && currentCodemode !== codemodeBaseline
    return {
        nextCodemodeFromFile: false,
        nextLastFileCodemode: undefined,
        hasUpdate: revert,
        ...(revert ? { nextCodemode: codemodeBaseline } : {}),
    }
}
