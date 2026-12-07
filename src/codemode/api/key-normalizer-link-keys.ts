/**
 * Link and unlink parameter alias resolution for Code Mode key normalization.
 */

export const LINK_ALIAS_KEYS = new Set([
    'source',
    'source_id',
    'from_id',
    'target',
    'target_id',
    'to_id',
    'dest',
    'type',
    'rel',
    'notes',
    'message',
    'text',
])

export const UNLINK_ALIAS_KEYS = new Set([
    'source',
    'source_id',
    'from_id',
    'target',
    'target_id',
    'to_id',
    'dest',
    'type',
    'rel',
])

function hasDefinedKey(record: Record<string, unknown>, key: string): boolean {
    return Object.hasOwn(record, key) && record[key] !== undefined
}

export function resolveLinkOrUnlinkKey(
    snakeKey: string,
    obj: Record<string, unknown>,
    result: Record<string, unknown>,
    isLinkMethod: boolean
): string {
    if (
        (snakeKey === 'source' || snakeKey === 'source_id' || snakeKey === 'from_id') &&
        !hasDefinedKey(obj, 'from_entry_id') &&
        !hasDefinedKey(result, 'from_entry_id')
    ) {
        return 'from_entry_id'
    }
    if (
        (snakeKey === 'target' || snakeKey === 'target_id' || snakeKey === 'to_id' || snakeKey === 'dest') &&
        !hasDefinedKey(obj, 'to_entry_id') &&
        !hasDefinedKey(result, 'to_entry_id')
    ) {
        return 'to_entry_id'
    }
    if (
        (snakeKey === 'type' || snakeKey === 'rel') &&
        !hasDefinedKey(obj, 'relationship_type') &&
        !hasDefinedKey(result, 'relationship_type')
    ) {
        return 'relationship_type'
    }
    if (
        isLinkMethod &&
        (snakeKey === 'notes' || snakeKey === 'message' || snakeKey === 'text') &&
        !hasDefinedKey(obj, 'description') &&
        !hasDefinedKey(result, 'description')
    ) {
        return 'description'
    }
    return snakeKey
}
