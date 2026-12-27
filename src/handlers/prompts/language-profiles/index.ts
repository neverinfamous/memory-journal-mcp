/**
 * Memory Journal MCP Server - Multi-Language Adversarial Audit Profile Registry & Dispatcher
 */

import {
    CONCRETE_AUDIT_LANGUAGES,
    inferLanguageFromTarget,
    type AuditLanguage,
    type AuditPromptKind,
    type ConcreteAuditLanguage,
    type LanguageAuditProfile,
} from './types.js'
import { TYPESCRIPT_AUDIT_PROFILE } from './typescript.js'
import { PYTHON_AUDIT_PROFILE } from './python.js'
import { POWERSHELL_AUDIT_PROFILE } from './powershell.js'
import { GO_AUDIT_PROFILE } from './go.js'
import { RUST_AUDIT_PROFILE } from './rust.js'

export {
    AUDIT_LANGUAGES,
    CONCRETE_AUDIT_LANGUAGES,
    inferLanguageFromTarget,
    preprocessAuditLanguage,
    resolveConcreteAuditLanguage,
    type AuditLanguage,
    type AuditPromptKind,
    type ConcreteAuditLanguage,
    type LanguageAuditProfile,
} from './types.js'

export const LANGUAGE_PROFILE_MAP: ReadonlyMap<ConcreteAuditLanguage, LanguageAuditProfile> =
    new Map<ConcreteAuditLanguage, LanguageAuditProfile>([
        ['typescript', TYPESCRIPT_AUDIT_PROFILE],
        ['python', PYTHON_AUDIT_PROFILE],
        ['powershell', POWERSHELL_AUDIT_PROFILE],
        ['go', GO_AUDIT_PROFILE],
        ['rust', RUST_AUDIT_PROFILE],
    ])

/** Resolve explicit `language` or infer deterministically from a file/manifest `target` (default `'auto'`). */
export function resolveEffectiveAuditLanguage(
    explicitLanguage: AuditLanguage | undefined,
    rawTarget: string | undefined
): AuditLanguage {
    if (explicitLanguage !== undefined && explicitLanguage !== 'auto') {
        return explicitLanguage
    }
    return inferLanguageFromTarget(rawTarget) ?? 'auto'
}

/**
 * Render the modular language guidance section for an adversarial audit or plan-review prompt.
 * - `auto`: compact Step 0 manifest-detection table pointing to `memory://help/audit/{lang}` + host skills.
 * - `polyglot`: multi-language loading directive for mixed-language repositories.
 * - Concrete language: inlines that language's targeted audit overlay + `memory://help/audit/{lang}` link.
 */
export function buildAuditLanguageSection(
    kind: AuditPromptKind,
    explicitLanguage: AuditLanguage | undefined,
    rawTarget: string | undefined
): string {
    const effective = resolveEffectiveAuditLanguage(explicitLanguage, rawTarget)
    const indent = kind === 'plan-review' ? '' : '   '

    if (effective === 'auto') {
        const subagentNote =
            kind === 'plan-review'
                ? 'and apply applicable gates in the plan.'
                : 'and pass applicable gates to spawned subagents.'
        return `${indent}- **Language & Stack Profile (\`auto\` Discovery)**: Detect the target's active language(s) from root manifests/extensions, read \`memory://help/audit/{lang}\` for each detected language (and load matching host \`<lang>\` skills when available), ${subagentNote}
${indent}  - *Manifest map*: \`tsconfig.json\`/\`package.json\` -> \`typescript\`; \`pyproject.toml\`/\`uv.lock\`/\`requirements.txt\` -> \`python\`; \`*.ps1\`/\`*.psm1\`/\`*.psd1\` -> \`powershell\`; \`go.mod\`/\`go.work\` -> \`go\`; \`Cargo.toml\` -> \`rust\`.`
    }

    if (effective === 'polyglot') {
        const uris = CONCRETE_AUDIT_LANGUAGES.map((l) => `\`memory://help/audit/${l}\``).join(', ')
        const tail =
            kind === 'plan-review'
                ? 'before finalizing, applying each language\'s key invariants and verification gates.'
                : 'before auditing, partitioning by language and applying each language\'s AST and shift-left rules.'
        return `${indent}- **Language & Stack Profile (\`polyglot\`)**: Detect every language present (TS/JS, Python, PowerShell, Go, Rust) and read ${uris} (+ available host skills) ${tail}`
    }

    const profile = LANGUAGE_PROFILE_MAP.get(effective)
    if (profile === undefined) {
        throw new Error(`Unsupported audit language: ${effective}`)
    }
    if (!Object.hasOwn(profile.inlineOverlays, kind)) {
        throw new Error(`Unsupported audit prompt kind: ${kind}`)
    }
    return `${indent}${profile.inlineOverlays[kind]}`
}
