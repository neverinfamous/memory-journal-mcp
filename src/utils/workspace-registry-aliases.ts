/**
 * [BOUNDARY] Pure keyword-alias and bounded-regex helpers for project registry matching.
 * Must remain free of filesystem, config-loader, `yaml`, and `zod` imports so
 * Code Mode workers (`dist/worker-script.js`) bundle zero external dependencies.
 */

export const PROJECT_KEYWORD_ALIASES: Record<string, string[]> = {
    'db-mcp': [
        'sqlite',
        'sqlite3',
        'sqlite-mcp',
        'sqlite_mcp',
        'better-sqlite3',
        'better_sqlite3',
        'db-mcp',
        'db_mcp',
        'sqlite_create_view',
        'sqlite_query',
        'sqlite_exec',
        'sqlite_execute_code',
    ],
    'mysql-mcp': [
        'mysql',
        'mysql-mcp',
        'mysql_mcp',
        'mariadb',
        'mysqlsh',
        'proxysql',
        'mysql-router',
        'mysqlrouter',
        'innodb',
    ],
    'postgres-mcp': ['postgres', 'postgresql', 'postgres-mcp', 'postgres_mcp', 'pgvector'],
    'memory-journal-mcp': [
        'memory-journal',
        'memory-journal-mcp',
        'memory_journal',
        'memory_journal_mcp',
        'memoryjournal',
    ],
}

export const KEYWORD_ALIAS_TO_CANONICAL: ReadonlyMap<string, string> = (() => {
    const map = new Map<string, string>()
    for (const [canonicalKey, aliases] of Object.entries(PROJECT_KEYWORD_ALIASES)) {
        for (const alias of aliases) {
            const lower = alias.toLowerCase()
            if (!map.has(lower)) map.set(lower, canonicalKey)
        }
    }
    return map
})()

const REGEX_ESCAPE_RE = /[.*+?^${}()|[\]\\]/g
const KEY_ALIASES_CACHE_MAX = 256
const ALIAS_REGEX_CACHE_MAX = 512
const keyAliasesCache = new Map<string, readonly string[]>()
const aliasRegexCache = new Map<string, RegExp>()

function getCompiledAliasRegex(alias: string): RegExp {
    const cached = aliasRegexCache.get(alias)
    if (cached) return cached
    const escapedAlias = alias.replace(REGEX_ESCAPE_RE, '\\$&')
    const postBoundary = alias.includes('_') ? '(?:$|[^a-zA-Z0-9_-])' : '(?:$|[^a-zA-Z0-9-])'
    const preBoundary = alias.includes('_') ? '(?:^|[^a-zA-Z0-9_-])' : '(?:^|[^a-zA-Z0-9-])'
    const regex = new RegExp(`${preBoundary}${escapedAlias}${postBoundary}`)
    if (aliasRegexCache.size >= ALIAS_REGEX_CACHE_MAX) aliasRegexCache.clear()
    aliasRegexCache.set(alias, regex)
    return regex
}

export function collectAliasesForKey(key: string): readonly string[] {
    const cached = keyAliasesCache.get(key)
    if (cached) return cached

    const keyLower = key.toLowerCase()
    const derived = [keyLower, keyLower.replace(/_/g, '-'), keyLower.replace(/-/g, '_')]
    for (const suffix of ['-worker', '_worker']) {
        if (keyLower.endsWith(suffix) && keyLower.length > suffix.length) {
            const stem = keyLower.slice(0, -suffix.length)
            derived.push(stem, stem.replace(/_/g, '-'), stem.replace(/-/g, '_'))
        }
    }
    const directAliases = Object.hasOwn(PROJECT_KEYWORD_ALIASES, key)
        ? (PROJECT_KEYWORD_ALIASES[key] ?? [])
        : []
    const matchedAliases = new Set<string>([
        ...derived,
        ...directAliases.map((a) => a.toLowerCase()),
    ])
    for (const [canonicalKey, aliases] of Object.entries(PROJECT_KEYWORD_ALIASES)) {
        if (canonicalKey.toLowerCase() === keyLower) {
            for (const alias of aliases) matchedAliases.add(alias.toLowerCase())
        }
    }
    const sorted = Array.from(matchedAliases).sort((a, b) => b.length - a.length)
    if (keyAliasesCache.size >= KEY_ALIASES_CACHE_MAX) keyAliasesCache.clear()
    keyAliasesCache.set(key, sorted)
    return sorted
}

export function contentMatchesAnyAlias(contentLower: string, sortedAliases: readonly string[]): boolean {
    if (contentLower.length === 0) return false
    for (const alias of sortedAliases) {
        if (alias.length < 2) continue
        if (!contentLower.includes(alias)) continue
        if (getCompiledAliasRegex(alias).test(contentLower)) return true
    }
    return false
}
