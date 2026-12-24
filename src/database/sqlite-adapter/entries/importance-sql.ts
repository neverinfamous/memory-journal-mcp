import { SESSION_COMMITS_MARKER } from '../../../utils/legacy-commit-narrative.js'
import { buildFeedbackMultiplierSql } from './feedback.js'

/** Closed SQL table alias union for neighbor `memory_journal` joins in `rel_stats`. */
export type PeerSqlAlias = 'peer' | 'p'

/** Closed SQL seed CTE descriptor interpolated into `buildStatsCteBody`. */
export interface StatsSeedCte {
    readonly name: 'ws_entries' | 'fts_hits' | 'seed_entries'
    readonly col: 'id' | 'entry_id'
}

const ALLOWED_PEER_ALIASES: ReadonlySet<string> = new Set<string>(['peer', 'p'])
const ALLOWED_SEED_CTE_NAMES: ReadonlySet<string> = new Set<string>([
    'ws_entries',
    'fts_hits',
    'seed_entries',
])
const ALLOWED_SEED_CTE_COLS: ReadonlySet<string> = new Set<string>(['id', 'entry_id'])
const ALLOWED_FTS_TABLES: ReadonlySet<string> = new Set<string>(['fts_content', 'fts_trigram'])

function assertAllowedPeerAlias(alias: PeerSqlAlias): void {
    if (!ALLOWED_PEER_ALIASES.has(alias)) {
        throw new Error(`Disallowed SQL peer alias: ${alias}`)
    }
}

function assertAllowedSeedCte(seedCte: StatsSeedCte): void {
    if (!ALLOWED_SEED_CTE_NAMES.has(seedCte.name) || !ALLOWED_SEED_CTE_COLS.has(seedCte.col)) {
        throw new Error(
            `Disallowed SQL seed CTE identifier: ${seedCte.name}.${seedCte.col}`
        )
    }
}

function assertAllowedFtsTable(ftsTable: string): void {
    if (!ALLOWED_FTS_TABLES.has(ftsTable)) {
        throw new Error(`Disallowed SQL FTS table: ${ftsTable}`)
    }
}

export const IMPORTANCE_WEIGHTS = {
    significance: 0.3,
    relationships: 0.35,
    causal: 0.2,
    recency: 0.15,
} as const

/** Weighted peer-trust relationship authority sum at which the relationships component reaches 1.0 */
export const MAX_WEIGHTED_REL_AT = 2.5
/** Weighted peer-trust causal authority sum at which the causal component reaches 1.0 */
export const MAX_WEIGHTED_CAUSAL_AT = 1.5
/** Legacy unweighted relationship count saturation constant retained for compatibility */
export const MAX_RELATIONSHIP_SCORE_AT = 5
/** Legacy unweighted causal relationship count saturation constant retained for compatibility */
export const MAX_CAUSAL_SCORE_AT = 3
/** Number of days after which the recency component decays to zero */
export const RECENCY_WINDOW_DAYS = 90
/** Baseline significance value when significance_type is set without a higher impact_score */
export const SIGNIFICANCE_TYPE_BASELINE = 0.5
/** Neutral baseline trust score assumed when mechanical gates pass with 0 recorded audits */
export const DEFAULT_TRUST_BASELINE = 0.25
/** Maximum fractional discount applied when superseded by a 1.00-trust newer entry (0.50x floor) */
export const SUPERSESSION_MAX_DISCOUNT = 0.5
/** Citation trust damping multiplier applied when the linked peer entry is archived */
export const ARCHIVED_PEER_CITATION_FACTOR = 0.5
/** Fixed-point integer micro-unit scale guaranteeing commutative SQLite SUM() across UNION ALL row orders */
export const WEIGHT_MICRO_SCALE = 1_000_000
/** Fallback directional weight for unknown/non-canonical relationship types */
export const DEFAULT_DIRECTIONAL_WEIGHT = 0.75

export const CAUSAL_RELATIONSHIP_TYPES: ReadonlySet<string> = new Set<string>([
    'blocked_by',
    'resolved',
    'caused',
])

export const OUTBOUND_DIRECTIONAL_WEIGHTS: ReadonlyMap<string, number> = new Map<string, number>([
    ['evolves_from', 1.25],
    ['resolved', 1.25],
    ['caused', 1.15],
    ['implements', 1.0],
    ['clarifies', 0.9],
    ['response_to', 0.9],
    ['blocked_by', 0.85],
    ['references', 0.75],
])

export const INBOUND_DIRECTIONAL_WEIGHTS: ReadonlyMap<string, number> = new Map<string, number>([
    ['evolves_from', 0.0],
    ['resolved', 0.0],
    ['implements', 1.5],
    ['blocked_by', 1.35],
    ['references', 1.25],
    ['clarifies', 1.15],
    ['response_to', 1.1],
    ['caused', 1.0],
])

const OUTBOUND_DIR_WEIGHT_SQL = `CASE r.relationship_type
    WHEN 'evolves_from' THEN 1.25
    WHEN 'resolved' THEN 1.25
    WHEN 'caused' THEN 1.15
    WHEN 'implements' THEN 1.00
    WHEN 'clarifies' THEN 0.90
    WHEN 'response_to' THEN 0.90
    WHEN 'blocked_by' THEN 0.85
    ELSE ${String(DEFAULT_DIRECTIONAL_WEIGHT)}
END`

const INBOUND_DIR_WEIGHT_SQL = `CASE r.relationship_type
    WHEN 'evolves_from' THEN 0.00
    WHEN 'resolved' THEN 0.00
    WHEN 'implements' THEN 1.50
    WHEN 'blocked_by' THEN 1.35
    WHEN 'references' THEN 1.25
    WHEN 'clarifies' THEN 1.15
    WHEN 'response_to' THEN 1.10
    WHEN 'caused' THEN 1.00
    ELSE ${String(DEFAULT_DIRECTIONAL_WEIGHT)}
END`

/**
 * [INVARIANT] `memory_journal` is non-STRICT: guard `typeof(...) IN ('integer', 'real')` before `MIN`/`MAX`
 * so corrupt `TEXT` values fall back to `0.25` instead of clamping fail-open to `1.0` (`REAL < TEXT` in SQLite).
 * Emits 0 positional `?` bind placeholders.
 */
export function buildPeerTrustSql(peerAlias: PeerSqlAlias): string {
    assertAllowedPeerAlias(peerAlias)
    return `(CASE WHEN ${peerAlias}.validation_status = 'failed' THEN 0.0 WHEN typeof(${peerAlias}.trust_score) IN ('integer', 'real') THEN MIN(1.0, MAX(0.0, ${peerAlias}.trust_score * 1.0)) ELSE ${String(DEFAULT_TRUST_BASELINE)} END)`
}

/** Peer citation trust scaled by `0.5` when the peer is archived (0 positional `?` bind placeholders). */
export function buildPeerCitationTrustSql(peerAlias: PeerSqlAlias): string {
    assertAllowedPeerAlias(peerAlias)
    return `(${buildPeerTrustSql(peerAlias)} * (CASE WHEN COALESCE(${peerAlias}.is_archived, 0) != 0 THEN ${String(ARCHIVED_PEER_CITATION_FACTOR)} ELSE 1.0 END))`
}

const SUP_NOISE_TAG_NAMES_SQL =
    "('commit-narrative', 'commit_narrative', 'session-summary', 'session_summary', 'team_session_summary', 'team-session-summary', 'team session summary')"

/**
 * Materialized noise tag ID CTE shared across `buildStatsCteBody` and `8..240`-ID `loadRelStatsChunk` buckets.
 * Aliases `id AS tag_id` so correlated `NOT EXISTS` subqueries never shadow outer `id` columns, and probes
 * `entry_tags` via a 2-column covering index (`sqlite_autoindex_entry_tags_1` or `idx_entry_tags_tag_entry`)
 * without per-edge `tags` joins. Emits 0 positional `?` bind placeholders.
 */
export const SUP_NOISE_TAGS_CTE_SQL = `sup_noise_tags AS MATERIALIZED (SELECT id AS tag_id FROM tags WHERE LOWER(name) IN ${SUP_NOISE_TAG_NAMES_SQL})`

/**
 * [INVARIANT] Placed last inside the inbound supersession `CASE` arm so SQLite short-circuits on all
 * non-superseding edges (`0` executions) and short-circuits `IS NULL` on `auto_context` without `LIKE`.
 * When `useMaterializedNoiseCte` is true, probes `sup_noise_tags`; when false (single-entry `calculateImportance`
 * and tiny `1..4`-ID buckets), probes covering `idx_tags_lower_name` -> `entry_tags` inline without CTE setup.
 * Emits 0 positional `?` bind placeholders.
 */
export function buildSupersedingNoiseExclusionSql(
    peerAlias: PeerSqlAlias,
    useMaterializedNoiseCte = true
): string {
    assertAllowedPeerAlias(peerAlias)
    const tagNotExists = useMaterializedNoiseCte
        ? `NOT EXISTS (SELECT 1 FROM sup_noise_tags snt CROSS JOIN entry_tags et_sup ON et_sup.entry_id = ${peerAlias}.id AND et_sup.tag_id = snt.tag_id)`
        : `NOT EXISTS (SELECT 1 FROM tags t_sup CROSS JOIN entry_tags et_sup ON et_sup.entry_id = ${peerAlias}.id AND et_sup.tag_id = t_sup.id WHERE LOWER(t_sup.name) IN ${SUP_NOISE_TAG_NAMES_SQL})`
    return `(${peerAlias}.auto_context IS NULL OR ${peerAlias}.auto_context NOT LIKE '%${SESSION_COMMITS_MARKER}%') AND ${tagNotExists}`
}

/** Outer aggregation columns shared identically across `buildStatsCteBody`, `calculateImportance`, and `loadRelStatsChunk`. */
export function buildRelStatsOuterAggColumnsSql(): string {
    const scale = `${String(WEIGHT_MICRO_SCALE)}.0`
    const archivedScale = `(CASE WHEN is_archived_peer = 1 THEN ${String(ARCHIVED_PEER_CITATION_FACTOR)} ELSE 1.0 END)`
    return `COUNT(*) AS rel_count,
                   SUM(ROUND(dir_weight * peer_trust * ${archivedScale} * ${scale})) / ${scale} AS rel_weight,
                   SUM(CASE WHEN is_causal = 1 THEN ROUND(dir_weight * peer_trust * ${archivedScale} * ${scale}) ELSE 0.0 END) / ${scale} AS causal_weight,
                   MAX(CASE WHEN is_sup_edge = 1 AND is_non_maint_peer = 1 THEN peer_trust ELSE 0.0 END) AS max_non_maint_sup_trust,
                   MAX(CASE WHEN is_sup_edge = 1 THEN peer_trust ELSE 0.0 END) AS max_any_sup_trust`
}

/** Outbound (`self = r.from_entry_id`) inner `UNION ALL` projection (0 positional `?` bind placeholders). */
export function buildOutboundRelBranchSelectSql(peerAlias: PeerSqlAlias): string {
    assertAllowedPeerAlias(peerAlias)
    return `r.from_entry_id AS entry_id,
                       (${OUTBOUND_DIR_WEIGHT_SQL}) AS dir_weight,
                       ${buildPeerTrustSql(peerAlias)} AS peer_trust,
                       CASE WHEN COALESCE(${peerAlias}.is_archived, 0) != 0 THEN 1 ELSE 0 END AS is_archived_peer,
                       CASE WHEN r.relationship_type IN ('blocked_by', 'resolved', 'caused') THEN 1 ELSE 0 END AS is_causal,
                       0 AS is_sup_edge,
                       0 AS is_non_maint_peer`
}

/** Inbound (`self = r.to_entry_id`) inner `UNION ALL` projection with DAG `r.from_entry_id > r.to_entry_id` cycle guard (0 `?` binds). */
export function buildInboundRelBranchSelectSql(
    peerAlias: PeerSqlAlias,
    useMaterializedNoiseCte = true
): string {
    assertAllowedPeerAlias(peerAlias)
    const supGuard = `r.relationship_type IN ('evolves_from', 'resolved') AND r.from_entry_id > r.to_entry_id AND COALESCE(${peerAlias}.is_archived, 0) = 0 AND ${buildSupersedingNoiseExclusionSql(peerAlias, useMaterializedNoiseCte)}`
    return `r.to_entry_id AS entry_id,
                       (${INBOUND_DIR_WEIGHT_SQL}) AS dir_weight,
                       ${buildPeerTrustSql(peerAlias)} AS peer_trust,
                       CASE WHEN COALESCE(${peerAlias}.is_archived, 0) != 0 THEN 1 ELSE 0 END AS is_archived_peer,
                       CASE WHEN r.relationship_type IN ('blocked_by', 'resolved', 'caused') THEN 1 ELSE 0 END AS is_causal,
                       CASE WHEN ${supGuard} THEN 1 ELSE 0 END AS is_sup_edge,
                       CASE WHEN ${peerAlias}.entry_type != 'maintenance' THEN 1 ELSE 0 END AS is_non_maint_peer`
}

export function buildStatsCteBody(
    seedCte?: StatsSeedCte,
    scopedPeerWorkspace = false
): string {
    if (seedCte !== undefined) {
        assertAllowedSeedCte(seedCte)
    }
    const seedRelFrom = seedCte
        ? `FROM ${seedCte.name} s CROSS JOIN relationships r ON r.from_entry_id = s.${seedCte.col}`
        : 'FROM relationships r'
    const seedRelTo = seedCte
        ? `FROM ${seedCte.name} s CROSS JOIN relationships r ON r.to_entry_id = s.${seedCte.col}`
        : 'FROM relationships r'
    const anchorFrom = seedCte
        ? `FROM ${seedCte.name} s CROSS JOIN entry_anchors ea ON ea.entry_id = s.${seedCte.col}`
        : 'FROM entry_anchors ea'
    const peerWsClause =
        seedCte !== undefined && scopedPeerWorkspace ? ' AND peer.workspace_id = s.workspace_id' : ''
    return `
        ${SUP_NOISE_TAGS_CTE_SQL},
        rel_stats AS (
            SELECT entry_id,
                   ${buildRelStatsOuterAggColumnsSql()}
            FROM (
                SELECT ${buildOutboundRelBranchSelectSql('peer')}
                ${seedRelFrom}
                CROSS JOIN memory_journal peer ON peer.id = r.to_entry_id AND peer.deleted_at IS NULL AND r.from_entry_id != r.to_entry_id${peerWsClause}
                UNION ALL
                SELECT ${buildInboundRelBranchSelectSql('peer')}
                ${seedRelTo}
                CROSS JOIN memory_journal peer ON peer.id = r.from_entry_id AND peer.deleted_at IS NULL AND r.from_entry_id != r.to_entry_id${peerWsClause}
            )
            GROUP BY entry_id
        ),
        anchor_stats AS (
            SELECT ea.entry_id,
                   MIN(
                       CASE ea.status
                           WHEN 'invalidated' THEN 1
                           WHEN 'stale' THEN 2
                           ELSE 3
                       END
                   ) as worst_status_rank
            ${anchorFrom}
            GROUP BY ea.entry_id
        )`
}

/**
 * Build a Common Table Expression (CTE) aggregating `rel_count` (for auto-prune safety), directional
 * peer-trust-weighted `rel_weight`/`causal_weight`, superseder trust maxima, and `anchor_stats`.
 * Prepends `ws_entries AS MATERIALIZED` whenever `scopedToWorkspace`, `options.projectNumber === true`,
 * `options.includeArchived === false` (0 `?` binds; archived included by default), or `options.extraConds`
 * is active, emitting `?` binds in order `[workspace_id?, project_number?, ...extraConds]` and scoping
 * `rel_stats` peers to `s.workspace_id` when `scopedToWorkspace` is true.
 */
export function buildImportanceCte(
    scopedToWorkspace = false,
    options?: {
        projectNumber?: boolean | undefined
        includeArchived?: boolean | undefined
        extraConds?: readonly string[] | undefined
    }
): string {
    const hasProject = options?.projectNumber === true
    const excludeArchived = options?.includeArchived === false
    const extraConds = options?.extraConds ?? []
    if (scopedToWorkspace || hasProject || excludeArchived || extraConds.length > 0) {
        const conds = ['deleted_at IS NULL']
        if (excludeArchived) conds.push('is_archived = 0')
        if (scopedToWorkspace) conds.push('workspace_id = ?')
        if (hasProject) conds.push('project_number = ?')
        for (const c of extraConds) conds.push(c)
        const wsCols = scopedToWorkspace ? 'id, workspace_id' : 'id'
        return `
        ws_entries AS MATERIALIZED (
            SELECT ${wsCols} FROM memory_journal WHERE ${conds.join(' AND ')}
        ),${buildStatsCteBody({ name: 'ws_entries', col: 'id' }, scopedToWorkspace)}
    `
    }
    return buildStatsCteBody()
}

/**
 * Build a materialized FTS-scoped importance CTE so `${ftsTable} MATCH ?` (or `fts.content LIKE ?`
 * for `fts_trigram`) runs once and `rel_stats`/`anchor_stats` only probe matching entries.
 * [INVARIANT] Projects `mj.entry_type` (all 6 importance-expression `mj.*` columns alongside `mj.workspace_id`)
 * because `useMaterializedFtsOuter` aliases `fts_hits` as `e` when evaluating `buildImportanceSqlExpression()`.
 */
export function buildScopedFtsImportanceCte(
    scopedWorkspace = false,
    options?: {
        ftsTable?: 'fts_content' | 'fts_trigram' | undefined
        includeArchived?: boolean | undefined
        projectNumber?: boolean | undefined
        maxHits?: number | undefined
        extraConds?: readonly string[] | undefined
    }
): string {
    const ftsTable = options?.ftsTable ?? 'fts_content'
    assertAllowedFtsTable(ftsTable)
    const ftsPred = ftsTable === 'fts_trigram' ? 'fts.content LIKE ?' : `${ftsTable} MATCH ?`
    const conds = [ftsPred, 'mj.deleted_at IS NULL']
    if (options?.includeArchived !== true) conds.push('mj.is_archived = 0')
    if (scopedWorkspace) conds.push('mj.workspace_id = ?')
    if (options?.projectNumber === true) conds.push('mj.project_number = ?')
    if (options?.extraConds !== undefined) {
        for (const c of options.extraConds) conds.push(c)
    }
    const limitClause = options?.maxHits !== undefined ? '\n            ORDER BY fts.rank, fts.rowid DESC LIMIT ?' : ''
    return `
        fts_hits AS MATERIALIZED (
            SELECT fts.rowid AS entry_id, fts.rank AS fts_rank, mj.workspace_id AS workspace_id,
                   mj.entry_type, mj.impact_score, mj.significance_type, mj.timestamp, mj.trust_score, mj.validation_status
            FROM ${ftsTable} fts
            CROSS JOIN memory_journal mj ON mj.id = fts.rowid
            WHERE ${conds.join(' AND ')}${limitClause}
        ),${buildStatsCteBody({ name: 'fts_hits', col: 'entry_id' }, scopedWorkspace)}
    `
}

/**
 * Build an inline SQL expression computing importance score per row.
 * Expects entry table aliased as `e` (exposing `entry_type`, `impact_score`, `significance_type`,
 * `timestamp`, `trust_score`, `validation_status`), `LEFT JOIN rel_stats rs`,
 * `LEFT JOIN anchor_stats ans`, and `LEFT JOIN entry_feedback ef`.
 */
export function buildImportanceSqlExpression(): string {
    const w = IMPORTANCE_WEIGHTS
    const safeImpactSql = `(CASE WHEN typeof(e.impact_score) IN ('integer', 'real') THEN MIN(1.0, MAX(0.0, e.impact_score * 1.0)) ELSE 0.0 END)`
    const safeTrustSql = `(CASE WHEN typeof(e.trust_score) IN ('integer', 'real') THEN MIN(1.0, MAX(0.0, e.trust_score * 1.0)) ELSE ${String(DEFAULT_TRUST_BASELINE)} END)`
    const supTrustSql = `(CASE WHEN e.entry_type = 'maintenance' THEN COALESCE(rs.max_any_sup_trust, 0.0) ELSE COALESCE(rs.max_non_maint_sup_trust, 0.0) END)`
    const supersessionMultSql = `(1.0 - ${String(SUPERSESSION_MAX_DISCOUNT)} * ${supTrustSql})`
    // [INVARIANT] Round to 2 decimals in SQL with `(((anchor * trust) * feedback) * supersession)` grouped
    // left-to-right identically to JS so `ORDER BY importanceScore DESC, e.timestamp DESC, e.id DESC` never drifts across pages.
    return `ROUND((
    (
        MAX(${safeImpactSql}, CASE WHEN typeof(e.significance_type) = 'text' AND e.significance_type != '' THEN ${String(SIGNIFICANCE_TYPE_BASELINE)} ELSE 0.0 END) * ${String(w.significance)}
        + MIN(COALESCE(rs.rel_weight, 0.0) / ${String(MAX_WEIGHTED_REL_AT)}, 1.0) * ${String(w.relationships)}
        + MIN(COALESCE(rs.causal_weight, 0.0) / ${String(MAX_WEIGHTED_CAUSAL_AT)}, 1.0) * ${String(w.causal)}
        + COALESCE(MIN(1.0, MAX(0.0, 1.0 - (julianday('now') - julianday(e.timestamp)) / ${String(RECENCY_WINDOW_DAYS)}.0)), 0.0) * ${String(w.recency)}
    )
    * (
        (
            (
                CASE COALESCE(ans.worst_status_rank, 3) WHEN 1 THEN 0.1 WHEN 2 THEN 0.8 ELSE 1.0 END
                * MAX(0.1, 0.65 + 1.15 * ${safeTrustSql} + CASE e.validation_status WHEN 'failed' THEN -0.55 ELSE 0.0 END)
            )
            * ${buildFeedbackMultiplierSql('ef')}
        )
        * ${supersessionMultSql}
    )
  ), 2)`
}
