/** [INTENT] Pure CLI argument parsing, audit-kind tag mapping, and commit SHA extraction for `scripts/backfill-audit-runs.ts`. */

import * as path from 'node:path'
import { parseArgs } from 'node:util'
import { AUDIT_PROFILE_SLUG_RE } from '../src/utils/audit-profile-guards.js'
import { isSafeCliPath } from '../src/cli/commands/audit-trust-env.js'
import {
    PROJECT_KEY_CONTROL_CHAR_RE,
    isForbiddenProjectKey,
} from '../src/utils/workspace-registry-match.js'
import {
    BIG_FOUR_CORE_AUDIT_SET,
    KNOWN_DOMAIN_AUDIT_SET,
} from '../src/handlers/tools/audit-trust-paths.js'
import { parseCanonicalPositiveInt } from '../src/utils/safe-positive-int.js'
import { isRecord } from '../src/utils/type-guards.js'
import { parseCanonicalUtcIso } from '../src/database/sqlite-adapter/audit-runs.js'
import { normalizeSqliteUtcTimestamp } from '../src/handlers/tools/git-staleness-noise.js'

export interface CliOptions {
    apply: boolean
    json: boolean
    help: boolean
    configPath?: string | undefined
    dbPath?: string | undefined
    workspaceId?: string | undefined
    limit: number
}

export interface CandidateBackfillRun {
    entryId: number
    workspaceId: string
    projectNumber?: number | undefined
    auditKind: string
    tier: 'core' | 'supplementary' | 'domain'
    scopePaths: string[]
    headSha: string
    passCount: number
    outcome: 'converged'
    auditedAt: string
}

const COMMIT_SHA_TOKEN_RE = /\b([0-9a-f]{7,40})\b/i
const HEX_SHA_7_40_RE = /^[0-9a-f]{7,40}$/i
const COMMIT_PREFIX_SHA_RE = /(?:commit|head|sha)[:\s]+`?([0-9a-f]{7,40})`?/i
export const HEX_SHA_40_RE = /^[0-9a-f]{40}$/

/**
 * [INVARIANT] Normalizes bare SQLite UTC timestamps (`YYYY-MM-DD HH:MM:SS`) to explicit
 * ISO-8601 UTC and validates via `parseCanonicalUtcIso` so dry-run output matches `--apply`.
 */
export function normalizeBackfillAuditedAt(raw: string): string | null {
    return parseCanonicalUtcIso(normalizeSqliteUtcTimestamp(raw.trim()))
}

export function parseCliArgs(rawArgv: readonly string[]): CliOptions {
    const parsed = parseArgs({
        args: [...rawArgv],
        options: {
            apply: { type: 'boolean', default: false },
            json: { type: 'boolean', default: false },
            help: { type: 'boolean', short: 'h', default: false },
            config: { type: 'string' },
            db: { type: 'string' },
            workspace: { type: 'string' },
            limit: { type: 'string' },
        },
        strict: true,
        allowPositionals: false,
    })
    const v = parsed.values
    if (v.config !== undefined && v.config.trim() === '') throw new Error('Flag --config cannot be empty.')
    if (v.db !== undefined && v.db.trim() === '') throw new Error('Flag --db cannot be empty.')
    if (v.workspace !== undefined) {
        const wsTrimmed = v.workspace.trim()
        if (wsTrimmed === '') throw new Error('Flag --workspace cannot be empty.')
        if (
            v.workspace.length > 128 ||
            PROJECT_KEY_CONTROL_CHAR_RE.test(v.workspace) ||
            isForbiddenProjectKey(v.workspace) ||
            isForbiddenProjectKey(wsTrimmed)
        ) {
            throw new Error('Flag --workspace contains an unsafe or forbidden project key.')
        }
    }
    let limit = 500
    if (v.limit !== undefined) {
        const parsedLimit = parseCanonicalPositiveInt(v.limit)
        if (parsedLimit === undefined || parsedLimit > 5000) {
            throw new Error('Flag --limit must be a positive integer between 1 and 5000.')
        }
        limit = parsedLimit
    }
    const resolveSafe = (raw: string, flag: string): string => {
        if (!isSafeCliPath(raw)) throw new Error(`Unsafe ${flag} path rejected.`)
        const trimmed = raw.trim()
        if (!isSafeCliPath(trimmed)) throw new Error(`Unsafe ${flag} path rejected.`)
        return path.resolve(trimmed)
    }
    return {
        apply: v.apply,
        json: v.json,
        help: v.help,
        ...(v.config !== undefined ? { configPath: resolveSafe(v.config, '--config') } : {}),
        ...(v.db !== undefined ? { dbPath: resolveSafe(v.db, '--db') } : {}),
        ...(v.workspace !== undefined ? { workspaceId: v.workspace.trim() } : {}),
        limit,
    }
}

export function mapTagToAuditKind(tag: string): string | null {
    const lower = tag.trim().toLowerCase()
    if (!lower.endsWith('-audit')) return null
    const stripped = lower.slice(0, -'-audit'.length)
    if (BIG_FOUR_CORE_AUDIT_SET.has(stripped)) {
        return stripped
    }
    if (KNOWN_DOMAIN_AUDIT_SET.has(lower) || lower === 'doc-audit') {
        return lower
    }
    return AUDIT_PROFILE_SLUG_RE.test(lower) ? lower : null
}

export function extractCandidateSha(autoContextRaw: unknown, content: string): string | null {
    const parsedObj: unknown =
        typeof autoContextRaw === 'string' && autoContextRaw.trim() !== ''
            ? (() => {
                  try {
                      return JSON.parse(autoContextRaw)
                  } catch {
                      // Intentional fallback: malformed auto_context JSON falls through to content-body SHA extraction.
                      return null
                  }
              })()
            : autoContextRaw
    if (isRecord(parsedObj) && Array.isArray(parsedObj['commits'])) {
        for (const item of parsedObj['commits']) {
            if (typeof item === 'string' && HEX_SHA_7_40_RE.test(item.trim())) {
                return item.trim()
            }
        }
    }
    const commitMatch = COMMIT_PREFIX_SHA_RE.exec(content)
    if (commitMatch?.[1] !== undefined) return commitMatch[1]
    const fallback = COMMIT_SHA_TOKEN_RE.exec(content)
    return fallback?.[1] ?? null
}
