/**
 * Code Healer Rewrite & Syntax Validation Helpers
 * [INVARIANT] Maintains a module-local `VALID_JS_CACHE` (256-entry LRU `vm.Script` cache: raw keys <=16,384 chars,
 * `sha256:` keys for 16,385-51,200 chars, skipped >51,200 chars) and delegates span scanning to `code-healer-rewrites.ts`.
 */

import * as crypto from 'node:crypto'
import * as vm from 'node:vm'
import {
    buildNonCodeSpans,
    isOffsetInNonCodeSpan,
    type NonCodeSpan,
} from './code-healer-rewrites.js'

const VALID_JS_CACHE_MAX = 256
const VALID_JS_RAW_KEY_MAX_LEN = 16 * 1024
const VALID_JS_MAX_LEN = 50 * 1024
const VALID_JS_CACHE = new Map<string, boolean>()

function buildValidJsCacheKey(trimmed: string): string {
    return trimmed.length <= VALID_JS_RAW_KEY_MAX_LEN
        ? trimmed
        : `sha256:${crypto.createHash('sha256').update(trimmed).digest('hex')}`
}

export function isValidJsScript(src: string): boolean {
    const trimmed = src.trimEnd()
    const withinLimit = trimmed.length <= VALID_JS_MAX_LEN
    const cacheKey = withinLimit ? buildValidJsCacheKey(trimmed) : undefined
    if (cacheKey !== undefined) {
        const cached = VALID_JS_CACHE.get(cacheKey)
        if (cached !== undefined) {
            VALID_JS_CACHE.delete(cacheKey)
            VALID_JS_CACHE.set(cacheKey, cached)
            return cached
        }
    }
    let valid: boolean
    try {
        new vm.Script(`"use strict";\n(async () => {\n${src}\n})()`)
        valid = true
    } catch {
        valid = false
    }
    if (cacheKey !== undefined) {
        if (VALID_JS_CACHE.size >= VALID_JS_CACHE_MAX) {
            const firstKey = VALID_JS_CACHE.keys().next().value
            if (firstKey !== undefined) VALID_JS_CACHE.delete(firstKey)
        }
        VALID_JS_CACHE.set(cacheKey, valid)
    }
    return valid
}

function formatEscapedDelimiter(bsCount: number, delimiter: string): string {
    if (bsCount === 2 && (delimiter === "'" || delimiter === '"')) return `\\${delimiter}`
    return '\\'.repeat(bsCount % 2 === 0 ? bsCount + 1 : bsCount) + delimiter
}

export function escapeDelimiterChar(content: string, delimiter: string): string {
    if (!content.includes(delimiter) && !content.includes('\\')) return content
    let result = ''
    let sliceStart = 0
    let i = 0
    while (i < content.length) {
        if (content[i] === '\\') {
            if (i > sliceStart) result += content.slice(sliceStart, i)
            let bsCount = 0
            while (i < content.length && content[i] === '\\') {
                bsCount++
                i++
            }
            if (i < content.length && content[i] === delimiter) {
                result += formatEscapedDelimiter(bsCount, delimiter)
                i++
            } else result += '\\'.repeat(bsCount)
            sliceStart = i
        } else if (content[i] === delimiter) {
            if (i > sliceStart) result += content.slice(sliceStart, i)
            result += `\\${delimiter}`
            sliceStart = ++i
        } else i++
    }
    return sliceStart < content.length ? result + content.slice(sliceStart) : result
}

/** Replace regex matches whose start offset falls outside string/template literals, comments, and regex literals. */
export function replaceOutsideNonCode(
    src: string,
    regex: RegExp,
    replacer: (match: string, ...captures: string[]) => string,
    prebuiltSpans?: readonly NonCodeSpan[] | (() => readonly NonCodeSpan[])
): string {
    let spans: readonly NonCodeSpan[] | undefined =
        typeof prebuiltSpans === 'function' ? undefined : prebuiltSpans
    return src.replace(regex, (...args: unknown[]) => {
        const match = typeof args[0] === 'string' ? args[0] : ''
        const lastArg = args.at(-1)
        const hasGroupsObj = typeof lastArg === 'object' && lastArg !== null
        const fullStrArg = hasGroupsObj ? args.at(-2) : lastArg
        const offsetArg = hasGroupsObj ? args.at(-3) : args.at(-2)
        const trailingMetaCount = hasGroupsObj ? 3 : 2
        const fullStr = typeof fullStrArg === 'string' ? fullStrArg : src
        const offset = typeof offsetArg === 'number' ? offsetArg : 0
        spans ??=
            typeof prebuiltSpans === 'function' ? prebuiltSpans() : buildNonCodeSpans(fullStr)
        if (isOffsetInNonCodeSpan(spans, offset)) return match
        if (args.length <= trailingMetaCount + 1) return replacer(match)
        const captures = args.slice(1, -trailingMetaCount).map((v) => (typeof v === 'string' ? v : ''))
        return replacer(match, ...captures)
    })
}

/** Guard `JSON.parse(context...)` calls outside string/template literals, comments, and regex literals. */
export function rewriteContextJsonParseCalls(src: string): string {
    if (!src.includes('JSON.parse') || !src.includes('context')) return src
    let executionCode = replaceOutsideNonCode(
        src,
        /\bJSON\.parse\s*\(\s*context\s*\)/g,
        () => '(typeof context === "string" ? JSON.parse(context) : context)'
    )
    executionCode = replaceOutsideNonCode(
        executionCode,
        /\bJSON\.parse\s*\(\s*(context\s*(?:\|\||\?\?)\s*['"][^'"\n]{0,500}['"])\s*\)/g,
        (_m: string, expr: string): string => `(typeof context === "string" && context !== "" ? JSON.parse(context) : context !== undefined && context !== null && typeof context === "object" ? context : JSON.parse(${expr}))`
    )
    return replaceOutsideNonCode(
        executionCode,
        /\bJSON\.parse\s*\(\s*(context\.[a-zA-Z0-9_$]+)\s*\)/g,
        (_m: string, prop: string): string => `(typeof ${prop} === "string" ? JSON.parse(${prop}) : ${prop})`
    )
}
