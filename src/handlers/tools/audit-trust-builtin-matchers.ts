/**
 * [INTENT] Built-in domain path matchers for audit-driven trust freshness evaluation.
 * [INVARIANT] Pure zero-dependency leaf table imported by `audit-trust-domain-matchers.ts`
 * (preserves strict acyclic DAG and keeps `audit-trust-domain-matchers.ts` below 400 lines).
 */

const TEST_AUDIT_CONFIG_FILES: ReadonlySet<string> = new Set([
    'package.json',
    'bunfig.toml',
    'wrangler.toml',
    'wrangler.json',
    'wrangler.jsonc',
])

function isTestAuditRelevantPath(p: string): boolean {
    if (p.endsWith('.md')) return false
    if (
        p.startsWith('src/constants/instructions/') ||
        p.startsWith('src/constants/server-instructions')
    ) {
        return false
    }
    return (
        p.startsWith('src/') ||
        p.startsWith('tests/') ||
        p.startsWith('test/') ||
        p.startsWith('e2e/') ||
        p.startsWith('__tests__/') ||
        p.startsWith('test-server/') ||
        p.startsWith('test-cli/') ||
        p.startsWith('bin/') ||
        p.startsWith('proxy/') ||
        p.startsWith('scripts/') ||
        p.startsWith('.agents/scripts/') ||
        p.startsWith('config/hooks/') ||
        TEST_AUDIT_CONFIG_FILES.has(p) ||
        p.startsWith('tsconfig') ||
        p.startsWith('vitest.config.') ||
        p.startsWith('playwright.config.') ||
        p.startsWith('vite.config.')
    )
}

export const DOMAIN_PATH_MATCHERS: Readonly<Record<string, (p: string) => boolean>> = {
    'doc-audit': (p) =>
        p.endsWith('.md') ||
        p.startsWith('docs/') ||
        p.startsWith('skills/') ||
        p.startsWith('examples/') ||
        p.startsWith('src/constants/instructions/') ||
        p === 'LICENSE' ||
        p === 'NOTICE.md',
    'briefing-audit': (p) =>
        p.startsWith('src/handlers/resources/core/briefing/') ||
        p === 'src/handlers/resources/briefing-config.ts' ||
        p === 'src/handlers/resources/fencing-helpers.ts' ||
        p === 'src/handlers/resources/shared.ts' ||
        p === 'src/handlers/resources/uri-and-fencing.ts' ||
        p === 'src/handlers/resources/core/agent-context.ts' ||
        p === 'src/handlers/resources/graph.ts' ||
        p === 'src/handlers/resources/graph-neighborhood.ts' ||
        p.startsWith('src/database/sqlite-adapter/graph-pivots') ||
        p === 'src/handlers/prompts/load-briefing.ts' ||
        p.startsWith('src/utils/config-manager') ||
        p.startsWith('src/handlers/tools/admin/update_configuration') ||
        p === 'src/handlers/tools/admin/update-configuration-preprocess.ts',
    'audit-trust-audit': (p) =>
        p.startsWith('src/handlers/tools/audit-trust') ||
        p.startsWith('src/database/sqlite-adapter/audit-runs') ||
        p === 'src/database/core/audit-runs-interfaces.ts' ||
        (p.startsWith('src/database/migrations/') && p.includes('audit-runs')) ||
        p === 'src/handlers/resources/core/briefing/audit-section.ts' ||
        p.startsWith('src/cli/commands/audit-trust') ||
        p === 'src/utils/audit-profile-guards.ts' ||
        p === 'src/utils/project-registry-guards.ts' ||
        p.startsWith('src/handlers/tools/admin/project-') ||
        p === 'src/handlers/tools/admin/schemas/project-schemas.ts' ||
        p === 'src/codemode/api/project-registry-ops.ts' ||
        p === 'src/handlers/prompts/onboard-audit.ts' ||
        p === 'scripts/backfill-audit-runs.ts' ||
        p === 'src/vendor/commit/commit-audit-trust.ts',
    'repo-map-audit': (p) =>
        p.startsWith('src/handlers/resources/repo-map/') ||
        p === 'src/database/sqlite-adapter/repo-map-anchors.ts' ||
        p === 'src/handlers/prompts/maintain-code-map.ts' ||
        p.startsWith('src/cli/commands/admin-repo-map'),
    'prompt-resource-audit': (p) =>
        p.startsWith('src/handlers/prompts/') ||
        p.startsWith('src/handlers/resources/') ||
        p.startsWith('src/constants/instructions/') ||
        p.startsWith('skills/'),
    'dynamic-audit': (p) =>
        p.startsWith('src/handlers/tools/') ||
        p.startsWith('src/codemode/') ||
        p.startsWith('src/filtering/') ||
        p.startsWith('test-server/'),
    'dynamic-test': (p) =>
        p.startsWith('src/handlers/tools/') ||
        p.startsWith('src/codemode/') ||
        p.startsWith('src/filtering/') ||
        p.startsWith('src/server/') ||
        p.startsWith('src/database/') ||
        p.startsWith('src/cli/') ||
        p.startsWith('test-server/'),
    'test-audit': isTestAuditRelevantPath,
    'fuzz-test': (p) =>
        p.startsWith('src/handlers/tools/') ||
        p.startsWith('src/codemode/') ||
        p.startsWith('src/filtering/') ||
        p.startsWith('test-server/usability/') ||
        p.startsWith('usability/'),
    'observability-audit': (p) =>
        p.startsWith('src/observability/') ||
        p.startsWith('src/audit/') ||
        p.startsWith('src/utils/logger') ||
        p === 'src/utils/mcp-logger.ts' ||
        p === 'src/utils/issue-logger.ts' ||
        p.startsWith('src/handlers/resources/core/health') ||
        p === 'src/handlers/resources/core/metrics-resource.ts' ||
        p === 'src/handlers/resources/insights.ts' ||
        p.startsWith('examples/observability/') ||
        p.startsWith('test-server/infrastructure/'),
    'cli-audit': (p) => p === 'src/cli.ts' || p.startsWith('src/cli/'),
}
