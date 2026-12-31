import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import { logger } from '../../utils/logger.js'
import { isRecord } from '../../utils/type-guards.js'
import { isWinReservedDeviceName } from '../../utils/path-safety.js'

/** Base backoff (ms) between embedding-model load retries; multiplied by the attempt number. */
export const MODEL_LOAD_RETRY_DELAY_MS = 250

export interface TransformersPipelineModule {
    pipeline: (task: string, model: string, options: unknown) => Promise<unknown>
    env: Record<string, unknown>
}

export function isCallable(val: unknown): val is (...args: unknown[]) => unknown {
    return typeof val === 'function'
}

export function asNumberArrayLike(val: unknown): ArrayLike<number> | undefined {
    if (val instanceof Float32Array || val instanceof Float64Array || val instanceof Int32Array) {
        return val
    }
    if (Array.isArray(val) && val.every((v): v is number => typeof v === 'number')) {
        return val
    }
    if (
        isRecord(val) &&
        typeof val['length'] === 'number' &&
        Number.isInteger(val['length']) &&
        val['length'] >= 0 &&
        val['length'] <= 65_536
    ) {
        const len = val['length']
        const arr = new Float32Array(len)
        for (let i = 0; i < len; i++) {
            const item = val[String(i)]
            if (typeof item !== 'number') return undefined
            arr[i] = item
        }
        return arr
    }
    return undefined
}

export type TransformersModuleLoader = () => Promise<TransformersPipelineModule>

let transformersModuleLoaderOverride: TransformersModuleLoader | null = null

/**
 * [INTENT] Test-only injection hook so unit/integration suites can stub
 * `@huggingface/transformers` without module-level `vi.mock()` isolation.
 */
export function setTransformersModuleLoader(loader: TransformersModuleLoader | null): void {
    transformersModuleLoaderOverride = loader
}

/**
 * Restores the default dynamic `@huggingface/transformers` module loader.
 */
export function resetTransformersModuleLoader(): void {
    transformersModuleLoaderOverride = null
}

export async function loadTransformersModule(): Promise<TransformersPipelineModule> {
    if (transformersModuleLoaderOverride !== null) {
        return transformersModuleLoaderOverride()
    }
    // [INTENT] Keep dynamic specifier non-literal so tsc/eslint skip @huggingface/transformers .d.ts files
    const transformersModuleName = '@huggingface/transformers'
    const mod: unknown = await import(transformersModuleName)
    if (!isRecord(mod) || !isCallable(mod['pipeline']) || !isRecord(mod['env'])) {
        throw new Error('Invalid @huggingface/transformers module shape')
    }
    const rawPipeline = mod['pipeline']
    return {
        pipeline: (task: string, model: string, options: unknown): Promise<unknown> =>
            Promise.resolve().then(() => Reflect.apply(rawPipeline, mod, [task, model, options])),
        env: mod['env'],
    }
}

export async function invokeSingleEmbeddingPipeline(
    pipeline: unknown,
    text: string
): Promise<Float32Array> {
    if (!isCallable(pipeline)) {
        throw new Error('Embedding pipeline is not initialized')
    }
    const result: unknown = await Promise.resolve().then(() =>
        pipeline(text, { pooling: 'mean', normalize: true })
    )
    const data = isRecord(result) ? asNumberArrayLike(result['data']) : undefined
    if (data === undefined) {
        throw new Error('Embedding pipeline returned invalid tensor data')
    }
    return new Float32Array(data)
}

function dbPathFromAdapter(adapter: { getDbPath?: () => string }): string | undefined {
    if (typeof adapter.getDbPath !== 'function') {
        return undefined
    }
    return adapter.getDbPath()
}

export function resolveEmbeddingCacheDir(dbPath: string | undefined): string {
    const override = process.env['EMBEDDING_CACHE_DIR']?.trim()
    if (override !== undefined && override !== '') {
        return override
    }
    if (
        dbPath !== undefined &&
        dbPath !== '' &&
        dbPath !== ':memory:' &&
        !dbPath.startsWith('file::memory:')
    ) {
        return path.join(path.dirname(dbPath), '.cache', 'huggingface')
    }
    return path.join(os.homedir(), '.cache', 'huggingface')
}

// eslint-disable-next-line no-control-regex -- reject C0/C1 control characters in model identifiers
const MODEL_CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/
const ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c|00)/i

// [BOUNDARY] Enforces cache-root path containment, Win32 reserved-device names, and rejects encoded path separators/traversal.
function resolveSafeModelPaths(
    cacheDir: string,
    modelName: string
): { onnxPath: string; configPath: string } | null {
    if (
        modelName === '' ||
        modelName.includes('\\') ||
        modelName.includes(':') ||
        MODEL_CONTROL_CHAR_RE.test(modelName) ||
        ENCODED_TRAVERSAL_RE.test(modelName)
    ) {
        return null
    }
    const modelParts = modelName.split('/')
    for (const part of modelParts) {
        if (
            part === '' ||
            part === '.' ||
            part === '..' ||
            part.endsWith('.') ||
            part.endsWith(' ') ||
            isWinReservedDeviceName(part)
        ) {
            return null
        }
    }
    const resolvedCacheDir = path.resolve(cacheDir)
    const modelDir = path.resolve(resolvedCacheDir, ...modelParts)
    const rel = path.relative(resolvedCacheDir, modelDir)
    if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        return null
    }
    return {
        onnxPath: path.join(modelDir, 'onnx', 'model.onnx'),
        configPath: path.join(modelDir, 'config.json'),
    }
}

function isContainedRegularFileSync(rootReal: string, filePath: string): boolean {
    const st = fs.lstatSync(filePath, { throwIfNoEntry: false })
    if (st === undefined || st.isSymbolicLink() || !st.isFile()) return false
    const fileReal = fs.realpathSync.native(filePath)
    const rel = path.relative(rootReal, fileReal)
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

export function isModelCachedOnDisk(cacheDir: string, modelName: string): boolean {
    try {
        const paths = resolveSafeModelPaths(cacheDir, modelName)
        if (paths === null) return false
        const rootReal = fs.realpathSync.native(path.resolve(cacheDir))
        return (
            isContainedRegularFileSync(rootReal, paths.onnxPath) &&
            isContainedRegularFileSync(rootReal, paths.configPath)
        )
    } catch (err) {
        logger.debug('Failed to check whether embedding model is cached on disk', {
            module: 'VectorSearch',
            cacheDir,
            modelName,
            error: err instanceof Error ? err.message : String(err),
        })
        return false
    }
}

async function isContainedRegularFileAsync(rootReal: string, filePath: string): Promise<boolean> {
    const st = await fs.promises.lstat(filePath)
    if (st.isSymbolicLink() || !st.isFile()) return false
    const fileReal = await fs.promises.realpath(filePath)
    const rel = path.relative(rootReal, fileReal)
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

export async function isModelCachedOnDiskAsync(cacheDir: string, modelName: string): Promise<boolean> {
    try {
        const paths = resolveSafeModelPaths(cacheDir, modelName)
        if (paths === null) return false
        const rootReal = await fs.promises.realpath(path.resolve(cacheDir))
        const [onnxOk, configOk] = await Promise.all([
            isContainedRegularFileAsync(rootReal, paths.onnxPath),
            isContainedRegularFileAsync(rootReal, paths.configPath),
        ])
        return onnxOk && configOk
    } catch (err: unknown) {
        const code: unknown =
            typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined
        if (code !== 'ENOENT') {
            logger.debug('Failed to check whether embedding model is cached on disk', {
                module: 'VectorSearch',
                cacheDir,
                modelName,
                error: err instanceof Error ? err.message : String(err),
            })
        }
        return false
    }
}

function isTransientFileLockError(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err)
    return msg.includes('EPERM') || msg.includes('EBUSY') || msg.includes('EACCES')
}

export async function loadPipelineWithRetry(
    transformersModule: TransformersPipelineModule,
    modelName: string,
    cacheDir: string,
    cachedLocally: boolean,
    attempt = 1,
    maxAttempts = 5
): Promise<unknown> {
    const initialAllowRemote = transformersModule.env['allowRemoteModels']
    let succeeded = false
    try {
        // [INVARIANT] On retry when cachedLocally is false and not cached on disk, allowRemoteModels stays true to repair partial caches; cachedLocally=true re-locks before pipeline().
        if (attempt > 1 && (cachedLocally || (await isModelCachedOnDiskAsync(cacheDir, modelName)))) {
            transformersModule.env['allowRemoteModels'] = false
        }
        const result = await transformersModule.pipeline('feature-extraction', modelName, {
            dtype: 'fp32',
        })
        succeeded = true
        return result
    } catch (pipelineErr) {
        if (attempt < maxAttempts && isTransientFileLockError(pipelineErr)) {
            transformersModule.env['allowRemoteModels'] = true
            await new Promise<void>((r) => {
                const timer = setTimeout(r, MODEL_LOAD_RETRY_DELAY_MS * attempt)
                timer.unref()
            })
            const retryResult = await loadPipelineWithRetry(
                transformersModule,
                modelName,
                cacheDir,
                cachedLocally,
                attempt + 1,
                maxAttempts
            )
            succeeded = true
            return retryResult
        }
        throw pipelineErr
    } finally {
        if (!succeeded && attempt === 1) {
            transformersModule.env['allowRemoteModels'] = initialAllowRemote
        }
    }
}

/** Load the default transformers embedding pipeline and measure dimensions. */
export async function loadDefaultEmbeddingSession(
    dbAdapter: IDatabaseAdapter,
    modelName: string,
    existingTransformers: TransformersPipelineModule | null,
    onTransformersLoaded: (mod: TransformersPipelineModule) => void,
    onPipelineLoaded: (pipeline: unknown) => void
): Promise<number> {
    const cacheDir = resolveEmbeddingCacheDir(dbPathFromAdapter(dbAdapter))
    if (resolveSafeModelPaths(cacheDir, modelName) === null) {
        // eslint-disable-next-line no-control-regex -- strip C0/C1 control chars from untrusted model name
        const safeLabel = modelName.replace(/[\x00-\x1f\x7f-\x9f]/g, '').slice(0, 128)
        throw new Error(`Invalid embedding model name: ${safeLabel}`)
    }
    const transformersModule = existingTransformers ?? (await loadTransformersModule())
    onTransformersLoaded(transformersModule)
    const cachedLocally = await isModelCachedOnDiskAsync(cacheDir, modelName)
    // [SIDE-EFFECT] transformersModule.env is process-global singleton state; callers must hold withModelLoadLock across concurrent instances.
    transformersModule.env['allowRemoteModels'] = !cachedLocally
    transformersModule.env['cacheDir'] = cacheDir
    transformersModule.env['localModelPath'] = cacheDir

    logger.info(`Loading embedding model: ${modelName}`)
    const pipeline = await loadPipelineWithRetry(transformersModule, modelName, cacheDir, cachedLocally)
    onPipelineLoaded(pipeline)
    logger.info('Embedding model loaded')

    const testVec = await invokeSingleEmbeddingPipeline(pipeline, 'test')
    if (testVec.length === 0 || !Number.isSafeInteger(testVec.length)) {
        throw new Error(`Invalid embedding dimensions (${String(testVec.length)}) returned for ${modelName}`)
    }
    logger.info(`Detected ${String(testVec.length)} dimensions for ${modelName}`)
    return testVec.length
}
