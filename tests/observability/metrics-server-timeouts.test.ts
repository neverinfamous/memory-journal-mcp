/**
 * Tests for src/observability/metrics-server.ts HTTP behavior & shutdown
 */

import * as http from 'node:http'
import * as net from 'node:net'
import { describe, it, expect, vi } from 'vitest'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { startMetricsServer } from '../../src/observability/metrics-server.js'

function getFreeLoopbackPort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const probe = net.createServer()
        probe.once('error', reject)
        probe.listen(0, '127.0.0.1', () => {
            const address = probe.address()
            const port = typeof address === 'object' && address !== null ? address.port : 0
            probe.close((err) => {
                if (err !== undefined && err !== null) {
                    reject(err)
                } else {
                    resolve(port)
                }
            })
        })
    })
}

async function httpRequestOnce(
    port: number,
    reqPath: string,
    method = 'GET'
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
    const attempt = (): Promise<{
        status: number
        headers: http.IncomingHttpHeaders
        body: string
    }> =>
        new Promise((resolve, reject) => {
            const req = http.request(
                { hostname: '127.0.0.1', port, path: reqPath, method },
                (res) => {
                    const chunks: Buffer[] = []
                    res.on('data', (chunk: Buffer) => chunks.push(chunk))
                    res.on('end', () => {
                        resolve({
                            status: res.statusCode ?? 0,
                            headers: res.headers,
                            body: Buffer.concat(chunks).toString('utf8'),
                        })
                    })
                }
            )
            req.once('error', reject)
            req.end()
        })

    for (let i = 0; i < 200; i++) {
        try {
            return await attempt()
        } catch (err: unknown) {
            const code =
                typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined
            if (code === 'ECONNREFUSED' && i < 199) {
                await new Promise<void>((resolve) => setImmediate(resolve))
                continue
            }
            throw err
        }
    }
    throw new Error('Metrics server did not begin listening in time')
}

describe('startMetricsServer timeouts & routing', () => {
    it('serves /metrics (200), /health (200), /invalid (404), HEAD, and 405 for non-GET/HEAD', async () => {
        const runtime = new ServerRuntime()
        runtime.metrics.recordResourceRead('memory://briefing/sample-repo?pin_session=false')
        const port = await getFreeLoopbackPort()
        const stop = startMetricsServer(runtime, port)

        try {
            const metricsRes = await httpRequestOnce(port, '/metrics')
            expect(metricsRes.status).toBe(200)
            expect(metricsRes.headers['content-type']).toBe('text/plain; version=0.0.4; charset=utf-8')
            expect(metricsRes.body).toContain(
                'mcp_resource_reads_total{resource="memory://briefing/sample-repo"} 1'
            )

            const headMetricsRes = await httpRequestOnce(port, '/metrics', 'HEAD')
            expect(headMetricsRes.status).toBe(200)
            expect(headMetricsRes.headers['content-type']).toBe(
                'text/plain; version=0.0.4; charset=utf-8'
            )
            expect(headMetricsRes.body).toBe('')

            const invalidRes = await httpRequestOnce(port, '/invalid')
            expect(invalidRes.status).toBe(404)
            expect(invalidRes.headers['cache-control']).toBe('no-store')
            expect(invalidRes.headers['x-content-type-options']).toBe('nosniff')

            const healthRes = await httpRequestOnce(port, '/health')
            expect(healthRes.status).toBe(200)
            expect(JSON.parse(healthRes.body)).toEqual({ status: 'ok' })

            const headHealthRes = await httpRequestOnce(port, '/health', 'HEAD')
            expect(headHealthRes.status).toBe(200)
            expect(headHealthRes.body).toBe('')

            const postMetricsRes = await httpRequestOnce(port, '/metrics', 'POST')
            expect(postMetricsRes.status).toBe(405)
            expect(postMetricsRes.headers['allow']).toBe('GET, HEAD')
            expect(postMetricsRes.headers['cache-control']).toBe('no-store')
            expect(postMetricsRes.headers['x-content-type-options']).toBe('nosniff')

            const postHealthRes = await httpRequestOnce(port, '/health', 'POST')
            expect(postHealthRes.status).toBe(405)
            expect(postHealthRes.headers['allow']).toBe('GET, HEAD')
        } finally {
            await stop()
        }
    })

    it('normalizes bracketed IPv6 MJ_METRICS_HOST ([::1]) before server.listen()', async () => {
        const previousHost = process.env['MJ_METRICS_HOST']
        const listenSpy = vi.spyOn(http.Server.prototype, 'listen')
        let stop: (() => Promise<void>) | undefined
        try {
            process.env['MJ_METRICS_HOST'] = '[::1]'
            const runtime = new ServerRuntime()
            stop = startMetricsServer(runtime, 0)
            expect(listenSpy).toHaveBeenCalledWith(0, '::1', expect.any(Function))
        } finally {
            listenSpy.mockRestore()
            if (previousHost === undefined) {
                delete process.env['MJ_METRICS_HOST']
            } else {
                process.env['MJ_METRICS_HOST'] = previousHost
            }
            if (stop !== undefined) {
                await stop()
            }
        }
    })
})
