import { MessageChannel } from 'node:worker_threads'
import vm from 'node:vm'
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

    it('rejects depth > MAX_UNWRAP_DEPTH with RangeError before postMessage (B-H1)', async () => {
        const { port1: hostPort, port2: workerPort } = new MessageChannel()
        const bridge = createExecutionRpcBridge(workerPort)
        let posted = false
        hostPort.on('message', () => {
            posted = true
        })
        try {
            let nested: unknown = new Array<number>(5).fill(1)
            for (let i = 0; i < 66; i++) {
                nested = { a: nested }
            }
            await expect(
                bridge.sendRpcRequest({ group: 'core', method: 'createEntry', args: [nested] })
            ).rejects.toThrow(RangeError)
            expect(posted).toBe(false)
        } finally {
            bridge.closeBridge('test cleanup')
            hostPort.close()
        }
    })

    it('budgets TypedArray, ArrayBuffer, DataView, Map, and Set before postMessage (B-H1)', async () => {
        const { port1: hostPort, port2: workerPort } = new MessageChannel()
        const bridge = createExecutionRpcBridge(workerPort)
        let posted = false
        hostPort.on('message', () => {
            posted = true
        })
        try {
            await expect(
                bridge.sendRpcRequest({
                    group: 'core',
                    method: 'createEntry',
                    args: [new Uint8Array(30_000)],
                })
            ).rejects.toThrow(RangeError)

            await expect(
                bridge.sendRpcRequest({
                    group: 'core',
                    method: 'createEntry',
                    args: [new ArrayBuffer(30_000)],
                })
            ).rejects.toThrow(RangeError)

            await expect(
                bridge.sendRpcRequest({
                    group: 'core',
                    method: 'createEntry',
                    args: [new DataView(new ArrayBuffer(30_000))],
                })
            ).rejects.toThrow(RangeError)

            const bigSet = new Set<number>()
            for (let i = 0; i < 25_001; i++) bigSet.add(i)
            await expect(
                bridge.sendRpcRequest({ group: 'core', method: 'createEntry', args: [bigSet] })
            ).rejects.toThrow(RangeError)

            const bigMap = new Map<number, number>()
            for (let i = 0; i < 12_501; i++) bigMap.set(i, i)
            await expect(
                bridge.sendRpcRequest({ group: 'core', method: 'createEntry', args: [bigMap] })
            ).rejects.toThrow(RangeError)

            expect(posted).toBe(false)
        } finally {
            bridge.closeBridge('test cleanup')
            hostPort.close()
        }
    })

    it('blocks inner-VM Symbol.toStringTag Date spoof on large arrays (B-H1)', async () => {
        const { port1: hostPort, port2: workerPort } = new MessageChannel()
        const bridge = createExecutionRpcBridge(workerPort)
        let posted = false
        hostPort.on('message', () => {
            posted = true
        })
        try {
            const spoofedArr = vm.runInNewContext(`
                const arr = new Array(30000).fill(1);
                Object.defineProperty(arr, Symbol.toStringTag, { value: 'Date' });
                arr;
            `) as unknown
            await expect(
                bridge.sendRpcRequest({ group: 'core', method: 'createEntry', args: [spoofedArr] })
            ).rejects.toThrow(RangeError)
            expect(posted).toBe(false)
        } finally {
            bridge.closeBridge('test cleanup')
            hostPort.close()
        }
    })

    it('rejects shadowed byteLength/NaN/negative, 1-byte buffer slices, and nested Map/Set/Error payloads (B-H2)', async () => {
        const { port1: hostPort, port2: workerPort } = new MessageChannel()
        const bridge = createExecutionRpcBridge(workerPort)
        let posted = false
        hostPort.on('message', () => {
            posted = true
        })
        try {
            const shadowed = new ArrayBuffer(64_000)
            Object.defineProperty(shadowed, 'byteLength', { value: 0 })
            await expect(
                bridge.sendRpcRequest({ group: 'core', method: 'createEntry', args: [shadowed] })
            ).rejects.toThrow(RangeError)

            const shadowedNan = new ArrayBuffer(64_000)
            Object.defineProperty(shadowedNan, 'byteLength', { value: Number.NaN })
            await expect(
                bridge.sendRpcRequest({ group: 'core', method: 'createEntry', args: [shadowedNan] })
            ).rejects.toThrow(RangeError)

            const sliceView = new Uint8Array(new ArrayBuffer(64_000), 0, 1)
            await expect(
                bridge.sendRpcRequest({ group: 'core', method: 'createEntry', args: [sliceView] })
            ).rejects.toThrow(RangeError)

            const dataViewSlice = new DataView(new ArrayBuffer(64_000), 0, 1)
            await expect(
                bridge.sendRpcRequest({ group: 'core', method: 'createEntry', args: [dataViewSlice] })
            ).rejects.toThrow(RangeError)

            const mapWithBuf = new Map<number, unknown>([[0, new ArrayBuffer(64_000)]])
            await expect(
                bridge.sendRpcRequest({ group: 'core', method: 'createEntry', args: [mapWithBuf] })
            ).rejects.toThrow(RangeError)

            const setWithBuf = new Set<unknown>([new ArrayBuffer(64_000)])
            await expect(
                bridge.sendRpcRequest({ group: 'core', method: 'createEntry', args: [setWithBuf] })
            ).rejects.toThrow(RangeError)

            const errWithCause = new Error('x', { cause: new ArrayBuffer(64_000) })
            await expect(
                bridge.sendRpcRequest({ group: 'core', method: 'createEntry', args: [errWithCause] })
            ).rejects.toThrow(RangeError)

            expect(posted).toBe(false)
        } finally {
            bridge.closeBridge('test cleanup')
            hostPort.close()
        }
    })

    it('rejects top-level 6MB strings (B-H3), clones getters eagerly (B-H4), and unboxes/bounds boxed Strings in O(1) (B-M1)', async () => {
        const { port1: hostPort, port2: workerPort } = new MessageChannel()
        const bridge = createExecutionRpcBridge(workerPort)
        let posted = false
        hostPort.on('message', (msg: RpcRequest) => {
            posted = true
            hostPort.postMessage({ id: msg.id, result: { success: true, echoed: msg.args } })
        })
        try {
            await expect(
                bridge.sendRpcRequest({
                    group: 'core',
                    method: 'getRecentEntries',
                    args: ['A'.repeat(6_000_000)],
                })
            ).rejects.toThrow(RangeError)

            await expect(
                bridge.sendRpcRequest({
                    group: 'core',
                    method: 'getRecentEntries',
                    args: [new String('A'.repeat(6_000_000))],
                })
            ).rejects.toThrow(RangeError)
            expect(posted).toBe(false)

            let calls = 0
            const toctouObj = {
                get x() {
                    calls++
                    return calls === 1 ? 'ok' : new Uint8Array(64_000)
                },
            }
            const res = (await bridge.sendRpcRequest({
                group: 'core',
                method: 'getRecentEntries',
                args: [toctouObj, new String('small')],
            })) as { echoed: unknown[] }
            expect(calls).toBe(1)
            expect(res.echoed).toEqual([{ x: 'ok' }, 'small'])
        } finally {
            bridge.closeBridge('test cleanup')
            hostPort.close()
        }
    })

    it('blocks mutation-during-iteration (B4-H1), self-referential Map/Set TOCTOU (B4-H2), and cumulative string/RegExp/BigInt (B4-H3)', async () => {
        const { port1: hostPort, port2: workerPort } = new MessageChannel()
        const bridge = createExecutionRpcBridge(workerPort)
        let posted = false
        hostPort.on('message', (msg: RpcRequest) => {
            posted = true
            hostPort.postMessage({ id: msg.id, result: { success: true, echoed: msg.args } })
        })
        try {
            // B4-H1: Array length snapshotted before getter runs
            const mutArr: unknown[] = [
                {
                    get x() {
                        for (let i = 0; i < 100; i++) mutArr.push('extra')
                        return 1
                    },
                },
            ]
            const arrRes = (await bridge.sendRpcRequest({
                group: 'core',
                method: 'getRecentEntries',
                args: [mutArr],
            })) as { echoed: unknown[][] }
            expect(arrRes.echoed[0]).toEqual([{ x: 1 }])

            // B4-H2: Self-referential Map & Set resolve self to cloned out and invoke getter once
            let mapCalls = 0
            const mapEvil = {
                get p() {
                    mapCalls++
                    return mapCalls === 1 ? 'ok' : new Uint8Array(64_000)
                },
            }
            const selfMap = new Map<string, unknown>()
            selfMap.set('self', selfMap)
            selfMap.set('evil', mapEvil)
            await bridge.sendRpcRequest({
                group: 'core',
                method: 'getRecentEntries',
                args: [selfMap],
            })
            expect(mapCalls).toBe(1)

            let setCalls = 0
            const setEvil = {
                get p() {
                    setCalls++
                    return setCalls === 1 ? 'ok' : new Uint8Array(64_000)
                },
            }
            const selfSet = new Set<unknown>()
            selfSet.add(selfSet)
            selfSet.add(setEvil)
            await bridge.sendRpcRequest({
                group: 'core',
                method: 'getRecentEntries',
                args: [selfSet],
            })
            expect(setCalls).toBe(1)

            // B4-H3: Cumulative string chars, huge RegExp source, and huge BigInt rejected
            expect(posted).toBe(true)
            posted = false
            const repeated5M = 'a'.repeat(5_000_000)
            await expect(
                bridge.sendRpcRequest({
                    group: 'core',
                    method: 'getRecentEntries',
                    args: [[repeated5M, repeated5M]],
                })
            ).rejects.toThrow(RangeError)

            await expect(
                bridge.sendRpcRequest({
                    group: 'core',
                    method: 'getRecentEntries',
                    args: [new RegExp('a'.repeat(6_000_000))],
                })
            ).rejects.toThrow(RangeError)

            await expect(
                bridge.sendRpcRequest({
                    group: 'core',
                    method: 'getRecentEntries',
                    args: [1n << 10_000n],
                })
            ).rejects.toThrow(RangeError)

            expect(posted).toBe(false)
        } finally {
            bridge.closeBridge('test cleanup')
            hostPort.close()
        }
    })
})
