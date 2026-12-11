/**
 * [INTENT] Single-pass string-aware normalizer for relaxed JSON payloads (converting
 * single-quoted strings and optionally unquoted object keys without corrupting apostrophes
 * or `{key:` substrings inside quoted values).
 */

function readSingleQuotedAsJson(raw: string, start: number): { text: string; next: number } {
    let out = '"'
    let i = start + 1
    while (i < raw.length) {
        const ch = raw[i] ?? ''
        if (ch === '\\' && i + 1 < raw.length) {
            const nextCh = raw[i + 1] ?? ''
            out += nextCh === "'" ? "'" : ch + nextCh
            i += 2
            continue
        }
        if (ch === "'") return { text: out + '"', next: i + 1 }
        out += ch === '"' ? '\\"' : ch
        i++
    }
    return { text: out, next: i }
}

function readDoubleQuotedVerbatim(raw: string, start: number): { text: string; next: number } {
    let i = start + 1
    while (i < raw.length) {
        const ch = raw[i] ?? ''
        if (ch === '\\' && i + 1 < raw.length) {
            i += 2
            continue
        }
        if (ch === '"') return { text: raw.slice(start, i + 1), next: i + 1 }
        i++
    }
    return { text: raw.slice(start), next: i }
}

export function normalizeRelaxedJsonString(raw: string, quoteKeys = false): string {
    let out = ''
    let canStartKey = false
    let i = 0
    while (i < raw.length) {
        const ch = raw[i] ?? ''
        if (ch === '"') {
            const seg = readDoubleQuotedVerbatim(raw, i)
            out += seg.text
            i = seg.next
            canStartKey = false
            continue
        }
        if (ch === "'") {
            const seg = readSingleQuotedAsJson(raw, i)
            out += seg.text
            i = seg.next
            canStartKey = false
            continue
        }
        if (quoteKeys && canStartKey && /[a-zA-Z0-9_$]/.test(ch)) {
            let end = i + 1
            while (end < raw.length && /[a-zA-Z0-9_$]/.test(raw[end] ?? '')) end++
            let ws = end
            while (ws < raw.length && /\s/.test(raw[ws] ?? '')) ws++
            if (raw[ws] === ':') {
                out += `"${raw.slice(i, end)}"`
                i = end
                canStartKey = false
                continue
            }
        }
        if (ch === '{' || ch === ',') canStartKey = true
        else if (!/\s/.test(ch)) canStartKey = false
        out += ch
        i++
    }
    return out
}
