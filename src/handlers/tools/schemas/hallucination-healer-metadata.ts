import { isUpdatePayload } from './hallucination-healer-fields.js'
import { isRecord } from '../../../utils/type-guards.js'

export function aliasValuesEquivalent(a: unknown, b: unknown): boolean {
    if (Object.is(a, b)) return true
    if (typeof a === 'string' && typeof b === 'string') return a.trim() === b.trim()
    if (Array.isArray(a) && Array.isArray(b)) {
        return a.length === b.length && a.every((item, idx) => aliasValuesEquivalent(item, b[idx]))
    }
    return false
}

export function appendHealedTag(obj: Record<string, unknown>, tag: string): void {
    const rawTags = obj['tags']
    if (Array.isArray(rawTags)) {
        const existingTags: unknown[] = rawTags
        if (!existingTags.includes(tag)) obj['tags'] = [...existingTags, tag]
        return
    }
    // [INVARIANT] M7: never synthesize `tags: [...]` onto update payloads when `tags` was omitted,
    // or updateEntry will overwrite and wipe existing entry tags.
    if (!isUpdatePayload(obj) && (obj['tags'] === undefined || obj['tags'] === null)) {
        obj['tags'] = [tag]
    }
}

export function toStr(v: unknown, pretty = false): string {
    if (typeof v === 'string') return v
    if (typeof v === 'number' || typeof v === 'boolean') return String(v)
    if (v !== null && v !== undefined) {
        try {
            return pretty ? JSON.stringify(v, null, 2) : JSON.stringify(v)
        } catch {
            return ''
        }
    }
    return ''
}

const CONTEXT_WRAPPER_KEYS = new Set(['content', 'text', 'raw', 'body'])
const EXTRA_METADATA_KEYS = ['date', 'created_at', 'updated_at', 'type', 'status'] as const
const CONTEXT_LABEL_FIELDS = [
    ['context', 'Context'],
    ['focus', 'Focus'],
    ['resolution', 'Resolution'],
] as const

function extractUnwrappedContextWrapper(val: unknown): string | undefined {
    if (!isRecord(val)) return undefined
    const rec = val
    const rawContent = rec['content']
    if (typeof rawContent !== 'string' || rawContent.trim() === '') return undefined
    const keys = Object.keys(rec)
    return keys.length > 0 && keys.every((k) => CONTEXT_WRAPPER_KEYS.has(k)) ? rawContent : undefined
}

export function healMetadataAndContextFields(obj: Record<string, unknown>): boolean {
    let modified = false

    for (const extraKey of EXTRA_METADATA_KEYS) {
        if (extraKey in obj) {
            if (extraKey === 'type' && obj['entry_type'] !== undefined && obj['type'] !== undefined) {
                if (!aliasValuesEquivalent(obj['entry_type'], obj['type'])) continue
            }
            if (extraKey === 'type' && obj['entry_type'] === undefined && obj['type'] !== undefined) {
                obj['entry_type'] = obj['type']
            }
            Reflect.deleteProperty(obj, extraKey)
            modified = true
        }
    }

    for (const [field, label] of CONTEXT_LABEL_FIELDS) {
        if (!(field in obj)) continue
        if (field === 'context') {
            const unwrapped = extractUnwrappedContextWrapper(obj[field])
            if (unwrapped !== undefined) {
                const existingContent = toStr(obj['content'])
                if (existingContent.trim() === '' && !isUpdatePayload(obj)) {
                    obj['content'] = unwrapped
                } else if (
                    existingContent.trim() !== '' &&
                    existingContent.trim() !== unwrapped.trim()
                ) {
                    obj['content'] = `${existingContent}\n\n${unwrapped}`
                }
                Reflect.deleteProperty(obj, field)
                modified = true
                continue
            }
        }
        const val =
            field === 'context' && typeof obj[field] === 'object' && obj[field] !== null
                ? toStr(obj[field], true)
                : toStr(obj[field])
        const existingContent = toStr(obj['content'])
        // [INVARIANT] H8: never synthesize a full-overwrite body on update payloads.
        if (val !== '' && (existingContent !== '' || !isUpdatePayload(obj))) {
            obj['content'] =
                existingContent !== '' ? `${existingContent}\n\n**${label}:** ${val}` : val
        }
        Reflect.deleteProperty(obj, field)
        modified = true
    }

    if ('artifacts' in obj) {
        if (Array.isArray(obj['artifacts']) && obj['artifacts'].length > 0) {
            const artStr = obj['artifacts'].map((a) => toStr(a)).join(', ')
            const existingContent = toStr(obj['content'])
            if (existingContent !== '' || !isUpdatePayload(obj)) {
                obj['content'] =
                    existingContent !== '' ? `${existingContent}\n\n**Artifacts:** ${artStr}` : artStr
            }
        }
        Reflect.deleteProperty(obj, 'artifacts')
        modified = true
    }

    if ('category' in obj) {
        if (typeof obj['category'] === 'string' && obj['category'].trim() !== '') {
            appendHealedTag(obj, obj['category'].trim())
        }
        Reflect.deleteProperty(obj, 'category')
        modified = true
    }

    return modified
}
