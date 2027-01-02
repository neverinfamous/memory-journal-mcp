/**
 * Hoisted lookup tables for `generic-field-aliases.ts`.
 */

export const NUMERIC_ID_KEY_SET: ReadonlySet<string> = new Set([
    'entry_id', 'entryId', 'id', 'from_entry_id', 'fromEntryId', 'to_entry_id', 'toEntryId',
    'project_number', 'projectNumber', 'project_id', 'projectId', 'target_project_number', 'targetProjectNumber',
    'issue_number', 'issueNumber', 'issue_id', 'issueId',
    'pr_number', 'prNumber', 'pr_id', 'prId', 'pull_number', 'pullNumber', 'pull_request_id', 'pullRequestId',
    'milestone_number', 'milestoneNumber', 'milestone_id', 'milestoneId', 'offset', 'limit', 'pass_count', 'passCount',
])

export const SIMPLE_FIELD_ALIASES: readonly (readonly [string, string])[] = [
    ['user', 'target_user'],
    ['severity', 'flag_type'],
    ['msg', 'message'],
    ['sort', 'sort_by'],
    ['sortBy', 'sort_by'],
    ['orderBy', 'sort_by'],
    ['order_by', 'sort_by'],
    ['validation', 'validation_status'],
    ['validationStatus', 'validation_status'],
    ['include_relations', 'include_relationships'],
    ['includeRelations', 'include_relationships'],
    ['includeRelationships', 'include_relationships'],
]

export const SCORE_ALIASES: readonly (readonly [string, string])[] = [
    ['confidence', 'trust_score'],
    ['trust', 'trust_score'],
    ['trustScore', 'trust_score'],
    ['impact', 'impact_score'],
    ['impactScore', 'impact_score'],
]

export const VALIDATION_PASSED_SET: ReadonlySet<string> = new Set([
    'pass', 'success', 'ok', 'passed', 'validated', 'valid', 'verified', 'true', '1',
])

export const VALIDATION_FAILED_SET: ReadonlySet<string> = new Set([
    'fail', 'failed', 'error', 'failing', 'false', '0',
])

export const VALIDATION_NONE_SET: ReadonlySet<string> = new Set([
    'none', 'null', 'undefined', 'skip', 'skipped', 'unknown', 'pending',
])

export const AUDIT_LOG_USER_METHODS: ReadonlySet<string> = new Set([
    'search_audit_log', 'searchAuditLog',
])

export const GIT_SORT_BY_METHODS: ReadonlySet<string> = new Set([
    'get_commit_history', 'getCommitHistory', 'search_commits', 'searchCommits',
])
