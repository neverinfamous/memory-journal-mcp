/**
 * Graph Pivot Commit-SHA Lookup
 *
 * Maps commit SHAs to the earliest journal entry whose `auto_context.commits`
 * array references them.
 */

import type { Database } from 'better-sqlite3'
import { effectiveWorkspace } from '../workspace-scope.js'

/**
 * Look up the earliest entry ID whose `auto_context.commits` JSON array contains
 * a SHA prefix/full match for any SHA in `shas`.
 */
export function queryEntryIdsByCommitShas(
    db: Database,
    shas: readonly string[],
    workspaceId?: string
): Map<string, number> {
    const result = new Map<string, number>()
    const wanted = [
        ...new Set(shas.map((s) => s.trim().toLowerCase()).filter((s) => /^[0-9a-f]{7,40}$/.test(s))),
    ]
    if (wanted.length === 0) return result
    const scopeId = effectiveWorkspace(workspaceId)
    const entryWs = scopeId !== '*' ? ' AND workspace_id = ?' : ''
    const params: unknown[] =
        scopeId !== '*' ? [JSON.stringify(wanted), scopeId] : [JSON.stringify(wanted)]
    const rows = db
        .prepare<unknown[], { wanted: string; entry_id: number }>(
            `WITH wanted AS MATERIALIZED (
                 SELECT value AS sha, length(value) AS len, substr(value, 1, 7) AS prefix7 FROM json_each(?)
             ),
             ctx AS (
                 SELECT id, auto_context FROM memory_journal
                 WHERE deleted_at IS NULL${entryWs}
                   AND auto_context IS NOT NULL AND auto_context LIKE '%"commits"%'
                   AND CASE WHEN json_valid(auto_context) THEN json_type(auto_context, '$.commits') END = 'array'
             ),
             commit_tokens AS (
                 SELECT ctx.id AS entry_id,
                        lower(trim(j.value)) AS tok,
                        length(trim(j.value)) AS tok_len,
                        substr(lower(trim(j.value)), 1, 7) AS prefix7
                 FROM ctx, json_each(ctx.auto_context, '$.commits') j
                 WHERE j.type = 'text' AND length(trim(j.value)) >= 7
             )
             SELECT w.sha AS wanted, MIN(c.entry_id) AS entry_id
             FROM commit_tokens c
             JOIN wanted w
               ON c.prefix7 = w.prefix7
              AND (
                  (c.tok_len >= w.len AND substr(c.tok, 1, w.len) = w.sha)
                  OR (c.tok_len < w.len AND substr(w.sha, 1, c.tok_len) = c.tok)
              )
             GROUP BY w.sha`
        )
        .all(...params)
    for (const row of rows) result.set(row.wanted, row.entry_id)
    return result
}
