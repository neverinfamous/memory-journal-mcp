export type ReferenceAction = 'fixes' | 'closes' | 'resolves' | 'none'

export interface CommitReference {
    raw: string
    number: number
    owner?: string | undefined
    repo?: string | undefined
    action: ReferenceAction
}

const COMMIT_REFERENCE_RE =
    /(?:(?<action>fixes|closes|resolves)\s+)?(?:(?<owner>[\w-]+)\/(?<repo>[\w.-]+))?(?:#|GH-)(?<number>\d+)/gi

export function parseCommitReferences(message: string): CommitReference[] {
    if (!message.includes('#') && !message.includes('GH-') && !message.includes('gh-')) return []
    const refs: CommitReference[] = []
    const seen = new Set<string>()

    COMMIT_REFERENCE_RE.lastIndex = 0
    let match
    while ((match = COMMIT_REFERENCE_RE.exec(message)) !== null) {
        if (!match.groups) continue

        const actionStr = match.groups['action']?.toLowerCase()
        const action: ReferenceAction =
            actionStr === 'fixes' || actionStr === 'closes' || actionStr === 'resolves'
                ? actionStr
                : 'none'

        const owner = match.groups['owner']
        const repo = match.groups['repo']
        const numberStr = match.groups['number']
        const number = numberStr ? parseInt(numberStr, 10) : NaN
        if (!Number.isSafeInteger(number) || number <= 0) continue
        const raw = match[0].trim()

        const uniqueKey = `${(owner ?? '').toLowerCase()}/${(repo ?? '').toLowerCase()}#${String(number)}`
        if (seen.has(uniqueKey)) continue
        seen.add(uniqueKey)

        refs.push({
            raw,
            number,
            owner,
            repo,
            action,
        })
    }

    return refs
}
