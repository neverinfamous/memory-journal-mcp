/**
 * [INTENT]: Confined Node `registerHooks` TypeScript loader for `scripts/update-code-map.ts`.
 * [BOUNDARY]: Only resolves and transpiles canonical regular non-symlink `.ts` files inside `ROOT/src/`.
 */
import * as fs from 'node:fs'
import { registerHooks } from 'node:module'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const DEFAULT_ROOT = path.resolve(__dirname, '..')
const DEFAULT_SRC_ROOT = path.join(DEFAULT_ROOT, 'src')

export const MAX_SOURCE_BYTES = 2 * 1024 * 1024

let tsResolutionHooksInstalled = false
let tsHookInitPromise: Promise<void> | null = null
let realSrcRootCache: string | null | undefined

function getCanonicalSrcRoot(srcRoot: string = DEFAULT_SRC_ROOT): string | null {
    if (srcRoot === DEFAULT_SRC_ROOT && realSrcRootCache !== undefined) {
        return realSrcRootCache
    }
    const stat = fs.lstatSync(srcRoot, { throwIfNoEntry: false })
    if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) {
        if (srcRoot === DEFAULT_SRC_ROOT) realSrcRootCache = null
        return null
    }
    let canonical: string
    try {
        canonical = fs.realpathSync.native(srcRoot)
    } catch {
        if (srcRoot === DEFAULT_SRC_ROOT) realSrcRootCache = null
        return null
    }
    if (srcRoot === DEFAULT_SRC_ROOT) realSrcRootCache = canonical
    return canonical
}

function isContainedRelativePath(rootDir: string, targetPath: string): boolean {
    const rel = path.relative(rootDir, targetPath)
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

function statCanonicalRegularSrcFile(
    candidatePath: string,
    srcRoot: string = DEFAULT_SRC_ROOT
): fs.BigIntStats | null {
    const realSrc = getCanonicalSrcRoot(srcRoot)
    if (realSrc === null) return null
    // Fast lexical pre-check rejects node_modules/ and out-of-tree paths with 0 syscalls.
    const resolvedCandidate = path.resolve(candidatePath)
    if (
        !isContainedRelativePath(realSrc, resolvedCandidate) &&
        !isContainedRelativePath(path.resolve(srcRoot), resolvedCandidate)
    ) {
        return null
    }
    const stat = fs.lstatSync(resolvedCandidate, { throwIfNoEntry: false, bigint: true })
    if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) return null
    let realCandidate: string
    try {
        realCandidate = fs.realpathSync.native(resolvedCandidate)
    } catch {
        return null
    }
    return isContainedRelativePath(realSrc, realCandidate) ? stat : null
}

export function isCanonicalRegularSrcFile(
    candidatePath: string,
    srcRoot: string = DEFAULT_SRC_ROOT
): boolean {
    return statCanonicalRegularSrcFile(candidatePath, srcRoot) !== null
}

export function tryParseLocalFileUrl(rawUrl: string): string | null {
    if (!rawUrl.startsWith('file:')) return null
    try {
        const parsed = new URL(rawUrl)
        if (
            parsed.protocol !== 'file:' ||
            parsed.hostname !== '' ||
            parsed.search !== '' ||
            parsed.hash !== ''
        ) {
            return null
        }
        return fileURLToPath(parsed)
    } catch {
        return null
    }
}

function readSourceFileBounded(filePath: string, preStat: fs.BigIntStats): string {
    const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0
    const fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow)
    try {
        const openedStat = fs.fstatSync(fd, { bigint: true })
        if (
            !openedStat.isFile() ||
            openedStat.dev !== preStat.dev ||
            openedStat.ino !== preStat.ino
        ) {
            throw new Error(`Refusing symlink or replaced source file during open: ${filePath}`)
        }
        if (openedStat.size > BigInt(MAX_SOURCE_BYTES)) {
            throw new Error(
                `Source file exceeds ${String(MAX_SOURCE_BYTES)}-byte safety cap: ${filePath}`
            )
        }
        const sizeNum = Number(openedStat.size)
        const buf = Buffer.allocUnsafe(sizeNum)
        let offset = 0
        while (offset < sizeNum) {
            const read = fs.readSync(fd, buf, offset, sizeNum - offset, offset)
            if (read === 0) break
            offset += read
        }
        return buf.subarray(0, offset).toString('utf-8')
    } finally {
        fs.closeSync(fd)
    }
}

/**
 * [BOUNDARY]: Node native TypeScript type-stripping (`node scripts/update-code-map.ts`)
 * does not rewrite relative `./*.js` value specifiers or strip parameter properties
 * inside `src/`. Lazy-load `esbuild` and install an idempotent synchronous resolver +
 * loader hook confined strictly to canonical regular non-symlink `.ts` files inside `ROOT/src/`.
 */
export async function ensureSrcTsResolutionHook(): Promise<void> {
    if (tsResolutionHooksInstalled) return
    if (tsHookInitPromise !== null) return tsHookInitPromise

    tsHookInitPromise = (async () => {
        const { transformSync } = await import('esbuild')
        const parentUrlInSrcCache = new Map<string, boolean>()

        registerHooks({
            resolve(specifier, context, nextResolve) {
                if (
                    (specifier.startsWith('./') || specifier.startsWith('../')) &&
                    specifier.endsWith('.js') &&
                    typeof context.parentURL === 'string'
                ) {
                    let parentInSrc = parentUrlInSrcCache.get(context.parentURL)
                    let parentPath: string | null = null
                    if (parentInSrc === undefined) {
                        parentPath = tryParseLocalFileUrl(context.parentURL)
                        parentInSrc =
                            parentPath !== null && isCanonicalRegularSrcFile(parentPath)
                        parentUrlInSrcCache.set(context.parentURL, parentInSrc)
                    }
                    if (parentInSrc) {
                        parentPath ??= tryParseLocalFileUrl(context.parentURL)
                        if (parentPath !== null) {
                            const jsPath = path.resolve(path.dirname(parentPath), specifier)
                            const tsPath = `${jsPath.slice(0, -3)}.ts`
                            if (
                                fs.lstatSync(jsPath, { throwIfNoEntry: false }) === undefined &&
                                isCanonicalRegularSrcFile(tsPath)
                            ) {
                                return nextResolve(pathToFileURL(tsPath).href, context)
                            }
                        }
                    }
                }
                return nextResolve(specifier, context)
            },
            load(url, context, nextLoad) {
                const filePath = tryParseLocalFileUrl(url)
                if (filePath !== null && path.extname(filePath) === '.ts') {
                    const preStat = statCanonicalRegularSrcFile(filePath)
                    if (preStat !== null) {
                        const raw = readSourceFileBounded(filePath, preStat)
                        const transformed = transformSync(raw, {
                            loader: 'ts',
                            format: 'esm',
                            target: 'es2022',
                            sourcefile: filePath,
                        })
                        return { format: 'module', shortCircuit: true, source: transformed.code }
                    }
                }
                return nextLoad(url, context)
            },
        })

        tsResolutionHooksInstalled = true
    })().catch((err: unknown) => {
        tsHookInitPromise = null
        throw err
    })

    return tsHookInitPromise
}
