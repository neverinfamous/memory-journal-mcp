/**
 * Memory Journal MCP Server - Multi-Language Adversarial Audit Profile Types & Normalizers
 * [INTENT] Decouples language-specific AST/linter/runtime/security audit mechanics from the
 * universal adversarial prompt core while powering both inline overlays and `memory://help/audit/{lang}`.
 */

export const CONCRETE_AUDIT_LANGUAGES = [
    'typescript',
    'python',
    'powershell',
    'go',
    'rust',
] as const

export const AUDIT_LANGUAGES = ['auto', ...CONCRETE_AUDIT_LANGUAGES, 'polyglot'] as const

export type ConcreteAuditLanguage = (typeof CONCRETE_AUDIT_LANGUAGES)[number]
export type AuditLanguage = (typeof AUDIT_LANGUAGES)[number]
export type AuditPromptKind = 'code-quality' | 'comments' | 'performance' | 'security' | 'plan-review'

export interface LanguageAuditProfile {
    readonly id: ConcreteAuditLanguage
    readonly displayName: string
    readonly manifests: string
    readonly extensions: readonly string[]
    readonly helpUri: string
    readonly shiftLeftTooling: string
    readonly fullMarkdown: string
    readonly inlineOverlays: Readonly<Record<AuditPromptKind, string>>
}

const LANGUAGE_ALIASES: ReadonlyMap<string, AuditLanguage> = new Map<string, AuditLanguage>([
    ['auto', 'auto'],
    ['typescript', 'typescript'],
    ['ts', 'typescript'],
    ['tsx', 'typescript'],
    ['javascript', 'typescript'],
    ['js', 'typescript'],
    ['jsx', 'typescript'],
    ['mjs', 'typescript'],
    ['cjs', 'typescript'],
    ['node', 'typescript'],
    ['nodejs', 'typescript'],
    ['bun', 'typescript'],
    ['python', 'python'],
    ['py', 'python'],
    ['powershell', 'powershell'],
    ['pwsh', 'powershell'],
    ['ps', 'powershell'],
    ['ps1', 'powershell'],
    ['psm1', 'powershell'],
    ['psd1', 'powershell'],
    ['go', 'go'],
    ['golang', 'go'],
    ['rust', 'rust'],
    ['rs', 'rust'],
    ['cargo', 'rust'],
    ['polyglot', 'polyglot'],
    ['multi', 'polyglot'],
    ['all', 'polyglot'],
])

const EXTENSION_TO_LANGUAGE: ReadonlyMap<string, ConcreteAuditLanguage> = new Map<
    string,
    ConcreteAuditLanguage
>([
    ['.ts', 'typescript'],
    ['.tsx', 'typescript'],
    ['.js', 'typescript'],
    ['.jsx', 'typescript'],
    ['.mjs', 'typescript'],
    ['.cjs', 'typescript'],
    ['.mts', 'typescript'],
    ['.cts', 'typescript'],
    ['.py', 'python'],
    ['.pyi', 'python'],
    ['.ps1', 'powershell'],
    ['.psm1', 'powershell'],
    ['.psd1', 'powershell'],
    ['.go', 'go'],
    ['.rs', 'rust'],
])

const MANIFEST_BASENAME_TO_LANGUAGE: ReadonlyMap<string, ConcreteAuditLanguage> = new Map<
    string,
    ConcreteAuditLanguage
>([
    ['tsconfig.json', 'typescript'],
    ['package.json', 'typescript'],
    ['pyproject.toml', 'python'],
    ['uv.lock', 'python'],
    ['requirements.txt', 'python'],
    ['go.mod', 'go'],
    ['go.work', 'go'],
    ['cargo.toml', 'rust'],
    ['cargo.lock', 'rust'],
])

/**
 * Normalize a user-supplied `language` argument or URI segment to a canonical `AuditLanguage`.
 * Returns `undefined` for blank strings and returns the raw value when unknown so Zod fails closed.
 */
export function preprocessAuditLanguage(val: unknown): unknown {
    if (typeof val !== 'string') return val
    if (val.length > 10_000) return val
    const trimmed = val.trim().toLowerCase()
    if (trimmed === '') return undefined
    return LANGUAGE_ALIASES.get(trimmed) ?? val
}

/** Resolve a concrete language alias (e.g. `rs` -> `rust`, `golang` -> `go`) for `memory://help/audit/{lang}`. */
export function resolveConcreteAuditLanguage(raw: string): ConcreteAuditLanguage | undefined {
    const normalized = preprocessAuditLanguage(raw)
    if (
        normalized === 'typescript' ||
        normalized === 'python' ||
        normalized === 'powershell' ||
        normalized === 'go' ||
        normalized === 'rust'
    ) {
        return normalized
    }
    return undefined
}

/**
 * Deterministically infer a concrete language when `target` names a specific source file or manifest.
 * Directory or repository names return `undefined` so `auto` stack discovery runs on disk.
 */
export function inferLanguageFromTarget(rawTarget: string | undefined): ConcreteAuditLanguage | undefined {
    if (rawTarget === undefined) return undefined
    const trimmed = rawTarget.trim()
    if (trimmed === '' || trimmed === '{target}' || trimmed === '{topic}') return undefined
    const slashNormalized = trimmed.replaceAll('\\', '/')
    const lastSegment = (slashNormalized.split('/').pop() ?? '').toLowerCase()
    if (lastSegment === '') return undefined

    const manifestMatch = MANIFEST_BASENAME_TO_LANGUAGE.get(lastSegment)
    if (manifestMatch !== undefined) return manifestMatch

    const dotIdx = lastSegment.lastIndexOf('.')
    if (dotIdx <= 0) return undefined
    const ext = lastSegment.slice(dotIdx)
    return EXTENSION_TO_LANGUAGE.get(ext)
}
