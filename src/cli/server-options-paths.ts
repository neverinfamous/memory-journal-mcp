// [BOUNDARY] Path-list and audit-log option builders with whitespace-env and explicit-blank guards.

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

function resolveRawWithWhitespaceEnvGuard(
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

const PUBLIC_ORIGIN_ASCII_RE = /^[\x21-\x7e]+$/
const MAX_PUBLIC_ORIGIN_LENGTH = 2048

// [INVARIANT] Strip only ASCII space (0x20), never .trim(), so leading/trailing CTLs (\r, \n, \t) and non-ASCII whitespace fail PUBLIC_ORIGIN_ASCII_RE.
function stripAsciiSpaces(raw: string): string {
    let start = 0
    let end = raw.length
    while (start < end && raw.charCodeAt(start) === 0x20) start++
    while (end > start && raw.charCodeAt(end - 1) === 0x20) end--
    return raw.slice(start, end)
}

function validatePublicOriginValue(raw: unknown, label: string): string {
    if (typeof raw !== 'string') throw new Error(`Invalid ${label}: expected string URI.`)
    const trimmed = stripAsciiSpaces(raw)
    if (trimmed === '') throw new Error(`Invalid blank ${label}.`)
    if (trimmed.length > MAX_PUBLIC_ORIGIN_LENGTH) {
        throw new Error(`Invalid ${label}: exceeds ${String(MAX_PUBLIC_ORIGIN_LENGTH)} characters.`)
    }
    if (!PUBLIC_ORIGIN_ASCII_RE.test(trimmed) || /["'\\#]/.test(trimmed)) {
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

/** Validate operator-supplied OAuth publicOrigin / resource URI for RFC 9728 WWW-Authenticate header safety. */
export function resolvePublicOriginOption(resolver: ConfigResolver): string | undefined {
    if (resolver.isCliProvided('publicOrigin')) {
        const val = resolver.resolve('publicOrigin')
        if (val !== undefined) return validatePublicOriginValue(val, '--public-origin')
    }
    const rawEnv = (resolver.env ?? process.env)['PUBLIC_ORIGIN']
    if (rawEnv !== undefined && stripAsciiSpaces(rawEnv) !== '') {
        return validatePublicOriginValue(rawEnv, 'PUBLIC_ORIGIN')
    }
    if (typeof resolver.hasConfigFileKey === 'function' && resolver.hasConfigFileKey('publicOrigin')) {
        const cfgVal = resolver.resolve('publicOrigin')
        if (cfgVal !== undefined) return validatePublicOriginValue(cfgVal, 'publicOrigin in configuration file')
    }
    return undefined
}
