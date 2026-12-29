import { describe, it, expect, vi, beforeEach } from 'vitest'
import { SubscriptionManager } from '../../src/server/subscription-manager.js'
import type { McpServer } from '@modelcontextprotocol/server'

type Server = McpServer['server']

describe('SubscriptionManager', () => {
    let manager: SubscriptionManager
    let mockMcpInstance: McpServer
    let mockMcpServer: Server
    const mockSessionId = 'session-123'
    const mockSessionId2 = 'session-456'

    beforeEach(() => {
        manager = new SubscriptionManager()
        
        mockMcpServer = {
            sendResourceUpdated: vi.fn().mockResolvedValue(undefined),
            notification: vi.fn().mockResolvedValue(undefined),
        } as unknown as Server

        mockMcpInstance = {
            server: mockMcpServer
        } as McpServer
    })

    it('registers and unregisters servers correctly', () => {
        manager.registerServer(mockSessionId, mockMcpInstance)
        expect(manager['servers'].has(mockSessionId)).toBe(true)

        manager.unregisterServer(mockSessionId)
        expect(manager['servers'].has(mockSessionId)).toBe(false)
    })

    it('tracks resource subscriptions correctly', () => {
        manager.registerServer(mockSessionId, mockMcpInstance)
        
        expect(manager.subscribe('memory://team/recent', mockSessionId)).toBe(true)
        expect(manager['subscriptions'].get('memory://team/recent')?.has(mockSessionId)).toBe(true)

        manager.unsubscribe('memory://team/recent', mockSessionId)
        expect(manager['subscriptions'].has('memory://team/recent')).toBe(false)
    })

    it('sends notifications to subscribed sessions', async () => {
        manager.registerServer(mockSessionId, mockMcpInstance)
        manager.subscribe('memory://team/recent', mockSessionId)

        await manager.notifyResourceUpdated('memory://team/recent')

        expect(mockMcpServer.sendResourceUpdated).toHaveBeenCalledWith({
            uri: 'memory://team/recent'
        })
    })

    it('does not send notifications to unsubscribed sessions', async () => {
        manager.registerServer(mockSessionId, mockMcpInstance)
        // No subscription
        
        await manager.notifyResourceUpdated('memory://team/recent')

        expect(mockMcpServer.sendResourceUpdated).not.toHaveBeenCalled()
    })

    it('broadcasts resource updates to multiple subscribers concurrently', async () => {
        const mockServer2 = {
            sendResourceUpdated: vi.fn().mockResolvedValue(undefined),
        } as unknown as Server
        const mockInstance2 = { server: mockServer2 } as McpServer

        manager.registerServer(mockSessionId, mockMcpInstance)
        manager.registerServer(mockSessionId2, mockInstance2)
        
        manager.subscribe('memory://flags', mockSessionId)
        manager.subscribe('memory://flags', mockSessionId2)

        await manager.notifyResourceUpdated('memory://flags')

        expect(mockMcpServer.sendResourceUpdated).toHaveBeenCalledWith({
            uri: 'memory://flags'
        })
        expect(mockServer2.sendResourceUpdated).toHaveBeenCalledWith({
            uri: 'memory://flags'
        })
    })

    it('cleans up subscriptions when a session is unregistered', async () => {
        manager.registerServer(mockSessionId, mockMcpInstance)
        manager.subscribe('memory://briefing', mockSessionId)
        
        // Unregister session (simulates disconnect)
        manager.unregisterServer(mockSessionId)
        
        // Ensure subscription mapping is cleared
        expect(manager['subscriptions'].has('memory://briefing')).toBe(false)
        
        // Notifying should no longer call the server
        await manager.notifyResourceUpdated('memory://briefing')
        expect(mockMcpServer.sendResourceUpdated).not.toHaveBeenCalled()
    })

    it('broadcasts generic notifications to all connected clients', async () => {
        const mockServer2 = {
            notification: vi.fn().mockResolvedValue(undefined),
        } as unknown as Server
        const mockInstance2 = { server: mockServer2 } as McpServer

        manager.registerServer(mockSessionId, mockMcpInstance)
        manager.registerServer(mockSessionId2, mockInstance2)

        await manager.broadcastNotification('notifications/tools/list_changed')

        expect(mockMcpServer.notification).toHaveBeenCalledWith({ method: 'notifications/tools/list_changed' })
        expect(mockServer2.notification).toHaveBeenCalledWith({ method: 'notifications/tools/list_changed' })
    })

    it('fans out updates across canonical aliases and prefix families in O(1)', async () => {
        manager.registerServer(mockSessionId, mockMcpInstance)
        manager.subscribe('memory://journal/recent', mockSessionId)
        manager.subscribe('memory://entries/recent', mockSessionId)
        manager.subscribe('memory://journal/briefing', mockSessionId)
        manager.subscribe('memory://journal/graph', mockSessionId)
        manager.subscribe('memory://graph/my-repo?days=7', mockSessionId)
        manager.subscribe('memory://staleness/5', mockSessionId)

        await manager.notifyResourceUpdated('memory://recent')
        expect(mockMcpServer.sendResourceUpdated).toHaveBeenCalledWith({ uri: 'memory://journal/recent' })
        expect(mockMcpServer.sendResourceUpdated).toHaveBeenCalledWith({ uri: 'memory://entries/recent' })
        expect(mockMcpServer.sendResourceUpdated).toHaveBeenCalledTimes(2)

        vi.mocked(mockMcpServer.sendResourceUpdated).mockClear()
        await manager.notifyResourceUpdated('memory://briefing/my-repo')
        expect(mockMcpServer.sendResourceUpdated).toHaveBeenCalledWith({ uri: 'memory://journal/briefing' })
        expect(mockMcpServer.sendResourceUpdated).toHaveBeenCalledTimes(1)

        vi.mocked(mockMcpServer.sendResourceUpdated).mockClear()
        await manager.notifyResourceUpdated('memory://graph')
        expect(mockMcpServer.sendResourceUpdated).toHaveBeenCalledWith({ uri: 'memory://journal/graph' })
        expect(mockMcpServer.sendResourceUpdated).toHaveBeenCalledWith({ uri: 'memory://graph/my-repo?days=7' })
        expect(mockMcpServer.sendResourceUpdated).toHaveBeenCalledTimes(2)

        vi.mocked(mockMcpServer.sendResourceUpdated).mockClear()
        await manager.notifyResourceUpdated('memory://staleness')
        expect(mockMcpServer.sendResourceUpdated).toHaveBeenCalledWith({ uri: 'memory://staleness/5' })
        expect(mockMcpServer.sendResourceUpdated).toHaveBeenCalledTimes(1)

        // Reverse direction: child update notifies root
        manager.subscribe('memory://graph', mockSessionId)
        vi.mocked(mockMcpServer.sendResourceUpdated).mockClear()
        await manager.notifyResourceUpdated('memory://graph/other-repo')
        expect(mockMcpServer.sendResourceUpdated).toHaveBeenCalledWith({ uri: 'memory://graph' })
        expect(mockMcpServer.sendResourceUpdated).toHaveBeenCalledWith({ uri: 'memory://journal/graph' })
        expect(mockMcpServer.sendResourceUpdated).toHaveBeenCalledTimes(2)
    })

    it('short-circuits O(1) when unrelated URIs are subscribed', async () => {
        manager.registerServer(mockSessionId, mockMcpInstance)
        manager.subscribe('memory://health', mockSessionId)

        const microtaskSpy = vi.spyOn(globalThis, 'queueMicrotask')
        try {
            await manager.notifyResourceUpdated('memory://recent')
            expect(microtaskSpy).not.toHaveBeenCalled()
            expect(mockMcpServer.sendResourceUpdated).not.toHaveBeenCalled()
        } finally {
            microtaskSpy.mockRestore()
        }
    })

    it('enforces MAX_TRACKED_URIS and cleans up prefixFamilyToSubUris on unsubscribe/disconnect', () => {
        manager.registerServer(mockSessionId, mockMcpInstance)
        manager.subscribe('memory://briefing/repo-a', mockSessionId)
        expect(manager['prefixFamilyToSubUris'].get('memory://briefing')?.has('memory://briefing/repo-a')).toBe(true)

        manager.unsubscribe('memory://briefing/repo-a', mockSessionId)
        expect(manager['prefixFamilyToSubUris'].has('memory://briefing')).toBe(false)

        manager.subscribe('memory://graph/repo-b', mockSessionId)
        manager.unsubscribeSession(mockSessionId)
        expect(manager['prefixFamilyToSubUris'].has('memory://graph')).toBe(false)

        // Fill MAX_TRACKED_URIS (1000) across 10 sessions (100 per session)
        for (let s = 0; s < 10; s++) {
            const sid = `cap-sess-${String(s)}`
            for (let u = 0; u < 100; u++) {
                expect(manager.subscribe(`memory://entry/${String(s)}/${String(u)}`, sid)).toBe(true)
            }
        }
        expect(manager.subscribe('memory://entry/overflow', 'cap-sess-extra')).toBe(false)
    })

    it('canonicalizes agent-id and agent-context aliases and rejects oversized URIs', async () => {
        manager.registerServer(mockSessionId, mockMcpInstance)
        expect(manager.subscribe('memory://agent-id', mockSessionId)).toBe(true)
        expect(manager.subscribe('memory://agent-context', mockSessionId)).toBe(true)
        expect(manager.subscribe('memory://journal/agent-id', mockSessionId)).toBe(true)
        expect(manager.subscribe('memory://journal/agent-context', mockSessionId)).toBe(true)

        await manager.notifyResourceUpdated('memory://agent-context/default')
        expect(mockMcpServer.sendResourceUpdated).toHaveBeenCalledWith({ uri: 'memory://agent-id' })
        expect(mockMcpServer.sendResourceUpdated).toHaveBeenCalledWith({ uri: 'memory://agent-context' })
        expect(mockMcpServer.sendResourceUpdated).toHaveBeenCalledWith({ uri: 'memory://journal/agent-id' })
        expect(mockMcpServer.sendResourceUpdated).toHaveBeenCalledWith({ uri: 'memory://journal/agent-context' })

        const oversized = `memory://recent?q=${'a'.repeat(8192)}`
        expect(manager.subscribe(oversized, mockSessionId)).toBe(false)
        expect(manager['subscriptions'].has(oversized)).toBe(false)

        expect(manager.subscribe('memory://briefing#frag', mockSessionId)).toBe(false)
    })
})
