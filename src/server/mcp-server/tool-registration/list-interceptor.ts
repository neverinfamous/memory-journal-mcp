import type { AuditLogger } from '../../../audit/index.js'
import { enforceAccessBoundary } from '../../../auth/validation.js'
import type { ConfigManager } from '../../../utils/config-manager.js'
import { isToolVisibleForFilter } from '../../../filtering/tool-filter.js'
import { isRecord } from '../../../utils/type-guards.js'

export type RequestHandlerMap = Map<string, (req: unknown, ext: unknown) => Promise<unknown>>

const READ_SCOPED_LIST_METHODS = [
    'resources/list',
    'resources/templates/list',
    'prompts/list',
] as const

export function attachListToolsInterceptor(
    requestHandlers: RequestHandlerMap | undefined,
    configManager: ConfigManager,
    allToolNames: Set<string>,
    readOnlyHints: ReadonlyMap<string, boolean | undefined>,
    auditLogger?: AuditLogger | null
): void {
    const listToolsHandler = requestHandlers?.get('tools/list')
    if (listToolsHandler === undefined || requestHandlers === undefined) {
        return
    }

    requestHandlers.set('tools/list', async (request: unknown, extra: unknown) => {
        enforceAccessBoundary('tools/list', 'protocol', undefined, auditLogger)

        const currentConfig = configManager.getConfig()
        const enabledSet = currentConfig.toolFilterConfig?.enabledTools ?? allToolNames
        const raw = currentConfig.toolFilterConfig?.raw

        const result = await listToolsHandler(request, extra)
        if (isRecord(result) && Array.isArray(result['tools'])) {
            result['tools'] = result['tools'].filter(
                (t) =>
                    isRecord(t) &&
                    typeof t['name'] === 'string' &&
                    enabledSet.has(t['name']) &&
                    isToolVisibleForFilter(t['name'], readOnlyHints.get(t['name']), raw)
            )
        }
        return result
    })
}

/**
 * Enforce active OAuth `read` scope on MCP capability discovery endpoints
 * (`resources/list`, `resources/templates/list`, `prompts/list`).
 */
export function attachReadScopeListInterceptors(
    requestHandlers: RequestHandlerMap | undefined,
    auditLogger?: AuditLogger | null
): void {
    if (requestHandlers === undefined) return
    for (const method of READ_SCOPED_LIST_METHODS) {
        const originalHandler = requestHandlers.get(method)
        if (originalHandler === undefined) continue
        requestHandlers.set(method, async (request: unknown, extra: unknown) => {
            enforceAccessBoundary(method, 'protocol', undefined, auditLogger)
            return await originalHandler(request, extra)
        })
    }
}
