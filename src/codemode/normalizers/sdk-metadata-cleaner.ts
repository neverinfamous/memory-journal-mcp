/**
 * SDK Metadata Key Cleaner & Conflicting Control-Flag Alias Spill Helpers
 * [INTENT] Strips private SDK wrapper keys (`_meta`, `_server_name`, `_tool_name`, `_alias_derived_workspace`)
 * and normalizes leading-underscore aliases while preserving prototype-pollution and overpadded keys
 * so downstream strict validation rejects them explicitly.
 */

import { classifyControlFlagAlias } from '../../utils/use-test-db-key.js'

function isReadonlyAliasKey(key: string): boolean {
    return key.replace(/_/g, '').toLowerCase() === 'readonly'
}

function spillConflictingReadonlyAlias(
    obj: Record<string, unknown>,
    strippedKey: string,
    val: unknown
): void {
    if (!isReadonlyAliasKey(strippedKey) || val === undefined) {
        return
    }
    const slots = ['readonly', 'read_only', 'readOnly'] as const
    if (typeof val !== 'boolean') {
        for (const slot of slots) {
            if (obj[slot] === undefined) {
                obj[slot] = val
                return
            }
        }
        obj['readOnly'] = val
        return
    }
    if (slots.some((s) => obj[s] !== undefined && typeof obj[s] !== 'boolean')) return
    const existingBools = slots
        .map((s) => obj[s])
        .filter((x): x is boolean => typeof x === 'boolean')
    // [INVARIANT] Preserve an already-recorded conflict across the canonical slots untouched.
    if (existingBools.length > 1 && existingBools.some((x) => x !== existingBools[0])) {
        return
    }
    const hasConflict = existingBools.some((x) => x !== val)
    const canonicalVal = obj[strippedKey]
    if (!hasConflict && (typeof canonicalVal !== 'boolean' || canonicalVal === val)) {
        return
    }
    for (const slot of slots) {
        if (obj[slot] === undefined) {
            obj[slot] = val
            return
        }
    }
    // [INVARIANT] All 3 readonly slots hold `!val`; overwrite a non-canonical slot so
    // downstream `validateReadonlyAliasConflicts` still fails closed.
    obj['readOnly'] = val
}

function spillConflictingBooleanAlias(
    obj: Record<string, unknown>,
    primary: string,
    secondary: string,
    val: unknown
): void {
    const primaryVal = obj[primary]
    if (primaryVal === undefined) {
        obj[primary] = val
        return
    }
    if (typeof val !== 'boolean') {
        obj[secondary] = val
        return
    }
    const secondaryVal = obj[secondary]
    if (
        typeof primaryVal !== 'boolean' ||
        (secondaryVal !== undefined && typeof secondaryVal !== 'boolean')
    ) {
        return
    }
    if (typeof secondaryVal === 'boolean' && primaryVal !== secondaryVal) {
        return
    }
    if (primaryVal !== val) {
        obj[secondary] = val
    }
}

export function cleanSdkMetadataKeys(obj: Record<string, unknown>): void {
    let hasUnderscoreKey = false
    for (const k in obj) {
        if (Object.hasOwn(obj, k) && k.charCodeAt(0) === 95 && k !== '_journal') {
            hasUnderscoreKey = true
            break
        }
    }
    if (!hasUnderscoreKey) return
    for (const key of Object.keys(obj)) {
        if (key.charCodeAt(0) !== 95 || key === '_journal') continue
        if (
            key === '_server_name' ||
            key === '_tool_name' ||
            key === '_meta' ||
            key === '_alias_derived_workspace'
        ) {
            Reflect.deleteProperty(obj, key)
            continue
        }
        if (key === '_u_r_i' || key === '_uri') {
            if (obj['uri'] === undefined && obj['Uri'] === undefined) obj['uri'] = obj[key]
            Reflect.deleteProperty(obj, key)
            continue
        }
        if (key === '_url') {
            if (obj['url'] === undefined && obj['Url'] === undefined) obj['url'] = obj[key]
            Reflect.deleteProperty(obj, key)
            continue
        }
        // [INVARIANT] Preserve prototype-pollution keys and overpadded control-flag aliases / >64-char keys so strict validation rejects them.
        const strippedKey = key.replace(/^_+/, '')
        if (
            key === '__proto__' ||
            strippedKey === 'constructor' ||
            strippedKey === 'prototype' ||
            strippedKey === 'proto__' ||
            classifyControlFlagAlias(key) === 'overpadded' ||
            key.length > 64
        ) {
            continue
        }
        if (strippedKey.length > 0) {
            const norm = strippedKey.replace(/_/g, '').toLowerCase()
            const rawVal = obj[key]
            if (isReadonlyAliasKey(strippedKey) && rawVal !== undefined) {
                if (obj['readonly'] === undefined) obj['readonly'] = rawVal
                else spillConflictingReadonlyAlias(obj, strippedKey, rawVal)
            } else if (norm === 'dryrun' && rawVal !== undefined) {
                spillConflictingBooleanAlias(obj, 'dry_run', 'dryRun', rawVal)
            } else if (norm === 'usetestdb' && rawVal !== undefined) {
                spillConflictingBooleanAlias(obj, 'use_test_db', 'useTestDb', rawVal)
            } else if (
                strippedKey !== 'constructor' &&
                strippedKey !== 'prototype' &&
                obj[strippedKey] === undefined
            ) {
                obj[strippedKey] = rawVal
            }
        }
        Reflect.deleteProperty(obj, key)
    }
}
