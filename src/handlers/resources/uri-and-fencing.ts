import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { sanitizeDisplayIdentifier } from './fencing-helpers.js'
export {
    fenceUntrustedInline,
    sliceUntrustedInline,
    getBaseUri,
} from './fencing-helpers.js'

/**
 * Common hallucinated resource URIs mapped to their canonical equivalents.
 * Shared between resource registration and subscription canonicalization so
 * alias additions cannot drift between read routing and notifications.
 */
export const RESOURCE_URI_ALIASES: Readonly<Record<string, string>> = Object.freeze({
    'memory://journal/recent': 'memory://recent',
    'memory://journal/briefing': 'memory://briefing',
    'memory://journal/repo-map': 'memory://repo-map',
    'memory://journal/graph': 'memory://graph',
    'memory://journal/agent-id': 'memory://agent-context/default',
    'memory://journal/agent-context': 'memory://agent-context/default',
    'memory://entries/recent': 'memory://recent',
    'memory://status': 'memory://health',
    'memory://server': 'memory://health',
    'memory://tools': 'memory://help',
    'memory://agent-id': 'memory://agent-context/default',
    'memory://agent-context': 'memory://agent-context/default',
})

export function safeDecodeUriSegment(raw: string): string {
    let decoded: string
    try {
        decoded = decodeURIComponent(raw)
    } catch {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            `Malformed percent-encoding in resource URI segment: ${sanitizeDisplayIdentifier(raw, 64)}`
        )
    }
    if (/[\p{Cc}\u2028\u2029]/u.test(decoded)) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Control characters are not allowed in resource URI segments'
        )
    }
    return decoded
}
