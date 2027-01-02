/**
 * Argument Schema & Scope Resolution for `optimize-journal` Prompt
 *
 * [BOUNDARY] Pure leaf module defining `optimize-journal` argument parsing and scope resolution.
 */

import { z } from 'zod'
import type { BriefingConfig } from '../resources/shared.js'
import { ValidationError } from '../../types/errors.js'
import { coerceNumber } from '../../utils/query-helpers.js'
import { parseCanonicalPositiveInt } from '../../utils/safe-positive-int.js'
import {
    PROJECT_KEY_CONTROL_CHAR_RE,
    exactRegistryKey,
    isForbiddenProjectKey,
    uniqueWorkspaceForProject,
} from '../../utils/write-scope.js'
import { sanitizePromptTarget } from './adversarial-helpers.js'
import { sanitizeErrorEchoToken } from '../resources/fencing-helpers.js'

export const optimizeJournalArgsSchema = z.object({
    lookback: z.preprocess(
        coerceNumber,
        z.number().int().min(1).max(2000).optional().default(10)
    ),
    limit: z.preprocess(coerceNumber, z.number().int().min(0).max(50000).optional()),
    project: z.preprocess(
        (val) =>
            typeof val === 'string' &&
            val.length <= 255 &&
            !PROJECT_KEY_CONTROL_CHAR_RE.test(val)
                ? val.trim()
                : val,
        z
            .string()
            .max(255)
            .refine((val) => !PROJECT_KEY_CONTROL_CHAR_RE.test(val), 'Invalid project identifier.')
            .optional()
    ),
    autoRun: z.preprocess(
        (val) => {
            if (typeof val === 'boolean') return val
            if (typeof val !== 'string' || val.length > 10_000) return val
            const trimmed = val.trim().toLowerCase()
            if (trimmed === '') return undefined
            if (trimmed === 'true' || trimmed === '1' || trimmed === 'yes') return true
            if (trimmed === 'false' || trimmed === '0' || trimmed === 'no') return false
            return val
        },
        z.boolean().optional().default(false)
    ),
    mode: z.preprocess(
        (val) => {
            if (typeof val !== 'string' || val.length > 10_000) return val
            const trimmed = val.trim().toLowerCase()
            return trimmed === '' ? undefined : trimmed
        },
        z.enum(['quick', 'targeted', 'full']).optional().default('full')
    ),
    targetDimension: z.preprocess(
        (val) => {
            if (typeof val !== 'string' || val.length > 10_000) return val
            const trimmed = val.trim().toLowerCase()
            return trimmed === '' ? undefined : trimmed
        },
        z
            .enum(['unassigned', 'relationships', 'scores', 'tags', 'legacy-commits', 'all'])
            .optional()
            .default('all')
    ),
}).strict()

// [BOUNDARY] Validates rawProjectArg alongside targetProject because sanitizePromptTarget
// strips control characters and truncates oversized strings prior to scope resolution.
export function resolveOptimizeTargetScope(
    targetProject: string | undefined,
    registry: BriefingConfig['projectRegistry'],
    rawProjectArg?: string
): { workspaceId: string; projectNumber?: number } {
    if (
        rawProjectArg !== undefined &&
        rawProjectArg !== '' &&
        (rawProjectArg.length > 255 || PROJECT_KEY_CONTROL_CHAR_RE.test(rawProjectArg))
    ) {
        throw new ValidationError('Invalid project identifier.')
    }
    const trimmedTarget = targetProject?.trim() ?? ''
    if (targetProject === undefined || trimmedTarget === '') {
        return { workspaceId: '*' }
    }
    if (
        trimmedTarget !== '*' &&
        (isForbiddenProjectKey(rawProjectArg ?? targetProject) || isForbiddenProjectKey(targetProject))
    ) {
        throw new ValidationError(`Invalid project '${sanitizeErrorEchoToken(targetProject, 64)}'.`)
    }
    const matchedKey = exactRegistryKey(trimmedTarget, registry)
    if (matchedKey !== undefined) {
        const matchedNum =
            registry !== undefined && Object.hasOwn(registry, matchedKey)
                ? registry[matchedKey]?.project_number
                : undefined
        return matchedNum !== undefined
            ? { workspaceId: matchedKey, projectNumber: matchedNum }
            : { workspaceId: matchedKey }
    }
    if (/^#?[+-]?\d+$/.test(trimmedTarget)) {
        const parsedNum = /^#?([1-9]\d*)$/.test(trimmedTarget)
            ? parseCanonicalPositiveInt(trimmedTarget.replace(/^#/, ''))
            : undefined
        if (parsedNum === undefined) {
            throw new ValidationError(
                `Invalid project '${sanitizeErrorEchoToken(targetProject, 64)}'. Expected a canonical positive integer or a registered project name.`
            )
        }
        const uniqueWorkspace = uniqueWorkspaceForProject(parsedNum, registry)
        if (registry !== undefined && Object.keys(registry).length > 0 && uniqueWorkspace === undefined) {
            throw new ValidationError(
                `project_number ${String(parsedNum)} is not a unique registered project.`
            )
        }
        if (uniqueWorkspace === undefined) {
            return { workspaceId: '*', projectNumber: parsedNum }
        }
        return { workspaceId: uniqueWorkspace, projectNumber: parsedNum }
    }
    return { workspaceId: trimmedTarget }
}

const ALLOWED_OPTIMIZE_PROMPT_KEYS = new Set(Object.keys(optimizeJournalArgsSchema.shape))

export interface ParsedOptimizePromptArgs {
    lookback: number
    targetProject: string | undefined
    autoRun: boolean
    mode: string
    targetDimension: string
    isAutonomousFull: boolean
    entryLimit: number
}

export function parseOptimizePromptArgs(rawArgs: Record<string, string>): ParsedOptimizePromptArgs {
    for (const key of Object.keys(rawArgs)) {
        if (!ALLOWED_OPTIMIZE_PROMPT_KEYS.has(key)) {
            throw new ValidationError(
                `Unknown argument '${sanitizeErrorEchoToken(key, 64)}' for optimize-journal prompt.`
            )
        }
    }
    const lookbackRes = optimizeJournalArgsSchema.shape.lookback.safeParse(rawArgs['lookback'])
    const lookback = lookbackRes.success ? lookbackRes.data : 10
    const projectRes = optimizeJournalArgsSchema.shape.project.safeParse(rawArgs['project'])
    const rawTargetProject = projectRes.success ? projectRes.data : undefined
    const targetProject =
        rawTargetProject !== undefined && rawTargetProject !== ''
            ? sanitizePromptTarget(rawTargetProject)
            : undefined
    const autoRunRes = optimizeJournalArgsSchema.shape.autoRun.safeParse(rawArgs['autoRun'])
    const autoRun = autoRunRes.success ? autoRunRes.data : false
    // [INVARIANT] Blank/omitted mode resolves to schema default `'full'`; invalid non-empty
    // values fail safe to bounded `'quick'` so typos never escalate to unbounded `'full'`.
    const modeRes = optimizeJournalArgsSchema.shape.mode.safeParse(rawArgs['mode'])
    const mode = modeRes.success ? modeRes.data : 'quick'
    const dimRes = optimizeJournalArgsSchema.shape.targetDimension.safeParse(
        rawArgs['targetDimension']
    )
    const targetDimension = dimRes.success ? dimRes.data : 'all'
    const isAutonomousFull = autoRun || mode === 'full'
    const rawLimit = rawArgs['limit']
    const hasExplicitLimit = typeof rawLimit === 'string' && rawLimit.trim() !== ''
    const limitRes = optimizeJournalArgsSchema.shape.limit.safeParse(rawLimit)
    // [INVARIANT] 0 means unbounded for isAutonomousFull when limit is omitted/blank; invalid non-empty limits fail safe to bounded 500.
    const entryLimit =
        limitRes.success && limitRes.data !== undefined
            ? limitRes.data
            : hasExplicitLimit
              ? 500
              : isAutonomousFull
                ? 0
                : 500
    return {
        lookback,
        targetProject,
        autoRun,
        mode,
        targetDimension,
        isAutonomousFull,
        entryLimit,
    }
}
