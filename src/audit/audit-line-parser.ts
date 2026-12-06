import { isRecord } from '../utils/type-guards.js'
import type { AuditCategory, AuditEntry } from './types.js'

function normalizeAuditCategory(raw: unknown): AuditCategory {
    if (raw === 'read' || raw === 'write' || raw === 'admin' || raw === 'team' || raw === 'audit') {
        return raw
    }
    return 'read'
}

function filterStringArray(val: unknown): string[] {
    if (!Array.isArray(val)) return []
    const out: string[] = []
    for (const item of val) {
        if (typeof item === 'string') out.push(item)
    }
    return out
}

function buildParsedAuditEntry(rec: Record<string, unknown>): AuditEntry | null {
    if (
        typeof rec['tool'] !== 'string' ||
        typeof rec['timestamp'] !== 'string' ||
        typeof rec['success'] !== 'boolean'
    ) {
        return null
    }
    if (rec['user'] !== undefined && rec['user'] !== null && typeof rec['user'] !== 'string') return null
    if (rec['category'] !== undefined && typeof rec['category'] !== 'string') return null
    if (rec['workspaceId'] !== undefined && typeof rec['workspaceId'] !== 'string') return null
    if (rec['projectNumber'] !== undefined && typeof rec['projectNumber'] !== 'number') return null
    return {
        timestamp: rec['timestamp'],
        requestId: typeof rec['requestId'] === 'string' ? rec['requestId'] : '',
        ...(typeof rec['sessionId'] === 'string' ? { sessionId: rec['sessionId'] } : {}),
        tool: rec['tool'],
        category: normalizeAuditCategory(rec['category']),
        scope: typeof rec['scope'] === 'string' ? rec['scope'] : '',
        user: typeof rec['user'] === 'string' ? rec['user'] : null,
        scopes: filterStringArray(rec['scopes']),
        durationMs: typeof rec['durationMs'] === 'number' ? rec['durationMs'] : 0,
        success: rec['success'],
        ...(typeof rec['error'] === 'string' ? { error: rec['error'] } : {}),
        ...(isRecord(rec['args']) ? { args: rec['args'] } : {}),
        ...(typeof rec['tokenEstimate'] === 'number' ? { tokenEstimate: rec['tokenEstimate'] } : {}),
        ...(typeof rec['workspaceId'] === 'string' ? { workspaceId: rec['workspaceId'] } : {}),
        ...(typeof rec['projectNumber'] === 'number' ? { projectNumber: rec['projectNumber'] } : {}),
    }
}

/** Parse one JSONL audit line; returns null for empty, unparseable, or malformed lines. */
export function parseAuditLine(line: string | undefined): AuditEntry | null {
    if (!line || line.trim().length === 0) return null
    try {
        const parsed: unknown = JSON.parse(line)
        return isRecord(parsed) ? buildParsedAuditEntry(parsed) : null
    } catch {
        return null
    }
}
