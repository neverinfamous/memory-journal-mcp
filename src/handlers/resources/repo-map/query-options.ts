/**
 * Repo Map — Query Parameter Parsing & Validation
 *
 * [INTENT] Strictly validates `memory://repo-map/{+repo}` query options (`path`, `depth`,
 * `max_entries`, `include_git`, `include_anchors`) with fail-closed `InvalidParams` errors.
 * [BOUNDARY] `memory://repo-map` is stateless and explicitly rejects `pin_session` with guidance.
 */

import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'

import { parseCanonicalPositiveInt } from '../../../utils/safe-positive-int.js'
import { sanitizeDisplayIdentifier } from '../fencing-helpers.js'
import { parseAllowedResourceQuery } from '../shared.js'
import { validateRelativeSegments } from './scanner.js'
import {
    DEFAULT_REPO_MAP_DEPTH,
    DEFAULT_REPO_MAP_MAX_ENTRIES,
    MAX_REPO_MAP_DEPTH,
    MAX_REPO_MAP_MAX_ENTRIES,
    MIN_REPO_MAP_DEPTH,
    MIN_REPO_MAP_MAX_ENTRIES,
    type RepoMapQueryOptions,
} from './types.js'

const ALLOWED_REPO_MAP_QUERY_KEYS = new Set([
    'path',
    'depth',
    'max_entries',
    'include_git',
    'include_anchors',
])

function parseStrictIntParam(
    params: URLSearchParams,
    key: string,
    fallback: number,
    min: number,
    max: number
): number {
    const raw = params.get(key)
    if (raw === null) return fallback
    const trimmed = raw.trim()
    const parsed = /^[1-9]\d*$/.test(trimmed) ? parseCanonicalPositiveInt(trimmed) : undefined
    if (parsed === undefined || parsed < min || parsed > max) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            `Invalid '${key}' query parameter '${sanitizeDisplayIdentifier(raw, 64)}': expected an integer between ${String(min)} and ${String(max)}.`
        )
    }
    return parsed
}

function parseStrictBoolParam(
    params: URLSearchParams,
    key: string,
    fallback: boolean
): boolean {
    const raw = params.get(key)
    if (raw === null) return fallback
    const lower = raw.trim().toLowerCase()
    if (lower === 'true') return true
    if (lower === 'false') return false
    throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Invalid '${key}' query parameter '${sanitizeDisplayIdentifier(raw, 64)}': expected 'true' or 'false'.`
    )
}

export function parseRepoMapQueryOptions(uri: string): RepoMapQueryOptions {
    const params = parseAllowedResourceQuery(
        uri,
        ALLOWED_REPO_MAP_QUERY_KEYS,
        'memory://repo-map',
        (key) =>
            key === 'pin_session'
                ? ' memory://repo-map is stateless (never pins session scope); omit pin_session.'
                : ''
    )
    if (params.size === 0) {
        return {
            subpath: undefined,
            depth: DEFAULT_REPO_MAP_DEPTH,
            maxEntries: DEFAULT_REPO_MAP_MAX_ENTRIES,
            includeGit: true,
            includeAnchors: true,
        }
    }
    const rawPath = params.get('path')
    let validatedSubpath: string | undefined
    if (rawPath !== null) {
        if (rawPath.trim() === '') {
            throw new ProtocolError(
                ProtocolErrorCode.InvalidParams,
                "Invalid 'path' query parameter: expected a non-empty relative repository subpath."
            )
        }
        const pathCheck = validateRelativeSegments(rawPath)
        if (pathCheck.kind === 'error') {
            throw new ProtocolError(ProtocolErrorCode.InvalidParams, pathCheck.error)
        }
        validatedSubpath = pathCheck.kind === 'segments' ? pathCheck.normalized : undefined
    }
    return {
        subpath: validatedSubpath,
        depth: parseStrictIntParam(
            params,
            'depth',
            DEFAULT_REPO_MAP_DEPTH,
            MIN_REPO_MAP_DEPTH,
            MAX_REPO_MAP_DEPTH
        ),
        maxEntries: parseStrictIntParam(
            params,
            'max_entries',
            DEFAULT_REPO_MAP_MAX_ENTRIES,
            MIN_REPO_MAP_MAX_ENTRIES,
            MAX_REPO_MAP_MAX_ENTRIES
        ),
        includeGit: parseStrictBoolParam(params, 'include_git', true),
        includeAnchors: parseStrictBoolParam(params, 'include_anchors', true),
    }
}
