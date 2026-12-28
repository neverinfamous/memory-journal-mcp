/**
 * Regression tests for the fresh 2026-12-28 observability audit findings.
 */

import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { resolveToolCallAuditScope } from '../../src/audit/audit-tool-scope.js'
import { reconcileTopAndBatchAuditScope } from '../../src/audit/audit-batch-scope.js'
import { extractProjectRegistryNamedWorkspace } from '../../src/audit/audit-project-registry-scope.js'
import { AuditLogger } from '../../src/audit/audit-logger.js'
import { MetricsAccumulator } from '../../src/observability/metrics.js'
import { formatPrometheusMetrics } from '../../src/observability/prometheus-formatter.js'

describe('audit-observability-fresh regressions', () => {
    describe('resolveToolCallAuditScope rawArgUri precedence', () => {
        it('suppresses session fallback when args contain traversal URI even if sensitiveTarget is pre-canonicalized', () => {
            const scope = resolveToolCallAuditScope(
                'read_resource',
                { uri: 'memory://briefing/ws-a/../../team/recent' },
                true,
                'memory://team/recent',
                {
                    activeWorkspaceId: 'fallback-ws',
                    activeProjectNumber: 42,
                }
            )
            expect(scope.workspaceId).toBeUndefined()
            expect(scope.projectNumber).toBeUndefined()
        })

        it('suppresses session fallback when args contain control-char URI alongside pre-canonicalized sensitiveTarget', () => {
            const scope = resolveToolCallAuditScope(
                'read_resource',
                { uri: 'memory://team\t/recent' },
                true,
                'memory://team/recent',
                {
                    activeWorkspaceId: 'fallback-ws',
                    activeProjectNumber: 42,
                }
            )
            expect(scope.workspaceId).toBeUndefined()
            expect(scope.projectNumber).toBeUndefined()
        })
    })

    describe('reconcileTopAndBatchAuditScope partial workspace fallback suppression', () => {
        it('sets suppressBatchFallback when top-level workspace matches partial item-level workspaces and project is omitted', () => {
            const reconciled = reconcileTopAndBatchAuditScope({
                workspaceId: 'ws-a',
                projectNumber: undefined,
                explicitWildcardWorkspace: false,
                explicitZeroProject: false,
                explicitInvalidWorkspace: false,
                batchScope: {
                    workspaceId: undefined,
                    projectNumber: undefined,
                    firstItemWs: 'ws-a',
                    firstItemProj: 5,
                    hasMixedWs: false,
                    hasMixedProj: false,
                    hasPartialWs: true,
                    hasPartialProj: false,
                    anyInvalidWs: false,
                    hasBatchContainer: true,
                    suppressedMalformedOrOversized: false,
                    explicitWildcardWorkspace: false,
                    explicitZeroProject: false,
                    suppressFallback: true,
                },
            })
            expect(reconciled.workspaceId).toBe('ws-a')
            expect(reconciled.projectNumber).toBeUndefined()
            expect(reconciled.suppressBatchFallback).toBe(true)
        })
    })

    describe('extractProjectRegistryNamedWorkspace fail-closed length check', () => {
        it('returns invalid for a 256-character workspace name without overlong flag', () => {
            const result = extractProjectRegistryNamedWorkspace({
                name: 'a'.repeat(256),
            })
            expect(result).toEqual({ kind: 'invalid' })
        })
    })

    describe('AuditLogger ENOENT directory recreation', () => {
        it('recreates the log directory on retry after external removal', async () => {
            const rootDir = mkdtempSync(join(tmpdir(), `mj-audit-enoent-${randomUUID()}-`))
            const logDir = join(rootDir, 'logs')
            const logPath = join(logDir, 'mcp-audit.jsonl')
            const logger = new AuditLogger({
                enabled: true,
                logPath,
                maxSizeBytes: 1024 * 1024,
                redact: false,
                auditReads: true,
            })
            try {
                logger.log({
                    timestamp: new Date().toISOString(),
                    requestId: 'req-1',
                    tool: 'test_tool',
                    category: 'read',
                    scope: 'read',
                    durationMs: 1,
                    tokenEstimate: 1,
                    success: true,
                })
                await logger.flush()
                expect(existsSync(logPath)).toBe(true)

                // Simulate external directory removal while logger has dirEnsured=true
                rmSync(logDir, { recursive: true, force: true })
                expect(existsSync(logDir)).toBe(false)

                logger.log({
                    timestamp: new Date().toISOString(),
                    requestId: 'req-2',
                    tool: 'test_tool',
                    category: 'read',
                    scope: 'read',
                    durationMs: 2,
                    tokenEstimate: 1,
                    success: true,
                })
                // First flush fails with ENOENT and resets dirEnsured=false, buffering req-2
                await logger.flush()
                // Second flush recreates the directory and writes the buffered entry
                await logger.flush()

                expect(existsSync(logPath)).toBe(true)
                const content = readFileSync(logPath, 'utf-8')
                expect(content).toContain('"requestId":"req-2"')
            } finally {
                try {
                    await logger.close()
                } finally {
                    rmSync(rootDir, { recursive: true, force: true })
                }
            }
        })
    })

    describe('formatPrometheusMetrics sanity', () => {
        it('emits valid Prometheus 0.0.4 label names for server info', () => {
            const metrics = new MetricsAccumulator()
            const sys = metrics.getSystemMetrics()
            const text = formatPrometheusMetrics(metrics)
            expect(text).toContain(
                `mcp_server_info{version="${sys.nodeVersion}",platform="${sys.platform}"} 1`
            )
        })
    })
})
