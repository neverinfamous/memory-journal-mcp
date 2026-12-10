/**
 * Shared entry flag and field-extraction helpers for Code Mode payload synthesizers.
 * Extracted from `natural-language-synthesizer.ts` to keep module size well below 450 lines.
 */

import { hasUseTestDbFlag } from './json-entry-scope.js'
import { parseCanonicalPositiveInt } from '../../../utils/safe-positive-int.js'

export function getNonEmptyString(
    primary: Record<string, unknown>,
    secondary: Record<string, unknown>,
    keys: string[]
): string | undefined {
    for (const k of keys) {
        const pv = primary[k]
        if (typeof pv === 'string' && pv.trim().length > 0) return pv
        const sv = secondary[k]
        if (typeof sv === 'string' && sv.trim().length > 0) return sv
    }
    return undefined
}

export function firstDefined(
    entryObj: Record<string, unknown>,
    secondaryObj: Record<string, unknown>,
    snake: string,
    camel: string
): unknown {
    if (entryObj[snake] !== undefined) return entryObj[snake]
    if (entryObj[camel] !== undefined) return entryObj[camel]
    if (secondaryObj[snake] !== undefined) return secondaryObj[snake]
    return secondaryObj[camel]
}

/** Forward optional entry classification, scope flags, relationships, and anchors uniformly. */
export function appendSharedEntryFlags(
    payload: Record<string, unknown>,
    entryObj: Record<string, unknown>,
    secondaryObj: Record<string, unknown>
): void {
    const rawSig = firstDefined(entryObj, secondaryObj, 'significance_type', 'significanceType')
    if (rawSig === null && payload['entry_id'] !== undefined) payload['significance_type'] = null
    else if (typeof rawSig === 'string' && rawSig.trim().length > 0) payload['significance_type'] = rawSig
    const targetWs = getNonEmptyString(entryObj, secondaryObj, ['target_workspace_id', 'targetWorkspaceId'])
    if (targetWs !== undefined) payload['target_workspace_id'] = targetWs
    const isPersonal = firstDefined(entryObj, secondaryObj, 'is_personal', 'isPersonal')
    if (typeof isPersonal === 'boolean') payload['is_personal'] = isPersonal
    const shareTeam = firstDefined(entryObj, secondaryObj, 'share_with_team', 'shareWithTeam')
    if (typeof shareTeam === 'boolean') payload['share_with_team'] = shareTeam
    if (hasUseTestDbFlag(entryObj, secondaryObj)) payload['use_test_db'] = true
    const rels = Array.isArray(entryObj['relationships'])
        ? entryObj['relationships']
        : Array.isArray(secondaryObj['relationships'])
          ? secondaryObj['relationships']
          : undefined
    if (rels !== undefined) payload['relationships'] = rels
    const anchors = Array.isArray(entryObj['anchors'])
        ? entryObj['anchors']
        : Array.isArray(secondaryObj['anchors'])
          ? secondaryObj['anchors']
          : undefined
    if (anchors !== undefined) payload['anchors'] = anchors
    const rawExpectedVer = firstDefined(entryObj, secondaryObj, 'expected_version', 'expectedVersion')
    if (rawExpectedVer !== undefined) {
        payload['expected_version'] =
            typeof rawExpectedVer === 'string'
                ? (parseCanonicalPositiveInt(rawExpectedVer.trim()) ?? rawExpectedVer)
                : rawExpectedVer
    }
    const isArchived = firstDefined(entryObj, secondaryObj, 'is_archived', 'isArchived')
    if (typeof isArchived === 'boolean') payload['is_archived'] = isArchived
    const autoLink = firstDefined(entryObj, secondaryObj, 'auto_link', 'autoLink')
    if (typeof autoLink === 'boolean') payload['auto_link'] = autoLink
    const autoIndex = firstDefined(entryObj, secondaryObj, 'auto_index', 'autoIndex')
    if (typeof autoIndex === 'boolean') payload['auto_index'] = autoIndex
}
