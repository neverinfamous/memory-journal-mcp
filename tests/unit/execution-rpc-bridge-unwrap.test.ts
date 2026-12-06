import { MessageChannel } from 'node:worker_threads'
import { describe, expect, it } from 'vitest'
import { createExecutionRpcBridge } from '../../src/codemode/worker/execution-rpc-bridge.js'
import { wrapResult } from '../../src/codemode/worker-result-proxy.js'
import type { RpcRequest } from '../../src/codemode/types.js'

describe('createExecutionRpcBridge proxy unwrapping', () => {
    it('deep-unwraps wrapResult proxies in RPC args before postMessage', async () => {
        const { port1: hostPort, port2: workerPort } = new MessageChannel()
        const bridge = createExecutionRpcBridge(workerPort)
        try {
            const wrapped = wrapResult({
                success: true,
                entries: [{ id: 101 }, { id: 102 }],
            })
            const entryIds =
                typeof wrapped === 'object' && wrapped !== null
                    ? Reflect.get(wrapped, 'entryIds')
                    : undefined

            const received = new Promise<RpcRequest>((resolve) => {
                hostPort.once('message', (msg: RpcRequest) => {
                    resolve(msg)
                    hostPort.postMessage({ id: msg.id, result: { success: true } })
                })
            })

            const result = await bridge.sendRpcRequest({
                group: 'team',
                method: 'batchDelete',
                args: [{ ids: entryIds, permanent: true }],
            })

            const req = await received
            expect(req.args).toEqual([{ ids: [101, 102], permanent: true }])
            expect(result).toEqual({ success: true })
        } finally {
            bridge.closeBridge('test cleanup')
            hostPort.close()
        }
    })
})
