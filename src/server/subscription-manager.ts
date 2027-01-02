import type { McpServer } from '@modelcontextprotocol/server'
import { logger } from '../utils/logger.js'
import { getBaseUri, RESOURCE_URI_ALIASES } from '../handlers/resources/uri-and-fencing.js'

const CANONICAL_BASE_URI_ALIASES: ReadonlyMap<string, string> = new Map(
    Object.entries(RESOURCE_URI_ALIASES)
)

const PREFIX_FAMILY_ROOTS: readonly string[] = [
    'memory://briefing',
    'memory://graph',
    'memory://staleness',
]

const PREFIX_FAMILY_ROOT_SET = new Set(PREFIX_FAMILY_ROOTS)

function canonicalizeBaseUri(uri: string): string {
    const base = getBaseUri(uri)
    return CANONICAL_BASE_URI_ALIASES.get(base) ?? base
}

function findPrefixFamilyRoot(canonicalBase: string): string | undefined {
    for (const root of PREFIX_FAMILY_ROOTS) {
        if (canonicalBase.startsWith(`${root}/`)) {
            return root
        }
    }
    return undefined
}

/**
 * Manages MCP resource subscriptions globally for the server.
 * Tracks which transport sessions are subscribed to which resource URIs,
 * and maintains references to the McpServer instances to broadcast notifications.
 * [INVARIANT] `baseUriToSubUris` and `prefixFamilyToSubUris` must stay synchronized with `subscriptions` across subscribe/unsubscribe/eviction; `notifyResourceUpdated` coalesces per microtask.
 */
export class SubscriptionManager {
    private static readonly MAX_TRACKED_SESSIONS = 1000
    private static readonly MAX_TRACKED_URIS = 1000
    private static readonly MAX_SUBSCRIPTIONS_PER_SESSION = 100

    private servers = new Map<string, McpServer>()
    private subscriptions = new Map<string, Set<string>>()
    private sessionUris = new Map<string, Set<string>>()

    // Reverse index: canonicalized base URI -> Set of subscribed full URI strings
    private baseUriToSubUris = new Map<string, Set<string>>()

    // Reverse index: prefix family root (e.g. 'memory://briefing') -> Set of subscribed child URI strings
    private prefixFamilyToSubUris = new Map<string, Set<string>>()

    // Microtask-coalesced pending resource notifications
    private pendingNotificationUris = new Set<string>()
    private pendingNotificationWaiters: { resolve: () => void; reject: (err: unknown) => void }[] = []
    private flushScheduled = false

    private indexSubscribedUri(uri: string): void {
        const canonicalBase = canonicalizeBaseUri(uri)
        let urisForBase = this.baseUriToSubUris.get(canonicalBase)
        if (urisForBase === undefined) {
            urisForBase = new Set<string>()
            this.baseUriToSubUris.set(canonicalBase, urisForBase)
        }
        urisForBase.add(uri)

        const familyRoot = findPrefixFamilyRoot(canonicalBase)
        if (familyRoot !== undefined) {
            let urisForFamily = this.prefixFamilyToSubUris.get(familyRoot)
            if (urisForFamily === undefined) {
                urisForFamily = new Set<string>()
                this.prefixFamilyToSubUris.set(familyRoot, urisForFamily)
            }
            urisForFamily.add(uri)
        }
    }

    private unindexSubscribedUri(uri: string): void {
        const canonicalBase = canonicalizeBaseUri(uri)
        const urisForBase = this.baseUriToSubUris.get(canonicalBase)
        if (urisForBase !== undefined) {
            urisForBase.delete(uri)
            if (urisForBase.size === 0) {
                this.baseUriToSubUris.delete(canonicalBase)
            }
        }

        const familyRoot = findPrefixFamilyRoot(canonicalBase)
        if (familyRoot !== undefined) {
            const urisForFamily = this.prefixFamilyToSubUris.get(familyRoot)
            if (urisForFamily !== undefined) {
                urisForFamily.delete(uri)
                if (urisForFamily.size === 0) {
                    this.prefixFamilyToSubUris.delete(familyRoot)
                }
            }
        }
    }

    /**
     * Register a server instance for a session to allow sending notifications.
     */
    public registerServer(sessionId: string, server: McpServer): void {
        if (!this.servers.has(sessionId) && this.servers.size >= SubscriptionManager.MAX_TRACKED_SESSIONS) {
            const oldestKey = this.servers.keys().next().value
            if (oldestKey !== undefined) {
                this.unregisterServer(oldestKey)
            }
        }
        this.servers.set(sessionId, server)
    }

    /**
     * Unregister a server instance and clean up its subscriptions.
     */
    public unregisterServer(sessionId: string): void {
        this.servers.delete(sessionId)
        this.unsubscribeSession(sessionId)
    }

    /** Unregister `sessionId` only when it is still bound to `server`. */
    public unregisterServerIfMatch(sessionId: string, server: McpServer): void {
        if (this.servers.get(sessionId) === server) {
            this.unregisterServer(sessionId)
        }
    }

    private static readonly MAX_SUBSCRIPTION_URI_BYTES = 8192

    /**
     * Subscribe a session to a resource URI.
     * Returns `false` when the URI exceeds the byte cap, contains leading/trailing whitespace (`uri !== uri.trim()`), contains a `#fragment`, or per-session/global limits reject it.
     */
    public subscribe(uri: string, sessionId?: string): boolean {
        if (
            uri.length * 3 > SubscriptionManager.MAX_SUBSCRIPTION_URI_BYTES &&
            Buffer.byteLength(uri, 'utf8') > SubscriptionManager.MAX_SUBSCRIPTION_URI_BYTES
        ) {
            logger.warning('SubscriptionManager rejected oversized resource URI', {
                module: 'SubscriptionManager',
            })
            return false
        }
        if (uri !== uri.trim()) {
            logger.warning('SubscriptionManager rejected whitespace-padded resource URI', {
                module: 'SubscriptionManager',
            })
            return false
        }
        if (uri.includes('#')) {
            logger.warning('SubscriptionManager rejected fragment-containing resource URI', {
                module: 'SubscriptionManager',
            })
            return false
        }
        if (sessionId === undefined || sessionId === '') {
            sessionId = 'stdio' // Fallback for stdio transport (stateless HTTP rejects subscriptions)
        }

        let urisForSession = this.sessionUris.get(sessionId)
        if (urisForSession?.has(uri) === true) {
            return true
        }
        if ((urisForSession?.size ?? 0) >= SubscriptionManager.MAX_SUBSCRIPTIONS_PER_SESSION) {
            logger.warning(`Session ${sessionId} reached maximum resource subscription limit`, {
                module: 'SubscriptionManager',
            })
            return false
        }

        let sessions = this.subscriptions.get(uri)
        if (!sessions) {
            if (this.subscriptions.size >= SubscriptionManager.MAX_TRACKED_URIS) {
                logger.warning('SubscriptionManager reached maximum tracked URI limit', {
                    module: 'SubscriptionManager',
                })
                return false
            }
            sessions = new Set<string>()
            this.subscriptions.set(uri, sessions)
            this.indexSubscribedUri(uri)
        }

        sessions.add(sessionId)
        if (urisForSession === undefined) {
            urisForSession = new Set<string>()
            this.sessionUris.set(sessionId, urisForSession)
        }
        urisForSession.add(uri)
        logger.debug(`Session ${sessionId} subscribed to resource ${uri}`, {
            module: 'SubscriptionManager',
        })
        return true
    }

    /**
     * Unsubscribe a session from a resource URI.
     */
    public unsubscribe(uri: string, sessionId?: string): void {
        if (sessionId === undefined || sessionId === '') {
            sessionId = 'stdio'
        }

        const sessions = this.subscriptions.get(uri)
        if (sessions?.has(sessionId)) {
            sessions.delete(sessionId)
            const urisForSession = this.sessionUris.get(sessionId)
            if (urisForSession !== undefined) {
                urisForSession.delete(uri)
                if (urisForSession.size === 0) {
                    this.sessionUris.delete(sessionId)
                }
            }
            logger.debug(`Session ${sessionId} unsubscribed from resource ${uri}`, {
                module: 'SubscriptionManager',
            })

            if (sessions.size === 0) {
                this.subscriptions.delete(uri)
                this.unindexSubscribedUri(uri)
            }
        }
    }

    /**
     * Unsubscribe a session from all resources (useful on transport disconnect).
     */
    public unsubscribeSession(sessionId: string): void {
        const urisForSession = this.sessionUris.get(sessionId)
        if (urisForSession === undefined || urisForSession.size === 0) {
            this.sessionUris.delete(sessionId)
            return
        }
        let count = 0
        for (const uri of urisForSession) {
            const sessions = this.subscriptions.get(uri)
            if (sessions?.delete(sessionId)) {
                count++
                if (sessions.size === 0) {
                    this.subscriptions.delete(uri)
                    this.unindexSubscribedUri(uri)
                }
            }
        }
        this.sessionUris.delete(sessionId)
        if (count > 0) {
            logger.debug(
                `Session ${sessionId} disconnected, removed ${String(count)} subscriptions`,
                { module: 'SubscriptionManager' }
            )
        }
    }

    private hasPotentialSubscribers(uri: string): boolean {
        if (this.subscriptions.size === 0) return false
        if (this.subscriptions.has(uri)) return true
        const canonicalBase = canonicalizeBaseUri(uri)
        if (this.baseUriToSubUris.has(canonicalBase)) return true
        if (PREFIX_FAMILY_ROOT_SET.has(canonicalBase) && this.prefixFamilyToSubUris.has(canonicalBase)) {
            return true
        }
        const familyRoot = findPrefixFamilyRoot(canonicalBase)
        return familyRoot !== undefined && this.baseUriToSubUris.has(familyRoot)
    }

    /**
     * Notifies all subscribed clients that a resource has changed (coalesced per microtask).
     */
    public notifyResourceUpdated(uri: string): Promise<void> {
        if (!this.hasPotentialSubscribers(uri)) return Promise.resolve()
        this.pendingNotificationUris.add(uri)
        return new Promise<void>((resolve, reject) => {
            this.pendingNotificationWaiters.push({ resolve, reject })
            if (!this.flushScheduled) {
                this.flushScheduled = true
                queueMicrotask(() => {
                    void this.flushPendingNotifications()
                })
            }
        })
    }

    private collectTargetsForUri(uri: string): [string, Set<string>][] {
        const canonicalBase = canonicalizeBaseUri(uri)
        const seenUris = new Set<string>()
        const targets: [string, Set<string>][] = []
        const pushIfActive = (subUri: string, sessions: Set<string>): void => {
            if (sessions.size === 0 || seenUris.has(subUri)) return
            seenUris.add(subUri)
            targets.push([subUri, sessions])
        }
        const pushBucket = (subUris: Set<string> | undefined): void => {
            if (subUris === undefined) return
            for (const subUri of subUris) {
                const subSessions = this.subscriptions.get(subUri)
                if (subSessions !== undefined) pushIfActive(subUri, subSessions)
            }
        }

        const directSessions = this.subscriptions.get(uri)
        if (directSessions !== undefined) {
            pushIfActive(uri, directSessions)
        }
        pushBucket(this.baseUriToSubUris.get(canonicalBase))

        if (PREFIX_FAMILY_ROOT_SET.has(canonicalBase)) {
            pushBucket(this.prefixFamilyToSubUris.get(canonicalBase))
        } else {
            const familyRoot = findPrefixFamilyRoot(canonicalBase)
            if (familyRoot !== undefined) {
                pushBucket(this.baseUriToSubUris.get(familyRoot))
            }
        }
        return targets
    }

    private enqueueTargetNotifications(
        targetUri: string,
        sessions: Set<string>,
        sent: Set<string>,
        promises: Promise<void>[]
    ): void {
        for (const sessionId of sessions) {
            const dedupKey = `${sessionId}\0${targetUri}`
            if (sent.has(dedupKey)) continue
            sent.add(dedupKey)
            const server = this.servers.get(sessionId)
            if (server === undefined) continue
            promises.push(
                server.server.sendResourceUpdated({ uri: targetUri }).catch((error: unknown) => {
                    logger.error(`Failed to notify session ${sessionId} for ${targetUri}`, {
                        module: 'SubscriptionManager',
                        error: error instanceof Error ? error : new Error(String(error)),
                    })
                })
            )
        }
    }

    private async flushPendingNotifications(): Promise<void> {
        this.flushScheduled = false
        const uris = Array.from(this.pendingNotificationUris)
        this.pendingNotificationUris.clear()
        const waiters = this.pendingNotificationWaiters
        this.pendingNotificationWaiters = []

        try {
            const promises: Promise<void>[] = []
            const sent = new Set<string>()
            for (const uri of uris) {
                for (const [targetUri, sessions] of this.collectTargetsForUri(uri)) {
                    this.enqueueTargetNotifications(targetUri, sessions, sent, promises)
                }
            }
            if (promises.length > 0) {
                await Promise.allSettled(promises)
            }
            for (const w of waiters) w.resolve()
        } catch (err) {
            for (const w of waiters) w.reject(err)
        }
    }

    /**
     * Broadcasts a generic notification to all connected clients.
     */
    public async broadcastNotification(method: string): Promise<void> {
        if (this.servers.size === 0) {
            return
        }

        const promises: Promise<void>[] = []
        for (const [sessionId, server] of this.servers.entries()) {
            promises.push(
                server.server.notification({ method }).catch((error: unknown) => {
                    logger.debug(`Failed to broadcast ${method} to session ${sessionId}`, {
                        module: 'SubscriptionManager',
                        error: error instanceof Error ? error.message : String(error),
                    })
                })
            )
        }
        await Promise.allSettled(promises)
    }
}

export const globalSubscriptionManager = new SubscriptionManager()
