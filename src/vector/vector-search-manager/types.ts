import type { JournalEntry } from '../../types/index.js'

export interface SemanticSearchResult {
    entryId: number
    entry: JournalEntry
    distance: number
    score: number // Cosine similarity: 1.0 (exact), 0.0 (orthogonal), -1.0 (opposite)
    similarityScore: number
}

// The default HuggingFace model used for local embeddings
export const DEFAULT_MODEL = 'Xenova/all-MiniLM-L6-v2'
export const MAX_VECTOR_SEARCH_LIMIT = 10_000
export const REBUILD_BATCH_SIZE = 50
export const REBUILD_PAGE_SIZE = 200
export type {
    BackgroundRebuildStartResult,
    VectorRebuildOptions,
    VectorRebuildProgress,
} from './rebuild-state.js'
