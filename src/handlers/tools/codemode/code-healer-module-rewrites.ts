/**
 * Module import/export rewriting helpers for Code Mode code healing.
 */

import type { NonCodeSpan } from './code-healer-rewrites.js'
import {
    buildNonCodeSpans,
    isOffsetInNonCodeSpan,
    replaceOutsideNonCode,
} from './code-healer-rewrites.js'

function mapModuleBindingReplacement(varName: string, modName: string, commentTag: string): string {
    const v = varName.trim()
    const mod = modName.toLowerCase().replace(/^node:/, '')
    if (v === 'mj') return `/* auto-healed ${commentTag} */`
    let targetVar = v
    if (v.startsWith('* as ')) {
        targetVar = v.replace(/^\*\s+as\s+/, '')
    }
    if (mod === 'fs' || targetVar === 'fs' || targetVar === '__safeFs') {
        const fsVal = `(typeof mj !== 'undefined' ? (mj.fs || mj) : undefined)`
        return targetVar === '__safeFs'
            ? `var __safeFs = ${fsVal};`
            : `const ${targetVar} = ${fsVal}; var __safeFs = ${fsVal};`
    }
    if (mod === 'path' || targetVar === 'path') {
        const pathVal = `(typeof mj !== 'undefined' ? (mj.path || mj) : undefined)`
        return `const ${targetVar} = ${pathVal};`
    }
    if (
        mod.includes('sqlite') ||
        mod.includes('database') ||
        targetVar.toLowerCase().includes('sqlite') ||
        targetVar.toLowerCase() === 'database'
    ) {
        return `const ${targetVar} = mj.sqlite3;`
    }
    if (targetVar === 'child_process' || mod.includes('child_process')) {
        return `const ${targetVar === 'child_process' ? 'cp' : targetVar} = mj;`
    }
    return `const ${targetVar} = mj;`
}

function findMatchingBraceEnd(
    src: string,
    openIdx: number,
    spans: readonly NonCodeSpan[]
): number {
    let depth = 0
    for (let i = openIdx; i < src.length; i++) {
        if (isOffsetInNonCodeSpan(spans, i)) continue
        const ch = src[i]
        if (ch === '{') depth++
        else if (ch === '}') {
            depth--
            if (depth === 0) return i
        }
    }
    return -1
}

function rewriteDefaultExportFunction(src: string, existingSpans?: readonly NonCodeSpan[]): string {
    const spans = existingSpans ?? buildNonCodeSpans(src)
    const headerRe = /\bexport\s+default\s+(?:async\s+)?function(?:\s+[\w$]+)?\s*\(([^()\n]{0,500})\)\s*\{/g
    let m: RegExpExecArray | null
    while ((m = headerRe.exec(src)) !== null) {
        if (isOffsetInNonCodeSpan(spans, m.index)) continue
        const openBraceIdx = m.index + m[0].length - 1
        const closeBraceIdx = findMatchingBraceEnd(src, openBraceIdx, spans)
        if (closeBraceIdx === -1) return src
        const p = (m[1] ?? '').trim()
        const body = src.slice(openBraceIdx + 1, closeBraceIdx)
        const invocationArg = p ? 'mj' : ''
        const rewritten = `(async (${p}) => { ${body} })(${invocationArg})`
        return src.slice(0, m.index) + rewritten + src.slice(closeBraceIdx + 1)
    }
    return src
}

const BARE_PACKAGE_DYNAMIC_IMPORT_RE =
    /^[ \t]*(?:await\s+)?import\s*\(\s*['"](?:memory-journal(?:-mcp)?|sqlite-journal|mcp|@modelcontextprotocol\/[^'"\n]{1,200})['"]\s*\);?[ \t]*$/gm
const BARE_PACKAGE_REQUIRE_RE =
    /^[ \t]*require\s*\(\s*['"](?:memory-journal(?:-mcp)?|sqlite-journal|mcp|@modelcontextprotocol\/[^'"\n]{1,200})['"]\s*\);?[ \t]*$/gm

function hasExecutableCodeOutsideComments(src: string): boolean {
    const spans = buildNonCodeSpans(src)
    let pos = 0
    for (const [start, end] of spans) {
        if (start > pos && /\S/.test(src.slice(pos, start))) return true
        const first = src[start]
        const second = src[start + 1]
        const isComment =
            first === '<' ||
            first === '-' ||
            (first === '/' && (second === '/' || second === '*'))
        if (!isComment) return true
        pos = end
    }
    return pos < src.length && /\S/.test(src.slice(pos))
}

/**
 * [INVARIANT] Only strip unassigned side-effect package imports on standalone lines when other
 * executable code remains; never strip `fs`/`path` or standalone calls into empty comments.
 */
function stripBarePackageStatement(
    src: string,
    pattern: RegExp,
    comment: string,
    spans?: readonly NonCodeSpan[] | (() => readonly NonCodeSpan[])
): string {
    const candidate = replaceOutsideNonCode(src, pattern, () => comment, spans)
    return candidate !== src && hasExecutableCodeOutsideComments(candidate) ? candidate : src
}

const LOCAL_TOOLS_BINDING_RE =
    /\b(?:const|let|var|function|class)\s+tools\b|[,(]\s*(?:\.\.\.)?tools\s*(?:[,)=]|$)|(?<![.\w$])tools\s*=>|\{\s*(?:[^\s}][^}]{0,200},\s*)?tools(?:\s*[:=,}]|$)|\[\s*(?:[^\]\n]{0,200},\s*)?(?:\.\.\.)?tools\s*(?:[,=\]]|$)/g

function hasLocalToolsBinding(src: string, getSpans: () => readonly NonCodeSpan[]): boolean {
    const spans = getSpans()
    LOCAL_TOOLS_BINDING_RE.lastIndex = 0
    for (const m of src.matchAll(LOCAL_TOOLS_BINDING_RE)) {
        if (!isOffsetInNonCodeSpan(spans, m.index)) return true
    }
    return false
}

/** Rewrite top-level ESM/CommonJS module statements outside string literals and comments into `mj` bindings. */
export function rewriteModuleImportsAndExports(src: string): string {
    let executionCode = src
    let spans: readonly NonCodeSpan[] | undefined
    const getSpans = (): readonly NonCodeSpan[] => {
        spans ??= buildNonCodeSpans(executionCode)
        return spans
    }
    const applyStep = (next: string): void => {
        if (next !== executionCode) {
            executionCode = next
            spans = undefined
        }
    }
    if (executionCode.includes('export') && /\bexport\s+default\b/.test(executionCode)) {
        const curSpans = getSpans()
        let exportDefaultCount = 0
        for (const m of executionCode.matchAll(/\bexport\s+default\b/g)) {
            if (!isOffsetInNonCodeSpan(curSpans, m.index)) exportDefaultCount++
        }
        if (exportDefaultCount === 1 && executionCode.includes('{') && executionCode.includes('}')) {
            applyStep(rewriteDefaultExportFunction(executionCode, curSpans))
        }
        applyStep(replaceOutsideNonCode(executionCode, /\bexport\s+default\s+/g, () => '', getSpans))
    }
    if (executionCode.includes('tools.') && !hasLocalToolsBinding(executionCode, getSpans)) {
        applyStep(replaceOutsideNonCode(executionCode, /(?<![.\w$])tools\./g, () => 'mj.', getSpans))
    }
    if (executionCode.includes('import')) {
        if (executionCode.includes('import(') || /\bimport\s*\(/.test(executionCode)) {
            applyStep(
                replaceOutsideNonCode(
                    executionCode,
                    /(?:const|let|var)\s+(\{[^}\n]{0,300}\}|[\w$]+)\s*=\s*(?:await\s+)?import\s*\(\s*['"]([^'"\n]{1,300})['"]\s*\);?/g,
                    (_m: string, v: string, mod: string): string => mapModuleBindingReplacement(v, mod, 'dynamic import'),
                    getSpans
                )
            )
            applyStep(
                stripBarePackageStatement(
                    executionCode,
                    BARE_PACKAGE_DYNAMIC_IMPORT_RE,
                    '/* auto-healed dynamic import */',
                    getSpans
                )
            )
        }
        if (executionCode.includes('from')) {
            applyStep(
                replaceOutsideNonCode(
                    executionCode,
                    /import\s+(\{[^}\n]{0,300}\}|\*\s+as\s+[\w$]+|[\w$]+)\s+from\s+['"]([^'"\n]{1,300})['"]\s*;?/g,
                    (_m: string, v: string, mod: string): string => mapModuleBindingReplacement(v, mod, 'import'),
                    getSpans
                )
            )
        }
    }
    if (executionCode.includes('require') && (executionCode.includes('require(') || /\brequire\s*\(/.test(executionCode))) {
        applyStep(
            replaceOutsideNonCode(
                executionCode,
                /(?:const|let|var)\s+(\{[^}\n]{0,300}\}|[\w$]+)\s*=\s*require\s*\(\s*['"]([^'"\n]{1,300})['"]\s*\);?/g,
                (_m: string, v: string, mod: string): string => mapModuleBindingReplacement(v, mod, 'require'),
                getSpans
            )
        )
        applyStep(
            stripBarePackageStatement(
                executionCode,
                BARE_PACKAGE_REQUIRE_RE,
                '/* auto-healed require */',
                getSpans
            )
        )
    }
    return executionCode
}
