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
    if (!auditLogPath) return undefined
    return {
        enabled: true,
        logPath: auditLogPath,
        redact: catchConfig(() => resolver.resolveBool('auditRedact', 'AUDIT_REDACT') ?? true, true),
        auditReads: catchConfig(() => resolver.resolveBool('auditReads', 'AUDIT_READS') ?? false, false),
        maxSizeBytes: catchConfig(
            () => resolver.resolveInt('auditLogMaxSize', 'AUDIT_LOG_MAX_SIZE', 1024, 1024 * 1024 * 1024) ?? 10485760,
            10485760
        ),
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
