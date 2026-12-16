# Contributing to Memory Journal MCP Server

Thank you for your interest in contributing to the Memory Journal MCP Server! This project is built by developers, for developers, and we welcome contributions that make the journaling experience better for everyone.

## 🚀 Quick Start

1. **Fork the repository** on GitHub
2. **Clone your fork** locally
3. **Create a feature branch** from `main`
4. **Make your changes** and test thoroughly
5. **Submit a pull request** with a clear description

## 🛠️ Development Setup

### Prerequisites

- **Node.js 24+** (Node.js 24 LTS or 26.x recommended)
- **pnpm** (used for dependency management and scripts)
- **Git** (for version control and GitHub integration testing)
- **Docker** (optional, for container testing)

### Local Development

```bash
# Clone your fork
git clone https://github.com/YOUR_USERNAME/memory-journal-mcp.git
cd memory-journal-mcp

# Install dependencies
pnpm install
pnpm rebuild better-sqlite3 # Rebuild native SQLite addon after switching Node.js versions

# Build TypeScript
pnpm run build

# Run the test suite
pnpm test
pnpm run test:e2e

# Run the full quality check
pnpm run check
```

### Docker Development (Optional)

```bash
# Build the Docker image locally
docker build -f Dockerfile -t memory-journal-dev .

# Run with a data volume
docker run --rm -i -v ./data:/app/data memory-journal-dev
```

## 📋 What We're Looking For

We especially welcome contributions in these areas:

### High Priority

- **Test & E2E coverage** expansions across edge cases
- **Performance & benchmark optimizations** for large journals
- **MCP client integration guides** and workflow recipes
- **Documentation improvements** and Code Mode examples

### Ongoing Enhancements

- **Code Mode (`mj.*`)** workflow patterns and sandbox ergonomics
- **Cognitive Management System (CMS)** refinements
- **Multi-project & team federation** observability

## 🧪 Testing Your Changes

### Automated Testing

```bash
# Run all unit/integration tests
pnpm test

# Run Playwright E2E HTTP/SSE transport tests
pnpm run test:e2e

# Run tests in watch mode
pnpm run test:watch

# Run tests with coverage
pnpm run test:coverage

# Run benchmarks
pnpm run bench
```

### Quality Checks

```bash
# Full check (lint + 500-line file length check + typecheck + code-map + unassigned entries check + unit tests + E2E tests)
pnpm run check

# Lint + type check (required before submitting)
pnpm run lint && pnpm run typecheck

# Auto-fix lint issues
pnpm run lint:fix
```

### Manual Testing with MCP Client

Add your local build to `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "memory-journal-dev": {
      "command": "node",
      "args": ["path/to/your/memory-journal-mcp/dist/cli.js"]
    }
  }
}
```

### Docker Testing

```bash
# Build and run locally
docker build -f Dockerfile -t memory-journal-dev .
docker run --rm -i -v ./data:/app/data memory-journal-dev
```

## 📝 Coding Standards

### TypeScript Code Style

- **Strict mode** — `tsconfig.json` enforces strict TypeScript
- **ESLint & Typecheck** — Run `pnpm run lint` and `pnpm run typecheck` to check, `pnpm run lint:fix` to auto-fix
- **Type safety** — Avoid `any`; use proper types and Zod schemas
- **Modularity** — Keep files under ~500 lines; split into sub-modules when approaching the limit
- **Error handling** — Use `formatHandlerError()` for structured `{success, error, code, category, suggestion, recoverable}` responses in tool handlers

### Database Changes

- **Schema migrations** — Add versioned migrations in `src/database/migrations/` (registered in `migration-list.ts` and executed via `MigrationManager`) and update column projections in `src/database/sqlite-adapter/entries/shared.ts` when adding columns
- **Backward compatibility** — Ensure existing data isn't broken; add numbered migrations in `src/database/migrations/` and register them in `src/database/migrations/migration-list.ts` for schema additions
- **Performance** — Consider index implications for new queries
- **Testing** — Verify with both empty and populated databases

### Docker Considerations

- **Multi-stage builds** — Keep images lean
- **Security** — Run as non-root user, minimal privileges
- **Multi-platform** — Test on both amd64 and arm64 when possible
- **Documentation** — Update Docker guides if needed

## 🐛 Bug Reports

When reporting bugs, please include:

1. **Environment details** (OS, Node.js version, pnpm version)
2. **Steps to reproduce** the issue
3. **Expected vs actual behavior**
4. **MCP client details** (Cursor version, configuration)
5. **Relevant logs** or error messages
6. **Database state** (if applicable)

Use our [Bug Report template](./.github/ISSUE_TEMPLATE/bug_report.md) for consistency.

## 💡 Feature Requests

For new features, please provide:

1. **Use case description** — What problem does this solve?
2. **Proposed solution** — How should it work?
3. **Developer workflow** — How does this fit into dev work?
4. **Alternatives considered** — What other approaches did you think about?
5. **Implementation notes** — Any technical considerations

Use our [Feature Request template](./.github/ISSUE_TEMPLATE/feature_request.md).

## 🔄 Pull Request Process

### Before Submitting

- [ ] **Fork** the repository and create a feature branch
- [ ] **Test** your changes (`pnpm test` and `pnpm run test:e2e`). `pnpm run check` covers lint, the 500-line ceiling, typecheck, the code map, and the unassigned-entry check in addition to those tests
- [ ] **Auto-fix lint issues** if needed (`pnpm run lint:fix`)
- [ ] **Update documentation** if you changed APIs or behavior
- [ ] **Add examples** for new features
- [ ] **Check** that existing functionality still works

### PR Description Should Include

- **Summary** of changes made
- **Testing** performed (how did you verify it works?)
- **Breaking changes** (if any)
- **Related issues** (fixes #123)

### Review Process

1. **Automated checks** must pass (lint, typecheck, tests)
2. **Maintainer review** — we'll provide feedback
3. **Address feedback** — make requested changes
4. **Merge** — once approved, we'll merge your PR

## 🎯 Development Tips

### Working with MCP

- **Test in Cursor** — The primary MCP client environment
- **Check tool responses** — Ensure JSON responses are well-formed
- **Output schemas** — All tools have Zod output schemas; error responses must pass validation
- **Dual-schema pattern** — Relaxed schemas for SDK validation, strict schemas inside handlers
- **Tool annotations** — Use centralized frozen presets in `src/utils/annotations.ts` (all 5 hints: `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`, `sensitiveHint`), enforced across canonical and fallback tools by `tests/handlers/tool-annotations.test.ts`

### Architecture Overview

```
src/
├── cli/                        # CLI entry point (Commander)
├── index.ts                    # Library entry point
├── version.ts                  # Version SSoT (reads package.json)
├── audit/                      # JSONL audit log, audit resource
├── auth/                       # OAuth 2.1 authentication
├── codemode/                   # Sandboxed JS execution engine
├── constants/                  # Server instructions, help segments, and MCP icons
├── database/
│   ├── adapter-factory.ts      # Adapter instantiation
│   ├── core/                   # Database adapter and connection interfaces
│   ├── migrations/             # Versioned schema migrations (MigrationManager)
│   └── sqlite-adapter/         # Native SQLite operations (better-sqlite3)
├── filtering/                  # Tool group & shortcut meta-group filtering
├── github/
│   ├── commit-references/      # Commit reference parsing and correlation helpers
│   └── github-integration/     # GitHub API integration
├── handlers/
│   ├── tools/                  # Modular tool group handlers (core, search, analytics, etc.)
│   ├── resources/              # resource handlers
│   └── prompts/                # prompt handlers (load-briefing.ts, optimizer.ts, cms-supervisor.ts, etc.)
├── markdown/                   # Markdown import/export (JSON frontmatter & external vault converters)
├── observability/              # Metrics interceptor, token estimator, latency tracker, Prometheus exporter
├── server/
│   ├── mcp-server/             # MCP server setup
│   ├── auto-prune.ts           # Automated entry retention and pruning lifecycle
│   ├── registration.ts         # Tool/resource/prompt registration
│   └── subscription-manager.ts # Resource subscription management
├── transports/                 # HTTP/SSE transport
├── types/                      # TypeScript type definitions
├── utils/                      # Annotation presets, path guard, ReDoS-safe regex, config resolver, logger, query helpers
├── vendor/                     # Vendored internal packages
└── vector/                     # Semantic search (sqlite-vec + transformers)

skills/                         # Bundled agent skills (MCP & CLI, shipped with npm and served via SEP-2640)
├── memory-journal-mcp/         # Code Mode, multi-repo briefing, graph recall, & 7-dim entries
├── datadog/                    # Datadog monitoring, OpenMetrics v2, & vendored dd-* sub-skills
└── opentelemetry/              # OpenTelemetry traces/metrics/logs & Prometheus /metrics hygiene
```

## 🤝 Community

- **Be respectful** — Follow our [Code of Conduct](./CODE_OF_CONDUCT.md)
- **Ask questions** — Use GitHub Discussions for help
- **Share ideas** — Feature requests and feedback welcome
- **Help others** — Answer questions and review PRs

## 📞 Getting Help

- **GitHub Issues** — Bug reports and feature requests
- **GitHub Discussions** — Questions and community chat
- **Documentation** — Check [README.md](./README.md), [Wiki](https://github.com/neverinfamous/memory-journal-mcp/wiki), and [DOCKER_README.md](./DOCKER_README.md) first

## 🏆 Recognition

Contributors are recognized in:

- **Release notes** — Major contributions highlighted
- **GitHub Contributors** — Contributor acknowledgments via the repository Contributors graph
- **Git history** — Your commits are permanent record

Thank you for helping make Memory Journal MCP Server better for the developer community! 🚀
