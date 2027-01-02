/**
 * Latency Tracker
 *
 * Per-tool sliding-window latency percentile tracker.
 * Uses a zero-dependency sorted-insert algorithm with bounded memory.
 *
 * Design:
 *   - One sorted number[] per tool name for O(1) percentile lookup
 *   - One parallel ring-buffer number[] (`insertionOrder` + `head`) per tool for O(1) FIFO eviction
 *   - Binary-search lookup O(log n) with sorted-array shift/splice O(n) per record
 *   - Configurable max samples per tool (default: 1000)
 *   - Nearest-rank percentile method (industry standard)
 */

export interface LatencyPercentiles {
    toolName: string
    count: number
    p50Ms: number
    p95Ms: number
    p99Ms: number
    minMs: number
    maxMs: number
}

interface ToolLatencyData {
    /** Sorted ascending for O(1) percentile lookup */
    sorted: number[]
    /** Ring-buffer insertion order for O(1) FIFO eviction when window is exceeded */
    insertionOrder: number[]
    /** Current ring-buffer head index */
    head: number
}

function safeAt(arr: number[], idx: number): number {
    return arr[idx] ?? 0
}

/**
 * Binary search for the correct insertion index in a sorted array.
 * Returns the index where `value` should be inserted to maintain sort order.
 */
function binarySearchInsertIndex(sorted: number[], value: number): number {
    let lo = 0
    let hi = sorted.length

    while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (safeAt(sorted, mid) < value) {
            lo = mid + 1
        } else {
            hi = mid
        }
    }

    return lo
}

/**
 * Binary search for the index of a specific value in a sorted array.
 * Returns the index if found, -1 otherwise.
 */
function binarySearchExact(sorted: number[], value: number): number {
    let lo = 0
    let hi = sorted.length - 1

    while (lo <= hi) {
        const mid = (lo + hi) >>> 1
        const midVal = safeAt(sorted, mid)
        if (midVal === value) return mid
        if (midVal < value) {
            lo = mid + 1
        } else {
            hi = mid - 1
        }
    }

    return -1
}

export class LatencyTracker {
    private readonly data = new Map<string, ToolLatencyData>()
    private readonly maxSamplesPerTool: number
    private readonly maxTools: number

    constructor(maxSamplesPerTool = 1000, maxTools = 1000) {
        if (!Number.isSafeInteger(maxSamplesPerTool) || maxSamplesPerTool < 1) {
            throw new RangeError('maxSamplesPerTool must be a positive safe integer')
        }
        if (!Number.isSafeInteger(maxTools) || maxTools < 1) {
            throw new RangeError('maxTools must be a positive safe integer')
        }
        this.maxSamplesPerTool = maxSamplesPerTool
        this.maxTools = maxTools
    }

    private replaceInSortedWindow(sorted: number[], oldest: number, durationMs: number): boolean {
        if (oldest === durationMs) return true
        const removeIdx = binarySearchExact(sorted, oldest)
        if (removeIdx === -1) return false
        const rawInsertIdx = binarySearchInsertIndex(sorted, durationMs)
        if (rawInsertIdx <= removeIdx) {
            for (let i = removeIdx; i > rawInsertIdx; i--) {
                sorted[i] = safeAt(sorted, i - 1)
            }
            sorted[rawInsertIdx] = durationMs
        } else {
            const targetIdx = rawInsertIdx - 1
            for (let i = removeIdx; i < targetIdx; i++) {
                sorted[i] = safeAt(sorted, i + 1)
            }
            sorted[targetIdx] = durationMs
        }
        return true
    }

    /**
     * Record a latency sample for a tool.
     */
    record(toolName: string, durationMs: number): void {
        if (!Number.isFinite(durationMs) || durationMs < 0) return
        let entry = this.data.get(toolName)
        if (!entry) {
            const key = this.data.size >= this.maxTools ? 'other' : toolName
            entry = this.data.get(key)
            if (!entry) {
                entry = { sorted: [], insertionOrder: [], head: 0 }
                this.data.set(key, entry)
            }
        }

        // Evict oldest sample from ring buffer in O(1); sorted-window shift below is O(n).
        if (entry.sorted.length >= this.maxSamplesPerTool) {
            const oldest = entry.insertionOrder[entry.head]
            entry.insertionOrder[entry.head] = durationMs
            entry.head = (entry.head + 1) % this.maxSamplesPerTool
            if (oldest !== undefined && this.replaceInSortedWindow(entry.sorted, oldest, durationMs)) {
                return
            }
        } else {
            entry.insertionOrder.push(durationMs)
        }

        const insertIdx = binarySearchInsertIndex(entry.sorted, durationMs)
        entry.sorted.splice(insertIdx, 0, durationMs)
    }

    /**
     * Compute the p-th percentile for a tool using nearest-rank method.
     * @param toolName - Tool to query
     * @param p - Percentile as a fraction (0.50, 0.95, 0.99)
     * @returns The percentile value, or 0 if no data
     */
    getPercentile(toolName: string, p: number): number {
        const entry = this.data.get(toolName)
        if (!entry || entry.sorted.length === 0) return 0

        const n = entry.sorted.length
        const rank = Math.ceil(p * n) - 1
        const clampedRank = Math.max(0, Math.min(rank, n - 1))
        return safeAt(entry.sorted, clampedRank)
    }

    /**
     * Get latency summary for all tracked tools, sorted by p99 descending.
     */
    getLatencySummary(): LatencyPercentiles[] {
        const results: LatencyPercentiles[] = []

        for (const [toolName, entry] of this.data) {
            if (entry.sorted.length === 0) continue

            const n = entry.sorted.length
            results.push({
                toolName,
                count: n,
                p50Ms: safeAt(entry.sorted, Math.max(0, Math.ceil(0.50 * n) - 1)),
                p95Ms: safeAt(entry.sorted, Math.max(0, Math.ceil(0.95 * n) - 1)),
                p99Ms: safeAt(entry.sorted, Math.max(0, Math.ceil(0.99 * n) - 1)),
                minMs: safeAt(entry.sorted, 0),
                maxMs: safeAt(entry.sorted, n - 1),
            })
        }

        return results.sort((a, b) => b.p99Ms - a.p99Ms)
    }

    /**
     * Reset all tracked data (primarily for tests).
     */
    reset(): void {
        this.data.clear()
    }
}
