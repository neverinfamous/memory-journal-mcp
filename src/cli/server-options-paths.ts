// [BOUNDARY] Path-list, audit-log, HTTP-header URI (publicOrigin/oauthIssuer/oauthJwksUri), and CORS-origin option builders with whitespace-env and explicit-blank guards.

import type { AuditConfig } from '../audit/index.js'
import type { ConfigResolver } from '../utils/config-resolver.js'
import { resolveAuditLogEnvKey, type CatchConfig } from './server-options-groups.js'
import { parseAdditionalTeamDbsOption, parseAllowedIoRootsOption } from './server-options-parsers.js'
import { isSafeCliPath } from '../utils/config-file-safety.js'

function parseAuditLogPathOption(val: unknown): string {
    if (typeof val !== 'string') {
        throw new Error(`Invalid --audit-log: expected string path, got ${typeof val}.`)
    }
    if (val !== 'stderr' && val.trim() !== '' && !isSafeCliPath(val)) {
        throw new Error('Invalid unsafe --audit-log path.')
    }
    const trimmed = val.trim()
    if (trimmed === '') {
        throw new Error('Invalid blank --audit-log path.')
    }
    return trimmed
}

export function buildAuditConfigOption(
    resolver: ConfigResolver,
    catchConfig: CatchConfig
): AuditConfig | undefined {
    const auditLogEnvKey = resolveAuditLogEnvKey(resolver.env ?? process.env)
    const auditLogPath = catchConfig(
        () => resolver.resolve<string>('auditLog', auditLogEnvKey, parseAuditLogPathOption),
        undefined
    )
    const redact = catchConfig(() => resolver.resolveBool('auditRedact', 'AUDIT_REDACT') ?? true, true)
    const auditReads = catchConfig(() => resolver.resolveBool('auditReads', 'AUDIT_READS') ?? false, false)
    const maxSizeBytes = catchConfig(
        () => resolver.resolveInt('auditLogMaxSize', 'AUDIT_LOG_MAX_SIZE', 1024, 1024 * 1024 * 1024) ?? 10485760,
        10485760
    )
    if (!auditLogPath) return undefined
    return {
        enabled: true,
        logPath: auditLogPath,
        redact,
        auditReads,
        maxSizeBytes,
    }
}

export function resolveRawWithWhitespaceEnvGuard(
    resolver: ConfigResolver,
    key: string,
    envKey: string
): unknown {
    if (!resolver.isCliProvided(key)) {
        const rawEnv = (resolver.env ?? process.env)[envKey]
        if (rawEnv !== undefined && rawEnv !== '' && rawEnv.trim() === '') {
            return rawEnv
        }
    }
    return resolver.resolve(key, envKey)
}

function hasExplicitCliOrConfigWithoutEnv(
    resolver: ConfigResolver,
    key: string,
    envKey: string
): boolean {
    if (resolver.isCliProvided(key)) return true
    const rawEnv = (resolver.env ?? process.env)[envKey]
    if (rawEnv !== undefined && rawEnv !== '') return true
    return resolver.hasConfigFileKey(key)
}

export function buildPathListOptionsGroup(
    resolver: ConfigResolver,
    catchConfig: CatchConfig
): {
    additionalTeamDbs: Record<string, string> | undefined
    allowedIoRoots: string[] | undefined
} {
    return {
        additionalTeamDbs: catchConfig(
            () =>
                parseAdditionalTeamDbsOption(
                    resolveRawWithWhitespaceEnvGuard(
                        resolver,
                        'additionalTeamDbs',
                        'ADDITIONAL_TEAM_DBS'
                    ),
                    {
                        rejectBlank: hasExplicitCliOrConfigWithoutEnv(
                            resolver,
                            'additionalTeamDbs',
                            'ADDITIONAL_TEAM_DBS'
                        ),
                    }
                ),
            undefined
        ),
        allowedIoRoots: catchConfig(
            () =>
                parseAllowedIoRootsOption(
                    resolveRawWithWhitespaceEnvGuard(
                        resolver,
                        'allowedIoRoots',
                        'ALLOWED_IO_ROOTS'
                    ),
                    {
                        rejectBlank: hasExplicitCliOrConfigWithoutEnv(
                            resolver,
                            'allowedIoRoots',
                            'ALLOWED_IO_ROOTS'
                        ),
                    }
                ),
            undefined
        ),
    }
}

const HTTP_HEADER_URI_ASCII_RE = /^[\x21-\x7e]+$/
const HTTP_HEADER_URI_FORBIDDEN_RE = /["'\\#]/
const MAX_HTTP_HEADER_URI_LENGTH = 2048
const MAX_CORS_ORIGINS_RAW_LENGTH = 4096
const MAX_CORS_ORIGINS_COUNT = 64

// [INVARIANT] Strip only ASCII space (0x20), never .trim(), so leading/trailing CTLs (\r, \n, \t) and non-ASCII whitespace fail HTTP_HEADER_URI_ASCII_RE.
function stripAsciiSpaces(raw: string): string {
    let start = 0
    let end = raw.length
    while (start < end && raw.charCodeAt(start) === 0x20) start++
    while (end > start && raw.charCodeAt(end - 1) === 0x20) end--
    return raw.slice(start, end)
}

function validateHttpHeaderUriValue(raw: unknown, label: string): string {
    if (typeof raw !== 'string') throw new Error(`Invalid ${label}: expected string URI.`)
    const trimmed = stripAsciiSpaces(raw)
    if (trimmed === '') throw new Error(`Invalid blank ${label}.`)
    if (trimmed.length > MAX_HTTP_HEADER_URI_LENGTH) {
        throw new Error(`Invalid ${label}: exceeds ${String(MAX_HTTP_HEADER_URI_LENGTH)} characters.`)
    }
    if (!HTTP_HEADER_URI_ASCII_RE.test(trimmed) || HTTP_HEADER_URI_FORBIDDEN_RE.test(trimmed)) {
        throw new Error(`Invalid ${label}: must be printable non-whitespace ASCII without quotes, backslashes, or fragments.`)
    }
    let parsed: URL
    try { parsed = new URL(trimmed) } catch {
        throw new Error(`Invalid ${label}: must be an absolute http(s) URL.`)
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`Invalid ${label}: scheme must be http: or https:.`)
    }
    if (parsed.username !== '' || parsed.password !== '' || parsed.hash !== '') {
        throw new Error(`Invalid ${label}: userinfo and # fragments are forbidden.`)
    }
    return trimmed
}

function resolveHttpHeaderUriOption(
    resolver: ConfigResolver,
    key: string,
    cliFlag: string,
    envKey: string
): string | undefined {
    if (resolver.isCliProvided(key)) {
        const val = resolver.resolve(key)
        if (val !== undefined) return validateHttpHeaderUriValue(val, cliFlag)
    }
    const rawEnv = (resolver.env ?? process.env)[envKey]
    if (rawEnv !== undefined && rawEnv !== '') {
        return validateHttpHeaderUriValue(rawEnv, envKey)
    }
    if (typeof resolver.hasConfigFileKey === 'function' && resolver.hasConfigFileKey(key)) {
        const cfgVal = resolver.resolve(key)
        if (cfgVal !== undefined) return validateHttpHeaderUriValue(cfgVal, `${key} in configuration file`)
    }
    return undefined
}

/** Validate operator-supplied OAuth publicOrigin / resource URI for RFC 9728 WWW-Authenticate header safety. */
export function resolvePublicOriginOption(resolver: ConfigResolver): string | undefined {
    return resolveHttpHeaderUriOption(resolver, 'publicOrigin', '--public-origin', 'PUBLIC_ORIGIN')
}

/** Validate operator-supplied OAuth issuer URL eagerly across CLI, env, and config file. */
export function resolveOAuthIssuerOption(resolver: ConfigResolver): string | undefined {
    return resolveHttpHeaderUriOption(resolver, 'oauthIssuer', '--oauth-issuer', 'OAUTH_ISSUER')
}

/** Validate operator-supplied OAuth JWKS URI eagerly across CLI, env, and config file. */
export function resolveOAuthJwksUriOption(resolver: ConfigResolver): string | undefined {
    return resolveHttpHeaderUriOption(resolver, 'oauthJwksUri', '--oauth-jwks-uri', 'OAUTH_JWKS_URI')
}

function normalizeCorsOriginSegment(raw: string, label: string): string {
    const trimmed = stripAsciiSpaces(raw)
    if (trimmed === '' || trimmed === '*') return trimmed
    return validateHttpHeaderUriValue(trimmed, label)
}

function parseCorsOriginsValue(
    raw: unknown,
    label: string,
    allowEmptyAsEmptyArray: boolean
): string[] {
    if (typeof raw === 'string') {
        if (raw.length > MAX_CORS_ORIGINS_RAW_LENGTH) {
            throw new Error(
                `Invalid ${label}: value exceeds maximum length of ${String(MAX_CORS_ORIGINS_RAW_LENGTH)} characters.`
            )
        }
        if (raw === '' && allowEmptyAsEmptyArray) return []
        if (stripAsciiSpaces(raw) === '') {
            throw new Error(`Invalid ${label}: value cannot be empty or whitespace.`)
        }
        const list: string[] = []
        for (const segment of raw.split(',')) {
            const trimmed = stripAsciiSpaces(segment)
            if (trimmed === '') continue
            if (list.length >= MAX_CORS_ORIGINS_COUNT) {
                throw new Error(
                    `Invalid ${label}: exceeds maximum of ${String(MAX_CORS_ORIGINS_COUNT)} origins.`
                )
            }
            list.push(trimmed === '*' ? trimmed : validateHttpHeaderUriValue(trimmed, label))
        }
        if (list.length === 0) {
            throw new Error(`Invalid ${label}: value cannot be empty or whitespace.`)
        }
        return list
    }
    if (Array.isArray(raw)) {
        if (raw.length === 0 && allowEmptyAsEmptyArray) return []
        if (raw.length > MAX_CORS_ORIGINS_COUNT) {
            throw new Error(
                `Invalid ${label}: exceeds maximum of ${String(MAX_CORS_ORIGINS_COUNT)} origins.`
            )
        }
        const list = raw
            .map((item) => {
                if (typeof item !== 'string') {
                    throw new Error(`Invalid ${label}: entries must be strings.`)
                }
                if (item.length > MAX_CORS_ORIGINS_RAW_LENGTH) {
                    throw new Error(
                        `Invalid ${label}: exceeds maximum length of ${String(MAX_CORS_ORIGINS_RAW_LENGTH)} characters.`
                    )
                }
                return normalizeCorsOriginSegment(item, label)
            })
            .filter(Boolean)
        if (list.length === 0) {
            throw new Error(`Invalid ${label}: value cannot be empty or whitespace.`)
        }
        return list
    }
    throw new Error(`Invalid ${label}: expected string or string array.`)
}

/** Validate operator-supplied CORS origins eagerly across CLI, env, and config file. */
export function resolveCorsOriginsOption(resolver: ConfigResolver): string[] | undefined {
    if (resolver.isCliProvided('corsOrigin')) {
        const cliVal = resolver.resolve('corsOrigin')
        if (cliVal !== undefined) return parseCorsOriginsValue(cliVal, '--cors-origin', false)
    }
    const rawCorsEnv = (resolver.env ?? process.env)['CORS_ORIGIN']
    if (rawCorsEnv !== undefined && rawCorsEnv !== '') {
        return parseCorsOriginsValue(rawCorsEnv, 'CORS_ORIGIN', false)
    }
    if (typeof resolver.hasConfigFileKey === 'function' && resolver.hasConfigFileKey('corsOrigin')) {
        const cfgVal = resolver.resolve('corsOrigin')
        if (cfgVal !== undefined) {
            return parseCorsOriginsValue(cfgVal, 'corsOrigin in configuration file', true)
        }
    }
    const rawAmbientEnv = (resolver.env ?? process.env)['MCP_CORS_ORIGIN']
    if (rawAmbientEnv !== undefined && rawAmbientEnv !== '') {
        return parseCorsOriginsValue(rawAmbientEnv, 'MCP_CORS_ORIGIN', false)
    }
    return undefined
}
