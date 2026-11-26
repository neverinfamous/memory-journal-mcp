/**
 * Module import/export rewriting helpers extracted from `code-healer-rewrites.ts`
 * so `code-healer-rewrites.ts` stays cleanly under the 450-line budget.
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
    const headerRe = /export\s+default\s+(?:async\s+)?function(?:\s+[\w$]+)?\s*\(([^()\n]{0,500})\)\s*\{/g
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

/** Rewrite top-level ESM/CommonJS module statements outside string literals and comments into `mj` bindings. */
export function rewriteModuleImportsAndExports(src: string): string {
    let executionCode = src
    if (/\bexport\s+default\b/.test(executionCode)) {
        const spans = buildNonCodeSpans(executionCode)
        let exportDefaultCount = 0
        for (const m of executionCode.matchAll(/\bexport\s+default\b/g)) {
            if (!isOffsetInNonCodeSpan(spans, m.index)) exportDefaultCount++
        }
        if (exportDefaultCount === 1 && executionCode.includes('{') && executionCode.includes('}')) {
            executionCode = rewriteDefaultExportFunction(executionCode, spans)
        }
        executionCode = replaceOutsideNonCode(executionCode, /export\s+default\s+/g, () => '')
    }
    if (executionCode.includes('tools.')) {
        executionCode = replaceOutsideNonCode(executionCode, /(?<![.\w$])tools\./g, () => 'mj.')
    }
    if (executionCode.includes('import')) {
        executionCode = replaceOutsideNonCode(
            executionCode,
            /(?:const|let|var)\s+(\{[^}\n]{0,300}\}|[\w$]+)\s*=\s*(?:await\s+)?import\s*\(\s*['"]([^'"\n]{1,300})['"]\s*\);?/g,
            (_m: string, v: string, mod: string): string => mapModuleBindingReplacement(v, mod, 'dynamic import')
        )
        executionCode = replaceOutsideNonCode(
            executionCode,
            /(?:await\s+)?import\s*\(\s*['"](?:fs|node:fs|path|node:path|memory-journal(?:-mcp)?|sqlite-journal|mcp|@modelcontextprotocol\/[^'"\n]{1,200})['"]\s*\);?/g,
            () => '/* auto-healed dynamic import */'
        )
        executionCode = replaceOutsideNonCode(
            executionCode,
            /import\s+(\{[^}\n]{0,300}\}|\*\s+as\s+[\w$]+|[\w$]+)\s+from\s+['"]([^'"\n]{1,300})['"]\s*;?/g,
            (_m: string, v: string, mod: string): string => mapModuleBindingReplacement(v, mod, 'import')
        )
    }
    if (executionCode.includes('require')) {
        executionCode = replaceOutsideNonCode(
            executionCode,
            /(?:const|let|var)\s+(\{[^}\n]{0,300}\}|[\w$]+)\s*=\s*require\s*\(\s*['"]([^'"\n]{1,300})['"]\s*\);?/g,
            (_m: string, v: string, mod: string): string => mapModuleBindingReplacement(v, mod, 'require')
        )
        executionCode = replaceOutsideNonCode(
            executionCode,
            /^[ \t]*require\s*\(\s*['"](?:fs|node:fs|path|node:path|memory-journal(?:-mcp)?|sqlite-journal|mcp|@modelcontextprotocol\/[^'"\n]{1,200})['"]\s*\);?/gm,
            () => '/* auto-healed require */'
        )
    }
    return executionCode
}
