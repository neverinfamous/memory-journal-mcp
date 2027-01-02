export type ReferenceAction = 'fixes' | 'closes' | 'resolves' | 'none'

export interface CommitReference {
    raw: string
    number: number
    owner?: string | undefined
    repo?: string | undefined
    action: ReferenceAction
}

const MAX_OWNER_LEN = 64
const MAX_REPO_LEN = 128
const MAX_ACTION_GAP = 16
const REFERENCE_ACTIONS: readonly ('fixes' | 'closes' | 'resolves')[] = [
    'fixes',
    'closes',
    'resolves',
]

function isWordChar(code: number): boolean {
    return (
        (code >= 48 && code <= 57) ||
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122) ||
        code === 95
    )
}

function isOwnerChar(code: number): boolean {
    return isWordChar(code) || code === 45
}

function isRepoChar(code: number): boolean {
    return isWordChar(code) || code === 45 || code === 46
}

function isDigit(code: number): boolean {
    return code >= 48 && code <= 57
}

function isSpace(code: number): boolean {
    return code === 32 || code === 9 || code === 10 || code === 13
}

function parseLeadingOwnerRepo(
    message: string,
    markerStart: number
): { owner: string; repo: string; start: number } | undefined {
    const minIdx = Math.max(0, markerStart - MAX_REPO_LEN - 1)
    let slashIdx = -1
    for (let i = markerStart - 1; i >= minIdx; i--) {
        if (message.charCodeAt(i) === 47) {
            slashIdx = i
            break
        }
    }
    if (slashIdx <= 0 || markerStart - slashIdx - 1 > MAX_REPO_LEN) return undefined
    for (let i = slashIdx + 1; i < markerStart; i++) {
        if (!isRepoChar(message.charCodeAt(i))) return undefined
    }
    if (slashIdx + 1 === markerStart) return undefined

    let ownerStart = slashIdx
    while (ownerStart > 0 && slashIdx - ownerStart < MAX_OWNER_LEN && isOwnerChar(message.charCodeAt(ownerStart - 1))) {
        ownerStart--
    }
    if (ownerStart === slashIdx) return undefined
    if (ownerStart > 0 && isOwnerChar(message.charCodeAt(ownerStart - 1))) return undefined
    // Skip URL paths such as https://example.com/owner/repo#123
    const beforeOwner = message.slice(Math.max(0, ownerStart - 16), ownerStart)
    if (beforeOwner.includes('://')) return undefined
    const owner = message.slice(ownerStart, slashIdx)
    const repo = message.slice(slashIdx + 1, markerStart)
    return { owner, repo, start: ownerStart }
}

function parseLeadingAction(
    message: string,
    targetStart: number
): { action: ReferenceAction; start: number } {
    let idx = targetStart
    while (idx > 0 && targetStart - idx <= MAX_ACTION_GAP && isSpace(message.charCodeAt(idx - 1))) {
        idx--
    }
    if (idx === targetStart || idx === 0) return { action: 'none', start: targetStart }
    const lowerSlice = message.slice(Math.max(0, idx - 8), idx).toLowerCase()
    for (const action of REFERENCE_ACTIONS) {
        if (!lowerSlice.endsWith(action)) continue
        const actionStart = idx - action.length
        if (actionStart > 0 && isWordChar(message.charCodeAt(actionStart - 1))) continue
        return { action, start: actionStart }
    }
    return { action: 'none', start: targetStart }
}

function isUrlFragmentPrefix(message: string, markerStart: number): boolean {
    const window = message.slice(Math.max(0, markerStart - 256), markerStart)
    const nlIdx = window.lastIndexOf('\n')
    const prefix = nlIdx >= 0 ? window.slice(nlIdx + 1) : window
    const wsIdx = Math.max(prefix.lastIndexOf(' '), prefix.lastIndexOf('\t'))
    const token = wsIdx >= 0 ? prefix.slice(wsIdx + 1) : prefix
    return token.includes('://')
}

// [INVARIANT] Bounded single-pass char-code scan (MAX_OWNER_LEN/MAX_REPO_LEN) and URL-fragment skip prevent ReDoS and false matches.
export function parseCommitReferences(message: string): CommitReference[] {
    if (!message.includes('#') && !/gh-/i.test(message)) return []
    const refs: CommitReference[] = []
    const seen = new Set<string>()
    const len = message.length

    for (let i = 0; i < len; i++) {
        const ch = message.charCodeAt(i)
        let numStart = -1
        if (ch === 35) {
            numStart = i + 1
        } else if ((ch === 71 || ch === 103) && i + 3 < len) {
            const c1 = message.charCodeAt(i + 1)
            const c2 = message.charCodeAt(i + 2)
            if ((c1 === 72 || c1 === 104) && c2 === 45) {
                numStart = i + 3
            }
        }
        if (numStart < 0 || numStart >= len || !isDigit(message.charCodeAt(numStart))) continue

        let numEnd = numStart
        while (numEnd < len && isDigit(message.charCodeAt(numEnd))) numEnd++
        if (numEnd < len && isWordChar(message.charCodeAt(numEnd))) continue
        if (ch === 35 && isUrlFragmentPrefix(message, i)) continue

        const number = Number.parseInt(message.slice(numStart, numEnd), 10)
        if (!Number.isSafeInteger(number) || number <= 0) continue

        // [INVARIANT] Only `#<n>` (ASCII 35) accepts a leading `owner/repo` prefix; `GH-<n>` does not.
        const ownerRepo = ch === 35 ? parseLeadingOwnerRepo(message, i) : undefined
        if (ownerRepo === undefined && i > 0 && isWordChar(message.charCodeAt(i - 1))) {
            continue
        }
        const refStart = ownerRepo !== undefined ? ownerRepo.start : i
        const { action, start } = parseLeadingAction(message, refStart)
        const raw = message.slice(start, numEnd).trim()
        const owner = ownerRepo?.owner
        const repo = ownerRepo?.repo

        const uniqueKey = `${(owner ?? '').toLowerCase()}/${(repo ?? '').toLowerCase()}#${String(number)}`
        if (!seen.has(uniqueKey)) {
            seen.add(uniqueKey)
            refs.push({ raw, number, owner, repo, action })
        }
        i = numEnd - 1
    }

    return refs
}
