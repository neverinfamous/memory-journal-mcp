/**
 * Fail-closed allowlist for `.env` / `secrets.env` keys loaded by `ConfigResolver`.
 * [INTENT] Prevents untrusted working-directory `.env` files from injecting dangerous
 * subprocess, git, TLS, proxy, linker, or shell control variables into `process.env`.
 */

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

const ALLOWED_DOTENV_PREFIXES = [
    'MJ_',
    'MCP_',
    'MEMORY_JOURNAL_',
    'DB_',
    'TEAM_',
    'TEST_DB_',
    'TEST_TEAM_DB_',
    'GITHUB_',
    'OAUTH_',
    'AUDIT_',
    'METRICS_',
    'BRIEFING_',
    'CODEMODE_',
    'CODE_MODE_',
    'PRUNE_',
    'STALENESS_',
    'EMBEDDING_',
    'SQLCIPHER_',
] as const

const ALLOWED_DOTENV_KEYS = new Set([
    'ALLOWED_IO_ROOTS',
    'ADDITIONAL_TEAM_DBS',
    'ARCHIVE_OLDER_THAN_DAYS',
    'AUTO_REBUILD_INDEX',
    'AUTO_UPGRADE_VECTORS',
    'CORS_ORIGIN',
    'DEBUG',
    'DEFAULT_PROJECT_NUMBER',
    'DEFAULT_WORKSPACE_ID',
    'DEFAULT_ORG',
    'DISABLE_ISSUE_LOGGING',
    'HARD_DELETE_OLDER_THAN_DAYS',
    'HOST',
    'INSTRUCTION_LEVEL',
    'LOG_LEVEL',
    'MAX_TOOL_INPUT_ELEMENTS',
    'PERSIST_METRICS',
    'PORT',
    'PROJECT_REGISTRY',
    'PUBLIC_ORIGIN',
    'READ_CONCURRENCY',
    'REDIS_URL',
    'RULES_FILE_PATH',
    'SKILLS_DIR_PATH',
    'STATELESS',
    'TOOL_FILTER',
    'TRANSPORT',
    'TRUST_PROXY',
])

export function isAllowedDotenvKey(key: string): boolean {
    if (!ENV_KEY_RE.test(key)) return false
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') return false
    const upper = key.toUpperCase()
    if (ALLOWED_DOTENV_KEYS.has(upper)) return true
    return ALLOWED_DOTENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
}
