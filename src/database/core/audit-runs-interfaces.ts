export type AuditRunTier = 'core' | 'supplementary' | 'domain'

export type AuditRunOutcome = 'converged' | 'passed' | 'findings_open'

export interface AuditFindingCounts {
    critical: number
    high: number
    moderate: number
    low: number
}

export interface AuditRunRecord {
    id: number
    workspaceId: string
    projectNumber: number | null
    auditKind: string
    tier: AuditRunTier
    scopePaths: string[]
    headSha: string
    passCount: number
    outcome: AuditRunOutcome
    openCounts: AuditFindingCounts
    fixedCounts: AuditFindingCounts | null
    entryId: number | null
    model: string | null
    auditedAt: string
}

export interface RecordAuditRunInput {
    workspaceId: string
    projectNumber?: number | null | undefined
    auditKind: string
    tier: AuditRunTier
    scopePaths: readonly string[]
    headSha: string
    passCount: number
    outcome: AuditRunOutcome
    openCounts?: Partial<AuditFindingCounts> | undefined
    fixedCounts?: Partial<AuditFindingCounts> | null | undefined
    entryId?: number | null | undefined
    model?: string | null | undefined
    auditedAt?: string | undefined
}

export interface ListAuditRunsOptions {
    workspaceId?: string | undefined
    projectNumber?: number | undefined
    auditKind?: string | undefined
    tier?: AuditRunTier | undefined
    outcome?: AuditRunOutcome | undefined
    headSha?: string | undefined
    model?: string | undefined
    since?: string | undefined
    limit?: number | undefined
    offset?: number | undefined
}

export interface GetLatestAuditRunsOptions {
    fullScopeOnly?: boolean | undefined
    /** [BOUNDARY] [INVARIANT] Applied only when `fullScopeOnly === true`; prefixes are normalized to POSIX form without trailing slashes before matching stored `scope_paths_json`. */
    workspaceFullScopes?: ReadonlyMap<string, readonly string[]> | undefined
}

export interface IDatabaseAuditRunsAdapter {
    recordAuditRun?(input: RecordAuditRunInput): AuditRunRecord
    getRecentAuditRunsByKind?(workspaceId: string, perKindLimit?: number): AuditRunRecord[]
    getLatestAuditRunsByWorkspaces?(
        auditKind: string,
        workspaces: readonly string[],
        options?: GetLatestAuditRunsOptions
    ): Map<string, AuditRunRecord>
    getLatestAuditRunId?(workspaceId: string): number | null
    listAuditRuns?(options?: ListAuditRunsOptions): { runs: AuditRunRecord[]; total: number }
}
