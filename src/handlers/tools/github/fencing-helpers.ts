import {
    isAlreadyFencedUntrustedContent,
    isAlreadyInlineFencedUntrustedContent,
    markUntrustedContent,
    markUntrustedContentInline,
} from '../../../utils/security-utils.js'

const SAFE_GH_HANDLE_RE = /^[A-Za-z0-9_.-]{1,64}(?:\[bot\])?$/
const SAFE_KANBAN_STATUS_RE = /^[A-Za-z0-9 _.-]{1,40}$/

/** Keep canonical ASCII Kanban status enums intact while fencing injected or non-canonical names. */
export function fenceKanbanStatus(status: string): string {
    return SAFE_KANBAN_STATUS_RE.test(status) ? status : ensureInlineFenced(status)
}

/** Undo egress fencing when a cached title is written back into a journal entry. */
export function unwrapFencedRemoteText(value: string): string {
    const stripped = value.includes('<')
        ? value.replace(/<\/?untrusted_remote_content[^>]*>/gi, '')
        : value
    return stripped.includes('&')
        ? stripped.replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&')
        : stripped
}

/** Idempotently fence a single-line remote GitHub string. */
export function ensureInlineFenced(value: string): string {
    return isAlreadyInlineFencedUntrustedContent(value)
        ? value
        : markUntrustedContentInline(value)
}

/** Idempotently fence a multi-line remote GitHub body string. */
export function ensureBlockFenced(value: string | null | undefined): string {
    if (value === undefined || value === null || value === '') return ''
    return isAlreadyFencedUntrustedContent(value) ? value : markUntrustedContent(value)
}

/** Keep plain GitHub handles intact while fencing injected or non-canonical login strings. */
export function fenceUntrustedHandle(handle: string): string {
    return SAFE_GH_HANDLE_RE.test(handle) ? handle : ensureInlineFenced(handle)
}

/** Fence untrusted `title` and `headRef` fields without altering cached GitHub integration structs. */
export function fenceGitHubPullRequestSummary<
    T extends { title: string; headRef?: string | undefined },
>(pr: T): T {
    return {
        ...pr,
        title: ensureInlineFenced(pr.title),
        ...(pr.headRef !== undefined ? { headRef: ensureInlineFenced(pr.headRef) } : {}),
    }
}

/** Fence header/metadata fields on full pull request detail payloads (caller truncates and fences `body` separately afterward). */
export function fenceGitHubPullRequestDetails<
    T extends {
        title: string
        headBranch: string
        baseBranch: string
        author: string
        headRef?: string | undefined
    },
>(pr: T): T {
    return {
        ...pr,
        title: ensureInlineFenced(pr.title),
        headBranch: ensureInlineFenced(pr.headBranch),
        baseBranch: ensureInlineFenced(pr.baseBranch),
        author: fenceUntrustedHandle(pr.author),
        ...(pr.headRef !== undefined ? { headRef: ensureInlineFenced(pr.headRef) } : {}),
    }
}

/** Fence untrusted labels/assignees/milestone on full GitHub issue details. */
export function fenceGitHubIssueDetailsFields<
    T extends {
        title: string
        labels?: string[] | undefined
        assignees?: string[] | undefined
        milestone?: { number: number; title: string } | null | undefined
    },
>(issue: T): T {
    return {
        ...issue,
        title: ensureInlineFenced(issue.title),
        ...(issue.labels !== undefined ? { labels: issue.labels.map(ensureInlineFenced) } : {}),
        ...(issue.assignees !== undefined
            ? { assignees: issue.assignees.map(fenceUntrustedHandle) }
            : {}),
        ...(issue.milestone !== undefined && issue.milestone !== null
            ? {
                  milestone: {
                      ...issue.milestone,
                      title: ensureInlineFenced(issue.milestone.title),
                  },
              }
            : {}),
    }
}
