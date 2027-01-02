# CI/CD Workflows

This directory contains all GitHub Actions workflows for the **memory-journal-mcp** project. The pipeline is organized into three layers: continuous integration, security scanning, and automated release/publishing.

## Workflow Map

```mermaid
flowchart LR
    subgraph Triggers["Triggers"]
        Push["push to main / tag v*"]
        PR["pull_request"]
        Sched["schedule (cron)"]
        Manual["workflow_dispatch"]
    end

    subgraph CI["CI"]
        GK["gatekeeper (orchestrator)"]
        LT["lint-and-test"]
        E2E["e2e (Playwright)"]
        DPD["dockerfile-patch-drift"]
    end

    subgraph Security["Security"]
        CQL["codeql"]
        SS["secrets-scanning"]
        SU["security-update"]
    end

    subgraph Release["Release"]
        DP["docker-publish"]
        NPM["publish-npm"]
    end

    Push --> GK
    GK -->|workflow_call| LT
    GK -->|workflow_call| CQL
    GK -->|workflow_call| SS
    GK -->|workflow_call| SU
    GK -->|workflow_call| E2E
    GK -->|"all gates pass (tag v* only)"| DP
    DP -->|workflow_call after Docker push| NPM

    PR --> LT
    PR --> E2E
    PR -->|"path-filtered"| DPD
    PR --> CQL
    PR --> SS
    PR -->|"path-filtered"| SU

    Sched --> CQL
    Sched --> SU
    Sched --> DPD

    Manual --> E2E
    Manual --> SU
    Manual --> DPD
    Manual --> NPM
```

---

## Workflows

### CI / Orchestration

| File                                                                     | Trigger                                  | Purpose                                                                                                                                                                                             |
| ------------------------------------------------------------------------ | ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [gatekeeper.yml](gatekeeper.yml)                                         | push to `main` / tag `v*`                | Orchestrates CI/CD: fans out 5 verification gates (`lint-and-test`, `codeql`, `secrets-scanning`, `security-update`, `e2e`) on `push to main` and `tag v*`; triggers `docker-publish.yml` **only** on `tag v*` pushes (`refs/tags/v*`) |
| [lint-and-test.yml](lint-and-test.yml)                                   | PR to `main` / `workflow_call`           | Lint, typecheck, build, unit & E2E tests (Node 24.x + 26.x matrix), pnpm audit, Docker smoke test                                                                                                   |
| [e2e.yml](e2e.yml)                                                       | PR to `main` / manual / `workflow_call`  | Playwright E2E Tests                                                                                                                                                                                |
| [dockerfile-patch-drift.yml](dockerfile-patch-drift.yml)                 | PR (path-filtered) / daily (12:00 UTC) / manual | Dockerfile & Override Drift Check (verifies stage-2 npm removal invariant & checks `package.json overrides` against npm registry)                                                                  |

### Security

| File                                         | Trigger                                                | Purpose                                                                                            |
| -------------------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| [codeql.yml](codeql.yml)                     | PR to `main` / weekly (Mon 02:23 UTC) / `workflow_call` | CodeQL static analysis for `javascript-typescript` and `actions`                                   |
| [secrets-scanning.yml](secrets-scanning.yml) | PR to `main` / `workflow_call`                         | TruffleHog (`--only-verified`) and Gitleaks secret scanning                                                             |
| [security-update.yml](security-update.yml)   | PR to `main` (path-filtered) / weekly (Sun 02:00 UTC) / manual / `workflow_call` | Docker image Trivy scan (CRITICAL/HIGH/MEDIUM), SARIF upload, auto-creates GitHub issue on failure |

### Release & Publishing

| File                                     | Trigger                                                                             | Purpose                                                                                                                                                |
| ---------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [docker-publish.yml](docker-publish.yml) | `workflow_call` from gatekeeper (on `tag v*` pushes after all 5 gates pass)         | Docker Scout scan + smoke test → multi-arch Docker build (amd64 + arm64) + SBOM/provenance attestation → manifest merge + Docker Hub README update → npm publish handoff |
| [publish-npm.yml](publish-npm.yml)       | `workflow_call` (from docker-publish) / manual                                        | Publishes to npm with provenance attestation and version verification                                                                                  |

---

## Release Pipeline

The full verification and release flow for `main` and version tags (`v*`):

```
push to main / tag v*
  → gatekeeper (orchestrator)
      ├── lint-and-test    ──┐
      ├── codeql             │
      ├── secrets-scanning   ├── all 5 gates must pass
      ├── security-update    │
      └── e2e              ──┘
            ↓ all gates pass AND ref is refs/tags/v*
          docker-publish (Docker Scout + smoke test → multi-arch build + SBOM/provenance → manifest merge + Docker Hub README)
            ↓ workflow_call
          publish-npm (npm publish with provenance)
```

A release is a `v*` tag push (for example `v10.4.2`). `gatekeeper.yml` runs the five gates on every push to `main` and on every `v*` tag. It calls `docker-publish.yml` only when `github.ref` starts with `refs/tags/v` and all five gates succeed. Pushes to `main` do not publish.

---

## Secrets Required

| Secret            | Used By                                                  | Purpose                        |
| ----------------- | -------------------------------------------------------- | ------------------------------ |
| `GITHUB_TOKEN` *(automatic)* | `secrets-scanning`, `security-update`, `codeql`, `docker-publish` | Gitleaks secret scan, CodeQL/Trivy SARIF upload, build provenance attestation, issue creation (provided automatically by GitHub Actions) |
| `NPM_TOKEN`       | gatekeeper → docker-publish → publish-npm                | npm registry authentication    |
| `DOCKER_USERNAME` | gatekeeper → docker-publish                              | Docker Hub login               |
| `DOCKER_PASSWORD` | gatekeeper → docker-publish                              | Docker Hub login               |

---

## Editing Guidelines

- **YAML workflows** — edit directly, commit to `main` or via PR
