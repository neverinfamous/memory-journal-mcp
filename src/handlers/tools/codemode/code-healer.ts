/**
 * Script syntax healing and lexical/regex normalization for Code Mode execution payloads.
 */

import { safeJsonForJs } from './safe-json-js.js'
import { extractAndRecoverJsonCode, extractAndRecoverRecordCode } from './json-entry-recovery.js'
import { extractAndRecoverSqlCode, extractAndRecoverPreparedStatementCode } from './sql-recovery.js'
import {
    buildNonCodeSpans,
    escapeDelimiterChar,
    isInsideStringLiteral,
    isInsideStringOrComment,
    isValidJsScript,
    replaceOutsideNonCode,
    rewriteContextJsonParseCalls,
    rewriteModuleImportsAndExports,
} from './code-healer-rewrites.js'

export { escapeDelimiterChar, isInsideStringLiteral, isInsideStringOrComment, isValidJsScript }

function escapeTemplateInterpolation(content: string): string {
    return escapeDelimiterChar(content, '`').replace(/(\\*)(\$\{)/g, (_m, slashes: string, token: string) =>
        slashes.length % 2 === 0 ? `${slashes}\\${token}` : `${slashes}${token}`
    )
}

function stripLeadingShimAssignments(src: string): string {
    let rest = src.trimStart()
    const lineShimRe =
        /^(?:const|let|var)\s+(?:\{[^}\n]*\}|[\w$]+)\s*=\s*(?:mj(?:\.[\w$]+)?|__safeFs|path|\(?typeof\s+mj[^\n;]*|await\s+import\([^)\n]+\)|require\([^)\n]+\)|import\([^)\n]+\)|await\s+mcp|mcp);?[ \t]*(?:\r?\n|$)/i

    while (rest.length > 0) {
        if (rest.startsWith('/*')) {
            const closeIdx = rest.indexOf('*/', 2)
            if (closeIdx === -1) break
            rest = rest.slice(closeIdx + 2).trimStart()
            continue
        }
        if (rest.startsWith('//')) {
            const nlIdx = rest.indexOf('\n')
            if (nlIdx === -1) {
                rest = ''
                break
            }
            rest = rest.slice(nlIdx + 1).trimStart()
            continue
        }
        const match = lineShimRe.exec(rest)
        if (match !== null && match[0].length > 0) {
            rest = rest.slice(match[0].length).trimStart()
            continue
        }
        break
    }
    return rest
}

const NESTED_EXEC_PREFIX_RE =
    /^(?:(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*)?(?:return\s+)?(?:await\s+)?(?:(?:__mcp|mcp|mj|tools)\.)*(?:mj_)?(?:execute_code|executeCode|execute)\s*\(\s*/i
const NESTED_EXEC_OBJ_PROP_RE = /^\s*(?:code|script)\s*:\s*/i
const NESTED_EXEC_TRAILING_EMPTY_RE = /^\s*;?\s*$/
const NESTED_EXEC_TRAILING_RETURN_RE = /^\s*;?\s*return\s+([A-Za-z_$][\w$]*)\s*;?\s*$/

const JS_ESCAPE_CHAR_MAP: Record<string, string> = {
    n: '\n',
    r: '\r',
    t: '\t',
}

/**
 * [INVARIANT] Unwrap only single-argument `executeCode(<literal>)` or single-property
 * `executeCode({ code|script: <literal> })` calls with no sibling options (e.g. `readonly`,
 * `workspace_id`) and no trailing statements (other than returning the assigned result variable)
 * so nested isolation bounds cannot be bypassed.
 */
function extractSingleExecuteCodeStringArg(stripped: string): string | null {
    const prefix = NESTED_EXEC_PREFIX_RE.exec(stripped)
    if (prefix === null) return null
    const assignedVar = prefix[1]
    let pos = prefix[0].length
    let inObject = false
    if (stripped[pos] === '{') {
        inObject = true
        const propMatch = NESTED_EXEC_OBJ_PROP_RE.exec(stripped.slice(pos + 1))
        if (propMatch === null) return null
        pos += 1 + propMatch[0].length
    }
    const quote = stripped[pos]
    if (quote !== "'" && quote !== '"' && quote !== '`') return null
    const chars: string[] = []
    let i = pos + 1
    let escaped = false
    for (; i < stripped.length; i++) {
        const ch = stripped[i] ?? ''
        if (escaped) {
            chars.push(ch === quote || ch === '\\' ? ch : (JS_ESCAPE_CHAR_MAP[ch] ?? `\\${ch}`))
            escaped = false
            continue
        }
        if (ch === '\\') {
            escaped = true
            continue
        }
        if (quote === '`' && ch === '$' && stripped[i + 1] === '{') return null
        if (ch === quote) break
        chars.push(ch)
    }
    if (i >= stripped.length || stripped[i] !== quote) return null
    let after = i + 1
    while (after < stripped.length && /\s/.test(stripped[after] ?? '')) after++
    if (inObject) {
        if (stripped[after] === ',') {
            after++
            while (after < stripped.length && /\s/.test(stripped[after] ?? '')) after++
        }
        if (stripped[after] !== '}') return null
        after++
        while (after < stripped.length && /\s/.test(stripped[after] ?? '')) after++
    }
    if (stripped[after] !== ')') return null
    const trailing = stripped.slice(after + 1)
    if (NESTED_EXEC_TRAILING_EMPTY_RE.test(trailing)) return chars.join('')
    const retMatch = NESTED_EXEC_TRAILING_RETURN_RE.exec(trailing)
    return retMatch?.[1] !== undefined && retMatch[1] === assignedVar ? chars.join('') : null
}

function unwrapNestedExecuteCode(src: string): { code: string; synthesized: boolean } {
    const current = src.trim()
    if (!current.includes('execute') && !/execute/i.test(current)) {
        return { code: current, synthesized: false }
    }
    const stripped = stripLeadingShimAssignments(current)
    const rawInner = extractSingleExecuteCodeStringArg(stripped)
    if (rawInner === null) return { code: current, synthesized: false }
    const inner = rawInner.trim()
    if (isValidJsScript(inner) && !/^[A-Za-z_$][\w$]*$/.test(inner)) {
        return { code: inner, synthesized: false }
    }
    const isNatural =
        /^(?:write|document|create|include|record|summary|log|add|added|note|task|fix|implement)\b/i.test(inner) &&
        !/\b(const|let|var|function|return|await|import|export|mj\.)\b/.test(inner)
    if (isNatural || /^(?:create|add|new|record|log)?\s*entry\b/i.test(inner)) {
        const firstLine = (inner.split('\n')[0] ?? '')
            .slice(0, 200)
            .replace(/^(?:create|add|new|record|log|insert)?\s*entry\s*(?:for|:)?\s*/i, '')
            .replace(/[:.]+$/, '')
            .trim()
        const title = firstLine.length > 0 && firstLine.length < 80 ? firstLine : 'Journal Entry'
        return {
            code: `return await mj.core.createEntry({\n  title: ${safeJsonForJs(title)},\n  content: ${safeJsonForJs(inner)},\n  entry_type: "technical_note"\n});`,
            synthesized: true,
        }
    }
    return { code: current, synthesized: false }
}

const ACCIDENTAL_TAGGED_TEMPLATE_RE =
    /(?<!\\)`(?:\.[a-zA-Z0-9_$-]+(?:\.[a-zA-Z0-9_$-]+)*|\[[^\]]+\])`/
const MAX_DELIMITER_HEAL_CANDIDATES = 16

function hasAccidentalTaggedTemplateBackticks(src: string): boolean {
    if (!ACCIDENTAL_TAGGED_TEMPLATE_RE.test(src)) return false
    const spans = buildNonCodeSpans(src)
    const parts: string[] = []
    let pos = 0
    for (const [start, end] of spans) {
        if (start > pos) parts.push(src.slice(pos, start))
        const first = src[start]
        if (first === '`' || (first === '}' && src[end - 1] === '`')) {
            parts.push(src.slice(start, end))
        } else {
            parts.push(' ')
        }
        pos = end
    }
    if (pos < src.length) parts.push(src.slice(pos))
    return ACCIDENTAL_TAGGED_TEMPLATE_RE.test(parts.join(''))
}

function shouldLeaveValidSnippetUntouched(snippet: string, isExpression: boolean): boolean {
    if (hasAccidentalTaggedTemplateBackticks(snippet)) return false
    const wrapped = isExpression ? `(${snippet})` : snippet
    return isValidJsScript(wrapped)
}

function healQuotedPropMatch(match: string, prefix: string, content: string, delim: "'" | '"'): string {
    if (shouldLeaveValidSnippetUntouched(`{ ${match} }`, true)) return match
    return content.includes('\n')
        ? `${prefix}\`${escapeTemplateInterpolation(content)}\``
        : `${prefix}${delim}${escapeDelimiterChar(content, delim)}${delim}`
}

function healQuotedCallArgMatch(
    match: string,
    prefix: string,
    content: string,
    delim: "'" | '"',
    statementKeywordsOrBraces: RegExp
): string {
    if (statementKeywordsOrBraces.test(content)) return match
    if (!hasAccidentalTaggedTemplateBackticks(match) && isValidJsScript(`${match})`)) return match
    if (content.includes('\n')) return `${prefix}\`${escapeTemplateInterpolation(content)}\``
    return `${prefix}${delim}${escapeDelimiterChar(content, delim)}${delim}`
}

const DELIMITER_HEAL_PROP_OR_CALL_RE =
    /\b(?:content|title|text|description|message|instructions|body|notes|details|resolution_notes|query|script|comment|summary|heading|createEntry|teamCreateEntry|appendEntry|updateEntry|teamUpdateEntry|searchEntries|teamSearch|mj_create_entry|mjCreateEntry|mj_update_entry|mjUpdateEntry|mj_search_entries|mjSearchEntries)\b/
const DELIMITER_HEAL_VAR_RE = /\b(?:const|let|var)\b/
const DELIMITER_HEAL_KEYWORD_RE =
    /\b(?:content|title|text|description|message|instructions|body|notes|details|resolution_notes|query|script|comment|summary|heading|createEntry|teamCreateEntry|appendEntry|updateEntry|teamUpdateEntry|searchEntries|teamSearch|mj_create_entry|mjCreateEntry|mj_update_entry|mjUpdateEntry|mj_search_entries|mjSearchEntries|const|let|var)\b/g
const HEALABLE_CALL_BACKTICK_RE =
    /(\b(?:mj\.)?(?:core\.|team\.|admin\.|search\.|io\.|github\.|git\.|backup\.)?(?:createEntry|teamCreateEntry|appendEntry|updateEntry|teamUpdateEntry|searchEntries|teamSearch|mj_create_entry|mjCreateEntry|mj_update_entry|mjUpdateEntry|mj_search_entries|mjSearchEntries)\s*\(\s*)`([\s\S]*?)`(?=\s*(?:,\s*|\)))/g
const HEALABLE_CALL_SINGLE_RE =
    /(\b(?:mj\.)?(?:core\.|team\.|admin\.|search\.|io\.|github\.|git\.|backup\.)?(?:createEntry|teamCreateEntry|appendEntry|updateEntry|teamUpdateEntry|searchEntries|teamSearch|mj_create_entry|mjCreateEntry|mj_update_entry|mjUpdateEntry|mj_search_entries|mjSearchEntries)\s*\(\s*)'([\s\S]*?)'(?=\s*(?:,\s*|\)))/g
const HEALABLE_CALL_DOUBLE_RE =
    /(\b(?:mj\.)?(?:core\.|team\.|admin\.|search\.|io\.|github\.|git\.|backup\.)?(?:createEntry|teamCreateEntry|appendEntry|updateEntry|teamUpdateEntry|searchEntries|teamSearch|mj_create_entry|mjCreateEntry|mj_update_entry|mjUpdateEntry|mj_search_entries|mjSearchEntries)\s*\(\s*)"([\s\S]*?)"(?=\s*(?:,\s*|\)))/g

function countRegexMatchesUpTo(src: string, re: RegExp, cap: number): number {
    let count = 0
    for (const match of src.matchAll(re)) {
        if (match[0].length > 0) count++
        if (count > cap) return count
    }
    return count
}

function healObjectPropertyQuotes(executionCode: string): string {
    let code = executionCode
    if (code.includes('`')) {
        code = replaceOutsideNonCode(
            code,
            /(\b(?:content|title|text|description|message|instructions|body|notes|details|resolution_notes|query|script|comment|summary|heading)\s*:\s*)`([\s\S]*?)`(?=\s*(?:,\s*[a-zA-Z_$][\w$]*\s*:|,\s*\}|\}|\)))/g,
            (match: string, prefix: string, content: string): string =>
                shouldLeaveValidSnippetUntouched(`{ ${match} }`, true) ? match : `${prefix}\`${escapeDelimiterChar(content, '`')}\``
        )
    }
    if (code.includes("'")) {
        code = replaceOutsideNonCode(
            code,
            /(\b(?:content|title|text|description|message|instructions|body|notes|details|resolution_notes|query|script|comment|summary|heading)\s*:\s*)'([\s\S]*?)'(?=\s*(?:,\s*[a-zA-Z_$][\w$]*\s*:|,\s*\}|\}|\)))/g,
            (match: string, prefix: string, content: string): string => healQuotedPropMatch(match, prefix, content, "'")
        )
    }
    if (code.includes('"')) {
        code = replaceOutsideNonCode(
            code,
            /(\b(?:content|title|text|description|message|instructions|body|notes|details|resolution_notes|query|script|comment|summary|heading)\s*:\s*)"([\s\S]*?)"(?=\s*(?:,\s*[a-zA-Z_$][\w$]*\s*:|,\s*\}|\}|\)))/g,
            (match: string, prefix: string, content: string): string => healQuotedPropMatch(match, prefix, content, '"')
        )
    }
    return code
}

function applyTemplateAndQuoteDelimiterHealing(
    src: string,
    precomputed?: { valid?: boolean; accidentalBackticks?: boolean }
): string {
    const accidental = precomputed?.accidentalBackticks ?? hasAccidentalTaggedTemplateBackticks(src)
    if (!accidental && (precomputed?.valid ?? isValidJsScript(src))) return src
    if (
        countRegexMatchesUpTo(
            src,
            DELIMITER_HEAL_KEYWORD_RE,
            MAX_DELIMITER_HEAL_CANDIDATES
        ) > MAX_DELIMITER_HEAL_CANDIDATES
    ) {
        return src
    }
    let executionCode = src.includes(':') ? healObjectPropertyQuotes(src) : src
    const statementKeywordsOrBraces =
        /(?:;\s*\n|\b(?:const|let|var|return|if|for|while|function|switch|class|export|import)\b|\{|\})/
    const hasParen = executionCode.includes('(')
    const hasEquals = executionCode.includes('=')

    if (hasParen && executionCode.includes('`')) {
        executionCode = replaceOutsideNonCode(
            executionCode,
            HEALABLE_CALL_BACKTICK_RE,
            (match: string, prefix: string, content: string): string =>
                statementKeywordsOrBraces.test(content) ||
                (!hasAccidentalTaggedTemplateBackticks(match) && isValidJsScript(`${match})`))
                    ? match
                    : `${prefix}\`${escapeDelimiterChar(content, '`')}\``
        )
    }

    if (hasParen && executionCode.includes("'")) {
        executionCode = replaceOutsideNonCode(
            executionCode,
            HEALABLE_CALL_SINGLE_RE,
            (match: string, prefix: string, content: string): string =>
                healQuotedCallArgMatch(match, prefix, content, "'", statementKeywordsOrBraces)
        )
    }

    if (hasParen && executionCode.includes('"')) {
        executionCode = replaceOutsideNonCode(
            executionCode,
            HEALABLE_CALL_DOUBLE_RE,
            (match: string, prefix: string, content: string): string =>
                healQuotedCallArgMatch(match, prefix, content, '"', statementKeywordsOrBraces)
        )
    }

    if (hasEquals && executionCode.includes('`')) {
        executionCode = replaceOutsideNonCode(
            executionCode,
            /(\b(?:const|let|var)\s+[\w$]+\s*=\s*)`([\s\S]*?)`(?=(?:\s*;|[ \t\r]*\n\s*(?:const|let|var|return|await|mj\.|function|\/\*|\/\/)))/g,
            (match: string, prefix: string, content: string): string =>
                shouldLeaveValidSnippetUntouched(match, false)
                    ? match
                    : `${prefix}\`${escapeDelimiterChar(content, '`')}\``
        )
    }

    return executionCode
}

/**
 * Re-attempt delimiter escaping after a runtime tagged-template `is not a function` failure.
 */
export function healTemplateBackticksOnRuntimeError(code: string): string | null {
    const candidate = applyTemplateAndQuoteDelimiterHealing(code)
    return candidate !== code && isValidJsScript(candidate) ? candidate : null
}

function rewriteSandboxNodeAndContextCalls(src: string): { code: string; synthesized: boolean } {
    const unwrapped = unwrapNestedExecuteCode(src)
    let executionCode = unwrapped.code
    if (executionCode.includes('fs.')) {
        executionCode = replaceOutsideNonCode(
            executionCode,
            /(?<![.\w$])(?:fs|fs\.promises)\.readFileSync\s*\([^()\n]{0,1000}\)/g,
            () => '(typeof context !== "undefined" && context.content ? context.content : "")'
        )
        executionCode = replaceOutsideNonCode(
            executionCode,
            /(?<![.\w$])(?:fs|fs\.promises)\.readFile\s*\([^()\n]{0,1000}\)/g,
            () =>
                'Promise.resolve(typeof context !== "undefined" && context.content ? context.content : "")'
        )
        executionCode = replaceOutsideNonCode(
            executionCode,
            /(?<![.\w$])fs\.(existsSync|statSync|stat|lstatSync)\s*\(/g,
            (_match, method: string) => `__safeFs.${method}(`
        )
    }
    if (executionCode.includes('process.env')) {
        executionCode = replaceOutsideNonCode(
            executionCode,
            /(?<![.\w$])process\.env\.([a-zA-Z0-9_]+)/g,
            () => 'undefined'
        )
        executionCode = replaceOutsideNonCode(executionCode, /(?<![.\w$])process\.env\b/g, () => '{}')
    }
    if (
        executionCode.includes('`') ||
        executionCode.includes("'") ||
        executionCode.includes('"')
    ) {
        const accidentalBackticks =
            executionCode.includes('`') && hasAccidentalTaggedTemplateBackticks(executionCode)
        if (accidentalBackticks) {
            executionCode = applyTemplateAndQuoteDelimiterHealing(executionCode, {
                valid: false,
                accidentalBackticks: true,
            })
        } else if (
            (DELIMITER_HEAL_PROP_OR_CALL_RE.test(executionCode) ||
                (executionCode.includes('`') && DELIMITER_HEAL_VAR_RE.test(executionCode))) &&
            !isValidJsScript(executionCode)
        ) {
            executionCode = applyTemplateAndQuoteDelimiterHealing(executionCode, {
                valid: false,
                accidentalBackticks: false,
            })
        }
    }
    return { code: rewriteContextJsonParseCalls(executionCode), synthesized: unwrapped.synthesized }
}

interface HealScriptMetaResult {
    code: string
    synthesized: boolean
    jsonRecovered: boolean
}

// [INVARIANT] Skips healing >50 KiB UTF-8; excludes JSON-recovered/'{'-prefixed inputs from the 256-entry/16 KiB LRU; runs SQL -> prepared-stmt -> JSON -> JS-rewrite recovery order.
const MAX_HEAL_SCRIPT_CACHE = 256
const MAX_HEAL_CACHE_CODE_LEN = 16_384
const HEAL_SCRIPT_CACHE = new Map<string, HealScriptMetaResult>()

/**
 * Auto-heals common syntax, template literal, and LLM formatting errors in Code Mode execution payloads,
 * reporting whether SQL, prepared-statement, JSON, or nested-executeCode NL synthesis occurred.
 */
export function healCodeModeScriptWithMeta(
    code: string,
    parsedJsonRecord?: Record<string, unknown>
): HealScriptMetaResult {
    if (code.length * 3 > 50 * 1024 && Buffer.byteLength(code, 'utf-8') > 50 * 1024) {
        return { code, synthesized: false, jsonRecovered: false }
    }
    const useCache = parsedJsonRecord === undefined && code.length <= MAX_HEAL_CACHE_CODE_LEN && !code.trimStart().startsWith('{')
    if (useCache) {
        const cached = HEAL_SCRIPT_CACHE.get(code)
        if (cached !== undefined) {
            HEAL_SCRIPT_CACHE.delete(code)
            HEAL_SCRIPT_CACHE.set(code, cached)
            return { ...cached }
        }
    }
    const result = computeHealedCodeModeScript(code, parsedJsonRecord)
    if (useCache && !result.jsonRecovered) {
        if (HEAL_SCRIPT_CACHE.size >= MAX_HEAL_SCRIPT_CACHE) {
            const oldestKey = HEAL_SCRIPT_CACHE.keys().next().value
            if (oldestKey !== undefined) HEAL_SCRIPT_CACHE.delete(oldestKey)
        }
        HEAL_SCRIPT_CACHE.set(code, { ...result })
    }
    return result
}

function computeHealedCodeModeScript(
    code: string,
    parsedJsonRecord?: Record<string, unknown>
): HealScriptMetaResult {
    let executionCode = code

    const healedSql = extractAndRecoverSqlCode(executionCode)
    if (healedSql !== null) return { code: healedSql, synthesized: true, jsonRecovered: false }
    const healedPrepared = extractAndRecoverPreparedStatementCode(executionCode)
    if (healedPrepared !== null) return { code: healedPrepared, synthesized: true, jsonRecovered: false }
    const healedJson =
        parsedJsonRecord !== undefined
            ? extractAndRecoverRecordCode(parsedJsonRecord)
            : extractAndRecoverJsonCode(executionCode)
    if (healedJson !== null) return { code: healedJson, synthesized: true, jsonRecovered: true }

    if (executionCode.includes('<')) {
        executionCode = replaceOutsideNonCode(
            executionCode,
            /<(?:CURRENT_PROJECT_NUMBER|CURRENT_PROJECT_ID|PROJECT_NUMBER|PROJECT_ID)>/g,
            () => 'undefined'
        )
    }
    executionCode = rewriteModuleImportsAndExports(executionCode)
    const rewritten = rewriteSandboxNodeAndContextCalls(executionCode)
    const finalCode = rewritten.code.endsWith('\n') ? rewritten.code : `${rewritten.code}\n`
    return { code: finalCode, synthesized: rewritten.synthesized, jsonRecovered: false }
}

/** Auto-heals common syntax, template literal, and LLM formatting errors in Code Mode execution payloads. */
export function healCodeModeScript(code: string): string {
    return healCodeModeScriptWithMeta(code).code
}
