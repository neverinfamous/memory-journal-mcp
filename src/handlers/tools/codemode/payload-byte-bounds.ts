/**
 * Pre-validation payload byte-size and nesting-depth bounds for Code Mode (`handler.ts`).
 * Uses active-ancestor DAG tracking so shared references count on every expansion and
 * rejects structures exceeding `MAX_ESTIMATE_DEPTH` without falling back to `JSON.stringify`.
 */

import { isRecord } from '../../../codemode/normalizers/shared-utils.js'
import {
    checkSerializedByteLimit,
    estimateSerializedByteBounds,
    MAX_ESTIMATE_DEPTH,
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
    skipElementCheck: boolean
): string | null {
    const ctxErr = checkSerializedByteLimit(
        val,
        MAX_CONTEXT_BYTES,
        `Security validation failed: Context exceeds maximum length of ${String(MAX_CONTEXT_BYTES)} bytes`,
        skipElementCheck
            ? undefined
            : {
                  maxElements,
                  errorMsg: `Security validation failed: Tool input exceeds maximum of ${String(maxElements)} elements`,
              }
    )
    if (ctxErr !== null || typeof val !== 'string') return ctxErr
    const trimmed = val.trim()
    const looksJson =
        (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
        (trimmed.startsWith('[') && trimmed.endsWith(']'))
    if (!looksJson) return null
    const bounds = checkJsonStringStructuralBounds(trimmed, MAX_ESTIMATE_DEPTH, maxElements)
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
    let remainingElements = maxElements - 1
    for (const key in params) {
        if (!Object.hasOwn(params, key)) continue
        const val = params[key]
        if (!skipElementCheck) {
            if (remainingElements <= 0) {
                return `Security validation failed: Tool input exceeds maximum of ${String(maxElements)} elements`
            }
            remainingElements--
        }
        if (val === undefined || val === null) continue
        if (key === 'context') {
            const ctxErr = validateContextPayloadBounds(val, maxElements, skipElementCheck)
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
                skipElementCheck
                    ? undefined
                    : {
                          maxElements: remainingElements,
                          errorMsg: `Security validation failed: Tool input exceeds maximum of ${String(maxElements)} elements`,
                      }
            )
            if (objErr !== null) return objErr
        }
    }
    return null
}
