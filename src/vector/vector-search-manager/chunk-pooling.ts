/**
 * Anchor-enriched chunk-pooled embedding helpers.
 *
 * Splits long entries (> 850 chars) on paragraph/line/word boundaries into bounded
 * overlapping chunks, sorts flattened chunks by length to reduce ONNX padding waste,
 * executes ONNX inference in sub-batches of `MAX_ONNX_CHUNK_BATCH = 32` (~180 MB peak RSS),
 * and mean-pools + L2-normalizes each entry back into a single `Float32Array`.
 */

export const EMBEDDING_FORMAT_VERSION = '2'
export const SHORT_ENTRY_THRESHOLD_CHARS = 850
export const CHUNK_SIZE_CHARS = 700
export const CHUNK_OVERLAP_CHARS = 100
export const MAX_CHUNKS_PER_ENTRY = 6
export const MAX_ONNX_CHUNK_BATCH = 32
export const HEAD_CHUNK_WEIGHT = 1.5

const MIN_NORM_EPSILON = 1e-12

function findBoundarySplitIndex(text: string, start: number, targetEnd: number): number {
    if (targetEnd >= text.length) return text.length
    const minBreak = start + Math.floor(CHUNK_SIZE_CHARS * 0.5)
    const paraBreak = text.lastIndexOf('\n\n', targetEnd)
    if (paraBreak >= minBreak) return paraBreak + 2
    const lineBreak = text.lastIndexOf('\n', targetEnd)
    if (lineBreak >= minBreak) return lineBreak + 1
    const wordBreak = text.lastIndexOf(' ', targetEnd)
    if (wordBreak >= minBreak) return wordBreak + 1
    const lastCode = text.charCodeAt(targetEnd - 1)
    return lastCode >= 0xd800 && lastCode <= 0xdbff ? targetEnd - 1 : targetEnd
}

/**
 * Split text into overlapping chunks on paragraph/line/word boundaries.
 * Short entries (`<= 850` chars) stay single-chunk.
 */
export function splitIntoEmbeddingChunks(text: string): string[] {
    if (text.length <= SHORT_ENTRY_THRESHOLD_CHARS) return [text]

    const chunks: string[] = []
    let start = 0
    while (start < text.length && chunks.length < MAX_CHUNKS_PER_ENTRY) {
        const targetEnd = Math.min(start + CHUNK_SIZE_CHARS, text.length)
        let end: number
        if (chunks.length === MAX_CHUNKS_PER_ENTRY - 1) {
            // [INVARIANT] Back off before a trailing UTF-16 high surrogate (0xd800..0xdbff) so the final chunk never splits a surrogate pair or becomes zero-length.
            const lastCode = targetEnd < text.length ? text.charCodeAt(targetEnd - 1) : 0
            end = lastCode >= 0xd800 && lastCode <= 0xdbff && targetEnd - 1 > start ? targetEnd - 1 : targetEnd
        } else {
            end = findBoundarySplitIndex(text, start, targetEnd)
        }
        const slice = text.slice(start, end).trim()
        if (slice.length > 0) chunks.push(slice)
        if (end >= text.length) break
        let nextStart = Math.max(end - CHUNK_OVERLAP_CHARS, start + 1)
        const code = text.charCodeAt(nextStart)
        if (code >= 0xdc00 && code <= 0xdfff && nextStart + 1 < text.length) {
            nextStart += 1
        }
        start = nextStart
    }
    return chunks.length > 0 ? chunks : [text]
}

/**
 * Pool chunk embeddings (with optional gentle head-chunk boost to prevent 6-chunk dilution
 * of title/metadata/opening concepts) and L2 re-normalize into a single unit vector.
 */
export function meanPoolAndNormalize(
    vectors: readonly Float32Array[],
    dimensions: number,
    headWeight = 1.0
): Float32Array {
    if (vectors.length === 0) return new Float32Array(dimensions)
    if (vectors.length === 1 && vectors[0] !== undefined) return vectors[0]

    const safeHeadWeight = Number.isFinite(headWeight) && headWeight > 0 ? headWeight : 1.0
    const pooled = new Float32Array(dimensions)
    let totalWeight = 0
    for (let idx = 0; idx < vectors.length; idx++) {
        const vec = vectors[idx]
        if (vec === undefined) continue
        const w = idx === 0 ? safeHeadWeight : 1.0
        totalWeight += w
        for (let i = 0; i < dimensions; i++) {
            pooled[i] = (pooled[i] ?? 0) + (vec[i] ?? 0) * w
        }
    }
    const invWeight = totalWeight > 0 ? 1 / totalWeight : 1
    let normSq = 0
    for (let i = 0; i < dimensions; i++) {
        const avg = (pooled[i] ?? 0) * invWeight
        pooled[i] = avg
        normSq += avg * avg
    }
    const norm = Math.sqrt(normSq)
    if (norm <= MIN_NORM_EPSILON || !Number.isFinite(norm)) {
        return vectors[0] ?? pooled
    }
    const invNorm = 1 / norm
    for (let i = 0; i < dimensions; i++) {
        pooled[i] = (pooled[i] ?? 0) * invNorm
    }
    return pooled
}

interface FlattenedChunk {
    entryIdx: number
    chunkIdx: number
    text: string
}

/**
 * Flatten multi-chunk entries, length-sort chunks to minimize ONNX attention padding,
 * embed in bounded `MAX_ONNX_CHUNK_BATCH = 32` sub-batches, restore original chunk order,
 * and head-weighted mean-pool + L2-normalize per entry.
 */
export async function embedEntriesWithChunkPooling(
    texts: readonly string[],
    dimensions: number,
    embedSubBatch: (subBatch: readonly string[]) => Promise<PromiseSettledResult<Float32Array>[]>
): Promise<PromiseSettledResult<Float32Array>[]> {
    if (texts.length === 0) return []

    const flattened: FlattenedChunk[] = []
    const chunkCounts = new Array<number>(texts.length).fill(0)
    for (let entryIdx = 0; entryIdx < texts.length; entryIdx++) {
        const text = texts[entryIdx] ?? ''
        const chunks = splitIntoEmbeddingChunks(text)
        chunkCounts[entryIdx] = chunks.length
        for (let chunkIdx = 0; chunkIdx < chunks.length; chunkIdx++) {
            const chunk = chunks[chunkIdx]
            if (chunk !== undefined) {
                flattened.push({ entryIdx, chunkIdx, text: chunk })
            }
        }
    }

    flattened.sort((a, b) => a.text.length - b.text.length)

    const entryVectors = new Array<(Float32Array | undefined)[] | undefined>(texts.length)
    const entryErrors = new Array<unknown>(texts.length)
    const hasEntryError = new Uint8Array(texts.length)

    for (let offset = 0; offset < flattened.length; offset += MAX_ONNX_CHUNK_BATCH) {
        const slice = flattened.slice(offset, offset + MAX_ONNX_CHUNK_BATCH)
        // eslint-disable-next-line no-await-in-loop -- bounded ONNX sub-batches cap peak tensor RSS (~180 MB)
        const settled = await embedSubBatch(slice.map((c) => c.text))
        for (let i = 0; i < slice.length; i++) {
            const item = slice[i]
            const outcome = settled[i]
            if (item === undefined || outcome === undefined) continue
            if (outcome.status === 'fulfilled') {
                let slots = entryVectors[item.entryIdx]
                if (slots === undefined) {
                    slots = new Array<Float32Array | undefined>(chunkCounts[item.entryIdx] ?? 0)
                    entryVectors[item.entryIdx] = slots
                }
                slots[item.chunkIdx] = outcome.value
            } else if (hasEntryError[item.entryIdx] === 0) {
                hasEntryError[item.entryIdx] = 1
                entryErrors[item.entryIdx] = outcome.reason
            }
        }
    }

    const results: PromiseSettledResult<Float32Array>[] = []
    for (let entryIdx = 0; entryIdx < texts.length; entryIdx++) {
        if (hasEntryError[entryIdx] === 1) {
            results.push({ status: 'rejected', reason: entryErrors[entryIdx] })
            continue
        }
        const slots = entryVectors[entryIdx]
        const vecs = slots?.filter((v): v is Float32Array => v !== undefined)
        if (vecs === undefined || vecs.length === 0) {
            results.push({ status: 'rejected', reason: new Error('No chunk embeddings produced') })
            continue
        }
        results.push({
            status: 'fulfilled',
            value: meanPoolAndNormalize(vecs, dimensions, HEAD_CHUNK_WEIGHT),
        })
    }
    return results
}

/**
 * Split, embed, and head-weighted mean-pool a single formatted entry.
 * Uses `embedBatch` for multi-chunk entries when provided so native ONNX runs a single tensor call.
 */
export async function embedFormattedEntryWithChunkPooling(
    formatted: string,
    generateEmbedding: (text: string) => Promise<Float32Array>,
    embedBatch?: (chunks: readonly string[]) => Promise<Float32Array[]>
): Promise<Float32Array> {
    const chunks = splitIntoEmbeddingChunks(formatted)
    if (chunks.length <= 1) {
        return await generateEmbedding(chunks[0] ?? formatted)
    }
    if (embedBatch !== undefined) {
        const vecs = await embedBatch(chunks)
        return meanPoolAndNormalize(vecs, vecs[0]?.length ?? 0, HEAD_CHUNK_WEIGHT)
    }
    const vecs: Float32Array[] = []
    for (const chunk of chunks) {
        // eslint-disable-next-line no-await-in-loop -- sequential single-entry fallback bounds RSS for custom generators
        vecs.push(await generateEmbedding(chunk))
    }
    return meanPoolAndNormalize(vecs, vecs[0]?.length ?? 0, HEAD_CHUNK_WEIGHT)
}
