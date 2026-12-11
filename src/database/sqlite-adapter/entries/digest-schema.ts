/**
 * Memory Journal MCP Server - Analytics Digest Schemas & Types
 */

import { z } from 'zod'

/** A single stale project entry */
export interface StaleProject {
    projectNumber: number
    lastEntryDate: string
    daysSilent: number
}

/** A top-importance entry summary */
export interface TopImportanceEntry {
    id: number
    score: number
    preview: string
}

/** Full digest snapshot structure */
export interface DigestSnapshot {
    computedAt: string
    // Activity
    currentPeriodEntries: number
    previousPeriodEntries: number
    activityGrowthPercent: number | null
    // Significance
    currentPeriodSignificant: number
    historicalAvgSignificant: number
    significanceMultiplier: number | null
    // Stale projects
    staleProjects: StaleProject[]
    // Relationship density
    currentRelDensity: number
    previousRelDensity: number
    // Top importance
    topImportanceEntries: TopImportanceEntry[]
}

/** Runtime schema for persisted digest snapshots read back from the database. */
export const digestSnapshotSchema: z.ZodType<DigestSnapshot> = z.object({
    computedAt: z.string(),
    currentPeriodEntries: z.number(),
    previousPeriodEntries: z.number(),
    activityGrowthPercent: z.number().nullable(),
    currentPeriodSignificant: z.number(),
    historicalAvgSignificant: z.number(),
    significanceMultiplier: z.number().nullable(),
    staleProjects: z.array(
        z.object({
            projectNumber: z.number(),
            lastEntryDate: z.string(),
            daysSilent: z.number(),
        })
    ),
    currentRelDensity: z.number(),
    previousRelDensity: z.number(),
    topImportanceEntries: z.array(
        z.object({ id: z.number(), score: z.number(), preview: z.string() })
    ),
})

/** Validate untrusted persisted data as a DigestSnapshot; returns null when it does not match. */
export function parseDigestSnapshot(data: unknown): DigestSnapshot | null {
    const result = digestSnapshotSchema.safeParse(data)
    return result.success ? result.data : null
}
