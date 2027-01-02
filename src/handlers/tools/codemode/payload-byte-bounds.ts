/**
 * Pre-validation payload byte-size and nesting-depth bounds for Code Mode (`handler.ts`).
 * [BOUNDARY] Uses active-ancestor DAG tracking with a shared `SerializedElementBudget`, runs pre-parse structural-bounds checks on stringified JSON `context`, and rejects structures exceeding `MAX_ESTIMATE_DEPTH` without falling back to `JSON.stringify`.
 */

import { isRecord } from '../../../codemode/normalizers/shared-utils.js'
import {
    checkSerializedByteLimit,
    estimateSerializedByteBounds,
    MAX_ESTIMATE_DEPTH,
    type SerializedElementBudget,
} from '../../../codemode/serialized-byte-bounds.js'
import { checkJsonStringStructuralBounds } from '../../../codemode/shared-context-parsers.js'
import {
    exceedsMaxToolInputElements,
    getValidatedToolInputMax,
    resolveEffectiveMaxToolInputElements,
} from '../../../utils/tool-input-bounds.js'

export const MAX_CONTEXT_BYTES = 5 * 1024 * 1024
export { checkSerializedByteLimit, estimateSerializedByteBounds, MAX_ESTIMATE_DEPTH }

function validateContextPayloadBounds(
    val: unknown,
    maxElements: number,
    sharedBudget: SerializedElementBudget | undefined
): string | null {
    const remaining =
        sharedBudget !== undefined ? Math.max(0, sharedBudget.max - sharedBudget.count) : maxElements
    const ctxErr = checkSerializedByteLimit(
        val,
        MAX_CONTEXT_BYTES,
        `Security validation failed: Context exceeds maximum length of ${String(MAX_CONTEXT_BYTES)} bytes`,
        sharedBudget === undefined
            ? undefined
            : {
                  maxElements: remaining,
                  errorMsg: `Security validation failed: Tool input exceeds maximum of ${String(maxElements)} elements`,
                  budget: sharedBudget,
              }
    )
    if (ctxErr !== null || typeof val !== 'string') return ctxErr
    const trimmed = val.trim()
    const looksJson =
        (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
        (trimmed.startsWith('[') && trimmed.endsWith(']'))
    if (!looksJson) return null
    const strRemaining =
        sharedBudget !== undefined ? Math.max(0, sharedBudget.max - sharedBudget.count) : maxElements
    if (sharedBudget !== undefined && strRemaining <= 0) {
        return `Security validation failed: Tool input exceeds maximum of ${String(maxElements)} elements`
    }
    const bounds = checkJsonStringStructuralBounds(trimmed, MAX_ESTIMATE_DEPTH, strRemaining)
    if (bounds.overDepth) {
        return `Security validation failed: Payload exceeds maximum nesting depth of ${String(MAX_ESTIMATE_DEPTH)}`
    }
    if (bounds.overElements) {
        return `Security validation failed: Tool input exceeds maximum of ${String(maxElements)} elements`
    }
    return null
}

export function validateRawPayloadSize(
    params: unknown,
    maxCodeLength: number,
    configuredMaxElements?: number
): string | null {
    const maxElements = resolveEffectiveMaxToolInputElements(configuredMaxElements)
    const validatedMax = getValidatedToolInputMax(params)
    const skipElementCheck =
        !Number.isFinite(maxElements) ||
        maxElements <= 0 ||
        (validatedMax !== undefined && validatedMax <= maxElements)
    const overLimit = (): string =>
        `Security validation failed: Code exceeds maximum length of ${String(maxCodeLength)} bytes`
    if (typeof params === 'string') {
        return Buffer.byteLength(params, 'utf-8') > maxCodeLength ? overLimit() : null
    }
    if (!isRecord(params)) {
        if (!skipElementCheck && exceedsMaxToolInputElements(params, maxElements)) {
            return `Security validation failed: Tool input exceeds maximum of ${String(maxElements)} elements`
        }
        return null
    }
    const sharedBudget: SerializedElementBudget | undefined = skipElementCheck
        ? undefined
        : { count: 1, max: maxElements }
    for (const key in params) {
        if (!Object.hasOwn(params, key)) continue
        const val = params[key]
        if (sharedBudget !== undefined) {
            sharedBudget.count++
            if (sharedBudget.count > sharedBudget.max) {
                return `Security validation failed: Tool input exceeds maximum of ${String(maxElements)} elements`
            }
        }
        if (val === undefined || val === null) continue
        if (key === 'context') {
            const ctxErr = validateContextPayloadBounds(val, maxElements, sharedBudget)
            if (ctxErr !== null) return ctxErr
            continue
        }
        if (typeof val === 'string') {
            if (Buffer.byteLength(val, 'utf-8') > maxCodeLength) return overLimit()
        } else if (typeof val === 'object') {
            const objErr = checkSerializedByteLimit(
                val,
                maxCodeLength,
                overLimit(),
                sharedBudget === undefined
                    ? undefined
                    : {
                          maxElements: Math.max(0, sharedBudget.max - sharedBudget.count),
                          errorMsg: `Security validation failed: Tool input exceeds maximum of ${String(maxElements)} elements`,
                          budget: sharedBudget,
                      }
            )
            if (objErr !== null) return objErr
        }
    }
    return null
}
