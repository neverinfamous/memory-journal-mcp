# Changelog

All notable changes to this project are documented in this file.
This changelog is auto-generated from Git history using lib-git-history.

## [Unreleased]

### Bug Fixes

- avoid null comparison in dump-config isRecord flagged by CodeQL by **Chris LeRoux** ([ffb606a](https://github.com/neverinfamous/memory-journal-mcp/commit/ffb606aea9425126ff71bfd5aad0639ddcfbe3d3))

_1 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v10.4.1 - 2026-12-16]

### Bug Fixes

- bump base image to node 26.15.0-alpine3.25 to clear Node.js CVEs by **Chris LeRoux** ([79c70f8](https://github.com/neverinfamous/memory-journal-mcp/commit/79c70f861f62c040e8b21af7fbf1e1b490238d0c))

### Other

- v10.4.1 - Node.js 26.15.0 base image (#748) by **Chris LeRoux** ([c189fe6](https://github.com/neverinfamous/memory-journal-mcp/commit/c189fe60bf63b68313f390a654d098c4f334c014))

_1 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v10.4.0 - 2026-12-16]

### Features

- add built-in cli-audit domain matcher and tier classification by **Chris LeRoux** ([73107f6](https://github.com/neverinfamous/memory-journal-mcp/commit/73107f64c9baadcd7d06c6d16174c0516fcfab95))
- add model provenance, per-project audit_matchers, and CLI record endpoint by **Chris LeRoux** ([79d010d](https://github.com/neverinfamous/memory-journal-mcp/commit/79d010dc4d150dcd1ca016b4242dc97f062288c8))
- add pure 3-layer ConfigState engine and 300-case invariant oracle by **Chris LeRoux** ([9e2f49f](https://github.com/neverinfamous/memory-journal-mcp/commit/9e2f49fab4cf53cbf436097b1099b721ea28eefe))
- harden streaming/SSE resumability, dual-era routing, and lifecycle teardown by **Chris LeRoux** ([a85a994](https://github.com/neverinfamous/memory-journal-mcp/commit/a85a994ce654063c3d87c2a92aac7aee569f6bd4))
- centralize tool annotations, add sensitiveHint, and fix semantic hints by **Chris LeRoux** ([c01edf3](https://github.com/neverinfamous/memory-journal-mcp/commit/c01edf3a2641c1d60c47e1b93259f3fd6a4319a1))
- implement audit-driven dynamic trust ledger, tools, briefing assurance, and commit probe by **Chris LeRoux** ([5f9c8f8](https://github.com/neverinfamous/memory-journal-mcp/commit/5f9c8f89a97f9a5b27e194124e74bbe6ab023d44))

### Bug Fixes

- move DELETE /mcp rate-limit suppression to its own line by **Chris LeRoux** ([f97fd91](https://github.com/neverinfamous/memory-journal-mcp/commit/f97fd919742aa19411237c1c9f4b904882640c30))
- keep app.delete('/mcp') suppression on a single line by **Chris LeRoux** ([784738c](https://github.com/neverinfamous/memory-journal-mcp/commit/784738ccf03f82f9106a0796fed8bdcbdbb97ed6))
- remove dead conditionals, dead store, and impossible undefined checks flagged on PR 747 by **Chris LeRoux** ([e5995ec](https://github.com/neverinfamous/memory-journal-mcp/commit/e5995ec8680d69cf0fdda01ea1384db019fdeaa9))
- preserve conflicting camelCase/snake_case aliases in call-arg-snake by **Chris LeRoux** ([2b9c188](https://github.com/neverinfamous/memory-journal-mcp/commit/2b9c1884841ea116cb3aa50a836e4f86ca97debb))
- remediate Pass 183 code-quality findings M1-M8 and L1-L12 by **Chris LeRoux** ([2b4a259](https://github.com/neverinfamous/memory-journal-mcp/commit/2b4a25967877cb663c3d898a3940617a70bc3bea))
- align file-view URI extractor precedence with handleViewFile by **Chris LeRoux** ([8f91ce2](https://github.com/neverinfamous/memory-journal-mcp/commit/8f91ce201ffef699e9455f1f84bb5e402ebff450))
- harden ConfigManager rollback, network CWD suppression, and shim/audit scope parity by **Chris LeRoux** ([ea73ee8](https://github.com/neverinfamous/memory-journal-mcp/commit/ea73ee8586e3a7b0aeba90ba0e1f3d33d322d386))
- remediate dynamic-audit findings B1-1..B2-2 by **Chris LeRoux** ([397fbc9](https://github.com/neverinfamous/memory-journal-mcp/commit/397fbc9c2dd1a1e89d7f0596de8efacfd6353331))
- harden admin repo-map bounds and default workspace validation by **Chris LeRoux** ([2153fb9](https://github.com/neverinfamous/memory-journal-mcp/commit/2153fb978439812567d681ce1d49a3298cfb8897))
- remediate Pass 182 audit findings M1-M2 and L1-L7 by **Chris LeRoux** ([3ca9ebf](https://github.com/neverinfamous/memory-journal-mcp/commit/3ca9ebf52fc241029d08078dc5231305ca535d80))
- inject audit_matchers in test-cm-admin-projects and remove --confidence from coordinator workflows by **Chris LeRoux** ([3d45c9d](https://github.com/neverinfamous/memory-journal-mcp/commit/3d45c9de2750d1fd301762f6361ab8c54c71bb4e))
- close dynamic-audit SSoT, instruction, and schema parity gaps by **Chris LeRoux** ([ae4c1e9](https://github.com/neverinfamous/memory-journal-mcp/commit/ae4c1e92227f864080a5f68fe2a0c6bdae78719d))
- preserve project metadata on Code Mode re-register and harden audit_matchers cache key by **Chris LeRoux** ([1ac7e62](https://github.com/neverinfamous/memory-journal-mcp/commit/1ac7e6230da0d3efcbdbb241443ee610b24ca31f))
- reject invalid path segments in admin repo-map and sync docs by **Chris LeRoux** ([9fa5e36](https://github.com/neverinfamous/memory-journal-mcp/commit/9fa5e369042ed4e87cd970149c2494101c7517eb))
- sanitize admin and io stdout path interpolations by **Chris LeRoux** ([8312383](https://github.com/neverinfamous/memory-journal-mcp/commit/8312383c5bc8331cbf0df092d7b78d2ea0a14746))
- harden option bounds, argv tracking, bounded stdin, stream sanitization, and config parity by **Chris LeRoux** ([3f35cce](https://github.com/neverinfamous/memory-journal-mcp/commit/3f35cce204f01831f8a64d0e0c725b9b24d96760))
- harden prompt entryType fencing, subscription quota ordering, and resource complexity by **Chris LeRoux** ([bdbf873](https://github.com/neverinfamous/memory-journal-mcp/commit/bdbf873dc732a891f19d4a13d76cf31be1e7b9d3))
- remediate Pass 1 code-quality findings across codemode, audit-trust, backup, and server by **Chris LeRoux** ([fa26586](https://github.com/neverinfamous/memory-journal-mcp/commit/fa26586cb440a5cdc0cb3569587f80722e165f31))
- extract audit-trust-env leaf module and sync migration/code-map tests by **Chris LeRoux** ([6398cba](https://github.com/neverinfamous/memory-journal-mcp/commit/6398cba0d1bca7576c92e0d14e2ae94b1ce1b01b))
- add same-workspace entry_id suggestion and ground CMS-04 trust_score by **Chris LeRoux** ([fa4c3f1](https://github.com/neverinfamous/memory-journal-mcp/commit/fa4c3f1a780cc25320f62bde5a2f2f5d27c8d000))
- preserve compact Markdown recent neighborhood phrase in optimizer-snippets by **Chris LeRoux** ([57fd9da](https://github.com/neverinfamous/memory-journal-mcp/commit/57fd9daae7f9c23e55097a50a96f837469822dc7))
- preserve omitted startup toolFilterConfig, validate updateConfig scope, and sync code-map by **Chris LeRoux** ([abad4c0](https://github.com/neverinfamous/memory-journal-mcp/commit/abad4c08d17294ee0e9da35303fb9ab38a98c6c9))
- harden roots-only HTTP baseline, single-field disk delete, __proto__ merge, and legacy id guard by **Chris LeRoux** ([77f90ec](https://github.com/neverinfamous/memory-journal-mcp/commit/77f90ecb999835c0d9070cc10bdb79d089b996f0))
- align config-resolver mock, unit-interval fixtures, projectCreateAction propagation, and code-map by **Chris LeRoux** ([15c4c9d](https://github.com/neverinfamous/memory-journal-mcp/commit/15c4c9d8a51575869acbcd09124b359940741ab2))
- harden sanitization, strict schemas, atomic I/O, and stream discipline by **Chris LeRoux** ([7e4be30](https://github.com/neverinfamous/memory-journal-mcp/commit/7e4be30dbcb73ac76475c3a842eabbc4e6f2649b))
- add event-store.ts to code-map.md and raise audit-trust probe subprocess timeout by **Chris LeRoux** ([0c34d47](https://github.com/neverinfamous/memory-journal-mcp/commit/0c34d478efbc39253d78ddb179091f08f74d97bc))
- add per-adapter in-flight guard returning CONFLICT on concurrent live prunes by **Chris LeRoux** ([d91260c](https://github.com/neverinfamous/memory-journal-mcp/commit/d91260c18cf8dee0deee36c2f4509b6dc61b1b0d))
- harden authz/session checks, optimize O(1) prefix/alias fan-out, and expand derived resource notifications by **Chris LeRoux** ([eb8b963](https://github.com/neverinfamous/memory-journal-mcp/commit/eb8b963600a56b9742852758d1f10ca1c572e0eb))
- route via mcpReq.notify, enforce monotonicity, and harden Code Mode progress by **Chris LeRoux** ([a6f8a51](https://github.com/neverinfamous/memory-journal-mcp/commit/a6f8a51ff894f74e78b714bad78920213456c8d3))
- resolve 12 full-suite regressions across alias blank preservation, CLI entry purity, empty registry isolation, and hardened contracts by **Chris LeRoux** ([d24956c](https://github.com/neverinfamous/memory-journal-mcp/commit/d24956c6ed789794bafaa7595f885eecbf804caf))
- harden Pass 25 unfiltered CLI baselines, reload non-file scope, secondary shim filters, and URI decoy isolation by **Chris LeRoux** ([690725a](https://github.com/neverinfamous/memory-journal-mcp/commit/690725a8ccb18b1054928e0069ea308b93c75914))
- harden Pass 24 network CLI/unprobed host scopes, post-heal shim RBAC, prompt envelopes, and subscriptions by **Chris LeRoux** ([096f798](https://github.com/neverinfamous/memory-journal-mcp/commit/096f798f3001885214e4db315cb64fdd4201367f))
- harden Pass 23 network disk scope races, prompt/resource pre-audit RBAC, and subscription params by **Chris LeRoux** ([f6fdbe6](https://github.com/neverinfamous/memory-journal-mcp/commit/f6fdbe6545d5d263775c2005942074eefa0f10f0))
- preserve protected disk defaults on HTTP reload and exempt prompt/project shims from arg-interceptions by **Chris LeRoux** ([302da0f](https://github.com/neverinfamous/memory-journal-mcp/commit/302da0ff1e55c7cdc767b38b7c332c967ca9bf4d))
- invalidate network scope cache on hot-reload and align prompt/project-alias fallbacks by **Chris LeRoux** ([a3e9b89](https://github.com/neverinfamous/memory-journal-mcp/commit/a3e9b896c9d9a1168a364b9e93420882eebe3063))
- suppress ambient network config discovery and harden update_configuration & prompt audit parity by **Chris LeRoux** ([71846b3](https://github.com/neverinfamous/memory-journal-mcp/commit/71846b3d1547ac26586daeecff8e7160d23ac292))
- harden statelessHttp registry isolation and prompt/CodeMode audit attribution by **Chris LeRoux** ([3e37433](https://github.com/neverinfamous/memory-journal-mcp/commit/3e37433da94f4300ea3f06e8d1c4cd62da6b552e))
- unify HTTP sanitizeScopeConfigForNetwork across resolvers/interceptors and harden project/prompt/subscription audit parity by **Chris LeRoux** ([85c49b8](https://github.com/neverinfamous/memory-journal-mcp/commit/85c49b8fa9cc829bc81b05962a81bd0dff285ef2))
- harden HTTP activeProjectRegistry/DatabaseAdapter scope isolation, WHATWG control-char URI guards, and subscription/audit parity by **Chris LeRoux** ([9edc4b7](https://github.com/neverinfamous/memory-journal-mcp/commit/9edc4b7929b2876333ba46b24db8262543867714))
- isolate HTTP projectRegistry across prompts/resources/codemode and harden URI/batch audit attribution by **Chris LeRoux** ([b30d4da](https://github.com/neverinfamous/memory-journal-mcp/commit/b30d4da51c5d0fcc5354e2bd81e5fe1e53c34d3b))
- harden Pass 15 HTTP registry containment, transactional ops, and URI audit scope by **Chris LeRoux** ([01c2075](https://github.com/neverinfamous/memory-journal-mcp/commit/01c2075a11fe7935e62f33c1cd12699c9d52c994))
- enforce HTTP registry sandbox across startup/reload/git, hydrate team mirror origins, and block audit scope chimeras by **Chris LeRoux** ([bf65e80](https://github.com/neverinfamous/memory-journal-mcp/commit/bf65e8015797d179ba0282ca3f11bee1515e78f2))
- harden Pass 13 config, HTTP registry sandbox, audit ancestry, and URI scope gates by **Chris LeRoux** ([57b4280](https://github.com/neverinfamous/memory-journal-mcp/commit/57b4280d38d4f16e39443a818372bfa857b2bf1b))
- preserve sub-threshold primary tiering, mask digit-workspace dedup keys, and close alias/disk-scope/URI edges by **Chris LeRoux** ([fd6060b](https://github.com/neverinfamous/memory-journal-mcp/commit/fd6060b8f529a51d204abd9591e48e07b32fd68b))
- unify symmetric critical-target walkback, preserve Code Mode scope conflicts, and enforce 255-char registry/URI guards by **Chris LeRoux** ([0809dc7](https://github.com/neverinfamous/memory-journal-mcp/commit/0809dc798a5ef4066f8bf6a03da2763279d00d5f))
- require post-sanitizer outer nonce fencing and tenant subscription isolation in plan review (AP1) by **Chris LeRoux** ([faed80d](https://github.com/neverinfamous/memory-journal-mcp/commit/faed80d2cf67b38b5e86ec90002e359f08072ac5))
- isolate vector-notice cache, preserve update_configuration alias conflicts, and harden URI errors by **Chris LeRoux** ([1a101e8](https://github.com/neverinfamous/memory-journal-mcp/commit/1a101e80ce6ddb689356c84c8ee3e4b59a67a3a8))
- surface un-superseded critical run metadata in by_audit_kind and count oldFile domain renames by **Chris LeRoux** ([c287e10](https://github.com/neverinfamous/memory-journal-mcp/commit/c287e10c2259f17faaadb4b1b7e85a461aeaeaf0))
- enforce ancestor ls-tree & test-db cache lanes, short-circuit shadowed db paths, and harden URI/session guards by **Chris LeRoux** ([153f9a8](https://github.com/neverinfamous/memory-journal-mcp/commit/153f9a83ac1ca8a9f38238d02a99de9e5313f8ab))
- layer supplementary audit trust, preserve stdio sibling projects, and align resource query/session guards by **Chris LeRoux** ([a1af184](https://github.com/neverinfamous/memory-journal-mcp/commit/a1af1849a236c652a4721bfa7926d43cc2f02e7e))
- preserve un-superseded critical blockers, isolate wildcard graph pivots and dbPath caches, and sync disk scope defaults by **Chris LeRoux** ([b231c95](https://github.com/neverinfamous/memory-journal-mcp/commit/b231c9553113c8ef205c9c606dbe3a8afc705510))
- preserve simple-git env, clear superseded criticals, demote closed graph blockers, and harden config aliases by **Chris LeRoux** ([5f7ceb9](https://github.com/neverinfamous/memory-journal-mcp/commit/5f7ceb9113841e74d25a947e21861e3d0a1aa7c7))
- preserve live projectRegistry precedence and purge shadowed disk entries by **Chris LeRoux** ([519871e](https://github.com/neverinfamous/memory-journal-mcp/commit/519871e4bd74e3a0ca38a239de811d87ef93f58d))
- harden simple-git allowEnvironment, scoped trust math, noise-proof pivots, and networkTransport guards by **Chris LeRoux** ([42404e3](https://github.com/neverinfamous/memory-journal-mcp/commit/42404e37147b03f2fd0deb64b95e0ca942d48ac8))
- harden Assurance fault isolation, pivots, fencing, and networkTransport redaction by **Chris LeRoux** ([fd66c64](https://github.com/neverinfamous/memory-journal-mcp/commit/fd66c642570b72b5dd0346f06f341cfb6dec17fb))
- preserve audit-driven trust scores and normalize significance aliases by **Chris LeRoux** ([6c7b6cb](https://github.com/neverinfamous/memory-journal-mcp/commit/6c7b6cb7b696676841ff230a8694984604107873))
- reject non-ASCII whitespace subpaths, trailing-space anchors, and blank {+repo} by **Chris LeRoux** ([03675b5](https://github.com/neverinfamous/memory-journal-mcp/commit/03675b559ced40fcfe9bfbca11275798a8ba5f0b))
- reject pre-trim control chars and trailing spaces in subpath validation by **Chris LeRoux** ([a302baf](https://github.com/neverinfamous/memory-journal-mcp/commit/a302baf256560ae69d6c74f4ebf65f9248b6f36a))
- replace suffix-slash/whitespace regexes with O(N) trimmers by **Chris LeRoux** ([363be85](https://github.com/neverinfamous/memory-journal-mcp/commit/363be856cb792d8c25b77a36cf3993ff8f582e58))
- use linear tree/code-map scanners and reject anchor control chars by **Chris LeRoux** ([5914fad](https://github.com/neverinfamous/memory-journal-mcp/commit/5914fad3364a32f4cfd2995ad4404613fb748943))
- use linear tree comment/count scanners and exclude OS junk files by **Chris LeRoux** ([7295d56](https://github.com/neverinfamous/memory-journal-mcp/commit/7295d56c58783e2918281bc3b24d43ece544bb97))
- exclude infix/numbered credential backup mirrors from scanner by **Chris LeRoux** ([f002ad2](https://github.com/neverinfamous/memory-journal-mcp/commit/f002ad2c8373968127549407d16879742fda9f81))
- guard UTF-16 surrogate boundaries in label and heading truncation by **Chris LeRoux** ([f8b5fdb](https://github.com/neverinfamous/memory-journal-mcp/commit/f8b5fdbf29002c957623d78110790459fd4f56aa))
- harden git env, realpath/DOS path bounds, --!> labels, and complexity by **Chris LeRoux** ([c792fda](https://github.com/neverinfamous/memory-journal-mcp/commit/c792fda94b8faf6ac0aed70bd306b0f7a9538ffc))
- remediate dynamic audit pass 1 findings and bump AP1 by **Chris LeRoux** ([f08181c](https://github.com/neverinfamous/memory-journal-mcp/commit/f08181cb07e98207df4334d0b591e7e2d2c171c8))
- redact stray serve positional args in CLI stderr by **Chris LeRoux** ([89f008b](https://github.com/neverinfamous/memory-journal-mcp/commit/89f008b735d9c9fbbc3d55f809d6592efa2a9f87))
- omit host repo path from verifyGitCommitShaAsync error by **Chris LeRoux** ([bb17b40](https://github.com/neverinfamous/memory-journal-mcp/commit/bb17b40afe32ee6ec009463a1573462f3c79b961))
- remediate pass 175 audit findings and bump AP1 by **Chris LeRoux** ([55580ac](https://github.com/neverinfamous/memory-journal-mcp/commit/55580ac9b03f580f40f69bd38bda09e66d92ee97))
- preserve whitespace-only authToken for fail-closed metrics validation by **Chris LeRoux** ([287d9dc](https://github.com/neverinfamous/memory-journal-mcp/commit/287d9dc2af1ef8bd031db6ead04178b1d33ae208))
- remediate pass 4 code-quality findings by **Chris LeRoux** ([43cb831](https://github.com/neverinfamous/memory-journal-mcp/commit/43cb8317b4c4f2a99988d2267d47f810077a4570))
- remediate pass 3 low code-quality findings by **Chris LeRoux** ([c6b031f](https://github.com/neverinfamous/memory-journal-mcp/commit/c6b031f5d0a6fb92127863d306a752c353c4cd35))
- remediate pass 2 low code-quality findings by **Chris LeRoux** ([734cba0](https://github.com/neverinfamous/memory-journal-mcp/commit/734cba017ba734145d970d135bbbf85274491c24))
- remediate code-quality findings M1-M8, L1-L7 and add regression tests by **Chris LeRoux** ([4e2c976](https://github.com/neverinfamous/memory-journal-mcp/commit/4e2c9762356ae69b70a53f5c3b49590271d6e9c5))
- resolve all 285 strict ESLint errors across src and tests by **Chris LeRoux** ([8503f61](https://github.com/neverinfamous/memory-journal-mcp/commit/8503f61052f4bbc8b7fc82af169e0f2ebbca7e21))
- preserve exact audit-plan prohibition phrase in buildAuditCommitAndRunStep by **Chris LeRoux** ([1c7268a](https://github.com/neverinfamous/memory-journal-mcp/commit/1c7268ad1570ed269912901f6d34fcc103f80cce))
- guard undefined briefing db, align migration 036 counts, and update code-map tree by **Chris LeRoux** ([1f97650](https://github.com/neverinfamous/memory-journal-mcp/commit/1f97650576a35790505db8e18fa88752e2e481c7))
- load scoped SQLCipher key for encrypted DBs in standalone audit-trust probe by **Chris LeRoux** ([1b98c05](https://github.com/neverinfamous/memory-journal-mcp/commit/1b98c051d8e3493374b9593113a51d14ad85850f))
- reject invalid regexes in fetchCommits and unwrap TeamGetEntryByIdSchemaMcp pipe in pass159 test by **Chris LeRoux** ([92445d0](https://github.com/neverinfamous/memory-journal-mcp/commit/92445d0677674bc2b41da9cc1c214d8bbf06b374))
- heal include_relations aliases and support optional list_tags limit by **Chris LeRoux** ([cd78d61](https://github.com/neverinfamous/memory-journal-mcp/commit/cd78d61cc9ba5bca29c7e6314596acfc1d877f68))
- heal visualize_relationships format json and guide date-range cursor by **Chris LeRoux** ([74dc643](https://github.com/neverinfamous/memory-journal-mcp/commit/74dc64358587a8e274192839bc34ebb611ba72bd))
- guard optimize-journal against semantic compaction conflicts and sub-50 truncation by **Chris LeRoux** ([7510847](https://github.com/neverinfamous/memory-journal-mcp/commit/7510847ee8d040a8cf4670ade524d74d7d20ae41))

### Performance

- route domain-touch and critical-supersession scope checks through cached index by **Chris LeRoux** ([1964add](https://github.com/neverinfamous/memory-journal-mcp/commit/1964add7557a01fecbec1f0979f285f8029256d5))
- memoize run scopePaths sets for O(depth) runCoversFilePath lookups by **Chris LeRoux** ([a0cfd83](https://github.com/neverinfamous/memory-journal-mcp/commit/a0cfd83cb2ece8c00129116433c47d4b73591185))
- invert audit-trust ancestry touches, single-pass prefix matching, and string/error byte-bound early exits by **Chris LeRoux** ([932c324](https://github.com/neverinfamous/memory-journal-mcp/commit/932c324f538d5ea29082d1a8158bad7a5d28d408))
- cache write-scope network registry filter and short-circuit oversized expando scans by **Chris LeRoux** ([4aa554a](https://github.com/neverinfamous/memory-journal-mcp/commit/4aa554ad1c79d2e989cb163eb08dc49667f13575))
- remediate Pass 2 performance audit findings and redaction cache guard by **Chris LeRoux** ([9a2cd2c](https://github.com/neverinfamous/memory-journal-mcp/commit/9a2cd2cb55e4f13f0e7bdced7c89675f33f39a6d))
- remediate Pass 1 performance audit findings (H1-H3, M1-M11, L1/L3-L8) by **Chris LeRoux** ([be63555](https://github.com/neverinfamous/memory-journal-mcp/commit/be635558ab7e8e296a36b03fe4d7856adffba923))
- trim default coverage reporters to json-summary by **Chris LeRoux** ([3901bd5](https://github.com/neverinfamous/memory-journal-mcp/commit/3901bd56633fd55fca6d7b1e0ae8158020aec087))
- guard TypedArray and DataView utilTypes checks with ArrayBuffer.isView by **Chris LeRoux** ([951bc08](https://github.com/neverinfamous/memory-journal-mcp/commit/951bc088219053cf604293900294c967ea733694))
- eliminate alias-conflict rescan and hoist audit-trust loop invariants by **Chris LeRoux** ([3d35bfe](https://github.com/neverinfamous/memory-journal-mcp/commit/3d35bfeff1f4fc60f58a1feef0201270a049e776))
- remediate pass 1 performance audit findings and bump AP1 by **Chris LeRoux** ([c177beb](https://github.com/neverinfamous/memory-journal-mcp/commit/c177beb2d4dc7c1b3a7863e40f522e81f1e10a07))
- pass compact and max_content_chars in optimize-journal unassigned scan by **Chris LeRoux** ([7b0574e](https://github.com/neverinfamous/memory-journal-mcp/commit/7b0574eb22dc88eb06ae6b08e81c071cff34f8b6))

### Code Quality

- unify blank ?project_number= fallback suppression across URI scopes by **Chris LeRoux** ([5da299c](https://github.com/neverinfamous/memory-journal-mcp/commit/5da299ccf2e28f284ada189c3a7e1788bde58c97))
- unify external disk-write sync and zero-egress restricted-slug queries by **Chris LeRoux** ([d337c79](https://github.com/neverinfamous/memory-journal-mcp/commit/d337c79021c00b1b38f469407087ce40019bf820))
- cut over ConfigManager to pure 3-layer engine and fix HTTP boot CliEnvLayer by **Chris LeRoux** ([0b1c1c4](https://github.com/neverinfamous/memory-journal-mcp/commit/0b1c1c459d67c866c2e5e04b53441086581fd961))

### Other

- v10.4.0 - Audit trust ledger, config engine, HTTP hardening (#747) by **Chris LeRoux** ([54327b1](https://github.com/neverinfamous/memory-journal-mcp/commit/54327b1cc8d9efea75d54bad1f8966fa2f04996e))

_100 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v10.3.0 - 2026-12-11]

### Features

- route MCP SDK diagnostics through structured logger by **Chris LeRoux** ([6141d53](https://github.com/neverinfamous/memory-journal-mcp/commit/6141d536c9a8103092ec940f6939d9fb0cf1c8db))
- modularize multi-language adversarial audit profiles and memory://help/audit/{lang} by **Chris LeRoux** ([183d592](https://github.com/neverinfamous/memory-journal-mcp/commit/183d592d2f6677a9039b5678cbe52af469c71048))
- integrate downstream staleness, decision conflicts, byte caps, and nonce fencing in CMS prompts by **Chris LeRoux** ([ca26a27](https://github.com/neverinfamous/memory-journal-mcp/commit/ca26a274713db93cb6211a069a8e2d0ec0f45a16))
- add per-response nonce fencing, utf8 search budget, decision conflicts, and downstream impact by **Chris LeRoux** ([7de510e](https://github.com/neverinfamous/memory-journal-mcp/commit/7de510e4876c8eb823349ff3422cb097c94f2f16))

### Bug Fixes

- mirror ENOENT in openSync mock for Linux O_NOFOLLOW and prune redundant limit>0 checks by **Chris LeRoux** ([b511c97](https://github.com/neverinfamous/memory-journal-mcp/commit/b511c97ef1ea9c95f507f3192f00e35d6db90df5))
- preserve conflicting Kanban item/status/issue camelCase aliases by **Chris LeRoux** ([bf99c9c](https://github.com/neverinfamous/memory-journal-mcp/commit/bf99c9c39e9bd59e40d72b12c857d93dbdae2e02))
- count undefined own keys and tighten TypedArray exactBytes in serialized-byte-bounds by **Chris LeRoux** ([968638d](https://github.com/neverinfamous/memory-journal-mcp/commit/968638db1d6f070153d79a4dfdf34df7ba9ae492))
- harden Pass 172 byte bounds, scope control chars, and CLI error redaction by **Chris LeRoux** ([b1388b9](https://github.com/neverinfamous/memory-journal-mcp/commit/b1388b9f236d2be0ddcb0e093bc70776eaf9b7ed))
- alias id AS tag_id in >240 excludeTags json_each CTE branch by **Chris LeRoux** ([a7ce4d8](https://github.com/neverinfamous/memory-journal-mcp/commit/a7ce4d8fd302deffcf62dfb753aa9ffbc27cc12e))
- remediate Pass 170 code-quality findings across Subsystems A-D by **Chris LeRoux** ([3b522e8](https://github.com/neverinfamous/memory-journal-mcp/commit/3b522e8ebae22345b10bc7df0d3360ce5e54baac))
- preserve codemode hot-reload provenance on invalid edits and sync code-map/AGENT_README by **Chris LeRoux** ([d240d21](https://github.com/neverinfamous/memory-journal-mcp/commit/d240d21db2a3342cda08886f0c766146baa5ca35))
- align prompt capabilities, fallback alias normalization, and help E2E coverage by **Chris LeRoux** ([9807cab](https://github.com/neverinfamous/memory-journal-mcp/commit/9807cabdb876947fd3373820a8d54c87e00d8397))
- harden O_EXCL backup copy cleanup, safe-int SQL guards, and target workspace alias parity by **Chris LeRoux** ([cd2628d](https://github.com/neverinfamous/memory-journal-mcp/commit/cd2628dc40550fc14514f8ead63b166964ebf54c))
- restore requiresUserInput on missing networkTransport scope and align degradation E2E by **Chris LeRoux** ([18b23f4](https://github.com/neverinfamous/memory-journal-mcp/commit/18b23f46e0a270ded6b54ecdcfd4bb6f3ced55a8))
- restore prompt budget/AP3 parity, worker RangeError validation code, and path-less networkTransport owner guard by **Chris LeRoux** ([50c2bed](https://github.com/neverinfamous/memory-journal-mcp/commit/50c2bed918932b804d2d3690b4e370c8fcfef372))
- remediate Pass 167 Domain B CWD isolation findings (B5-H1, B5-M1) by **Chris LeRoux** ([08eb189](https://github.com/neverinfamous/memory-journal-mcp/commit/08eb1894fa683d2fbf61390428f15199973b8cf6))
- remediate Pass 167 audit findings (B4-H1..B4-H3, B4-M1, AP1) by **Chris LeRoux** ([c1efed1](https://github.com/neverinfamous/memory-journal-mcp/commit/c1efed1d6a360a49e1518eb030a512544995b258))
- remediate Pass 166 audit findings (B-H3, B-H4, B-M1, D-M1, AP1) by **Chris LeRoux** ([2a33030](https://github.com/neverinfamous/memory-journal-mcp/commit/2a330304b4d3275ad44074bf04588f547d2280c0))
- remediate Pass 165 audit findings (B-H2, D-H2, D-L1, AP1-AP2) by **Chris LeRoux** ([a1d9222](https://github.com/neverinfamous/memory-journal-mcp/commit/a1d92221217e83e38939fe2bc55472273f79c34b))
- remediate Pass 164 audit findings (B-H1, D-H1, D-M1, D-M2, AP1-AP2) by **Chris LeRoux** ([9f686af](https://github.com/neverinfamous/memory-journal-mcp/commit/9f686afd4f9f0d42f0ae2822b5b12f454bfa5741))
- align MCP client callTool timeout with 120s Playwright timeout by **Chris LeRoux** ([b278633](https://github.com/neverinfamous/memory-journal-mcp/commit/b2786335a2d325d2ed92ab7195303d98f64d92a7))
- harden Pass 8 Subsystem B limit, lock-read, and dbAdapter checks by **Chris LeRoux** ([b304e12](https://github.com/neverinfamous/memory-journal-mcp/commit/b304e12b6c9139a0b23c20c1c68de78628de90ee))
- enforce safe-int limit and projectNumber guards in insights queries by **Chris LeRoux** ([a69cb49](https://github.com/neverinfamous/memory-journal-mcp/commit/a69cb4957f8edce83d2c6962b75a59fc3cf1d446))
- bound tag-filtered BFS IN-list to DUAL_IN_PARAM_BUCKETS by **Chris LeRoux** ([8c147ea](https://github.com/neverinfamous/memory-journal-mcp/commit/8c147ea20e6c2487818039b47ee55de8e64fd3b3))
- enforce safe-int limit, offset, and projectNumber bounds in Subsystem B by **Chris LeRoux** ([e8fa24c](https://github.com/neverinfamous/memory-journal-mcp/commit/e8fa24c4a192d6daeb7720e6dc678a7d9dcae1d9))
- harden Pass 3 defense-in-depth findings in Subsystems A and B by **Chris LeRoux** ([66f5e25](https://github.com/neverinfamous/memory-journal-mcp/commit/66f5e254e5a8d0eeb71a07f2792a4b147c7336d5))
- remediate Pass 159 code-quality findings (M1-M5, L1-L10) by **Chris LeRoux** ([abd593c](https://github.com/neverinfamous/memory-journal-mcp/commit/abd593ceb95112d2c27a9e8edb621612e0e3a7d5))
- sanitize -32603 internal errors in mapResourceReadError by **Chris LeRoux** ([a0de860](https://github.com/neverinfamous/memory-journal-mcp/commit/a0de860d9802b0724c471e6d61a10b24dd844e1f))
- include _meta.tokenEstimate on resolveScopedGitHubRepo early-return errors by **Chris LeRoux** ([5330b99](https://github.com/neverinfamous/memory-journal-mcp/commit/5330b99968a4fb55ff20008cc2f6316744de2ec2))
- harden prompt error/proto/portability and resource query/icon/meta parity by **Chris LeRoux** ([de23f11](https://github.com/neverinfamous/memory-journal-mcp/commit/de23f11175d1f6129763854ae966dcf0bc38bc91))
- support optional auto_index on update_entry/team_update_entry and clarify repo-map statelessness by **Chris LeRoux** ([a7b2467](https://github.com/neverinfamous/memory-journal-mcp/commit/a7b24676eb6aa84a9029ccbc9d4c6326eb2b63f6))
- remediate pass 158 code-quality findings and prompt guards by **Chris LeRoux** ([21c1f9c](https://github.com/neverinfamous/memory-journal-mcp/commit/21c1f9c339cbd21764c5b113e583a1e6c0634ca0))
- reject unbraced wrapper strings and harden context payload heuristics by **Chris LeRoux** ([16102e9](https://github.com/neverinfamous/memory-journal-mcp/commit/16102e975edd365245ae8a1b5025a941f8503672))
- restore universal audit clauses, code-map tree, and TypeScript profile test bindings by **Chris LeRoux** ([fc3ce75](https://github.com/neverinfamous/memory-journal-mcp/commit/fc3ce7545490606be2f24d16d05f3386f7a76bda))
- enforce Number.isSafeInteger positive ID filtering across batch queries by **Chris LeRoux** ([13f10d3](https://github.com/neverinfamous/memory-journal-mcp/commit/13f10d33daceee5b90afff9cfea3b3efa8652e70))
- isolate wildcard shared-anchor peers and harden pivot/preview bounds by **Chris LeRoux** ([1b1a085](https://github.com/neverinfamous/memory-journal-mcp/commit/1b1a085b581322b86b6625ddb843d7a846248fd3))
- restore Pass 67 explicitInvalidProject suppression of pathProject by **Chris LeRoux** ([a16978c](https://github.com/neverinfamous/memory-journal-mcp/commit/a16978c77af6587a23f522b9326f531e94a92b5a))
- guard non-positive limits in queryActiveThreads and queryRecentNeighborhood by **Chris LeRoux** ([d46862b](https://github.com/neverinfamous/memory-journal-mcp/commit/d46862b78609a2ee0c69f94b5d54823001464c18))
- prevent cross-request nonce caching, scope unscoped decision conflicts, and preserve path project audit scope by **Chris LeRoux** ([2741212](https://github.com/neverinfamous/memory-journal-mcp/commit/27412120d5c1c82a4b14982132eb3f99417ee709))
- add compact projection to get_recent_entries and RPC cap healing hints by **Chris LeRoux** ([35a2f2f](https://github.com/neverinfamous/memory-journal-mcp/commit/35a2f2f3aa9aeb2d253b6e90d7c42be618a9f40f))
- preserve explicit query project_number on non-repo-map URIs without conflicting workspace_id by **Chris LeRoux** ([3995693](https://github.com/neverinfamous/memory-journal-mcp/commit/399569310e9bd0690f131617816af8eb4c479c6d))
- honor --dump-config before target resolution in admin repo-map by **Chris LeRoux** ([ae59808](https://github.com/neverinfamous/memory-journal-mcp/commit/ae598089dc99aeab1aa95a1ce3091def1c4eaa1f))
- enforce post-realpath restricted checks, strict query validation, and URI-path audit scope by **Chris LeRoux** ([7a30040](https://github.com/neverinfamous/memory-journal-mcp/commit/7a3004025ebe90abaca216d00a06d5a2a4a60c43))
- prevent blank Last updated newline crossover and bound missing subpath error by **Chris LeRoux** ([2528f73](https://github.com/neverinfamous/memory-journal-mcp/commit/2528f737430e380302b68531faae5e33d9444fd4))
- pass --no-renames with 8s git timeout and expand nonce/CLI tests by **Chris LeRoux** ([3d22d2c](https://github.com/neverinfamous/memory-journal-mcp/commit/3d22d2cae036c4de5550a21aa05da0481c4c1c5b))
- decouple git recency cache, bound drill target, and harden label sanitization by **Chris LeRoux** ([d23e3e6](https://github.com/neverinfamous/memory-journal-mcp/commit/d23e3e652b43e9570fd572c8aec3a272d2c2b8b5))
- use null-prototype record in readAppendMetadata by **Chris LeRoux** ([c831c3c](https://github.com/neverinfamous/memory-journal-mcp/commit/c831c3c455e2c1497b5f7989745b9a29732dcda7))
- avoid throwing inside preprocessMember in member-schemas by **Chris LeRoux** ([6c3f70c](https://github.com/neverinfamous/memory-journal-mcp/commit/6c3f70cb5364cebd439e8f6dfa9bf23ccf4bb999))
- remediate Pass 2 code-quality findings in worker timeout and relaxed JSON parser by **Chris LeRoux** ([6db9f8a](https://github.com/neverinfamous/memory-journal-mcp/commit/6db9f8a76e8cfd7e03488be3696f7910e9faf041))
- remediate Pass 155 code-quality findings and slim complexity hotspots by **Chris LeRoux** ([705c6d5](https://github.com/neverinfamous/memory-journal-mcp/commit/705c6d5d6967e37be13b7644ad063e6236f9e922))

### Performance

- gate metrics pre-open lstat on O_NOFOLLOW availability by **Chris LeRoux** ([dc9aa28](https://github.com/neverinfamous/memory-journal-mcp/commit/dc9aa289c76c7e6553524e6360badd14bf9d45bb))
- remediate Pass 171 performance findings across Domains A-D by **Chris LeRoux** ([e089299](https://github.com/neverinfamous/memory-journal-mcp/commit/e0892993b361adf4dae4013f8c7295fc54bdac27))
- remediate Pass 169 performance findings across Domains A-D by **Chris LeRoux** ([2469530](https://github.com/neverinfamous/memory-journal-mcp/commit/24695308cec33692cbc7a1a15271af040d3b327c))
- remediate Pass 161 Code Mode worker, fencing, and repo-map findings by **Chris LeRoux** ([eeb38f4](https://github.com/neverinfamous/memory-journal-mcp/commit/eeb38f439c15b0a144df87802ffb5e81cce9b039))
- remediate Pass 160 performance findings and AP1-AP2 by **Chris LeRoux** ([690add9](https://github.com/neverinfamous/memory-journal-mcp/commit/690add9272ca95634046085bc33245a7ff8adf9f))

### Code Quality

- port workflow criteria to adversarial-audit-skill and remove adversarial-audit-workflow by **Chris LeRoux** ([e6b2d4f](https://github.com/neverinfamous/memory-journal-mcp/commit/e6b2d4fa29996a6be8dbcf30a0e23c4be3430b66))

### Other

- v10.3.0 - Per-response nonce fencing, multi-language audit profiles, UTF-8 search byte caps, and decision conflicts (#733) by **Chris LeRoux** ([f378a5c](https://github.com/neverinfamous/memory-journal-mcp/commit/f378a5c94603a17c5082ec5754e6daf61b834da5))

_53 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v10.2.0 - 2026-12-08]

### Features

- canonicalize edges, add unlink tools, and optimize graph pivots by **Chris LeRoux** ([bf84ede](https://github.com/neverinfamous/memory-journal-mcp/commit/bf84edef3d319997a37223ea8a60c3e5f82a2d65))
- add AP1-AP2 migration collision and mutating-tool parity gates to adversarial-plan-review by **Chris LeRoux** ([67fb121](https://github.com/neverinfamous/memory-journal-mcp/commit/67fb121da62ce6f45ffd31e9b2669512215f028e))

### Bug Fixes

- expose lazy group methods on callable group proxies as top-level globals by **Chris LeRoux** ([79fc86f](https://github.com/neverinfamous/memory-journal-mcp/commit/79fc86f9f73f94607d6f5e4e984bc41e81b30d14))
- enforce default-project conflict check and harden secret/git flags by **Chris LeRoux** ([9c854ea](https://github.com/neverinfamous/memory-journal-mcp/commit/9c854eae4687dc3518bee69b5ae8ee7b6a0f25c6))
- pin dozzle v11.6.1 in README and retry transient 503 in check-status by **Chris LeRoux** ([01366b2](https://github.com/neverinfamous/memory-journal-mcp/commit/01366b2666e4216be62afc1c129009ce5cbfcf5b))
- prevent narrative-only active-thread resurrection and exclude archived shared-anchor peers by **Chris LeRoux** ([e2f2923](https://github.com/neverinfamous/memory-journal-mcp/commit/e2f29232c68f30e04ff6f9783b7a25a0f061f470))
- add safe-json-js to code-map and harden M1 timing test by **Chris LeRoux** ([eb1c38f](https://github.com/neverinfamous/memory-journal-mcp/commit/eb1c38f74fa3d90d62a074c6c54e581d025a67b9))
- share unwrap element budget across variadic RPC args by **Chris LeRoux** ([b4b3de5](https://github.com/neverinfamous/memory-journal-mcp/commit/b4b3de569a68d7fca7bf4f160c138979650d7e6f))
- remediate pass 154 security audit findings by **Chris LeRoux** ([f245787](https://github.com/neverinfamous/memory-journal-mcp/commit/f2457876653d657a02a025f07101d77ad9ed65de))
- remediate pass 152 pass 4 low code-quality findings by **Chris LeRoux** ([6bdf707](https://github.com/neverinfamous/memory-journal-mcp/commit/6bdf7075181659cd3aa89f09e1501bf01139b8d9))
- remediate pass 152 pass 3 code-quality findings by **Chris LeRoux** ([fcddcd7](https://github.com/neverinfamous/memory-journal-mcp/commit/fcddcd7d544635435a78cc847043586dce33145a))
- remediate pass 152 pass 2 code-quality findings by **Chris LeRoux** ([edd83b4](https://github.com/neverinfamous/memory-journal-mcp/commit/edd83b4f8d0d5fc0f961a486b13f4f8b2e513408))
- remediate pass 152 code-quality findings and complexity hotspots by **Chris LeRoux** ([2ffaf55](https://github.com/neverinfamous/memory-journal-mcp/commit/2ffaf55e4e3dd7bcc1564b5eb0d9928a7d1f6ad4))
- guard optional tag tables in anchor/neighbor queries and align 9-alias test expectations by **Chris LeRoux** ([da9b339](https://github.com/neverinfamous/memory-journal-mcp/commit/da9b33993a8b0776de9f9ddcee99a970c736075f))
- suppress use_test_db issue-log noise and heal bare context-key ReferenceErrors by **Chris LeRoux** ([88f8c7f](https://github.com/neverinfamous/memory-journal-mcp/commit/88f8c7fdd6bb4aa8c9bf345a38d2a0216f11a31c))

### Performance

- remediate pass 153 performance audit findings by **Chris LeRoux** ([216a505](https://github.com/neverinfamous/memory-journal-mcp/commit/216a505b8e1a9d2f94da76ee284dff87f06dae84))

### Code Quality

- remove unused sync helpers and harden anchor tests by **Chris LeRoux** ([d89fca2](https://github.com/neverinfamous/memory-journal-mcp/commit/d89fca23ad588525fd393735cfddd10a220d8677))

### Other

- v10.2.0 - graph unlink tools, Migration 035, and Code Mode hardening (#713) by **Chris LeRoux** ([9fa13e6](https://github.com/neverinfamous/memory-journal-mcp/commit/9fa13e6edd28bf0201c5c6d985d1a74dc85bb60d))

_30 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v10.1.0 - 2026-12-06]

### Features

- harden security and performance audit prompts with AP1-AP4 (pass 149) by **Chris LeRoux** ([9778330](https://github.com/neverinfamous/memory-journal-mcp/commit/977833079a66b126e2b6acebbc7165605b21cff6))
- add Gemini 4 Carbon cost estimator to Datadog AI dashboard by **Chris LeRoux** ([e5c2302](https://github.com/neverinfamous/memory-journal-mcp/commit/e5c230291093568382d7665604cd98c9156f71fe))
- harden ESLint rules and compact portable adversarial audit prompts (pass 146) by **Chris LeRoux** ([d1ac0ed](https://github.com/neverinfamous/memory-journal-mcp/commit/d1ac0ed79ccdd318a53fbf94bf29b45fd1dd4ff7))
- add pass-144 security detectors for RPC ingress, SQL clauses, and memo singletons by **Chris LeRoux** ([71572df](https://github.com/neverinfamous/memory-journal-mcp/commit/71572dfa78fec8c74d26876d30b4a19f694d098d))
- add anchor review baseline (migration 034) and 14d stale-anchor briefing window by **Chris LeRoux** ([e85b847](https://github.com/neverinfamous/memory-journal-mcp/commit/e85b8479d126d2441bd1823848ced48141d77b14))
- add comment/AOC hygiene and path-neutrality gates to adversarial-plan-review by **Chris LeRoux** ([3576225](https://github.com/neverinfamous/memory-journal-mcp/commit/357622543bd6a4ae32adea6d5297f6b29efd866e))
- standardize closed-loop AP*/SP* self-improvement across all 4 adversarial prompts by **Chris LeRoux** ([d4cc08c](https://github.com/neverinfamous/memory-journal-mcp/commit/d4cc08ce579eb7e8ea8897d1abf136aa8f2d7ea0))
- harden adversarial-plan-review with shift-left audit gates by **Chris LeRoux** ([76f2b58](https://github.com/neverinfamous/memory-journal-mcp/commit/76f2b5838f81841bacc77c16a08948c5e05b1f7f))
- add create_github_project tool for GitHub Projects v2 Kanban boards by **Chris LeRoux** ([adfac54](https://github.com/neverinfamous/memory-journal-mcp/commit/adfac54826d874b150345fbb4fc5bb92b8632b74))
- add layered v1->v2 vector upgrades, background rebuilds, CLI --all-workspaces, and post-VACUUM WAL truncation by **Chris LeRoux** ([da0c4fd](https://github.com/neverinfamous/memory-journal-mcp/commit/da0c4fd586a468dbe4bc0fd0b4edc98af815e755))
- add anchor-enriched chunk-pooled embeddings & non-destructive format versioning by **Chris LeRoux** ([dc456ca](https://github.com/neverinfamous/memory-journal-mcp/commit/dc456caf3f828edbcc7a79a1617b9963421f1dc3))
- add structural filters, compact mode, universal highlights & isolated 1-hop neighbors by **Chris LeRoux** ([1a49f02](https://github.com/neverinfamous/memory-journal-mcp/commit/1a49f026169f42e623feecdb475190e5213d7bf8))
- add Migration 029 fts_trigram, backup guards, cascade routing & hot-path fixes by **Chris LeRoux** ([a366efc](https://github.com/neverinfamous/memory-journal-mcp/commit/a366efccf51379c7d96c64fac3661601500725a8))

### Bug Fixes

- exclude suggested_links from primary array proxy forwarding by **Chris LeRoux** ([e834bcb](https://github.com/neverinfamous/memory-journal-mcp/commit/e834bcbc511fcd5f830ceaafb5a17414a9eb3d21))
- deep-unwrap result proxies before RPC postMessage by **Chris LeRoux** ([a1207ec](https://github.com/neverinfamous/memory-journal-mcp/commit/a1207ec1c737218036d1d49a600cdf8b13b3dce4))
- preserve description key for create_github_project by **Chris LeRoux** ([80b82ff](https://github.com/neverinfamous/memory-journal-mcp/commit/80b82ffc544be55a172c789959af097551c22aa0))
- complete structured error fields across core, admin, github, team, and dummy-healing by **Chris LeRoux** ([8d11aa7](https://github.com/neverinfamous/memory-journal-mcp/commit/8d11aa77efb1820c192513802158c0a0fe31c224))
- add suggestion field to remaining structured error responses by **Chris LeRoux** ([54b0f2f](https://github.com/neverinfamous/memory-journal-mcp/commit/54b0f2f0ac979acfa74755c1d5777d52281c58e4))
- add structured error fields to codemode and vector rebuild failures by **Chris LeRoux** ([483d8bd](https://github.com/neverinfamous/memory-journal-mcp/commit/483d8bd6cfc7c3ea0909a6be7b024393447d74cb))
- complete structured error fields in vector and staleness handlers by **Chris LeRoux** ([a7944a6](https://github.com/neverinfamous/memory-journal-mcp/commit/a7944a681ba06dc910dfac52b18b68f11b469c69))
- complete structured error fields in admin, close-issue, and codemode by **Chris LeRoux** ([f17585f](https://github.com/neverinfamous/memory-journal-mcp/commit/f17585f70d60a6097229a82efd793c463bd58f8a))
- add explicit withCacheHints(0, none) to remaining dynamic resources by **Chris LeRoux** ([63917f3](https://github.com/neverinfamous/memory-journal-mcp/commit/63917f3fec635f1787e93ad3fe532980c52ef319))
- update test-cm-github-part-2a tool count to 19 by **Chris LeRoux** ([c5e2e05](https://github.com/neverinfamous/memory-journal-mcp/commit/c5e2e05b6219ccbce740c7f681bcbe4794217ad2))
- add create_github_project UI cleanup reminders, SSoT fixes, and cache hints by **Chris LeRoux** ([89e6714](https://github.com/neverinfamous/memory-journal-mcp/commit/89e67149b829c5adbc6302e28526842140a2c723))
- restore blank session_id inheritance and guard racy-stat backup cache by **Chris LeRoux** ([ddca036](https://github.com/neverinfamous/memory-journal-mcp/commit/ddca036ed10027df4ad424dbb212cc2f595d7fa4))
- add compact/max_content_chars to date-range and get-by-id, strip batch envelope session_id by **Chris LeRoux** ([9ad5aea](https://github.com/neverinfamous/memory-journal-mcp/commit/9ad5aeab5ec0894943255f13e6a6d0c8b011126b))
- remediate pass 147 convergence low findings by **Chris LeRoux** ([91b1bef](https://github.com/neverinfamous/memory-journal-mcp/commit/91b1bef0ff00b4aa68fbdb69d27308674debd63e))
- remediate pass 147 code-quality findings and complexity hotspots by **Chris LeRoux** ([cf14b58](https://github.com/neverinfamous/memory-journal-mcp/commit/cf14b580e126fa19afab32f11ec3cb927fcf243b))
- regenerate code-map and isolate Code Mode rate limit in graph-briefing-pivots by **Chris LeRoux** ([985d011](https://github.com/neverinfamous/memory-journal-mcp/commit/985d011ee749843579551e8ae274abbbe88f2066))
- verify intermediate directory segments in detectCodeMapSummary by **Chris LeRoux** ([dea87e5](https://github.com/neverinfamous/memory-journal-mcp/commit/dea87e53ce13abb4a9ada6a8ddb6be1b026fba17))
- enforce function length, CLI scope parity, and code-map symlink containment by **Chris LeRoux** ([557d461](https://github.com/neverinfamous/memory-journal-mcp/commit/557d4616dbff58af7d7c26c2d2f4b92d6882ed95))
- round 20 strip provenance parentheticals before active-thread clip by **Chris LeRoux** ([d78ec3a](https://github.com/neverinfamous/memory-journal-mcp/commit/d78ec3a05b83f7cb30dea7cb64d0ecc6d66b8e16))
- round 19 collapse short hex commit SHAs in active threads by **Chris LeRoux** ([03af6ec](https://github.com/neverinfamous/memory-journal-mcp/commit/03af6ecc3c1fad53beb332572bc54e1bdf953456))
- round 18 dirty-touch recap filter and preview link/frontmatter stripping by **Chris LeRoux** ([2c4c2f7](https://github.com/neverinfamous/memory-journal-mcp/commit/2c4c2f70c7078850b3340648955067494e50021e))
- route memory://skills excerpts through extractPreview and strip GFM alerts by **Chris LeRoux** ([8ed416a](https://github.com/neverinfamous/memory-journal-mcp/commit/8ed416a39da9d56e280da141961fe1dcd964bf1e))
- round 14 exclude session-summary hubs from active threads by **Chris LeRoux** ([d957293](https://github.com/neverinfamous/memory-journal-mcp/commit/d95729399d0a35e4001623845b170ef7f58b764a))
- round 13 span ellipsis, capped counts, fan-out gate, and hygiene by **Chris LeRoux** ([d0e77c0](https://github.com/neverinfamous/memory-journal-mcp/commit/d0e77c00ea016bba0bb71cff234e60efd1f98421))
- round 12 code-span preview clipping and duplicate active-thread collapse by **Chris LeRoux** ([5a5a9f5](https://github.com/neverinfamous/memory-journal-mcp/commit/5a5a9f5c486f0b6a326e862050be1d97acedbc62))
- round 11 commit-narrative window starvation, maintenance collapse, and stale-anchor thread dedup by **Chris LeRoux** ([ac23a96](https://github.com/neverinfamous/memory-journal-mcp/commit/ac23a969f90c5fdabf97be732d5ada629a7c4b6e))
- round 10 fan-out overlap, pivot signal quality, string booleans, and cache dedup by **Chris LeRoux** ([1f31ab9](https://github.com/neverinfamous/memory-journal-mcp/commit/1f31ab9ebe5781216c2001cbf34513d577333bed))
- harden round 8 config reload provenance, line-range anchors, and team anchor updates by **Chris LeRoux** ([2d13e47](https://github.com/neverinfamous/memory-journal-mcp/commit/2d13e47039f4c93bfad9559905930435a526e62c))
- close round-7 config, repo-map anchor, control-flag, and batch-anchor gaps by **Chris LeRoux** ([b193e2e](https://github.com/neverinfamous/memory-journal-mcp/commit/b193e2e0eaf7de7e4f0898b32284369b7a98f273))
- block pre-handler over-padded flag promotion, align orphan ratios, and scope recent/significant (round 6) by **Chris LeRoux** ([1f14a99](https://github.com/neverinfamous/memory-journal-mcp/commit/1f14a99743c7abb72f30b39d72db9a26796b4adf))
- isolate HTTP context.github, cap over-padded flags, and filter overflow summaries (round 5) by **Chris LeRoux** ([16f17a5](https://github.com/neverinfamous/memory-journal-mcp/commit/16f17a501e61fed808c5134536dbe1a3e5a958f3))
- close HTTP CWD leak, control-flag cap drift, and Latest tiering (round 4) by **Chris LeRoux** ([83a808c](https://github.com/neverinfamous/memory-journal-mcp/commit/83a808cb927997cd4f94e82a388f53af89eed90d))
- disable read-only audit validation and embed Pass 145 AP1-AP3 gates by **Chris LeRoux** ([d5fbb45](https://github.com/neverinfamous/memory-journal-mcp/commit/d5fbb453ab1358c76644bdb17d71e1f43804a9d3))
- fail closed on capped semantic scan, restore open-only PR fetch, and tighten audit prompt (AP1-AP2) by **Chris LeRoux** ([2bc06b1](https://github.com/neverinfamous/memory-journal-mcp/commit/2bc06b1697d4e9175c7221d3742702fdb205906b))
- de-noise stale anchors and active threads, log silent catches, trim briefing waste by **Chris LeRoux** ([229a29c](https://github.com/neverinfamous/memory-journal-mcp/commit/229a29c95ccdcca8cd1b7e1f786c5587bb1a9214))
- fail closed on malformed JSON wrapper context strings and align optimizer vector guidance by **Chris LeRoux** ([0b0e32e](https://github.com/neverinfamous/memory-journal-mcp/commit/0b0e32e0ce680bef59d9b6289eeac1ef7240d325))
- remediate code-quality audit findings in standardize-prompts suite and add AP1-AP2 by **Chris LeRoux** ([7db100d](https://github.com/neverinfamous/memory-journal-mcp/commit/7db100d0fe7aeaeef49d2aa30222e0258a6d1fe1))
- harden workspace/latestEntry sanitization and section formatting in server-instructions.ts by **Chris LeRoux** ([39e99c7](https://github.com/neverinfamous/memory-journal-mcp/commit/39e99c7ef416df4e8b01970f8faed17ab628c6eb))
- align OpenMetrics v2 overlay, Grafana start_period, and relay headers by **Chris LeRoux** ([28d28ed](https://github.com/neverinfamous/memory-journal-mcp/commit/28d28ed86354206243e2257a623326275753050e))
- use service DNS name in example datadog-labels overlay by **Chris LeRoux** ([c7d0f69](https://github.com/neverinfamous/memory-journal-mcp/commit/c7d0f69170edd932bcad2da405549c48010e9a82))
- remove personal dashboard IDs and sync infra docs by **Chris LeRoux** ([1378a97](https://github.com/neverinfamous/memory-journal-mcp/commit/1378a97a32d0873460023a467f3e6ed48d800f28))
- remediate pass 128 token-estimator, prompt-alias, and recovery findings by **Chris LeRoux** ([191eafa](https://github.com/neverinfamous/memory-journal-mcp/commit/191eafa3afd6e31b6d60611daa24528264c4344c))
- remediate pass 127 codemode and batch scope findings by **Chris LeRoux** ([372ebca](https://github.com/neverinfamous/memory-journal-mcp/commit/372ebcaafd2efe5b68833356bea735521774ca5a))
- remediate Pass 126 code-quality findings and dead exports by **Chris LeRoux** ([429ecef](https://github.com/neverinfamous/memory-journal-mcp/commit/429ecef0c6116158d5014f8c51a91da800981440))
- remediate Pass 125 code-quality findings and complexity hotspots by **Chris LeRoux** ([8152398](https://github.com/neverinfamous/memory-journal-mcp/commit/8152398057f63fac2ad723699ad0b5270073849a))
- harden create_github_project GraphQL lookups, egress sanitization, and alias normalization by **Chris LeRoux** ([b8d4d41](https://github.com/neverinfamous/memory-journal-mcp/commit/b8d4d4110e2388cff9eed64b5c635d23aaff54d0))
- keep foreground rebuildOpts pure and guard partial manager mocks in post-boot format-upgrade timer by **Chris LeRoux** ([1ac5c04](https://github.com/neverinfamous/memory-journal-mcp/commit/1ac5c046d9fa7bc67abcd569e5b80bedde85a4d7))
- harden background rebuild maintenance gate, Team RBAC/filter briefing parity, timer cancellation, and dispose drain by **Chris LeRoux** ([d3b1302](https://github.com/neverinfamous/memory-journal-mcp/commit/d3b130200939b991e066c586151232d8d39f1041))
- round SQL importanceScore to 2 decimals to prevent OFFSET pagination duplicates across merged stores by **Chris LeRoux** ([4afb464](https://github.com/neverinfamous/memory-journal-mcp/commit/4afb464ab301aefac6b24ef9137f14ab82f0c0ee))
- guard null dbAdapter in addEntry, skip relaxed-OR on single hyphenated slugs, and align 3 tests by **Chris LeRoux** ([f7ae09b](https://github.com/neverinfamous/memory-journal-mcp/commit/f7ae09b9bdc931809215a9affcb5cf7eb6e4ec64))
- prevent startup auto-rebuild from forcing full v1-to-v2 re-embed by **Chris LeRoux** ([6a3d861](https://github.com/neverinfamous/memory-journal-mcp/commit/6a3d8610903fcdfc09f2a7c9875f6513c54797c7))
- skip prepublishOnly in publish-npm and enable workflow_dispatch (#690) by **Chris LeRoux** ([5321f65](https://github.com/neverinfamous/memory-journal-mcp/commit/5321f65d74114ff5e9e6161a71dfce93c206b38b))
- skip prepublishOnly in publish-npm and enable workflow_dispatch by **Chris LeRoux** ([0843b50](https://github.com/neverinfamous/memory-journal-mcp/commit/0843b50e8c7df569b2fc1f006c03b7cadbf09dca))

### Performance

- de-isolate transformers suites, switch handler DBs to :memory:, and optimize slow fixtures by **Chris LeRoux** ([36c78f9](https://github.com/neverinfamous/memory-journal-mcp/commit/36c78f9b3fc2035223bc128238045cd3063e8b14))
- de-isolate 26 tests, clone git templates, split monolith, and quiet test logs by **Chris LeRoux** ([cc9670e](https://github.com/neverinfamous/memory-journal-mcp/commit/cc9670e5a7ab88d592f576e636175f96f097b065))
- hoist DEFAULT_SECURITY_CONFIG references out of validateSandboxCode hot path by **Chris LeRoux** ([0448756](https://github.com/neverinfamous/memory-journal-mcp/commit/0448756747db847baae64f2a113d8adbd1c3be1b))
- avoid cloning canonical entry/search/mutation RPC payloads by **Chris LeRoux** ([fcfbb2d](https://github.com/neverinfamous/memory-journal-mcp/commit/fcfbb2d4733998ee9345b368b7657330186b2e52))
- cache sandbox validation and healing, lazy virtual proxies, and conditional RPC clones by **Chris LeRoux** ([1b957cc](https://github.com/neverinfamous/memory-journal-mcp/commit/1b957cc1f4f08e8c63189a093738dede060249de))
- remediate pass 148 performance findings and lazy worker root proxy by **Chris LeRoux** ([ec4702b](https://github.com/neverinfamous/memory-journal-mcp/commit/ec4702b79c6110322deec4c8628a4755ddef1622))
- finalize pass 141 low fix and full-suite alignments by **Chris LeRoux** ([e130c46](https://github.com/neverinfamous/memory-journal-mcp/commit/e130c466a1b9ad9d1a58501e387f7fbb790ac752))
- remediate pass 139 findings in domains A and D by **Chris LeRoux** ([52512da](https://github.com/neverinfamous/memory-journal-mcp/commit/52512daf41565ec8184fc4c685d0635f18d3293d))
- remediate pass 138 performance findings across domains A-D by **Chris LeRoux** ([b73e46b](https://github.com/neverinfamous/memory-journal-mcp/commit/b73e46baafb35caf1882deb83073ef34424bf8d0))
- remediate pass 137 performance findings and enforce targeted intermediate tests by **Chris LeRoux** ([194129c](https://github.com/neverinfamous/memory-journal-mcp/commit/194129c316a39fa6f45859dbee7dfb198f76039e))
- remediate pass 136 query, sandbox, batch-scope, and vendor findings by **Chris LeRoux** ([112930e](https://github.com/neverinfamous/memory-journal-mcp/commit/112930e14b1969bb110b252d95fa200c7359fa5a))
- remediate Pass 135 performance audit findings (Migration 033 + Domains A-D) by **Chris LeRoux** ([2440d30](https://github.com/neverinfamous/memory-journal-mcp/commit/2440d305b94d1d7cbe9d47a394ef158f5a39351e))
- remediate pass 134 performance findings (0C/4H/13M/9L) by **Chris LeRoux** ([2bfdaed](https://github.com/neverinfamous/memory-journal-mcp/commit/2bfdaedaa47cea462687e4ff5ce816e98b49339c))
- Pass 133 audit remediations and Migration 032 across Domains A-D by **Chris LeRoux** ([f5dcfa0](https://github.com/neverinfamous/memory-journal-mcp/commit/f5dcfa0724fbaa0a5d7e84f8cf71d7de49c23959))
- Pass 132 audit remediations across Domains A-D by **Chris LeRoux** ([42a4dc4](https://github.com/neverinfamous/memory-journal-mcp/commit/42a4dc4140d6b07c8a4763a4d2a744b696f66032))
- Pass 131 audit remediations across Domains A-D by **Chris LeRoux** ([ff609ea](https://github.com/neverinfamous/memory-journal-mcp/commit/ff609ead42b9a3038638be8a97967e7e28b4ac86))
- resolve Pass 130 audit findings (H1-H4, M1-M9, L1-L11) by **Chris LeRoux** ([723d82e](https://github.com/neverinfamous/memory-journal-mcp/commit/723d82effc0a4d10a9cdd038be56a508eb4c8e6e))
- convert fts_trigram to detail=none (Migration 030) and add Recall@5/10 retrieval harness by **Chris LeRoux** ([a629f3a](https://github.com/neverinfamous/memory-journal-mcp/commit/a629f3a38f753df2314a22923e11371a9a2a3031))

### Security

- cap RPC concurrency and serialized byte size, guard JSON healer cache by **Chris LeRoux** ([da04faa](https://github.com/neverinfamous/memory-journal-mcp/commit/da04faaba8093fd352b31bf9a956d71dcef3f82e))
- remediate pass 141 findings across context bounds, url ws, and resource roots by **Chris LeRoux** ([7238b78](https://github.com/neverinfamous/memory-journal-mcp/commit/7238b786d32602aeb330635da50ed455ce55e4b0))
- remediate pass 140 findings across auth, repo-map, and codemode by **Chris LeRoux** ([5d416fb](https://github.com/neverinfamous/memory-journal-mcp/commit/5d416fb1c2627ff1f45118bef57b1a3f52adbf97))

### Other

- v10.1.0 - Agent-Optimized Search, Vector v2, GitHub Projects v2, and Code Mode Hardening (#703) by **Chris LeRoux** ([036f75c](https://github.com/neverinfamous/memory-journal-mcp/commit/036f75c4620e1f79e53097ab709ceb8b81857520))

_80 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v10.0.0 - 2026-12-03]

### Features

- enforce structural parsers over fragile regexes in audit prompts (pass 122) by **Chris LeRoux** ([ff64b61](https://github.com/neverinfamous/memory-journal-mcp/commit/ff64b61581f68ae8c6ec74d070f75e162ada9da5))
- bump AUDIT_PROMPT_REVISION to pass120 and flag pre-truncation ExternalCopy log bridges by **Chris LeRoux** ([d0ff0e6](https://github.com/neverinfamous/memory-journal-mcp/commit/d0ff0e62cca3533d02527f649b593dc0e765f90f))
- harmonize CMS-02/04 closed-loop prompts and apply AP1-AP4 adversarial-audit-skill refinements by **Chris LeRoux** ([e0d6bdb](https://github.com/neverinfamous/memory-journal-mcp/commit/e0d6bdbbea715319529f05be9999f9bef644743a))
- streamline optimize-journal full-mode report and surface SQLite maintenance by **Chris LeRoux** ([0c07741](https://github.com/neverinfamous/memory-journal-mcp/commit/0c07741c3a41119f970e7372cdb47a7623a81794))
- require closed-loop self-improvement in adversarial skill audit and builder prompts by **Chris LeRoux** ([d2e5d57](https://github.com/neverinfamous/memory-journal-mcp/commit/d2e5d5720e31e3fe119208a82c6b2c92a3457c19))
- sync commit pipeline, align commit/quickcommit prompts, and add bundled commit-workflow skill reference by **Chris LeRoux** ([37f5625](https://github.com/neverinfamous/memory-journal-mcp/commit/37f56252f752a795bc4f0b64aae2502b2547b4ba))
- add --sync-manifest, --verify, and lib-agent-exec runtime smoke test by **Chris LeRoux** ([0a54035](https://github.com/neverinfamous/memory-journal-mcp/commit/0a54035419982d05e3d69907b99f3951fce2da9a))
- bundle datadog and opentelemetry SEP-2640 skills with explicit package whitelist and discovery tests by **Chris LeRoux** ([9196bde](https://github.com/neverinfamous/memory-journal-mcp/commit/9196bdeb711b0021f2f639545f60c1b6e69c8d16))
- add live memory://repo-map resource, briefing code-map pointers, and admin repo-map CLI by **Chris LeRoux** ([43f7d96](https://github.com/neverinfamous/memory-journal-mcp/commit/43f7d967662cce5ebeebf3db77f3f59748607622))
- make CMS-04 cms-rem-supervisor closed-loop and self-improving by **Chris LeRoux** ([eb899ea](https://github.com/neverinfamous/memory-journal-mcp/commit/eb899ea4c93eda04118e429537ded17bf3ef68fd))
- make CMS-02 optimize-journal closed-loop and self-improving by **Chris LeRoux** ([1fc2cb4](https://github.com/neverinfamous/memory-journal-mcp/commit/1fc2cb4af976c80036419e582c4d9ae4f62d93b0))
- add optimize_database physical SQLite maintenance, team auto-prune target, and staleness invalidated filter by **Chris LeRoux** ([510597e](https://github.com/neverinfamous/memory-journal-mcp/commit/510597ec34197848b2999dbf0d0f23d4bd37f1fe))
- eliminate discarded compute/tokens and surface History-Impact, blockers, stale anchors, and dirty-file decision pivots by **Chris LeRoux** ([fb8faac](https://github.com/neverinfamous/memory-journal-mcp/commit/fb8faacee03c6f0fa0a174c7e47253456e1b6020))
- improve context signal quality, deduplicate active threads & Copilot PR calls, surface ahead/behind sync, and fix partial traffic rendering by **Chris LeRoux** ([7659ca5](https://github.com/neverinfamous/memory-journal-mcp/commit/7659ca5c7d5bb7bd95f3529b139b92c87fe4f73c))
- support per-library upstream repositories in sync-vendor by **Chris LeRoux** ([06a7edd](https://github.com/neverinfamous/memory-journal-mcp/commit/06a7edd349e9fe6645073431390fb6915f86f2a9))
- add --drift, --stage, --json, LF normalization, and sync:vendor:verify by **Chris LeRoux** ([796a421](https://github.com/neverinfamous/memory-journal-mcp/commit/796a421d94ac600262470a60660550c08b637b1f))
- harden metrics server, fix dashboard guards, and add examples/ by **Chris LeRoux** ([4473e30](https://github.com/neverinfamous/memory-journal-mcp/commit/4473e30fbbb13d6418035f339e3fbbff977fb4ee))
- make adversarial-audit-skill closed-loop and self-improving by **Chris LeRoux** ([8d302d3](https://github.com/neverinfamous/memory-journal-mcp/commit/8d302d3c43c00bfb72dee4261bfb74c7e1ed359d))
- harden session briefing pivots, fencing, config parity, and companion resources by **Chris LeRoux** ([135159e](https://github.com/neverinfamous/memory-journal-mcp/commit/135159e4700abc409a35f8c4720620a8b783c0c8))
- add adversarial-build-skill companion to adversarial-audit-skill by **Chris LeRoux** ([f272d8b](https://github.com/neverinfamous/memory-journal-mcp/commit/f272d8b5b995811c9eebb6271f30228699b06c8c))
- align cms-rem-supervisor Phase C to targeted single-pass validation gate by **Chris LeRoux** ([bf16011](https://github.com/neverinfamous/memory-journal-mcp/commit/bf16011491358b4a6156cdc399c3ea6e851a6bd7))
- harden sync-vendor with lock, atomic writes, and worktree collision guards by **Chris LeRoux** ([9e1f2e8](https://github.com/neverinfamous/memory-journal-mcp/commit/9e1f2e85267c0278c0f0b944bca62f51fb427742))
- sync Pass 61 commit vendor, NUL-delimited git anchors, and pass61 audit prompts by **Chris LeRoux** ([ab3dacb](https://github.com/neverinfamous/memory-journal-mcp/commit/ab3dacbc1b1d79c848095013f6244a93ac89dc9a))
- add --no- briefing negations, BRIEFING_COPILOT alias, skip team query at entries=0, neutralize changelog header by **Chris LeRoux** ([b025716](https://github.com/neverinfamous/memory-journal-mcp/commit/b025716e54aac71505df6650e9bcd144dee42450))
- shared preview extractor, one-fence-per-row token cuts, briefingInsights toggle, and config/suppression parity by **Chris LeRoux** ([0c0ff8b](https://github.com/neverinfamous/memory-journal-mcp/commit/0c0ff8be55c5ac6642b36b5ddd8b89de6b3a6faf))
- mount persistent mj-dozzle-data volume on Dozzle v11.4.3 by **Chris LeRoux** ([62185e8](https://github.com/neverinfamous/memory-journal-mcp/commit/62185e8961158b7c04d342a98673b9053e3673a6))
- integrate graph pivots, migrations 019-020, team auto-routing, and vendor sync by **Chris LeRoux** ([909bca3](https://github.com/neverinfamous/memory-journal-mcp/commit/909bca3e80d4faf073b04fa87139ae2214b06896))
- instruct adversarial-audit-security to check and update SECURITY.md by **Chris LeRoux** ([786d381](https://github.com/neverinfamous/memory-journal-mcp/commit/786d38104825334d6481d45263bfde5c372548c4))
- modernize mcp-heal prompt and unignore public .agents scripts by **Chris LeRoux** ([a297bbf](https://github.com/neverinfamous/memory-journal-mcp/commit/a297bbfef7ae3c372dd60fd39899a23cd351e070))
- add automation self-improvement to REM supervisor prompt by **Chris LeRoux** ([62b5c64](https://github.com/neverinfamous/memory-journal-mcp/commit/62b5c640a595b6192559798dc7f7c72613f15dfd))
- heal codemode schema introspection, batch/summary inputs, and refresh gotchas by **Chris LeRoux** ([769587a](https://github.com/neverinfamous/memory-journal-mcp/commit/769587a587a9e4f0344fffe00390a9470da59cfd))
- add exclude_tags, blended sort, compound FTS phrases, and relationship aliases by **Chris LeRoux** ([4e685ba](https://github.com/neverinfamous/memory-journal-mcp/commit/4e685ba5f28c6233713f5da1b30c82962e9a4b44))
- harden adversarial audit prompts, scope pairing, and scan fallbacks (pass 23 phase 6) by **Chris LeRoux** ([25756cd](https://github.com/neverinfamous/memory-journal-mcp/commit/25756cd0b9e787c556f53bff7517eec2234eafb5))
- harden sqlite, vector, hybrid search, and markdown scope integrity by **Chris LeRoux** ([921c4e0](https://github.com/neverinfamous/memory-journal-mcp/commit/921c4e05c400049cbcbf9115bce175cc0dcdaa53))
- scope prior-audit lookup to the audited workspace and harden audit prompt guidance by **Chris LeRoux** ([00e29e1](https://github.com/neverinfamous/memory-journal-mcp/commit/00e29e1bbcebe378effafc9f5d9026decb510395))
- harden adversarial audit prompts (prior-audit lookup, target sanitization, subagent coverage) by **Chris LeRoux** ([93c9b7d](https://github.com/neverinfamous/memory-journal-mcp/commit/93c9b7d2aa1e22f645db295a4e438d4c9e6eb41e))

### Bug Fixes

- use distinct concurrency groups in reusable workflows (#689) by **Chris LeRoux** ([c6e228f](https://github.com/neverinfamous/memory-journal-mcp/commit/c6e228f7b8dcde72c1f196b634afd7b7655610f4))
- use distinct concurrency groups in reusable workflows to prevent gatekeeper deadlock by **Chris LeRoux** ([58cba67](https://github.com/neverinfamous/memory-journal-mcp/commit/58cba67fca93dfba9b371aec9078796e6b154dc1))
- skip optional onnxruntime-node CUDA download in Alpine build by **Chris LeRoux** ([7f4b714](https://github.com/neverinfamous/memory-journal-mcp/commit/7f4b7140899988dec4520d8429cf0d621f1aa732))
- align overrides, Linux rollback/path tests, and CodeQL check by **Chris LeRoux** ([00d41a2](https://github.com/neverinfamous/memory-journal-mcp/commit/00d41a2a2bdbaa48a8b3e70b34778a675c437d07))
- avoid freezing host Intl and Temporal intrinsics in inner VM tests by **Chris LeRoux** ([4a6316c](https://github.com/neverinfamous/memory-journal-mcp/commit/4a6316c9d5624dd84b22dd54e652f8d0ea5d4c56))
- tighten CMS-02 staleness chunks, harden CMS-04 restore guardrails, and sync commit vendor by **Chris LeRoux** ([43eea6c](https://github.com/neverinfamous/memory-journal-mcp/commit/43eea6c74544ecc924c3314a227cbfe801d81ee9))
- strip HTML comments from Markdown titles without regex reassembly by **Chris LeRoux** ([7390520](https://github.com/neverinfamous/memory-journal-mcp/commit/73905200fb7c1d439326babd50085dc7ab2dfca4))
- harden team I/O schemas, error parity, and Suite 12 prompt SSoT by **Chris LeRoux** ([d9b31d4](https://github.com/neverinfamous/memory-journal-mcp/commit/d9b31d4db01a9f6c2a5704952dcbb26fbb1f96a4))
- return CONFIGURATION_ERROR on unavailable team_get_vector_index_stats and align SSoT by **Chris LeRoux** ([4788771](https://github.com/neverinfamous/memory-journal-mcp/commit/47887711874875d47cfb7485c7ca8cf4e06d5c50))
- harden Suite 10 schemas, member validation, and part2 prompt by **Chris LeRoux** ([5d629ff](https://github.com/neverinfamous/memory-journal-mcp/commit/5d629fff87edaddf9a8093ef4d4aa4a41775c7ca))
- harden team part1 validation and standardize test prompts by **Chris LeRoux** ([1f44b60](https://github.com/neverinfamous/memory-journal-mcp/commit/1f44b60be0aa076a9ed88d195a8a7062e77095ac))
- harden team vector schemas and sync test-team-vector SSoT by **Chris LeRoux** ([dc0ee30](https://github.com/neverinfamous/memory-journal-mcp/commit/dc0ee30b32b94bb63caf34ea76f8e38652aa9fdc))
- harden team relationship schemas for blank tag, blank workspace, and ID coercion by **Chris LeRoux** ([a2851aa](https://github.com/neverinfamous/memory-journal-mcp/commit/a2851aa236841322f70f492fb89252c4b3769009))
- reject wildcard workspace_id in team_list_deleted_entries by **Chris LeRoux** ([a2db424](https://github.com/neverinfamous/memory-journal-mcp/commit/a2db4243b11306e33356c6de0f284f19fd0c6a6f))
- harden team mutation schemas and align test-team-mutations SSoT by **Chris LeRoux** ([8464111](https://github.com/neverinfamous/memory-journal-mcp/commit/846411101530862d2d77bd0bcf356b23367afc8b))
- harden team IO schemas and align test-team-io SSoT by **Chris LeRoux** ([0745fc5](https://github.com/neverinfamous/memory-journal-mcp/commit/0745fc500bc801179dd3819101979bf20a1d6055))
- harden team backup schemas, errors, and test-team-backup prompt by **Chris LeRoux** ([37969d3](https://github.com/neverinfamous/memory-journal-mcp/commit/37969d351859457ab4307d203ccfd0e489627d0b))
- harden team analytics schemas and reconcile test-team-analytics prompt by **Chris LeRoux** ([215f179](https://github.com/neverinfamous/memory-journal-mcp/commit/215f179c5a836665d2400c0b34163c60381d1e83))
- add AP1 subagent lifecycle safety check and fix semantic-analytics-validation Vitest by **Chris LeRoux** ([c0d2e69](https://github.com/neverinfamous/memory-journal-mcp/commit/c0d2e69c1b2c5b615be4398768b072d039230bf1))
- reject opaque cursor paired with positive offset by **Chris LeRoux** ([915ec84](https://github.com/neverinfamous/memory-journal-mcp/commit/915ec846a849d5dedc4c065b36dc95f500b82e59))
- enforce kanban alias conflict and strict mode validation by **Chris LeRoux** ([78a8dbd](https://github.com/neverinfamous/memory-journal-mcp/commit/78a8dbde6d794cf539a5997cac98f4f64ef00e45))
- harden cursor routing, strip nextCursor, and align payload checklist by **Chris LeRoux** ([3d4f016](https://github.com/neverinfamous/memory-journal-mcp/commit/3d4f016b9a3073e459dd90033a1d3dbf47dd96a4))
- deduplicate commit templates, align help topic mimeType, and standardize template checklist by **Chris LeRoux** ([638c2ea](https://github.com/neverinfamous/memory-journal-mcp/commit/638c2ead9390408587b8cb37beaa47ef92d71723))
- record unmatched resource read errors and align static resource checklist by **Chris LeRoux** ([3c8ce93](https://github.com/neverinfamous/memory-journal-mcp/commit/3c8ce93045caaaac8f885237ebb2f943573a4197))
- support REDACTED project items and standardize part2 checklist by **Chris LeRoux** ([85972ee](https://github.com/neverinfamous/memory-journal-mcp/commit/85972eeeec68018920d08046c5b8ffb5ece4a8dc))
- match Copilot REST comment author, relax insights MCP schema, and intercept issue/pr aliases by **Chris LeRoux** ([6f7cb3e](https://github.com/neverinfamous/memory-journal-mcp/commit/6f7cb3e0c3dd7639d540dfd79592d9d8143bd4ec))
- harden milestone schema, 404 handling, alias parity, and Phase 10 prompt by **Chris LeRoux** ([b6f01ce](https://github.com/neverinfamous/memory-journal-mcp/commit/b6f01ce06570edf41d4a78e4fe44424e61868bc1))
- harden kanban wildcard write guards, failure errors, and SSoT prompt by **Chris LeRoux** ([17fe215](https://github.com/neverinfamous/memory-journal-mcp/commit/17fe2157b8d295b16620f24a1f5c8ac6f23fc61a))
- invalidate milestone cache on issue lifecycle and harden schemas by **Chris LeRoux** ([682c836](https://github.com/neverinfamous/memory-journal-mcp/commit/682c836456b8bf552d5e83b67d29d2a182fee37e))
- harden git-part2 alias/blank validation and align test-tool-group-git-part2 SSoT by **Chris LeRoux** ([06a791e](https://github.com/neverinfamous/memory-journal-mcp/commit/06a791e7866d6823f4e62008f80c9d3db9d6a3f2))
- preserve conflicting git camel/snake aliases in MCP call normalization by **Chris LeRoux** ([19dcad6](https://github.com/neverinfamous/memory-journal-mcp/commit/19dcad6aa2143cce0eb48ff57f1709f22259ede2))
- harden git-part1 blank/traversal validation and align test-tool-group-git-part1 SSoT by **Chris LeRoux** ([26a6489](https://github.com/neverinfamous/memory-journal-mcp/commit/26a6489abd0bc6fb78483f97dc8b9878976758f7))
- type context union schema and heal null-dropped client payloads by **Chris LeRoux** ([4517209](https://github.com/neverinfamous/memory-journal-mcp/commit/4517209d2a1eb750d2b3554d3c4c9958846615f4))
- harden strict workspace/tag validation and align test-core-relationships SSoT by **Chris LeRoux** ([6a88cda](https://github.com/neverinfamous/memory-journal-mcp/commit/6a88cda20c49f03a1e6eb7e297d607e5ef7bcede))
- enforce restore filename safety before confirm, preserve conflicting aliases, and align SSoT by **Chris LeRoux** ([3fa4b14](https://github.com/neverinfamous/memory-journal-mcp/commit/3fa4b14eeaef8d55d624f1d7e312ae5223df3ac2))
- heal restored invalidated anchors and align optimize-journal scans by **Chris LeRoux** ([4604ff6](https://github.com/neverinfamous/memory-journal-mcp/commit/4604ff6397fa869f46a99e6f721513110fde5850))
- reject control characters in backup filenames and normalize undefined params by **Chris LeRoux** ([111939d](https://github.com/neverinfamous/memory-journal-mcp/commit/111939de7837e45d02fb959171f6db2fc4e1bc52))
- harden IO schemas, conflicting alias guards, and test-core-io SSoT by **Chris LeRoux** ([1fcc4d2](https://github.com/neverinfamous/memory-journal-mcp/commit/1fcc4d238d313d97a56271ab16eaa372666c3e09))
- harden get_statistics hint normalization and align SSoT by **Chris LeRoux** ([805d5cd](https://github.com/neverinfamous/memory-journal-mcp/commit/805d5cd9a175c5e4a0c309a07c5ab4b5f20ff3c9))
- preserve conflicting scope aliases in MCP ingress deepCamelToSnake by **Chris LeRoux** ([6f4c0e0](https://github.com/neverinfamous/memory-journal-mcp/commit/6f4c0e0cbefb7cb68ecae3ff11d3777a636d4d80))
- harden cross_team_search and list_deleted_entries schemas and align SSoT by **Chris LeRoux** ([15230d9](https://github.com/neverinfamous/memory-journal-mcp/commit/15230d92fac549e5fc232e953484042fcadeb21f))
- harden semantic, vector admin, and analytics schemas and align SSoT by **Chris LeRoux** ([afea112](https://github.com/neverinfamous/memory-journal-mcp/commit/afea112459aa4eafb320d570c5b4847d2a32dac0))
- enforce StrictWorkspaceIdSchema on search schemas and align search-fts SSoT by **Chris LeRoux** ([6ea4ad0](https://github.com/neverinfamous/memory-journal-mcp/commit/6ea4ad00bf14eaff465caa4d4be10079771c5ac1))
- harden mark_anchors_stale workspace and nested item validation and align core-part2 SSoT by **Chris LeRoux** ([4621d28](https://github.com/neverinfamous/memory-journal-mcp/commit/4621d2811b397674702ceb2ef11bafa444454516))
- enforce StrictWorkspaceIdSchema on core read tools and align core-part1 SSoT by **Chris LeRoux** ([25b4286](https://github.com/neverinfamous/memory-journal-mcp/commit/25b42865197238a0e27e5768be8b62206b7764bf))
- harden diagnostic tool schemas and align test-core-infra SSoT by **Chris LeRoux** ([2cc832f](https://github.com/neverinfamous/memory-journal-mcp/commit/2cc832f1ada79e311bccf7625b409fb42bd83241))
- harden create_entry tag/workspace validation and align test-core-crud-create SSoT by **Chris LeRoux** ([31272e1](https://github.com/neverinfamous/memory-journal-mcp/commit/31272e1505b9b821f54faceab473f7197b3f078c))
- enforce StrictWorkspaceIdSchema on search_audit_log, harden admin-part4 tests, and align SSoT by **Chris LeRoux** ([c187fce](https://github.com/neverinfamous/memory-journal-mcp/commit/c187fcefbef17c2066054db599be9cfdaaabb391))
- enforce StrictWorkspaceIdSchema on rebuild_vector_index and restore_entry, harden admin-part3 tests, and align SSoT by **Chris LeRoux** ([8d32db6](https://github.com/neverinfamous/memory-journal-mcp/commit/8d32db60ce349b38dd25f9c8d0d596b9ca151d33))
- enforce StrictWorkspaceIdSchema on add_to_vector_index, harden admin-part2 boundary tests, and align SSoT by **Chris LeRoux** ([ce6ff78](https://github.com/neverinfamous/memory-journal-mcp/commit/ce6ff78759e28d3b26490a12206e4fda4d1f2ff7))
- harden project-admin validation and align test-core-project-admin SSoT by **Chris LeRoux** ([b587f43](https://github.com/neverinfamous/memory-journal-mcp/commit/b587f43cd30b957ba905374859ad2e8daaed3850))
- harden merge_tags validation and align test-core-admin-system SSoT by **Chris LeRoux** ([225ff7a](https://github.com/neverinfamous/memory-journal-mcp/commit/225ff7af50688bc4d29b12a42bf36935588635c4))
- preserve blank batch workspace_id, enforce StrictWorkspaceIdSchema, and align test-core-admin-batch SSoT by **Chris LeRoux** ([c4c9828](https://github.com/neverinfamous/memory-journal-mcp/commit/c4c9828bb22ba6c584855260ac7acb248d565bbb))
- pre-validate restore targets before pre_restore snapshot, clean temp WAL/SHM sidecars, and align test-core-admin-backup by **Chris LeRoux** ([6796d6a](https://github.com/neverinfamous/memory-journal-mcp/commit/6796d6afdd08d0b05cc6d22c0013e130de43b27d))
- harden non-async param await lexer and RBAC fallback (pass 121) by **Chris LeRoux** ([cb68a35](https://github.com/neverinfamous/memory-journal-mcp/commit/cb68a35abce8a297ee155badb131b9be0e9ee76d))
- clarify project_number requirement and align workspace isolation tests by **Chris LeRoux** ([5deaf3d](https://github.com/neverinfamous/memory-journal-mcp/commit/5deaf3d8f87e0f0257b1551a3f4177782f96788a))
- align author alias bounds and schema validation with sanitizeAuthor by **Chris LeRoux** ([71fec33](https://github.com/neverinfamous/memory-journal-mcp/commit/71fec331521fe5db372f67105bf3beceb3c7ef60))
- heal relationship type synonyms in entry-constants by **Chris LeRoux** ([3597614](https://github.com/neverinfamous/memory-journal-mcp/commit/3597614ed45f49c2d982a238d8c65b06d5040c87))
- deduplicate self-writes by content and align test-config-reload SSoT by **Chris LeRoux** ([0c9dada](https://github.com/neverinfamous/memory-journal-mcp/commit/0c9dadad605206d07e2db0ee8290217fbb44eda7))
- catch pre-handler create scope ValidationError and align test-seed.md SSoT by **Chris LeRoux** ([cd5f195](https://github.com/neverinfamous/memory-journal-mcp/commit/cd5f195ed228723d8eeace2b52d1aea40f103d7a))
- block non-path workspace cwd matching, align staleness schema, and update test-git.md by **Chris LeRoux** ([c65301a](https://github.com/neverinfamous/memory-journal-mcp/commit/c65301a5712181e39133f66b0ff9df92eab60569))
- support entryIds delete alias and fix admin-batch prompt by **Chris LeRoux** ([94ea88f](https://github.com/neverinfamous/memory-journal-mcp/commit/94ea88fb573ccf9edfd3b1e2baf13a42f64a55aa))
- attach importanceScore and stabilize importance pagination across hybrid and semantic modes by **Chris LeRoux** ([d3454ed](https://github.com/neverinfamous/memory-journal-mcp/commit/d3454ed73106de7623bb6c42dca5786392b13a86))
- return validation error for unregistered workspace names in git-workdir by **Chris LeRoux** ([32ab64e](https://github.com/neverinfamous/memory-journal-mcp/commit/32ab64e9decc56a6845506cf18cf361eb1bcff00))
- heal stored session-summary updates without re-passed tags and fail closed on empty content by **Chris LeRoux** ([6dc500e](https://github.com/neverinfamous/memory-journal-mcp/commit/6dc500e397a06a53fa77aa75f75d786f21b080c0))
- unwrap result proxies in indexOf/includes and align checklist #49 by **Chris LeRoux** ([c5a475e](https://github.com/neverinfamous/memory-journal-mcp/commit/c5a475e504786bad7890d741ce2732410567f6dc))
- delete promoted search query aliases in normalizeSearchGrepAliases by **Chris LeRoux** ([d49a5ff](https://github.com/neverinfamous/memory-journal-mcp/commit/d49a5ff9efe23a1587837451395a43d3410bcd2d))
- preserve structured error fields in createGroupApi catch by **Chris LeRoux** ([1e3a922](https://github.com/neverinfamous/memory-journal-mcp/commit/1e3a922297304b655394abf143be0c797b13e2b5))
- isolate cleanup from team hits and scope github errors in part-2 by **Chris LeRoux** ([5af6f23](https://github.com/neverinfamous/memory-journal-mcp/commit/5af6f234457ee09221a0b0ece58654b6590a6341))
- assert structured failure responses in test-cm-team-aliases by **Chris LeRoux** ([08864c6](https://github.com/neverinfamous/memory-journal-mcp/commit/08864c6d6af3f78578dde63e04c8dccf7bbd6222))
- return structured errors on team_restore_entry and align team admin core checklist by **Chris LeRoux** ([0adb4f4](https://github.com/neverinfamous/memory-journal-mcp/commit/0adb4f477b3515b3b17f794534598a4a00cd3df4))
- replace blocked .shift() in codemode help and scrub prompts-reference by **Chris LeRoux** ([c1942e6](https://github.com/neverinfamous/memory-journal-mcp/commit/c1942e67e34cfcee9f86090baf00b420eb6ad9a9))
- attribute batch and Code Mode audit entries to effective scope by **Chris LeRoux** ([9f7434a](https://github.com/neverinfamous/memory-journal-mcp/commit/9f7434af898435f64d125f152fb144fee01b7e49))
- return structured error payloads on project tools and align test-cm-admin-projects by **Chris LeRoux** ([4214a11](https://github.com/neverinfamous/memory-journal-mcp/commit/4214a111a5ab077c0d9bb9dacd89d5a9b185d8b4))
- preserve comment parameter on GitHub tools in key normalizer by **Chris LeRoux** ([53897f0](https://github.com/neverinfamous/memory-journal-mcp/commit/53897f045a3cb26d4986f9e6ac6aa35d9eb3c572))
- heal mark_anchors_stale updates scope, URI path sanitizer, and companion wiki staleness by **Chris LeRoux** ([30ef121](https://github.com/neverinfamous/memory-journal-mcp/commit/30ef1219f8834e5ffc5ada84a97c5d73d092919d))
- align test-cm-relationships with compact visualize_relationships and cleanup FTS query by **Chris LeRoux** ([817cb0d](https://github.com/neverinfamous/memory-journal-mcp/commit/817cb0d75d8391f0c34866722be936ac313dfe2c))
- allow non-mutating sort and reverse on API result proxies by **Chris LeRoux** ([a347454](https://github.com/neverinfamous/memory-journal-mcp/commit/a34745474d28fb39e2ef47c0cce2c3ad02eafa58))
- align merged FTS highlights with deduplicated limit-capped entries by **Chris LeRoux** ([c46c747](https://github.com/neverinfamous/memory-journal-mcp/commit/c46c747e7e077e83cd2cd39292e27ca97d49ba19))
- preserve FTS5 rank order across merged pagination and align test-cm-search-advanced-part-2a by **Chris LeRoux** ([94e68fd](https://github.com/neverinfamous/memory-journal-mcp/commit/94e68fde448f67d187d6bec8962d7b20b0c95127))
- align test-cm-search-part-2 cross-DB search with mirror collapse and project scope by **Chris LeRoux** ([7861c1f](https://github.com/neverinfamous/memory-journal-mcp/commit/7861c1fea03a4f1858d5dc1d9d77e02c9f648153))
- standardize test-cm-crud-advanced-part-2 project scope and cleanup by **Chris LeRoux** ([24f6937](https://github.com/neverinfamous/memory-journal-mcp/commit/24f69370b1f043dfd1d1476c6af8011ba43c0785))
- align test-cm-crud-advanced-part-1a 20.12 with registered repo scope by **Chris LeRoux** ([db69969](https://github.com/neverinfamous/memory-journal-mcp/commit/db69969c10b706d3a5aac73abb8fc5ac60dd48e5))
- align test-cm-crud-part-2a invalid entry_type with agent healing by **Chris LeRoux** ([8153f59](https://github.com/neverinfamous/memory-journal-mcp/commit/8153f59b1840ec6caece38efadf75b648d8b75ef))
- align test-cm-crud-part-1a with project_number 999 and agent healing by **Chris LeRoux** ([aa288ed](https://github.com/neverinfamous/memory-journal-mcp/commit/aa288ed2e6bd8422e7505ebc59ece26dea95c4ed))
- block bare fs require/import bypass and align security checklist by **Chris LeRoux** ([fecad34](https://github.com/neverinfamous/memory-journal-mcp/commit/fecad34cae3fe869b68739a526b8bd29a2fbc11d))
- align optimize-journal auto_index and compaction scope by **Chris LeRoux** ([0360004](https://github.com/neverinfamous/memory-journal-mcp/commit/03600047a801ef78cf5729123da6839b32f8a685))
- filter non-canonical alias groups from mj.help() by **Chris LeRoux** ([891cef5](https://github.com/neverinfamous/memory-journal-mcp/commit/891cef52c34bbdaf997faab80e2950a11e4fe2a9))
- align sandbox-basics part-2 latency keys and remove stale raw-query check by **Chris LeRoux** ([5b2a287](https://github.com/neverinfamous/memory-journal-mcp/commit/5b2a287d6c59679340cca7af769cebfe63d0007e))
- align sandbox-basics fetch expectation with 403 healing shim by **Chris LeRoux** ([a080fc7](https://github.com/neverinfamous/memory-journal-mcp/commit/a080fc7e058f92b8a848a958b6db3e05d97452d2))
- auto-clean stale metrics snapshot temp files and retry Windows rename by **Chris LeRoux** ([665a568](https://github.com/neverinfamous/memory-journal-mcp/commit/665a568721019bd789e27998ef46ea71687fd6bb))
- harden Prometheus escaping, metrics-server 405/unref, YAML fencing, and Compose parity by **Chris LeRoux** ([d63ec1e](https://github.com/neverinfamous/memory-journal-mcp/commit/d63ec1e7e547c979b3c47db918e1115fe5f325e1))
- disable distroless Loki healthcheck in example compose and update metrics JSDoc by **Chris LeRoux** ([c8f5934](https://github.com/neverinfamous/memory-journal-mcp/commit/c8f59340a9f439bb6827b645ef9c04271ad5cf7b))
- update ProtocolError assertions and optimize Vitest worker/isolation config by **Chris LeRoux** ([32f3c2b](https://github.com/neverinfamous/memory-journal-mcp/commit/32f3c2bcf419f3be9963b17dcaeafc35dfa9fc7e))
- add search group for test-team-crud and neutralize private repo alias in unit test by **Chris LeRoux** ([368ffaf](https://github.com/neverinfamous/memory-journal-mcp/commit/368ffaf2a39b513930fc8d63080395625f6b6bda))
- fix GitHub/Kanban prompt params, enforce OAuth read scope on list/unsubscribe, and align resource ProtocolError parity by **Chris LeRoux** ([e6c1fc9](https://github.com/neverinfamous/memory-journal-mcp/commit/e6c1fc9f671dc866bd0882132e2fbbee2837c945))
- fix standardize-prompts env corruption, harden SSoT validators, and align resource ProtocolError parity by **Chris LeRoux** ([1e3e59b](https://github.com/neverinfamous/memory-journal-mcp/commit/1e3e59b5700ec66be0c7f5b4c3611ebb9a00d298))
- translate Zod/Validation errors on prompts & resources and harden SSoT validators by **Chris LeRoux** ([a8dfbee](https://github.com/neverinfamous/memory-journal-mcp/commit/a8dfbeef00423799d49e223cdac1060a66c520c5))
- map prompt/subscribe protocol errors, normalize canonical test params, and harden SSoT validators by **Chris LeRoux** ([7f843f6](https://github.com/neverinfamous/memory-journal-mcp/commit/7f843f6072129c4067047579154d65776dd65498))
- harden Zod 4 schema relaxation, fix help error code, and sync 109-tool SSoT suites by **Chris LeRoux** ([3c0a743](https://github.com/neverinfamous/memory-journal-mcp/commit/3c0a743a24420014ab9380b68346ea222aaddf33))
- block intermediate symlink bypass, harden default workspace/anchor limits, and sync code-map by **Chris LeRoux** ([ea1f5cd](https://github.com/neverinfamous/memory-journal-mcp/commit/ea1f5cdd17a77cba5c816f47c8a27f5383411250))
- block ignored/restricted subpath targeting, fail-closed remote default CLI, and expand tests by **Chris LeRoux** ([760644d](https://github.com/neverinfamous/memory-journal-mcp/commit/760644d5724f082e3b2bba516d1eb9a6abff9a7f))
- fence code-map metadata, align label extraction, and sync docs by **Chris LeRoux** ([e0b78b1](https://github.com/neverinfamous/memory-journal-mcp/commit/e0b78b1140f1b07a21a2047e5dfc76d123b094cc))
- gate briefing cwd probes on HTTP, re-verify repo-map scan target, test real stale-anchor query plan, env dashboard IDs, bundled-skill docs by **Chris LeRoux** ([837c68b](https://github.com/neverinfamous/memory-journal-mcp/commit/837c68b7b85bb9d2d5f2b98825426670a19de365))
- never scan server cwd over HTTP transports; split shared.ts and server-options-groups.ts by **Chris LeRoux** ([cdac446](https://github.com/neverinfamous/memory-journal-mcp/commit/cdac4461c2525ecd2c8a596733a252bd85661888))
- count only high-signal stale anchors, share code-map candidates, harden repo-map ignores by **Chris LeRoux** ([18b572d](https://github.com/neverinfamous/memory-journal-mcp/commit/18b572dc991d8a53683a7aa316d000dd847e1338))
- prefer primary source directories for drill-down hint by **Chris LeRoux** ([0e8fe4d](https://github.com/neverinfamous/memory-journal-mcp/commit/0e8fe4d2468c38a98843bf9b0875716ca17e2eac))
- heal get_statistics group_by synonyms and check_entry_staleness repo/limit by **Chris LeRoux** ([7983c07](https://github.com/neverinfamous/memory-journal-mcp/commit/7983c07ce520d5f7d3ec4f5e319deca4f16bfc66))
- harden Playwright server teardown and orphan process cleanup by **Chris LeRoux** ([2b8e489](https://github.com/neverinfamous/memory-journal-mcp/commit/2b8e4893d2e0ca2638953691bb3a225bf38e75e0))
- guard briefing cache undefined roots, keep entry bundle pure, and restore dry_run default by **Chris LeRoux** ([70b947f](https://github.com/neverinfamous/memory-journal-mcp/commit/70b947f1fde94f0a2361ef9d3dc2d0fc14460794))
- clarify Section 5 automatic execution in optimize-journal full/autoRun mode by **Chris LeRoux** ([2a0eacc](https://github.com/neverinfamous/memory-journal-mcp/commit/2a0eacc779639997c0bfcbdfc300901db525d3b7))
- block post-teardown executeCode fast-path and align agentHealing:false virtual namespaces by **Chris LeRoux** ([600a53b](https://github.com/neverinfamous/memory-journal-mcp/commit/600a53bdce2a80a8286e85b93805b03833aabc83))
- use intrinsic slot unboxing for boxed primitives in nested snapshotter and result compactor by **Chris LeRoux** ([e756632](https://github.com/neverinfamous/memory-journal-mcp/commit/e756632544891a91fa590d7b8e30049586f250f8))
- reject functions in nested context snapshots and enforce agentHealing:false in worker sandbox by **Chris LeRoux** ([85b5484](https://github.com/neverinfamous/memory-journal-mcp/commit/85b548433f2e10a6d88b56e2e4348134b8d7223f))
- close primitive-arg, uppercase memory URI, and alias pre-heal filter bypasses by **Chris LeRoux** ([7384f17](https://github.com/neverinfamous/memory-journal-mcp/commit/7384f1734a3d9621937894290b99cfaa5590d8cf))
- enforce filter and authz denials before SDK input validation on blocked tools by **Chris LeRoux** ([7dd6cf9](https://github.com/neverinfamous/memory-journal-mcp/commit/7dd6cf99eebf2eaff51a7e738d60cb88bd18d463))
- gate fuzzy recovery control-flag scans to broken entry calls and strip string values (Pass 32) by **Chris LeRoux** ([304e104](https://github.com/neverinfamous/memory-journal-mcp/commit/304e104af5abf13d14d03de988620b400ef8e93e))
- fall through brace-wrapped broken JS to fuzzy control flags and align inherited-scope rules (Pass 31) by **Chris LeRoux** ([d413769](https://github.com/neverinfamous/memory-journal-mcp/commit/d4137690124758c43e38e1b2942af36056504839))
- enforce host/worker RPC mode flags, query read-only invariant, and complete mutating alias detection (Pass 30) by **Chris LeRoux** ([ec15d86](https://github.com/neverinfamous/memory-journal-mcp/commit/ec15d862a9ce3037060705b07d28d941c4863f7e))
- exclude context when stringifying structured execute-code aliases into code (Pass 29) by **Chris LeRoux** ([a39e269](https://github.com/neverinfamous/memory-journal-mcp/commit/a39e2693f29d0f635bd78df181736a2b55fdb096))
- block readonly SQL, prepared-statement, and nested-executeCode NL mutations pre-sandbox (Pass 28) by **Chris LeRoux** ([78d0e0c](https://github.com/neverinfamous/memory-journal-mcp/commit/78d0e0c718fbe15f50c72c8b611ff9be3d947970))
- reject unregistered and shared-board numeric workspace_id when project_number is omitted (Pass 27) by **Chris LeRoux** ([9ab9b78](https://github.com/neverinfamous/memory-journal-mcp/commit/9ab9b78ad97b4b0c5701dc5278a17dbf4d30c1fb))
- close Pass 26 prompt/normalizer scope, team auto-route test-DB isolation, and doc parity gaps by **Chris LeRoux** ([077c9a3](https://github.com/neverinfamous/memory-journal-mcp/commit/077c9a3d5f6a91897fb5bfabe45d67dfc8fd45ed))
- close Pass 25 prompt numeric scope, optimizer precedence, and Code Mode JSON/control-flag gaps by **Chris LeRoux** ([41617c3](https://github.com/neverinfamous/memory-journal-mcp/commit/41617c31602e4448ecc03cd03c9d0ab705fd8970))
- close Pass 24 prompt scope, team mirror floor, and nested context/NL/append control-flag gaps by **Chris LeRoux** ([7afe0c4](https://github.com/neverinfamous/memory-journal-mcp/commit/7afe0c422a56c0fc9ab1c0f29e770efbc54ae867))
- close Pass 23 nested control-flag, underscore-alias, 2-arg merge, and workflow numeric scope gaps by **Chris LeRoux** ([7ba4e90](https://github.com/neverinfamous/memory-journal-mcp/commit/7ba4e90846958341799fc7cfa7d013598d0574f4))
- close Pass 22 Code Mode boolean-flag validation and prompt/resource scope parity gaps by **Chris LeRoux** ([4d603a2](https://github.com/neverinfamous/memory-journal-mcp/commit/4d603a224e0b8702804763d8e030e6b0c206456a))
- close Pass 21 session/workflow scope and use_test_db validation gaps by **Chris LeRoux** ([87868ab](https://github.com/neverinfamous/memory-journal-mcp/commit/87868abeef78ae906c0e25299b62e5b4f39126f0))
- remediate Pass 20 shared-board workflow, Default scoping, normalized dryRun/useTestDb parity, and vec0 instructions by **Chris LeRoux** ([1bfb914](https://github.com/neverinfamous/memory-journal-mcp/commit/1bfb9141ecfc47a1fd2a62ace2e9ca2717bb1cb7))
- remediate Pass 19 registered Default routing, nested depth cap, boolean alias conflict preservation, and LRU doc drift by **Chris LeRoux** ([890c1a0](https://github.com/neverinfamous/memory-journal-mcp/commit/890c1a098a0caa694b8e4ad391efaff662d8f5ae))
- remediate Pass 18 workspace-resolver, adversarial prompt, nested option conflict, and dryRun findings by **Chris LeRoux** ([91e8cf6](https://github.com/neverinfamous/memory-journal-mcp/commit/91e8cf64da60353e316da08fad5cbdc035d4bd24))
- remediate Pass 17 prompt/resource scoping, nested readonly aliases, and rate-limit cap by **Chris LeRoux** ([5b769eb](https://github.com/neverinfamous/memory-journal-mcp/commit/5b769ebba02023ef4c59389e8945f562d467786f))
- remediate Pass 16 workspace-resolver, prompt priority, negative-zero, and LRU findings by **Chris LeRoux** ([165992a](https://github.com/neverinfamous/memory-journal-mcp/commit/165992a3d6444e130b2c5fe0773673fd0e519b77))
- remediate Pass 15 scope, readonly, LRU, and doc findings by **Chris LeRoux** ([0726550](https://github.com/neverinfamous/memory-journal-mcp/commit/0726550feceb756724cb63432bc83910cc5753d1))
- prevent 4-alias readonly erasure, omitted-workspace project bleed, and partial status misreporting by **Chris LeRoux** ([63e13a6](https://github.com/neverinfamous/memory-journal-mcp/commit/63e13a6c8a8d91d6d9709427693bef23879f65aa))
- mask backtick spans by offset so bold wrapping inline code strips cleanly by **Chris LeRoux** ([d164c97](https://github.com/neverinfamous/memory-journal-mcp/commit/d164c97761057eb00b89ac534d26e32d1fb40f5e))
- harden session/scope isolation, readonly aliases, true LRU caches, and companion resource hygiene by **Chris LeRoux** ([325e0de](https://github.com/neverinfamous/memory-journal-mcp/commit/325e0de96b2ac27eb36856439aff144ea7efb1c1))
- harden reload transactions, stringified parsing, preview globs, and readonly/execution_code aliases by **Chris LeRoux** ([9c5cc73](https://github.com/neverinfamous/memory-journal-mcp/commit/9c5cc734111121197384854a47f37d12352a0c9f))
- harden scope isolation, prototype-key rejection, and 3-alias readonly conflict handling by **Chris LeRoux** ([b5ad427](https://github.com/neverinfamous/memory-journal-mcp/commit/b5ad4272394afe9eccc3782b1eba71ca9d452d41))
- preserve all readonly alias conflicts, isolate graph orphan fallback, and reject POSIX Win32 device prefixes upfront by **Chris LeRoux** ([466ece5](https://github.com/neverinfamous/memory-journal-mcp/commit/466ece575682a8f17f6fb10b35f1ff489c31aeb4))
- block UNC self-allowlist on rules/skills, fix shared-board kanban and CWD scope, and preserve ReadOnly alias conflict by **Chris LeRoux** ([9ddbc8b](https://github.com/neverinfamous/memory-journal-mcp/commit/9ddbc8beec9e87f8a54d8bb67036c7d66422ee6c))
- propagate registryKey, unify NON_CODE_METADATA_KEYS, and align CLI/docs by **Chris LeRoux** ([c056957](https://github.com/neverinfamous/memory-journal-mcp/commit/c056957d3e21a1ce56ff5ae32790d4b2896d07db))
- unify github/kanban scope ownership, fence staleness entryType, and harden alias metadata by **Chris LeRoux** ([4fa4670](https://github.com/neverinfamous/memory-journal-mcp/commit/4fa4670b4e59ab074f47c01ac61be5d65761be51))
- support @scope/pkg GitHub lookup, canonicalize slug aliases, and harden tests/docs by **Chris LeRoux** ([3376aad](https://github.com/neverinfamous/memory-journal-mcp/commit/3376aade2520d827b75d18081f314ea83d50d1ea))
- enforce defaultProjectNumber workspace ownership and align tests and docs by **Chris LeRoux** ([da103be](https://github.com/neverinfamous/memory-journal-mcp/commit/da103bef19eb733956b394147ac3e3b878586faa))
- remediate Pass 4 briefing audit findings by **Chris LeRoux** ([3aaf779](https://github.com/neverinfamous/memory-journal-mcp/commit/3aaf779321c4597fd929ef705d17da9b53fc144d))
- remediate Pass 3 briefing audit findings by **Chris LeRoux** ([a9daf81](https://github.com/neverinfamous/memory-journal-mcp/commit/a9daf811ffd7d973b4828666d418e6d4c7490e05))
- remediate Pass 2 briefing audit findings by **Chris LeRoux** ([241fc35](https://github.com/neverinfamous/memory-journal-mcp/commit/241fc351c3bcdf2922d55c7044a19911b73f5bf0))
- remediate Pass 1 briefing audit findings by **Chris LeRoux** ([277307c](https://github.com/neverinfamous/memory-journal-mcp/commit/277307c4aaa28b09cc60efd9965dc0d3436579f2))
- handle fenced conventional commit prefixes, run-length backtick balancing, anchored git date parsing, and NaN date guards by **Chris LeRoux** ([c190a98](https://github.com/neverinfamous/memory-journal-mcp/commit/c190a98bfc3f33e1731d27b0cf85a41270e5c72b))
- tighten summary fetch bound, log insights/activePr failures, harden degree lookup, and neutralize test fixtures by **Chris LeRoux** ([bae37e1](https://github.com/neverinfamous/memory-journal-mcp/commit/bae37e1d50dc077eb008fddd00e0c3c3bba89c99))
- restore git mark_anchors_stale alias, omit test-only codemode methods, and update formatSuccessPayload test by **Chris LeRoux** ([5c02ce6](https://github.com/neverinfamous/memory-journal-mcp/commit/5c02ce6dc834e89bcc0dae10534e38abc2fd7cfd))
- remediate pass 2 scope, worker healing, session cleanup, and test-server SSoT drift by **Chris LeRoux** ([079eebd](https://github.com/neverinfamous/memory-journal-mcp/commit/079eebd9732c121a608a5d13a4caab58f9093ba8))
- pass 1 dynamic audit remediation (cacheHint, agentHealing, aliases, SSoT suites) by **Chris LeRoux** ([f4d01d6](https://github.com/neverinfamous/memory-journal-mcp/commit/f4d01d65f3ea96eebd36ba47825aa6136933fc99))
- dynamic audit remediation across runtime healing, exclude_tags, SEP-2549, and SSoT tooling by **Chris LeRoux** ([24b7421](https://github.com/neverinfamous/memory-journal-mcp/commit/24b74217b0b9a3ecc69a13eac772824fb7d94a26))
- preserve pendingFnExpr/Decl for function async() and align pass 79 BOM test key with dotenv allowlist by **Chris LeRoux** ([346baac](https://github.com/neverinfamous/memory-journal-mcp/commit/346baac7ddd3ccbb3316f431a74da3c31933589b))
- remediate Pass 113 adversarial security audit findings (H1-H2, M1, L1-L9, AP1-AP3) by **Chris LeRoux** ([6145707](https://github.com/neverinfamous/memory-journal-mcp/commit/6145707f7c35c992c09e81283e5667202019d1fc))
- remediate Pass 112 adversarial security audit findings (H1-H2, M1, L1-L9, AP1-AP4) by **Chris LeRoux** ([1317824](https://github.com/neverinfamous/memory-journal-mcp/commit/131782467eec55188c8b9372457ac5efc7d032d9))
- remediate Pass 111 adversarial security audit findings (M1-M3, L1-L2, AP1-AP3) by **Chris LeRoux** ([eff662a](https://github.com/neverinfamous/memory-journal-mcp/commit/eff662af72b2a745b13457a2b907f3170fd75d73))
- remediate Pass 109 adversarial security audit findings (H1-H2, M1-M3, L1-L2, AP1-AP2) by **Chris LeRoux** ([c1aedf3](https://github.com/neverinfamous/memory-journal-mcp/commit/c1aedf3f95a49aa7ff2be31931a2aef767821ce8))
- remediate Pass 107 adversarial security audit findings (H1-H2, M1-M4, L1-L3, AP1-AP4) by **Chris LeRoux** ([ddf0f13](https://github.com/neverinfamous/memory-journal-mcp/commit/ddf0f135b70a2390d871cfabde6dff46ada58cd2))
- remediate Pass 105 adversarial security audit findings (H1-H2, M1-M3, L1-L4, AP1-AP4) by **Chris LeRoux** ([f78d4b7](https://github.com/neverinfamous/memory-journal-mcp/commit/f78d4b7795ddfafa8791eea42c39aee1609df105))
- accept relationships description and builds_on alias on entry creation by **Chris LeRoux** ([d1a20e5](https://github.com/neverinfamous/memory-journal-mcp/commit/d1a20e546612ee190a17f7f370211548f73b8007))
- make lazy topLevel fields optional on ApiRootTrapContext by **Chris LeRoux** ([18108fe](https://github.com/neverinfamous/memory-journal-mcp/commit/18108fe2769ba223cc32a72a3b948dcee3dfdd02))
- assert count instead of created in batch_create_entries pre-flight by **Chris LeRoux** ([95bd207](https://github.com/neverinfamous/memory-journal-mcp/commit/95bd2072eaa282c162dbe710db1236c110514033))
- account for Playwright project testIgnore and active filters in partial E2E detection by **Chris LeRoux** ([a0c25df](https://github.com/neverinfamous/memory-journal-mcp/commit/a0c25dfdd85e638fd580667ff80949fa427cfdd0))
- scope source_tag alias to merge_tags and short-circuit static help topics by **Chris LeRoux** ([e978e78](https://github.com/neverinfamous/memory-journal-mcp/commit/e978e784ed5cd2acbe77877d5e3fa6c067b4a853))
- harden sync-vendor safety guards and remove typescript cold-start overhead by **Chris LeRoux** ([3d7111c](https://github.com/neverinfamous/memory-journal-mcp/commit/3d7111ca93eb562b787ac9aa30f2f1fbd9949410))
- collapse prompt control-char spaces, stabilize full Vitest timeouts, and raise lint length warning to >475 by **Chris LeRoux** ([29ba9d3](https://github.com/neverinfamous/memory-journal-mcp/commit/29ba9d3dc9c4807071876202c0d2acd7ffa59381))
- disable redundant tsup Rollup treeshake pass to eliminate unused child_process warnings by **Chris LeRoux** ([1427231](https://github.com/neverinfamous/memory-journal-mcp/commit/1427231b30bd73adcb9f796cfff60169e1e95e80))
- pass 93 hardening for fail-closed team boundary, codemode alias conflicts, healers, and atomic IO by **Chris LeRoux** ([03960b6](https://github.com/neverinfamous/memory-journal-mcp/commit/03960b6eaa1cee341a1e9425165d9872520fa1a6))
- pass 92 hardening for nested project aliases, backup scope bounds, healers, and BOM parsing by **Chris LeRoux** ([c4e7b1b](https://github.com/neverinfamous/memory-journal-mcp/commit/c4e7b1b3edf5b293b9ff34ea5ea142bcf721b56e))
- pass 91 hardening for codemode scope, alias conflicts, git env, and stdio subscriptions by **Chris LeRoux** ([613ba2d](https://github.com/neverinfamous/memory-journal-mcp/commit/613ba2d843f106e4a36df2e992151bf330029597))
- pass 90 nested RPC bounds, backup quiescence, bounded vector teardown, and strict schema aliases by **Chris LeRoux** ([d027bff](https://github.com/neverinfamous/memory-journal-mcp/commit/d027bff0537bdca6765929ef036705c5ead09b1b))
- pass 89 nested RPC fast-path bounds, batch alias/wildcard guards, remote URL redaction, and vector/CLI teardown by **Chris LeRoux** ([4fb203b](https://github.com/neverinfamous/memory-journal-mcp/commit/4fb203bd7f8ce4e2757878e771da21f5c192cdbb))
- pass 88 nested RPC null guard, audit date bounds, restore/vector sync, and CLI scope/env hardening by **Chris LeRoux** ([15d15c9](https://github.com/neverinfamous/memory-journal-mcp/commit/15d15c9f830d6358de9d8efcd07b7d35511891a4))
- pass 87 linear scanners, scope isolation, vector batching, and CLI hardening by **Chris LeRoux** ([87e27a7](https://github.com/neverinfamous/memory-journal-mcp/commit/87e27a78122272e8594af859d03032415cc50ef3))
- remediate Pass 86 pretest:e2e fs import, Code Mode scope merge, GitHub truncation, CLI precedence/fail-closed guards, adapter transactions, and date validation by **Chris LeRoux** ([f255b1d](https://github.com/neverinfamous/memory-journal-mcp/commit/f255b1d769a472c2c454e7dc0a056fbf9a6c1896))
- remediate Pass 85 build clean race, strict Code Mode scope, worker isolation, CLI/vector guards, and test parity by **Chris LeRoux** ([3a3e941](https://github.com/neverinfamous/memory-journal-mcp/commit/3a3e94152a0349ccf23e2fe59d9d72d25bd15100))
- harden Pass 84 code mode, worker isolation, CLI, vector, and schemas by **Chris LeRoux** ([630b38a](https://github.com/neverinfamous/memory-journal-mcp/commit/630b38abe1863ac5943534ddeafb5696afb1453c))
- heal merged search pagination cursors, null significance, context unwrapping, ISO date normalization, and scope hints by **Chris LeRoux** ([610352f](https://github.com/neverinfamous/memory-journal-mcp/commit/610352fda390cb167b4ced03e367e150dee7a5cc))
- remediate pass 82 code-quality audit findings by **Chris LeRoux** ([90f55fd](https://github.com/neverinfamous/memory-journal-mcp/commit/90f55fd4c766be66baaeba5b197a31d2e12c4dfc))
- remediate pass 81 code-quality audit findings by **Chris LeRoux** ([e8f1650](https://github.com/neverinfamous/memory-journal-mcp/commit/e8f16506b8ee84d9f828d30af5bc094fe4578fd5))
- strip padded empty auto_context and hint caused_by errors by **Chris LeRoux** ([03507ac](https://github.com/neverinfamous/memory-journal-mcp/commit/03507ac03a8e2ffddc4cabf1f0aaf79501e47a16))
- remediate pass 80 code-quality audit findings by **Chris LeRoux** ([4291e2a](https://github.com/neverinfamous/memory-journal-mcp/commit/4291e2abe8d4828b0de6af69d81c61d8bfd0d3a9))
- pass 79 codemode, scope, converter, regex, and cli remediations by **Chris LeRoux** ([851ba1b](https://github.com/neverinfamous/memory-journal-mcp/commit/851ba1bc372a2c370d1caa8a2e7631c305c26cec))
- export mcp_resource_reads_total, isolate mj-* DD logs, and fix dashboards by **Chris LeRoux** ([4446fd1](https://github.com/neverinfamous/memory-journal-mcp/commit/4446fd1bcf945ffa79520f62dc7663b6396ee2e0))
- stop mj-loki OOM loop, fix mj-alloy WSL2 9p tail loop, bump Datadog 7.86.0 by **Chris LeRoux** ([436f249](https://github.com/neverinfamous/memory-journal-mcp/commit/436f249630915c00412c3b1fb0e05f4f3823a874))
- harden briefing E2E startup, alias hygiene, instruction preview ellipsis, and docs parity by **Chris LeRoux** ([53b3550](https://github.com/neverinfamous/memory-journal-mcp/commit/53b3550493ab5ff2e79b673a2f305c9bcf755496))
- harden CLI summary alias, root json flag, content bounds, badge symlink checks, and batch delete vectors by **Chris LeRoux** ([cb401b9](https://github.com/neverinfamous/memory-journal-mcp/commit/cb401b9eef07980f0741fafd0af2aef2e6e38c3a))
- harden CLI input reading, badge updates, and team batch-delete ownership by **Chris LeRoux** ([0e5a87a](https://github.com/neverinfamous/memory-journal-mcp/commit/0e5a87a0aaccd03328d17d2ba151ff78af1d3698))
- populate commit files in check_entry_staleness prefetch and sync vendor by **Chris LeRoux** ([11cba34](https://github.com/neverinfamous/memory-journal-mcp/commit/11cba342ff0b7f21b4d5a0a70ebb899e9fd135b3))
- align agent-context default resolution, config reload provenance, and shared preview extraction by **Chris LeRoux** ([f61f0d9](https://github.com/neverinfamous/memory-journal-mcp/commit/f61f0d9f021e192edaa3bbec7ad98237aa3ee6de))
- preserve in-memory overrides, harden fencing/YAML quoting, and overlap sync queries by **Chris LeRoux** ([3c227d1](https://github.com/neverinfamous/memory-journal-mcp/commit/3c227d107b21c6f9a7dd4a79f4c28ebe2a49691f))
- harden provenance rollback, URI fragment parsing, YAML quoting, and terse previews by **Chris LeRoux** ([91a257b](https://github.com/neverinfamous/memory-journal-mcp/commit/91a257b9549243015cd40f972f7f3cd3ec4cbbea))
- pass 78 critical/high/moderate/low code-quality remediations by **Chris LeRoux** ([25659a2](https://github.com/neverinfamous/memory-journal-mcp/commit/25659a295ed4949d82c6e226beb8901f754c1185))
- pass 77 high/moderate/low quality remediations and watch trims by **Chris LeRoux** ([aa5e1f6](https://github.com/neverinfamous/memory-journal-mcp/commit/aa5e1f67635b077823b55381dfce2daf00cb5ae0))
- speed up git setup and raise timeout in sync-vendor-guards.test.ts by **Chris LeRoux** ([03a09b3](https://github.com/neverinfamous/memory-journal-mcp/commit/03a09b327646888185e92d41dbc099c5d4ce32f3))
- update prompt count to 32 and test global/unregistered team search isolation by **Chris LeRoux** ([b0da401](https://github.com/neverinfamous/memory-journal-mcp/commit/b0da401577030b0a6cd33b90f941820db78d94ae))
- guard optional dir.close/status arrays, allow return prefix in prepared SQL recovery, and expect ProtocolError on oversized subscribe URI by **Chris LeRoux** ([852f69e](https://github.com/neverinfamous/memory-journal-mcp/commit/852f69e874fc0b46bd283478d2e87a5cf1ba29c5))
- pass 76 code-quality, scope, proxy and complexity remediations by **Chris LeRoux** ([420b361](https://github.com/neverinfamous/memory-journal-mcp/commit/420b36149d07c4bb15fdf25d060957b6f7107d4d))
- enforce persisted project_number during entry update relationship linking by **Chris LeRoux** ([50c73a5](https://github.com/neverinfamous/memory-journal-mcp/commit/50c73a5cd0994e08d6b15fb59b7946fd40c31f4c))
- remediate pass 75 codemode RBAC, move scope, SQL/healer, storage and CLI defects by **Chris LeRoux** ([2a791b7](https://github.com/neverinfamous/memory-journal-mcp/commit/2a791b76b5b8e93d96fa58a239e9f0738ab468c1))
- resolve registered project_number on --team reads and fix empty frontmatter lazy quantifier by **Chris LeRoux** ([87b19a9](https://github.com/neverinfamous/memory-journal-mcp/commit/87b19a92fc5f2e8a398af739b045a0376f0102bb))
- cache negative anchor prefetch, fix default-command argv normalization, and sync vendor by **Chris LeRoux** ([dab4d92](https://github.com/neverinfamous/memory-journal-mcp/commit/dab4d923e19a54de5c71a815801235c3c6147e41))
- harden commit argv normalization, frontmatter/scope parsing, anchor fallback, and sync vendor by **Chris LeRoux** ([21a6975](https://github.com/neverinfamous/memory-journal-mcp/commit/21a69756dcd1036443589fcb3e84cc834ffcfe68))
- remediate pass 72 move scope, metadata alias precedence, codemode, storage and CLI defects by **Chris LeRoux** ([8433ad4](https://github.com/neverinfamous/memory-journal-mcp/commit/8433ad4c17de6b7d99d552783f527b391e541a18))
- remediate Pass 4 (pass71) code-quality audit findings by **Chris LeRoux** ([155798f](https://github.com/neverinfamous/memory-journal-mcp/commit/155798fdecf7de00af48602d137ef6be90258a9a))
- remediate Track B Pass 3 code-quality findings (pass 70) by **Chris LeRoux** ([2cc2c20](https://github.com/neverinfamous/memory-journal-mcp/commit/2cc2c20624fd1f0e2a81e6f928c7e01df69505c9))
- remediate Pass 69 code-quality findings by **Chris LeRoux** ([eaa748a](https://github.com/neverinfamous/memory-journal-mcp/commit/eaa748a5c95d58c294c827977f7923e0e12cdaaf))
- remediate Pass 68 code-quality findings and prompt updates by **Chris LeRoux** ([50b6c37](https://github.com/neverinfamous/memory-journal-mcp/commit/50b6c371ccd0802139334c5452b8e7bfeca0558a))
- remediate Pass 67 code-quality findings and AP1-AP4 prompt updates by **Chris LeRoux** ([f789d4f](https://github.com/neverinfamous/memory-journal-mcp/commit/f789d4f197e1d21d434c4979a77ee76a6ccc693e))
- remediate Pass 66 code-quality audit findings (H1-H3, M1-M12, L1-L8, O1-O14, AP1-AP5) by **Chris LeRoux** ([f7b4686](https://github.com/neverinfamous/memory-journal-mcp/commit/f7b4686c386012ea4af28057eda9180c3b78eb4d))
- sync Pass 64 commit pipeline fixes, boolean global commit slicing, hoisted anchor schema, and AP1-AP2 by **Chris LeRoux** ([b412114](https://github.com/neverinfamous/memory-journal-mcp/commit/b412114da4915cff6def156242b989536762a62a))
- sync Pass 63 commit pipeline, narrow badge freshness check, harden commit argv slice, and bump prompts (AP1-AP2) by **Chris LeRoux** ([b3fd365](https://github.com/neverinfamous/memory-journal-mcp/commit/b3fd365b941e2ca2a654761d035ed68429e37b2d))
- remediate Pass 61/62 code-quality audit findings (H1-H8, M1-M12, L1-L8, O1-O17, AP1-AP4) by **Chris LeRoux** ([ca54c00](https://github.com/neverinfamous/memory-journal-mcp/commit/ca54c0046faee8c0e90d83e898e87a195eda7afb))
- remediate Pass 60 adversarial code-quality audit findings (H1-H2, M1-M12, L1-L8, O1-O17, AP1-AP4) by **Chris LeRoux** ([3e9a23c](https://github.com/neverinfamous/memory-journal-mcp/commit/3e9a23c60b92119ff213384b09aab99245d65d6e))
- autonomous REM supervisor healing by **Chris LeRoux** ([dfa4579](https://github.com/neverinfamous/memory-journal-mcp/commit/dfa457923053f177d1eea6c25d84b01c6326a147))
- harden anchor healing, team probe throttling, vendor neutralizer, and sync adamic vendor libs by **Chris LeRoux** ([f12d474](https://github.com/neverinfamous/memory-journal-mcp/commit/f12d474020f5747f816f59755bdc3a387e55824a))
- remediate Pass 56 adversarial code-quality audit findings (M1-M4, L1-L8, AP1-AP2) by **Chris LeRoux** ([58d9919](https://github.com/neverinfamous/memory-journal-mcp/commit/58d991959f2abf1fe64080df27c90ba03670ea85))
- remediate Pass 54 adversarial code-quality audit findings (H1, M1-M9, L1-L8, AP1-AP2) by **Chris LeRoux** ([017a642](https://github.com/neverinfamous/memory-journal-mcp/commit/017a642a323c3511a06debf876c47d16a67f42b8))
- remediate Pass 53 adversarial code-quality audit findings (M1-M5, L1-L6, AP1-AP3) by **Chris LeRoux** ([6fb3917](https://github.com/neverinfamous/memory-journal-mcp/commit/6fb391765dec0b7197f29ee0ecad26ddcbfca59f))
- remediate Pass 52 adversarial code-quality audit findings (M1-M9, L1-L8, AP1-AP3) by **Chris LeRoux** ([25f46d9](https://github.com/neverinfamous/memory-journal-mcp/commit/25f46d9646588d1a7fc9582f51763bb181ff7008))
- remediate Pass 51 adversarial audit findings (M1-M3, L1-L5, AP1-AP3) by **Chris LeRoux** ([71184aa](https://github.com/neverinfamous/memory-journal-mcp/commit/71184aa14aa20571cea54c072bbd9e3ae527caa5))
- remediate Pass 50 adversarial audit findings (M1-M2, L1-L5, AP1-AP3) by **Chris LeRoux** ([f396b8e](https://github.com/neverinfamous/memory-journal-mcp/commit/f396b8ea4a83066e983938dfb69c639f209cfbdb))
- remediate Pass 49 adversarial audit findings (M1-M3, L1-L6, AP1-AP3) by **Chris LeRoux** ([0a7d4e7](https://github.com/neverinfamous/memory-journal-mcp/commit/0a7d4e71ec2b33d520aff54c53dd13772a8227b6))
- remediate Pass 48 adversarial audit findings (H1-H6, M1-M19, L1-L18) by **Chris LeRoux** ([50a3ba7](https://github.com/neverinfamous/memory-journal-mcp/commit/50a3ba73ae62c8624fd4b3d2cd7cb816cdf72f94))
- remediate Pass 44 audit findings (H1-H3, M1-M12, L1-L11) and modularize watch-list files by **Chris LeRoux** ([44f4009](https://github.com/neverinfamous/memory-journal-mcp/commit/44f400954b2479fb63e00abb977679fe8e3aa321))
- align observability stack tags, container status probes, and WSL2 loopback metrics relay by **Chris LeRoux** ([cad335c](https://github.com/neverinfamous/memory-journal-mcp/commit/cad335cd80e01cb660a9a084eba11f7abd7eb9dc))
- remediate pass 43 adversarial security audit findings by **Chris LeRoux** ([3285441](https://github.com/neverinfamous/memory-journal-mcp/commit/328544143e25612545ea29ba84f5c2bef9e3fabc))
- hide disabled 0/false sections and skip redundant fetches by **Chris LeRoux** ([b251b91](https://github.com/neverinfamous/memory-journal-mcp/commit/b251b918e04e98c1bd6500459558b550bacaf70c))
- spawn node+tsx without cmd.exe in update-badges and guard partial E2E runs by **Chris LeRoux** ([2042c2a](https://github.com/neverinfamous/memory-journal-mcp/commit/2042c2adbe7d8e4887041035aa49757b37b9db76))
- heal architecture_decision alias, guard mock briefing db, and align M1/M2 tests by **Chris LeRoux** ([12c0c90](https://github.com/neverinfamous/memory-journal-mcp/commit/12c0c905877214cc198e72811a6e56f4584f3cb3))
- skip zero-candidate pre-prune backups, harden CMS prompts, and isolate E2E issue logging by **Chris LeRoux** ([742e33d](https://github.com/neverinfamous/memory-journal-mcp/commit/742e33d86f5e465dbc4058bebcc77582e6260374))
- exclude dummy aliases from Active Tools count and align filter test by **Chris LeRoux** ([7e761f7](https://github.com/neverinfamous/memory-journal-mcp/commit/7e761f7d6da21c571bf06d5dc10f5301d15277f9))
- remediate pass 42 adversarial security audit findings by **Chris LeRoux** ([9082965](https://github.com/neverinfamous/memory-journal-mcp/commit/90829652ebf52a134d877334abc21a8420d67270))
- remediate pass 41 adversarial code-quality audit findings by **Chris LeRoux** ([3925618](https://github.com/neverinfamous/memory-journal-mcp/commit/39256180020eb2c60f18f257d43e633880354ab2))
- remediate pass 40 adversarial code-quality audit findings by **Chris LeRoux** ([d2a31a5](https://github.com/neverinfamous/memory-journal-mcp/commit/d2a31a5a088f494c0aa67003df5fccfdf268c6ea))
- remediate pass 39 adversarial code-quality audit findings by **Chris LeRoux** ([50c224a](https://github.com/neverinfamous/memory-journal-mcp/commit/50c224a86e137943879dcbd22a3d405af1fac706))
- heal proxy traps, team recall, exclude_tags, cursor coercion, and CLI anchors by **Chris LeRoux** ([d1cbe25](https://github.com/neverinfamous/memory-journal-mcp/commit/d1cbe2571eb9b7d36d40c71f9a81c9b019c45044))
- close first-party CodeQL findings by **Chris LeRoux** ([b9ee62f](https://github.com/neverinfamous/memory-journal-mcp/commit/b9ee62ffef222cf827929767cc869402aafd646c))
- mark delete_project as not idempotent by **Chris LeRoux** ([6b82353](https://github.com/neverinfamous/memory-journal-mcp/commit/6b82353fdce1d0e36c905efc160c56b1631c882c))
- close pass 37 id, restore, and facet gaps by **Chris LeRoux** ([9c26b45](https://github.com/neverinfamous/memory-journal-mcp/commit/9c26b45d3021618888dc312b53ea58cf3a0bfab6))
- close pass 36 restore, scope, and fencing gaps by **Chris LeRoux** ([e6656ec](https://github.com/neverinfamous/memory-journal-mcp/commit/e6656ec8bc89218382597a770bc16e4d9e7843d8))
- pass cwd to processBatch and eliminate pass32 test timeout by **Chris LeRoux** ([c7d6759](https://github.com/neverinfamous/memory-journal-mcp/commit/c7d67598613ab9bb299d49761b978a794a9c874d))
- remediate pass 32 findings and decompose >80L functions by **Chris LeRoux** ([47717fd](https://github.com/neverinfamous/memory-journal-mcp/commit/47717fd51b9d44aa0ab4a3f002d85edaca193a29))
- remediate pass 31 security/scope/quality findings and appendix a splits by **Chris LeRoux** ([8f18e0c](https://github.com/neverinfamous/memory-journal-mcp/commit/8f18e0c2b4e3c39ad601a95ab72a8a3f6a2071ad))
- remediate pass 30 adversarial code-quality audit findings by **Chris LeRoux** ([5911346](https://github.com/neverinfamous/memory-journal-mcp/commit/5911346a3d227dd3fed67d5ca1808266ddd32b3f))
- remediate pass 29 adversarial code-quality audit findings by **Chris LeRoux** ([4eec002](https://github.com/neverinfamous/memory-journal-mcp/commit/4eec0020866f1e2c5f8577c8e7cf478cce5e81c8))
- resolve pass 28 audit findings and decompose complexity hotspots by **Chris LeRoux** ([5c4be2e](https://github.com/neverinfamous/memory-journal-mcp/commit/5c4be2e61b315a909cb797af45bdf9c6c7d7bb27))
- remediate Pass 27 code-quality findings and harden scope/RBAC/Code Mode by **Chris LeRoux** ([3fe3e25](https://github.com/neverinfamous/memory-journal-mcp/commit/3fe3e25330031364b9a7c0baed9782eebbd861bb))
- align GitHubContextOutputSchema degraded field with string[] by **Chris LeRoux** ([443207a](https://github.com/neverinfamous/memory-journal-mcp/commit/443207a4717971f339c64bd874a3a9b5e25153c7))
- resolve Pass 26 adversarial code quality findings by **Chris LeRoux** ([a43a687](https://github.com/neverinfamous/memory-journal-mcp/commit/a43a687bb352a758f75e1a6f2ebcdbc8bc52d74d))
- harden storage-boundary project pairing and codemode mutation guards by **Chris LeRoux** ([0a989ea](https://github.com/neverinfamous/memory-journal-mcp/commit/0a989ea122192f15a384f39eae56e75cc4fd70b6))
- scope codemode Active Tools to registered MCP tools by **Chris LeRoux** ([0751312](https://github.com/neverinfamous/memory-journal-mcp/commit/0751312a2786aef9821af6f417ffc70d3eefa234))
- align server instructions, help resources, and public path hygiene by **Chris LeRoux** ([f59c3a6](https://github.com/neverinfamous/memory-journal-mcp/commit/f59c3a64c5ef900604356dab7f6077a57fed724b))
- include Memory Journal MCP title in bundled skill description by **Chris LeRoux** ([251f81f](https://github.com/neverinfamous/memory-journal-mcp/commit/251f81f4d829d6f016b0b7caca6bec46f2dc1bef))
- harden github, resource, prompt, metrics, and audit isolation (pass 23 phase 5) by **Chris LeRoux** ([09f8567](https://github.com/neverinfamous/memory-journal-mcp/commit/09f85676527c944c3d7c69d7eef798965b725a59))
- harden sandbox scope dispatch, recovery, and team wildcard guards by **Chris LeRoux** ([0f1a893](https://github.com/neverinfamous/memory-journal-mcp/commit/0f1a893a0d68a5b0ab6ded1735837a2b55f184ea))
- enforce multi-tenant teamDb scope and fail-closed OAuth boundaries by **Chris LeRoux** ([d4688e1](https://github.com/neverinfamous/memory-journal-mcp/commit/d4688e19fb1ab06b9ca9a3b9b476aa17c39df617))
- harden workspace isolation, HTTP session boundaries, auto-prune, hot-reload, and restore backup by **Chris LeRoux** ([be134ee](https://github.com/neverinfamous/memory-journal-mcp/commit/be134eee2b7a724576366fa73ba89a16c27cb803))
- heal search is_archived alias, codemode schema introspection, and graph namespace by **Chris LeRoux** ([74f61b4](https://github.com/neverinfamous/memory-journal-mcp/commit/74f61b4aecf69997ef9b2b71efbf157c7dcadf49))
- reject empty search_entries query on default workspace by **Chris LeRoux** ([23a47b1](https://github.com/neverinfamous/memory-journal-mcp/commit/23a47b1c1915df29bc05684d2c248921795ad8c7))
- resolve pass 22 code quality and scope isolation findings by **Chris LeRoux** ([3efe8aa](https://github.com/neverinfamous/memory-journal-mcp/commit/3efe8aa5910aa44c59ace35c2be7f1e694c51661))
- remediate pass-21 adversarial code quality audit findings by **Chris LeRoux** ([e98a792](https://github.com/neverinfamous/memory-journal-mcp/commit/e98a79227c13b63b1bb5908e47fc9a579274e0da))
- resolve pass 20 code-quality findings and harden project isolation by **Chris LeRoux** ([eaed840](https://github.com/neverinfamous/memory-journal-mcp/commit/eaed840cd53b728c5b706e7d661f25e3ab7c6856))
- project filtering for cross-team search and collaboration matrix by **Chris LeRoux** ([37fa481](https://github.com/neverinfamous/memory-journal-mcp/commit/37fa48194ddd02ee2cc179049eab2e26ca749c07))
- pass-19 deferred items - github/team scoping, briefing resources, transport, registry sync, schema strictness by **Chris LeRoux** ([8a120fc](https://github.com/neverinfamous/memory-journal-mcp/commit/8a120fc6dcf27d85e468935554d1ef24cc12c04c))
- pass-19 code-quality audit - project/workspace isolation, security, and prompt pass20 by **Chris LeRoux** ([4003a0a](https://github.com/neverinfamous/memory-journal-mcp/commit/4003a0a27248a38e65737cad867006da3a9511dd))
- keep the configured project for workspace default by **Chris LeRoux** ([93b63f5](https://github.com/neverinfamous/memory-journal-mcp/commit/93b63f51916dfdd92445aed1920913e1761b97ca))
- keep each write on the named workspace and project by **Chris LeRoux** ([414710c](https://github.com/neverinfamous/memory-journal-mcp/commit/414710cfd8a5cc8c2bebb8a6393216bbdf03a75a))
- keep dummy diagnostics successful without a server by **Chris LeRoux** ([2fa405f](https://github.com/neverinfamous/memory-journal-mcp/commit/2fa405f74e36f40119e290517a55af89bdfdbc6e))
- keep writes on the caller workspace and project by **Chris LeRoux** ([57e2f95](https://github.com/neverinfamous/memory-journal-mcp/commit/57e2f9500f879802efa56757b4f8165c5a504e5e))
- keep each write on its own workspace and project by **Chris LeRoux** ([2b44e57](https://github.com/neverinfamous/memory-journal-mcp/commit/2b44e5704485281a552e52a47a94279adcc4198a))
- heal anchor, sort_by, audit log, git path, and codemode staleness friction by **Chris LeRoux** ([2fb2c33](https://github.com/neverinfamous/memory-journal-mcp/commit/2fb2c333eefaeab7a3e9181f10e0049b8dc710e2))
- reclaim a leftover restore lock owned by this process by **Chris LeRoux** ([ee3fe9c](https://github.com/neverinfamous/memory-journal-mcp/commit/ee3fe9caef485e710b69358f5519b402b26447e6))
- keep writes on the workspace registry project by **Chris LeRoux** ([48bbb57](https://github.com/neverinfamous/memory-journal-mcp/commit/48bbb575db50ee37870e0456229fdd2037afe4eb))
- require an explicit project on team batch create by **Chris LeRoux** ([491b0bb](https://github.com/neverinfamous/memory-journal-mcp/commit/491b0bbebc3ff48350ebb93e31bbb44f261f0fce))
- store entries on their registry project by **Chris LeRoux** ([b9cf635](https://github.com/neverinfamous/memory-journal-mcp/commit/b9cf635b935535b877f1afbd81cc6c1a71446eb7))
- keep each write on its own workspace project by **Chris LeRoux** ([966185d](https://github.com/neverinfamous/memory-journal-mcp/commit/966185d356af03e3fb3b913f530933f4542b7e0a))
- report failed operations and keep parsed scope by **Chris LeRoux** ([4f4d67b](https://github.com/neverinfamous/memory-journal-mcp/commit/4f4d67b3647bd76b3e2c891e56e30b15104476a2))
- close isolation gaps and false-success paths by **Chris LeRoux** ([09390ec](https://github.com/neverinfamous/memory-journal-mcp/commit/09390ec7d980ca7dbd9a311889b3f1229ad6f8fb))
- sync search-interceptor Windows path regex escape guard from adamic by **Chris LeRoux** ([ac0304a](https://github.com/neverinfamous/memory-journal-mcp/commit/ac0304a1ee5fb14f4a549e5f57a8dd4894916f86))
- fall back from camelCase to snake_case on context proxy reads by **Chris LeRoux** ([f45364b](https://github.com/neverinfamous/memory-journal-mcp/commit/f45364b55f1e2de2094ae70722344384abc4dcc1))
- prioritize local CWD registry match over keyword aliases and sync vendor interceptors by **Chris LeRoux** ([7f9e911](https://github.com/neverinfamous/memory-journal-mcp/commit/7f9e91131c08084e5911ea3273fffd2d019ad3b2))
- auto-heal top-level relationship keys and sync vendor interceptors by **Chris LeRoux** ([ece8e18](https://github.com/neverinfamous/memory-journal-mcp/commit/ece8e189441bf4ccc0d53e6a7d4d7f812387e706))
- unlock wildcard and cross-workspace linking and single-entry retrieval fallback by **Chris LeRoux** ([e764c1b](https://github.com/neverinfamous/memory-journal-mcp/commit/e764c1b7252be8d3855d40c7af06ffabdc4c2640))
- unlock wildcard batch mutations and cross-workspace entry retrieval by **Chris LeRoux** ([7feedf9](https://github.com/neverinfamous/memory-journal-mcp/commit/7feedf9190eba5f3e13ea2a3be869f24a9b4c47c))
- restore adapter-level workspace semantics and align test assertions by **Chris LeRoux** ([6a78cb3](https://github.com/neverinfamous/memory-journal-mcp/commit/6a78cb3533cfcd6a71b3227c2d83467c1875f8c2))
- enforce project workspace attribution and harden adversarial audit prompts by **Chris LeRoux** ([9b64a13](https://github.com/neverinfamous/memory-journal-mcp/commit/9b64a13a64606f383b0e627df885960d13116cc6))
- heal relationship graph output, wildcard tag merging, and anchor staleness by **Chris LeRoux** ([2816cb8](https://github.com/neverinfamous/memory-journal-mcp/commit/2816cb847d191f483d32500e0bc70e0104a16f0a))
- resolve pass 10 code quality and project attribution findings by **Chris LeRoux** ([cb2ba3a](https://github.com/neverinfamous/memory-journal-mcp/commit/cb2ba3a2b8e4dc19fd756e83431133c0fd6e972b))
- resolve pass 9 code quality audit and workspace routing gaps by **Chris LeRoux** ([60e5ad9](https://github.com/neverinfamous/memory-journal-mcp/commit/60e5ad91d25cee2bae0427bc0263734e5bff3c63))
- resolve integration test regressions in codemode, anchors, and markdown import by **Chris LeRoux** ([64b3839](https://github.com/neverinfamous/memory-journal-mcp/commit/64b3839ec89cb814adea936163c2703e7226cb45))
- resolve adversarial code quality audit findings and project resolution by **Chris LeRoux** ([1f29097](https://github.com/neverinfamous/memory-journal-mcp/commit/1f29097d5ac229b0c8ec3be0bd21e5fa8f93370e))
- surface dropped relationships, scope writes and lookups to their workspace, and fail loudly on misconfiguration by **Chris LeRoux** ([904fbad](https://github.com/neverinfamous/memory-journal-mcp/commit/904fbad435fe6b64a553b63ac11edaaf1669e1ad))
- validate persisted digest snapshots with Zod instead of an unchecked cast by **Chris LeRoux** ([d8d4858](https://github.com/neverinfamous/memory-journal-mcp/commit/d8d48588d0b585e30d8304eb701688acfc91ae21))
- enforce workspace isolation and truthful results in anchors, entry lookups, team batch delete, and project registry by **Chris LeRoux** ([c0b8f88](https://github.com/neverinfamous/memory-journal-mcp/commit/c0b8f88a898012f0357664b5f21af073ece6b13d))
- preserve database-wide auto-prune and default-workspace staleness fallback by **Chris LeRoux** ([ff91b13](https://github.com/neverinfamous/memory-journal-mcp/commit/ff91b13991c7ced1ed323edb90d38b28ddadf748))
- resolve adversarial code quality audit findings and harden audit prompts by **Chris LeRoux** ([e0d379f](https://github.com/neverinfamous/memory-journal-mcp/commit/e0d379fc64716c6dfc5954c38813f1a2fa2e30a9))
- prevent phantom context injection on search payloads and enforce file length ceilings by **Chris LeRoux** ([49adf0c](https://github.com/neverinfamous/memory-journal-mcp/commit/49adf0c0d377565266aa2a37ba81fff7b103e787))
- distinguish explicit from auto-resolved workspace_id in search filter check by **Chris LeRoux** ([cad2cbe](https://github.com/neverinfamous/memory-journal-mcp/commit/cad2cbe982c456758cc4345a5669b6573eebf647))
- heal relationship wildcard fallback, search workspace filters, and tag merge aliases by **Chris LeRoux** ([a419dd1](https://github.com/neverinfamous/memory-journal-mcp/commit/a419dd14d0773e3022d8a9ed492cc3a2e47427e4))
- heal github repo slug resolution and search filter unwrapping by **Chris LeRoux** ([6bae23e](https://github.com/neverinfamous/memory-journal-mcp/commit/6bae23e06202702222474cb9866adcef3d8ab597))
- clear CodeQL findings without adding a second rate limiter by **Chris LeRoux** ([ac65721](https://github.com/neverinfamous/memory-journal-mcp/commit/ac65721b5bd67207f16782f66cabb25cfa652b10))
- match merge tokens and align isolation tests by **Chris LeRoux** ([b2f8686](https://github.com/neverinfamous/memory-journal-mcp/commit/b2f86867b3b80208af9b6841f07b5ce168e38bca))
- scope workspace access and reject false success by **Chris LeRoux** ([45b4c62](https://github.com/neverinfamous/memory-journal-mcp/commit/45b4c626f2f218640d0547b160c2c83a390865ec))
- normalize line endings before staging by **Chris LeRoux** ([8fd0ae7](https://github.com/neverinfamous/memory-journal-mcp/commit/8fd0ae78fc815e4ca3476430340314c31a47e408))
- use a supported instruction level by **Chris LeRoux** ([4594834](https://github.com/neverinfamous/memory-journal-mcp/commit/459483414d3ec0d1f980b2a112f10291a6100d4b))
- keep audit plans in the chat by **Chris LeRoux** ([630eb9d](https://github.com/neverinfamous/memory-journal-mcp/commit/630eb9d9db2548a747d22e8ebe7bb18f5eca3401))
- scope workspace writes and write audit plans as markdown by **Chris LeRoux** ([da7c5ff](https://github.com/neverinfamous/memory-journal-mcp/commit/da7c5ff1a7c7ac234f6b0680fe658424eef690ab))
- resolve ONNX cache rename EPERM race and stateful session exhaustion by **Chris LeRoux** ([3720aec](https://github.com/neverinfamous/memory-journal-mcp/commit/3720aec67ff9def5757440e6edc377a19b4d2e5e))
- heal auto-prune safety shield, git repo resolution, result proxy properties, and cli options by **Chris LeRoux** ([5f63bf0](https://github.com/neverinfamous/memory-journal-mcp/commit/5f63bf0d63084b52a76a93d73ca109d5259e9565))
- stop unscoped alias updates and false-success tool results by **Chris LeRoux** ([a76ef35](https://github.com/neverinfamous/memory-journal-mcp/commit/a76ef353c258837b74d77b45ebb5712986331d29))
- stop mis-routed deletes and honor scoped search, import, and shutdown by **Chris LeRoux** ([c2596d8](https://github.com/neverinfamous/memory-journal-mcp/commit/c2596d87b91440714f669c4e9592486ffc4ad71a))
- reject corrupt registries, prefix path matches, and hung sandbox runs by **Chris LeRoux** ([dc0f600](https://github.com/neverinfamous/memory-journal-mcp/commit/dc0f60025098fe6f93564d033fac460e75a8613d))
- treat SDK argument mismatches as validation errors by **Chris LeRoux** ([0ff3a75](https://github.com/neverinfamous/memory-journal-mcp/commit/0ff3a751ed8823b51cb60ecb37784ac7ff262f91))
- deliver optional arguments on prompts/get by **Chris LeRoux** ([7997dcd](https://github.com/neverinfamous/memory-journal-mcp/commit/7997dcd533c3877a7c3724cecfd4bd9209b18667))
- expect Code Mode to stay on when the filter excludes it by **Chris LeRoux** ([36bb93d](https://github.com/neverinfamous/memory-journal-mcp/commit/36bb93d13ce3bf23ef2cd766f80b786c4de9ffd3))
- handshake the 50k create_entry boundary check by **Chris LeRoux** ([16b5510](https://github.com/neverinfamous/memory-journal-mcp/commit/16b5510a72bbb3fb700c5a4f9d3ca3a66c0c5d58))
- complete fallback annotations and update the annotation audit by **Chris LeRoux** ([9501a78](https://github.com/neverinfamous/memory-journal-mcp/commit/9501a78e67658391c0ce9b54281177242e1a2315))
- tolerate missing tool annotations and adapter db paths by **Chris LeRoux** ([112e233](https://github.com/neverinfamous/memory-journal-mcp/commit/112e233f4d8d0694ee85aa5127e7d63953789e3e))
- honor readonly hints, token rate limits, and prune safeguards by **Chris LeRoux** ([78af9d8](https://github.com/neverinfamous/memory-journal-mcp/commit/78af9d8953b4a50f08f45ee3156583c3f6eac975))
- heal git log invocation, relationship limit clamping, and cross-workspace lookups by **Chris LeRoux** ([128b4bd](https://github.com/neverinfamous/memory-journal-mcp/commit/128b4bd4c4b270e009b24d3e40fcb77bfda6835b))

### Performance

- eliminate isolated-forks pool, hoist git fixtures, and parallelize worker-sandbox by **Chris LeRoux** ([74e8e02](https://github.com/neverinfamous/memory-journal-mcp/commit/74e8e02711d9efa55251fdd48df88e153acb63b4))
- eliminate eager ONNX/skill/jose startup overhead and parallelize E2E server spawns by **Chris LeRoux** ([c1f719a](https://github.com/neverinfamous/memory-journal-mcp/commit/c1f719a49ac9498a653974f20c3ffb644ff43ce4))
- raise Scan 1 cursor page limit to 500 and document smashed-tag cleanup by **Chris LeRoux** ([b42f70b](https://github.com/neverinfamous/memory-journal-mcp/commit/b42f70b1c7e85eb3576d7c07aa14ad1778776a7e))
- Pass 104 performance remediations and prompt updates by **Chris LeRoux** ([0139982](https://github.com/neverinfamous/memory-journal-mcp/commit/013998262b85824d46e9e3167426e7e70cfa6d04))
- Pass 103 performance remediations, Migration 027, and prompt updates by **Chris LeRoux** ([30a069c](https://github.com/neverinfamous/memory-journal-mcp/commit/30a069c24eab08b990d80ca68102f3a059f45b6d))
- Pass 102 performance remediations, prompt updates, and sync-vendor test speedup by **Chris LeRoux** ([62fe250](https://github.com/neverinfamous/memory-journal-mcp/commit/62fe2506f2405b496df507e089c494f6108cec8d))
- sync Pass 10 lib-agent-exec optimizations and add AP1-AP2 performance audit guardrails by **Chris LeRoux** ([6723242](https://github.com/neverinfamous/memory-journal-mcp/commit/6723242821026fc87eda70fc8c6ea105a69eb63c))
- Pass 101 performance remediations, prompt updates, and benchmark expansions by **Chris LeRoux** ([1ba7239](https://github.com/neverinfamous/memory-journal-mcp/commit/1ba72390a88602dacb399d5b64663e6e0631b06d))
- bind hot-loop lexical stripper imports locally to eliminate export-getter overhead by **Chris LeRoux** ([6a9ffb0](https://github.com/neverinfamous/memory-journal-mcp/commit/6a9ffb0bf025d44a1553eb45387412049214bd16))
- remediate Pass 100 performance findings, migration 026, and AP1-AP4 by **Chris LeRoux** ([777f880](https://github.com/neverinfamous/memory-journal-mcp/commit/777f880a171c05f47df5b7cefaa28236dc31ae8d))
- scope update-badges commit to updatedFiles and log metric summaries by **Chris LeRoux** ([ef708f4](https://github.com/neverinfamous/memory-journal-mcp/commit/ef708f4db28ee88966440d61a16cc7e245822479))
- optimize update-badges regex passes, subprocess stdio, and symlink probe order by **Chris LeRoux** ([f32f5a3](https://github.com/neverinfamous/memory-journal-mcp/commit/f32f5a3381cdd68bdad805bc66d5c0b048c30858))
- harmonize run-checks.ts to db-mcp code-quality and performance standard by **Chris LeRoux** ([6e1af4e](https://github.com/neverinfamous/memory-journal-mcp/commit/6e1af4e66162276387325ec7578e51522ce1c7c1))
- remediate Pass 99 adversarial performance audit findings (19 fixes + AP1-AP4) by **Chris LeRoux** ([9b27b46](https://github.com/neverinfamous/memory-journal-mcp/commit/9b27b46562a78ff24eea79277722f2e4a5b28ba8))
- remediate Pass 98 adversarial performance audit findings (21 fixes + AP1-AP5) by **Chris LeRoux** ([a85db6a](https://github.com/neverinfamous/memory-journal-mcp/commit/a85db6a46f07c55572e841a4e99fe27e6b7ceece))
- switch isolated vitest pool to threads and move hot subprocess checks in-process by **Chris LeRoux** ([72b880d](https://github.com/neverinfamous/memory-journal-mcp/commit/72b880d757537facf04880aa4aec6a02d2f84e7e))
- remediate Pass 95 performance findings across SQLite, vector, codemode, and handlers by **Chris LeRoux** ([f73e4c8](https://github.com/neverinfamous/memory-journal-mcp/commit/f73e4c8b5379882b3bb11a4c2e163b32f13211b0))
- remediate Pass 94 performance findings across storage, codemode, observability, and benchmarks by **Chris LeRoux** ([e109e5a](https://github.com/neverinfamous/memory-journal-mcp/commit/e109e5a1f658f4cc6d36bd6603a06c03043c4ca3))
- optimize sync-vendor import scan, check path, and atomic write by **Chris LeRoux** ([09978e2](https://github.com/neverinfamous/memory-journal-mcp/commit/09978e2d1176cf2e4b0b7f508ccf0e4ad717e130))
- optimize Playwright parallelism, server reuse, and CLI startup by **Chris LeRoux** ([65c266f](https://github.com/neverinfamous/memory-journal-mcp/commit/65c266fc7b996eb01ffb0f8158a32e5f44efe52a))
- fix help-resource timeout and split vitest isolated/unit projects with env reset by **Chris LeRoux** ([f771e10](https://github.com/neverinfamous/memory-journal-mcp/commit/f771e10bd881df34f624a659b831536ddb2f1bdc))
- isolate Octokit/Transformers types, enable ESLint cache+concurrency, and adopt tsgo by **Chris LeRoux** ([99bef04](https://github.com/neverinfamous/memory-journal-mcp/commit/99bef04daaff1dd7dda6c2babd23921a13380b03))
- sync 7-pass lib-git-history vendor, optimize git-commit-helpers, and update AP* performance prompt by **Chris LeRoux** ([c07448c](https://github.com/neverinfamous/memory-journal-mcp/commit/c07448cbce3307ed1230850da510bff8f5b55850))
- sync Pass 65 commit pipeline hardening, fix CLI argv normalization, anchor fallback, and audit prompts by **Chris LeRoux** ([e0856a1](https://github.com/neverinfamous/memory-journal-mcp/commit/e0856a1779088f624a5ae6de777489ddfb817fec))
- tree-shake entry.js bundle, harden in-process exit boundary, sync commit vendor & pass 60 prompts by **Chris LeRoux** ([7c68ef2](https://github.com/neverinfamous/memory-journal-mcp/commit/7c68ef2dbd653d447f328aa040dd24fc31c894b4))
- tree-shake entry bundle, fix in-process exit propagation, sync commit vendor, and add AP2-AP3 audit guards by **Chris LeRoux** ([f977ad3](https://github.com/neverinfamous/memory-journal-mcp/commit/f977ad3ffe83352a62b30545ea2d0aa8366a0369))
- remediate Pass 59 performance findings (C1-C2, H1-H16, M1-M28, L1-L19, AP1-AP7) by **Chris LeRoux** ([3432583](https://github.com/neverinfamous/memory-journal-mcp/commit/3432583353014bf6a459e10d582f439b721081c8))
- remediate Pass 58 adversarial performance audit findings (H1-H8, M1-M12, L1-L12, AP1-AP6) by **Chris LeRoux** ([177fbea](https://github.com/neverinfamous/memory-journal-mcp/commit/177fbea207eded3627b50047ee17a04e9041dec4))
- sync lib-git-history performance optimizations (cache, git-runner, parser-record, parser-trailers, uncommitted) by **Chris LeRoux** ([694b71a](https://github.com/neverinfamous/memory-journal-mcp/commit/694b71aeb3031ef9a90a75283cad2fc937667b1e))
- sync commit pipeline audit fixes and lazy-load @clack/prompts by **Chris LeRoux** ([47eea91](https://github.com/neverinfamous/memory-journal-mcp/commit/47eea91ae9600103c373b5735ecdda640d87371c))
- sync lib-git-history perf fixes, async uncommitted tool handler (H3), and AP1-AP2 by **Chris LeRoux** ([c6a262f](https://github.com/neverinfamous/memory-journal-mcp/commit/c6a262f69121e859ee2c7b8ad20330af17075b00))
- bundle precompiled commit CLI and run journal entry creation in-process by **Chris LeRoux** ([d5c81a4](https://github.com/neverinfamous/memory-journal-mcp/commit/d5c81a41c76b75aa2169962598c36ab263ebdef2))
- skip redundant ASCII NFKC calls in lexer and stabilize Pass 44 timing test by **Chris LeRoux** ([14cacd0](https://github.com/neverinfamous/memory-journal-mcp/commit/14cacd01368457c281ce457882022159398107eb))
- adversarial performance audit pass 38 optimizations and migration 018 by **Chris LeRoux** ([d947892](https://github.com/neverinfamous/memory-journal-mcp/commit/d947892fdecc01d931cb234ed94a88b2a148feb3))
- optimize SQLite query plans, vector batching, sandbox egress, and pass 34 audit prompt by **Chris LeRoux** ([b0227b9](https://github.com/neverinfamous/memory-journal-mcp/commit/b0227b9257e62aa2b1ac2622df0d1675b3e2b94d))

### Security

- pass 118 hardening (var/let ASI declarators, async header newlines, class extends depth, backup/staleness error scrubbing) by **Chris LeRoux** ([18c23d1](https://github.com/neverinfamous/memory-journal-mcp/commit/18c23d10aef910dc7eef85ecb8041bded66e8b73))
- pass 117 hardening (sanitize create/team-crud/config/vector rebuild warning egress) by **Chris LeRoux** ([02e7027](https://github.com/neverinfamous/memory-journal-mcp/commit/02e70274dd9f44279da5ef9f7a7db8a0abbd4836))
- pass 116 hardening (keyword method parens, stacked case clauses, Annex B continuation, batch/link error scrubbing) by **Chris LeRoux** ([e199ebe](https://github.com/neverinfamous/memory-journal-mcp/commit/e199ebef8e59a0c355bc438a12bbf13e7efc3fb9))
- pass 115 hardening (open-brace ASI block, case-colon/assignment/prefix-update concise arrows, error egress) by **Chris LeRoux** ([ee57db0](https://github.com/neverinfamous/memory-journal-mcp/commit/ee57db0d2ab8677abb9f6aa19682d08f98ccc839))
- pass 114 hardening (concise-arrow template/ternary scopes, compactor byte budget, error/log scrubbing) by **Chris LeRoux** ([2a9ec36](https://github.com/neverinfamous/memory-journal-mcp/commit/2a9ec36722908dd54688abdb58ab15d2f6729a77))
- sync vendored commit/agent-exec fixes and apply Pass 97 badge and prompt hardening by **Chris LeRoux** ([0b29f5a](https://github.com/neverinfamous/memory-journal-mcp/commit/0b29f5a4e10cb6f8e063d24ad69f1ad02e785a67))
- sync vendored commit pipeline and apply Pass 96 CLI, anchor, and prompt hardening by **Chris LeRoux** ([d8723a3](https://github.com/neverinfamous/memory-journal-mcp/commit/d8723a3d003cb4bd26240b07a9170bd347e1fa43))
- remediate Pass 47 security findings (H1-H2, M1-M11, L1-L16) by **Chris LeRoux** ([5bb4b88](https://github.com/neverinfamous/memory-journal-mcp/commit/5bb4b88e344fdae9a3f1a566d4e677aeb8ee68f1))
- remediate Pass 46 sandbox, backup schema, filter, and auth findings by **Chris LeRoux** ([a5fb1d5](https://github.com/neverinfamous/memory-journal-mcp/commit/a5fb1d5ae941f006fe2bcb116a55b6b4d02c5d3a))
- remediate Pass 45 sandbox, path, RBAC, and transport findings by **Chris LeRoux** ([0712210](https://github.com/neverinfamous/memory-journal-mcp/commit/0712210cabb58d6c6e10db7a337046ed0d1f4560))
- remediate pass 35 sandbox, ssrf, scope, and fencing findings by **Chris LeRoux** ([76d1dd4](https://github.com/neverinfamous/memory-journal-mcp/commit/76d1dd437838610f59ee234a91fa80862aa02ee0))
- remediate Pass 33 adversarial findings (H1-H13, M1-M12, L1-L8, AP1-AP6) by **Chris LeRoux** ([846a905](https://github.com/neverinfamous/memory-journal-mcp/commit/846a905b55f5a6e5261c50e28f48151eb1cb8012))

### Code Quality

- harmonize update-badges.ts to db-mcp standard and extract commit helpers by **Chris LeRoux** ([5014475](https://github.com/neverinfamous/memory-journal-mcp/commit/50144758071b7376306ede9d98957c19229cdbce))
- harmonize update-code-map.ts to audited script standard by **Chris LeRoux** ([029eb92](https://github.com/neverinfamous/memory-journal-mcp/commit/029eb92f5a97ba392d20932df6ab496e31ad5ebc))
- resolve all eslint warnings across src by **Chris LeRoux** ([c70e75a](https://github.com/neverinfamous/memory-journal-mcp/commit/c70e75a59eb8f9343c2e455ce9b23da1708bb5df))
- narrow create scope return type and trim watch-list files by **Chris LeRoux** ([88079d1](https://github.com/neverinfamous/memory-journal-mcp/commit/88079d1daab62ff2a7edba55b020ed007a2d703a))
- extract sanitizeFailedSandboxResult to keep initWorker under 80 lines by **Chris LeRoux** ([2763afd](https://github.com/neverinfamous/memory-journal-mcp/commit/2763afdbac0ebe548cb52385ed0992278e9f4379))
- vendor standalone commit pipeline, remove .agents, and inline CMS-04 healing by **Chris LeRoux** ([41da6ad](https://github.com/neverinfamous/memory-journal-mcp/commit/41da6adb249227dff100977fd00dbcd4f0af12c4))
- remove maintainer-only mcp-heal prompt and untrack workflow by **Chris LeRoux** ([4880758](https://github.com/neverinfamous/memory-journal-mcp/commit/4880758bec120f741c52a4255b87e59055255ffa))
- remove built-in HTTP scheduler and add auto-prune/backup hygiene fixes by **Chris LeRoux** ([5550c6a](https://github.com/neverinfamous/memory-journal-mcp/commit/5550c6aa8e3b49725e1f57e23a3c3edb3ac4f12c))
- flatten detector 3 nesting hotspots across handlers and schemas by **Chris LeRoux** ([796ddc9](https://github.com/neverinfamous/memory-journal-mcp/commit/796ddc9b1220bdc048255c9c4331c5c6871bfc8e))
- split protocol routes, template scanner and hybrid search; remove dead exports; add edge-filter and milestone tests by **Chris LeRoux** ([6cfb192](https://github.com/neverinfamous/memory-journal-mcp/commit/6cfb19263078e6142e32b70706677a07224aa8a0))
- split remaining long functions and dispose codemode resources on shutdown by **Chris LeRoux** ([6c9bf67](https://github.com/neverinfamous/memory-journal-mcp/commit/6c9bf67503e651534be2348ac1cf453d22c0af07))
- split long functions, scope DB reads and writes by workspace, harden shutdown and HTTP auth, wire CLI workspace options by **Chris LeRoux** ([45e0591](https://github.com/neverinfamous/memory-journal-mcp/commit/45e0591cc9201d248d1728a45ce6ccd1c33402e5))
- remediate second-pass findings in runtime, database, and handler layers (partial) by **Chris LeRoux** ([7c8bd5f](https://github.com/neverinfamous/memory-journal-mcp/commit/7c8bd5fca5c47fc15dfc0c86df25a696ab835170))
- split over-long functions, route workspace fallbacks through effectiveWorkspace, and log silent catches by **Chris LeRoux** ([bbe071c](https://github.com/neverinfamous/memory-journal-mcp/commit/bbe071c6e01cef6dbf3d9f85af38a2338c0e9a3b))

### Other

- v10.0.0 - Live Repo Maps, Graph Briefings, Bundled Skills & Hardened Code Mode (#688) by **Chris LeRoux** ([7e7fbcb](https://github.com/neverinfamous/memory-journal-mcp/commit/7e7fbcb3555b24ba77434c76db59ff5ad60fa99e))
- Correct current version number in changelog from unreleased to v9.1.0. by **Chris LeRoux** ([81f98e4](https://github.com/neverinfamous/memory-journal-mcp/commit/81f98e4a1ad14daf8001ee2e4bacfd1cf579bc5f))
- Fixed mermaid border spacing in readme. by **Chris LeRoux** ([930e32c](https://github.com/neverinfamous/memory-journal-mcp/commit/930e32c37d36ce9e495a66241262dd40ade674b6))

_380 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v9.1.0 - 2026-11-02]

### Features

- add autonomous full-depth NREM optimizer, REM supervisor prompt, and staleness auto-anchoring by **Chris LeRoux** ([4c8cddd](https://github.com/neverinfamous/memory-journal-mcp/commit/4c8cddd129f1a87998f30a95724b105537f7b99a))
- make github copilot audit optional across all adversarial prompts by **Chris LeRoux** ([61a19f7](https://github.com/neverinfamous/memory-journal-mcp/commit/61a19f727e31894d9f635e43f04c1669bdf02b13))

### Bug Fixes

- allow e2e-only badge updates in CI and resolve CodeQL route alerts by **Chris LeRoux** ([d25cd32](https://github.com/neverinfamous/memory-journal-mcp/commit/d25cd32bcb3953cd76907b3b643df9e534fba063))
- sort markdown imports, use fd-based reads for CodeQL TOCTOU, and fix Playwright afterAll hook by **Chris LeRoux** ([fc9de2d](https://github.com/neverinfamous/memory-journal-mcp/commit/fc9de2d64a536c916416493a178c43f4595b61b5))
- resolve CLI option parsing, auto-prune config fallback, and team tool gaps by **Chris LeRoux** ([c9ff05e](https://github.com/neverinfamous/memory-journal-mcp/commit/c9ff05ef5362dedb132bb0986a7faf4476a77e9c))
- resolve doc-audit codebase discrepancies across resolver, metrics, team IO, and hints by **Chris LeRoux** ([dccb497](https://github.com/neverinfamous/memory-journal-mcp/commit/dccb49779d7d606eb5724805bcb10eb35ab5838b))
- resolve audit scope check, search filters, and linkEntries key normalization by **Chris LeRoux** ([b19b1ed](https://github.com/neverinfamous/memory-journal-mcp/commit/b19b1ed0552e5b81e4c2406cad497a337d51af7b))
- bridge --auth-scopes CLI flag, harden empty-string env vars, and align team link aliases by **Chris LeRoux** ([798431c](https://github.com/neverinfamous/memory-journal-mcp/commit/798431c9d7d68c59d2623b0d1975dc0e22929b11))
- preserve wildcard workspace resolution, heal link fallbacks, and expand staleness inspection by **Chris LeRoux** ([c48989c](https://github.com/neverinfamous/memory-journal-mcp/commit/c48989c8631524a7a5dd4ab4bb964dab00080a05))
- align MCP wire schemas, team vector archive filter, ZodPipe schema unwrapping, and CLI visualize output by **Chris LeRoux** ([4bc7f72](https://github.com/neverinfamous/memory-journal-mcp/commit/4bc7f723f8cd2036012b90c2495af6701a5ff722))
- unify importance baseline, team schemas, OAuth author priority, and Code Mode schema introspection by **Chris LeRoux** ([b6afe02](https://github.com/neverinfamous/memory-journal-mcp/commit/b6afe028c533882ed42361fde0cc1e312e308395))
- resolve workflow metadata forwarding, schema gaps, and lockfile triggers by **Chris LeRoux** ([781e62f](https://github.com/neverinfamous/memory-journal-mcp/commit/781e62fdd118c4ce59727ceb73dbf6e84cfe6e8d))
- remove deprecated memory://flags notification and regenerate instructions by **Chris LeRoux** ([f58adea](https://github.com/neverinfamous/memory-journal-mcp/commit/f58adeafc711905b9104563b26f26a8601d99d63))
- close ConfigManager watcher in execAction and handle FSWatcher errors by **Chris LeRoux** ([e491f96](https://github.com/neverinfamous/memory-journal-mcp/commit/e491f96b24ff014972d2995f7f26e9fd31607b12))
- align batch updates, templates, CLI flags, and empty env handling by **Chris LeRoux** ([d69433b](https://github.com/neverinfamous/memory-journal-mcp/commit/d69433bf5037fe481f5d25f019a306bf4d849ceb))
- align session-summary prompts, CLI options, team RBAC, and batch handlers by **Chris LeRoux** ([2cc22d0](https://github.com/neverinfamous/memory-journal-mcp/commit/2cc22d0d53622941fee20b3d53022e37996417c7))
- use GITHUB_ACTIONS guard and check git ls-files in update-badges.ts by **Chris LeRoux** ([efacb10](https://github.com/neverinfamous/memory-journal-mcp/commit/efacb10b2f31fb7c3a7802cb0906e8843766c37d))
- avoid false-positive path boundary warning when path.relative is used by **Chris LeRoux** ([7a1c353](https://github.com/neverinfamous/memory-journal-mcp/commit/7a1c3535ea9269887d8194793fe03f0537258ea2))
- harden multi-tenancy lookups, streamable http body parsing, and e2e boundaries by **Chris LeRoux** ([57996b4](https://github.com/neverinfamous/memory-journal-mcp/commit/57996b44f14f96ec9d46d1c513d2c63fe1170fa1))
- comprehensive adversarial security hardening and audit prompt upgrades by **Chris LeRoux** ([54f253c](https://github.com/neverinfamous/memory-journal-mcp/commit/54f253cf733f2d7bad498ded02aa51e34ee00314))
- harden outer worker function prototypes and rpc allowlist by **Chris LeRoux** ([20c4d3d](https://github.com/neverinfamous/memory-journal-mcp/commit/20c4d3d3416512c4cf11378344115588e924dd0c))

### Performance

- optimize fts5 query plan, vector hydration, tool dispatch, and audit prompt by **Chris LeRoux** ([4f8cbb1](https://github.com/neverinfamous/memory-journal-mcp/commit/4f8cbb1a010594e3527eb98e01a50daef7d0705e))

### Code Quality

- eliminate eslint-disable suppressions across auth, prompts, logger, vendor, and e2e by **Chris LeRoux** ([a8401cc](https://github.com/neverinfamous/memory-journal-mcp/commit/a8401ccf0c9d444aedf500cf99e900197ef77acb))
- modularize >500-line files, fix audit defects, and add cross-subsystem integration tests by **Chris LeRoux** ([35954fc](https://github.com/neverinfamous/memory-journal-mcp/commit/35954fcafd656b23ab679f81e7746f76ca99210a))

### Other

- v9.1.0 - Autonomous Cognitive Memory Optimization, Hybrid Search Acceleration, and Sandbox Security Hardening (#653) by **Chris LeRoux** ([9995040](https://github.com/neverinfamous/memory-journal-mcp/commit/99950404b7a6285673ca5c81c1947c91ac5df3c5))

_51 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v9.0.0 - 2026-10-31]

### Features

- add --no-agent-healing toggle, enforce allowed-io-roots on fallbacks, and sanitize shipped skill by **Chris & Mike** ([12e1b0a](https://github.com/neverinfamous/memory-journal-mcp/commit/12e1b0aec1d578b9db58b7d7d47b382ee3c6ee03))
- bundle memory-journal-mcp skill and serve via SEP-2640 by **Chris & Mike** ([22ef9b5](https://github.com/neverinfamous/memory-journal-mcp/commit/22ef9b552430d536727567c12052b979ca6dd7f0))
- add maxToolInputElements guard with 25k default by **Chris & Mike** ([edfb4c3](https://github.com/neverinfamous/memory-journal-mcp/commit/edfb4c31df02c7fc1ee7b9881b50e6e38f179bf2))
- add strict approval gates to adversarial audits by **Chris & Mike** ([660637f](https://github.com/neverinfamous/memory-journal-mcp/commit/660637f43f72d6163dd65fe3628cc126c8a0d810))
- add quickcommit prompt and set commit default validation to lint by **Chris & Mike** ([87a5615](https://github.com/neverinfamous/memory-journal-mcp/commit/87a5615f8f1c88c35644877c5dbc15d9431c5fa4))
- consolidate adversarial plan review journaling by **Chris & Mike** ([571923e](https://github.com/neverinfamous/memory-journal-mcp/commit/571923eb8f99d23c851ef0d7358f61d2baa7f778))
- enforce workspace isolation and strict entry rejection by **Chris & Mike** ([5c3e9d2](https://github.com/neverinfamous/memory-journal-mcp/commit/5c3e9d20ac293bce5544956ed4fbfc9761472c54))
- patch Code Mode for graceful process.exit restarts by **Chris & Mike** ([d64b5dd](https://github.com/neverinfamous/memory-journal-mcp/commit/d64b5dda08d52758728e178a0c6d4cbb5bd8d38f))
- automate initial execution and add graph metrics by **Chris & Mike** ([b719560](https://github.com/neverinfamous/memory-journal-mcp/commit/b7195600231b570ff7bcd886eb9a40b943fa5174))
- add monkey-patching checks to adversarial code quality audit by **Chris & Mike** ([8157731](https://github.com/neverinfamous/memory-journal-mcp/commit/81577314b1d2b1f6657534408d1453d72144dcdc))
- suppress test suite errors from agent-issues.jsonl by **Chris & Mike** ([168b74e](https://github.com/neverinfamous/memory-journal-mcp/commit/168b74e0a19cc1879a66fdf47e0bf8a55878c7d3))
- enforce domain subagent partitioning and 4-dimension optimization protocol in optimize-journal prompt by **Chris & Mike** ([05135b1](https://github.com/neverinfamous/memory-journal-mcp/commit/05135b1d27cf7bc4b72e530cda8f98dd202588fe))
- implement MCP server optimization and anti-hallucination guardrails by **Chris & Mike** ([428cf81](https://github.com/neverinfamous/memory-journal-mcp/commit/428cf817b1cfa2f73b7106eb22787b3e72cba67a))
- add phase 3 subagent graph linking protocol to optimize-journal prompt by **Chris & Mike** ([8919dae](https://github.com/neverinfamous/memory-journal-mcp/commit/8919daed7ae6707e2768166ba79d8e785c4e8624))
- align mcp prompt templates with workspace auto-resolution and code mode by **Chris & Mike** ([ab61424](https://github.com/neverinfamous/memory-journal-mcp/commit/ab614240173fad99dd5c9caf5b2b63f969da4d82))
- harden workspace auto-resolution and optimizer auto-repair by **Chris & Mike** ([d7d389b](https://github.com/neverinfamous/memory-journal-mcp/commit/d7d389b83704902c61a074e8010bb2b1c4b89981))
- strip hallucinatory meta keys in update_configuration schema by **Chris & Mike** ([976a86f](https://github.com/neverinfamous/memory-journal-mcp/commit/976a86f7bfab189e602e2721d9e11ded658f10ef))
- optimize anti-hallucination guardrails and param coercion by **Chris & Mike** ([623c1d5](https://github.com/neverinfamous/memory-journal-mcp/commit/623c1d589f0f8b60c5d51fefd4778265707a9e1b))
- enforce strict project assignment and block unassigned entries by **Chris & Mike** ([381ccaa](https://github.com/neverinfamous/memory-journal-mcp/commit/381ccaa8a3c0023951efca31c39b82d74ea5cece))
- clarify two-phase execution workflow in optimize-journal prompt by **Chris & Mike** ([79f65cf](https://github.com/neverinfamous/memory-journal-mcp/commit/79f65cf7999a54e9b128f9721d805e05b83bdf4e))
- add targetWorkspaceId support to updateEntry for workspace migration by **Chris & Mike** ([2117b06](https://github.com/neverinfamous/memory-journal-mcp/commit/2117b062d232ff19995e8abc3e433261394ab311))
- fix workspace resolution and add multi-project cognitive optimization by **Chris & Mike** ([6fe4717](https://github.com/neverinfamous/memory-journal-mcp/commit/6fe471701b9889e07db3557144e1a69202a083f6))
- add autoRun parameter to optimize-journal prompt for autonomous scheduled execution by **Chris & Mike** ([1bfec8d](https://github.com/neverinfamous/memory-journal-mcp/commit/1bfec8dd8271dad091878149b432eabf6202a72f))
- implement native Datadog observability integration with Grafana, Loki, and OpenMetrics by **Chris & Mike** ([a4dc0b8](https://github.com/neverinfamous/memory-journal-mcp/commit/a4dc0b81b853d73399472b4dbaa2a06547cc7560))
- add 'level' to agent issues for grafana log coloring by **Chris & Mike** ([2c197b9](https://github.com/neverinfamous/memory-journal-mcp/commit/2c197b9110893032a463c193aba11e3ae064c169))
- integrate observability stack and Datadog/Grafana dashboards by **Chris & Mike** ([21e6507](https://github.com/neverinfamous/memory-journal-mcp/commit/21e6507dee8f49c2bd9257a2d5644999cd74067d))
- granular tool filtering and dynamic catalog resource by **Chris & Mike** ([797834e](https://github.com/neverinfamous/memory-journal-mcp/commit/797834eefe9b28409814c24e040a218a2b0c848f))
- streamline load-briefing ux and remove config truncation by **Chris & Mike** ([2c9072f](https://github.com/neverinfamous/memory-journal-mcp/commit/2c9072ff2cb2fadde5fbb132de0b396814d546ac))
- add load-briefing and fix optional args schema logic by **Chris & Mike** ([2832857](https://github.com/neverinfamous/memory-journal-mcp/commit/28328571e68069fdba58c5e6d3cd58616d32ff72))
- add graceful auto-commit to badge updates by **Chris & Mike** ([60b5908](https://github.com/neverinfamous/memory-journal-mcp/commit/60b5908a4819aa8139f9ce35fc7b6cd1868cd1a8))
- map hallucinated session command to search alias for frictionless execution by **Chris & Mike** ([b48e89b](https://github.com/neverinfamous/memory-journal-mcp/commit/b48e89b687282525d206afdb0133fb41972b9b70))
- implement project CRUD tools and cli commands by **Chris & Mike** ([2af70b8](https://github.com/neverinfamous/memory-journal-mcp/commit/2af70b8509f1b7d4faf383dfa0a80ca5e181603b))
- streamline project initialization in CLI and Code Mode by **Chris & Mike** ([b192502](https://github.com/neverinfamous/memory-journal-mcp/commit/b1925025f8c910e27e0a81a0f1ba1aafd75e1a81))
- remove system section from briefing display by **Chris & Mike** ([6fe6a4f](https://github.com/neverinfamous/memory-journal-mcp/commit/6fe6a4f5abac605bc4b175c6524d1a5a794eac5b))
- inject agent issue logger and fix tool schema coercions by **Chris & Mike** ([1816e49](https://github.com/neverinfamous/memory-journal-mcp/commit/1816e490d2db0adc7a968c0795049086da41bf82))
- add workspace breakdown and agent instructions to optimize-journal by **Chris & Mike** ([a998ec2](https://github.com/neverinfamous/memory-journal-mcp/commit/a998ec2599d4856659a99781759eba3b61f49696))
- implement workspace isolation for core and relationship tools by **Chris & Mike** ([68e3ae6](https://github.com/neverinfamous/memory-journal-mcp/commit/68e3ae6cc2fcd6f9febf0758349887a10b34f5b8))
- update optimize-journal for dynamic workspaces and robust execution by **Chris & Mike** ([4e1953c](https://github.com/neverinfamous/memory-journal-mcp/commit/4e1953c9904f4b58d366fbd481b072880e427e3f))
- enhance adversarial-audit-security prompt with agentic threat vectors by **Chris & Mike** ([f03fdfa](https://github.com/neverinfamous/memory-journal-mcp/commit/f03fdfad11abb0fc78cec5e102b9c2e18501cc27))
- merge quick-commit and commit prompts by **Chris & Mike** ([1d3dfd8](https://github.com/neverinfamous/memory-journal-mcp/commit/1d3dfd8f1ca38ec8cf0ac340b0b8423112f9f27d))
- enhance optimize-journal prompt with agent-managed editing and project consolidation rules by **Chris & Mike** ([dfd868a](https://github.com/neverinfamous/memory-journal-mcp/commit/dfd868ad8c766cb179b9088adc3cf0868096ee93))
- automate commit journal gatekeeping based on impact score by **Chris & Mike** ([188f28d](https://github.com/neverinfamous/memory-journal-mcp/commit/188f28d5a3d5dcc14a798e20e50ef3cf68b64e5e))
- add autonomous healing guardrail for powershell operators by **Chris & Mike** ([11ea352](https://github.com/neverinfamous/memory-journal-mcp/commit/11ea352acb2b1a1434fd426c8d203b63406897aa))
- add YAML frontmatter support to entry commands by **Chris & Mike** ([f1e089a](https://github.com/neverinfamous/memory-journal-mcp/commit/f1e089a5e20b2614f0caca793ab78db4030e40a4))
- auto-normalize snake_case flags to kebab-case in dispatcher by **Chris & Mike** ([184b675](https://github.com/neverinfamous/memory-journal-mcp/commit/184b6756107f96529a90cd15e4d940f075486600))
- update git prompts to use the frictionless --add staging flag by **Chris & Mike** ([29c0e82](https://github.com/neverinfamous/memory-journal-mcp/commit/29c0e8258dd5e2149a6d1e1edec9437d052e57f4))
- add snake_case aliases to entry commands and refine doc-audit workflow by **Chris & Mike** ([7e629a6](https://github.com/neverinfamous/memory-journal-mcp/commit/7e629a6f3d11dfdb5a77ed2a7752a468f4924a02))
- implement recursive JSON schema output for agent CLI help by **Chris & Mike** ([a584edf](https://github.com/neverinfamous/memory-journal-mcp/commit/a584edf4ae2caa7d7c4dede074779196dfa196ee))
- add layer 6 to mcp-heal for environment guardrails by **Chris & Mike** ([cdaeaf6](https://github.com/neverinfamous/memory-journal-mcp/commit/cdaeaf63c412717677fa3275dd88f84e904af601))
- update commit workflows to use optimized CLI and heal payloads by **Chris & Mike** ([16ee3df](https://github.com/neverinfamous/memory-journal-mcp/commit/16ee3df4fbaec94c990a68e7415b89e3c94ad10e))
- implement json help system, ts-pattern, and zod bridge by **Chris & Mike** ([0255afa](https://github.com/neverinfamous/memory-journal-mcp/commit/0255afa72ce8fae7615f6c888068a1c00c6da283))
- enhance CLI help and add JSON support by **Chris & Mike** ([6378aaf](https://github.com/neverinfamous/memory-journal-mcp/commit/6378aafde3635326c1cfd9716788ecef94288930))
- sync cli-audit workflow by **Chris & Mike** ([8d84389](https://github.com/neverinfamous/memory-journal-mcp/commit/8d843898dd3cd2bbb30493a578a0c9ddedf88e19))
- enhance help output with grouped options and AI instructions by **Chris & Mike** ([78cf297](https://github.com/neverinfamous/memory-journal-mcp/commit/78cf2971c5d9ffa515207c63500db5b1e531c985))
- condense anti-hallucination warning and inject git prompt tips by **Chris & Mike** ([bfe4efe](https://github.com/neverinfamous/memory-journal-mcp/commit/bfe4efefefec8b53730356c62a1c0df227461055))
- refine optimize-journal verification directives by **Chris & Mike** ([832d0b8](https://github.com/neverinfamous/memory-journal-mcp/commit/832d0b85385655e7ee60f3d0fca729fc0ad4f7fe))
- integrate git audit and search workflows into native MCP tools by **Chris & Mike** ([c18efa9](https://github.com/neverinfamous/memory-journal-mcp/commit/c18efa990e8bdcf4b5efa7f1d686cea5a6c6651d))
- enforce cli and conditional journaling for adversarial audits by **Chris & Mike** ([d9e83c3](https://github.com/neverinfamous/memory-journal-mcp/commit/d9e83c3e42500bed26a2f93c4932480f83308506))
- unify metadata payload processing by **Chris & Mike** ([dc73913](https://github.com/neverinfamous/memory-journal-mcp/commit/dc73913a1ba849d8fd0cc0e6c958f360992eb6b5))
- filter trivial commits using briefingImportanceThreshold by **Chris & Mike** ([adc2150](https://github.com/neverinfamous/memory-journal-mcp/commit/adc2150a21c22fe0a7469a2f5660a46107d59c6e))
- add --title compatibility flag to entry subcommands by **Chris & Mike** ([e3db343](https://github.com/neverinfamous/memory-journal-mcp/commit/e3db343e31a918d42fabeec1016fc2447107d718))
- Update MCP prompts to instruct using native CLI commands instead of legacy tools by **Chris & Mike** ([1beb208](https://github.com/neverinfamous/memory-journal-mcp/commit/1beb2082f8ac9dd03174e5b2fce64687219c1acd))
- Implement native CLI entry creation commands and update agent instructions by **Chris & Mike** ([3644bd6](https://github.com/neverinfamous/memory-journal-mcp/commit/3644bd6709d76c8248e8ca23cc7115ad9d015f22))
- implement dynamic git velocity summary and prompt validation fixes by **Chris & Mike** ([ed32412](https://github.com/neverinfamous/memory-journal-mcp/commit/ed32412ff1466d3cdc206d6058149a1a6ae132f7))
- shift briefing to semantic git history payload by **Chris & Mike** ([ec469e0](https://github.com/neverinfamous/memory-journal-mcp/commit/ec469e0955be99039f9da895a311f11d0ef88507))
- restore generate-instructions script for dynamic architecture by **Chris & Mike** ([5443019](https://github.com/neverinfamous/memory-journal-mcp/commit/544301962d845ef3978305a125331bd8ed17c7c0))
- refactor to subcommand architecture by **Chris & Mike** ([7f818d6](https://github.com/neverinfamous/memory-journal-mcp/commit/7f818d6e96dc41f3f9d80a9ebc8bbdcd29665566))
- make git history commit count configurable by **Chris & Mike** ([9429e77](https://github.com/neverinfamous/memory-journal-mcp/commit/9429e7761c2578112e25cd25f5a253bab44f4585))
- update gh copilot pattern in adversarial audit prompts by **Chris & Mike** ([e8a3611](https://github.com/neverinfamous/memory-journal-mcp/commit/e8a3611615623b1d3ae8ae38fcf5b06387691bb4))
- add safe update-entry and update-team-entry workflows by **Chris & Mike** ([85ab254](https://github.com/neverinfamous/memory-journal-mcp/commit/85ab254f4e7590a9943ab0bee4cce707af964151))
- add explicit mid-session entry prompts by **Chris & Mike** ([06abd23](https://github.com/neverinfamous/memory-journal-mcp/commit/06abd23f3f280b28d21ca033547ab7a76588f7ef))
- auto update code map on session summary by **Chris & Mike** ([b4c253f](https://github.com/neverinfamous/memory-journal-mcp/commit/b4c253f38a4756c9ec144a78dfeb616274770415))
- enforce non-interactive Copilot step in adversarial audits by **Chris & Mike** ([999f1f9](https://github.com/neverinfamous/memory-journal-mcp/commit/999f1f9f5faa5622fe8fe2f5e28b44a57f68ead4))
- implement adaptive git commit linking and instant message context in briefing by **Chris & Mike** ([f84dd19](https://github.com/neverinfamous/memory-journal-mcp/commit/f84dd19ead2d8af4ddde7f0f5bf1fac9394f2499))
- make briefing skills clickable and simplify local commit display by **Chris & Mike** ([7eb12c6](https://github.com/neverinfamous/memory-journal-mcp/commit/7eb12c6141d35d3ddc9e57caf8e84d83534c43f9))
- expose agent-context resource in briefing system panel by **Chris & Mike** ([364b1f4](https://github.com/neverinfamous/memory-journal-mcp/commit/364b1f463aad1e9f500fd85acabf141573dafe9d))
- enforce agent context tracking by **Chris & Mike** ([7c41719](https://github.com/neverinfamous/memory-journal-mcp/commit/7c41719ed5186347c313a462fe4bdac74f935ee5))
- implement session isolation by **Chris & Mike** ([3e90f37](https://github.com/neverinfamous/memory-journal-mcp/commit/3e90f373994ebcee5b2ca9cb204a9e759228918a))
- standardize adversarial prompt names by **Chris & Mike** ([8b55871](https://github.com/neverinfamous/memory-journal-mcp/commit/8b5587107a59fd989759a1c8d8eafb3dc59e2892))
- integrate auto-prune routine and tie validation_status to importance scoring by **Chris & Mike** ([6a41b1f](https://github.com/neverinfamous/memory-journal-mcp/commit/6a41b1f05e46e3ad8d1cd51d55f388b6a741fa60))
- add verify-work adversarial audit prompt by **Chris & Mike** ([a759658](https://github.com/neverinfamous/memory-journal-mcp/commit/a759658adda3bd0eb5e98d75e12748f360c506a9))
- add mcp-heal prompt and fix documentation drift by **Chris & Mike** ([4cfc426](https://github.com/neverinfamous/memory-journal-mcp/commit/4cfc4263de6e89887b253f1ade051483b7c93559))
- harden core and team tools with code mode proxy integration by **Chris & Mike** ([a61c8e8](https://github.com/neverinfamous/memory-journal-mcp/commit/a61c8e82efeeff7c65c1a704672a4a41b518bb51))
- optimize adversarial and workflow prompt definitions by **Chris & Mike** ([e9d0a6a](https://github.com/neverinfamous/memory-journal-mcp/commit/e9d0a6aa3d1f13bbd250804b3a9f0f175c4152fe))
- modernize briefing and config management infrastructure by **Chris & Mike** ([7fc39e9](https://github.com/neverinfamous/memory-journal-mcp/commit/7fc39e9a1ac2353b3ac174b88e7eca475c4d26dc))
- add explicit repository and target instructions to adversarial and github prompts by **Chris & Mike** ([b60c4b8](https://github.com/neverinfamous/memory-journal-mcp/commit/b60c4b824808ce285d795b6b1fa725b0d8303c83))
- split time-period-analysis into discrete workflow prompts by **Chris & Mike** ([606f619](https://github.com/neverinfamous/memory-journal-mcp/commit/606f61910b0b9cd45b4b4a62dd26a3af7ceb54cc))
- decouple git prompts from local adamic scripts by **Chris & Mike** ([7c23abc](https://github.com/neverinfamous/memory-journal-mcp/commit/7c23abcabf7873f95f0ec323bc3535daee4b43f0))
- harden param normalization and update server instructions for hallucination interception by **Chris & Mike** ([dea6d3e](https://github.com/neverinfamous/memory-journal-mcp/commit/dea6d3e73db19fa7a49bbc09f71d594b153811b2))
- add commit and quick-commit workflows by **Chris & Mike** ([13ff941](https://github.com/neverinfamous/memory-journal-mcp/commit/13ff941e9f26064f0a4ec5f93154b13b0cf80d69))
- implement dispatcher hallucination healing for entries by **Chris & Mike** ([caa4501](https://github.com/neverinfamous/memory-journal-mcp/commit/caa4501491c72f6ee8a5eb140c6336f058f2c0dc))
- implement hallucination healing for schemas by **Chris & Mike** ([eca399c](https://github.com/neverinfamous/memory-journal-mcp/commit/eca399c24bda5c83f5621d483f6ab23c5e8f9d86))
- add staleness tools and update schemas for trust scores by **Chris & Mike** ([ab419fc](https://github.com/neverinfamous/memory-journal-mcp/commit/ab419fc95418298dd2739651628161f864c6893c))
- add trust scores and document anchors by **Chris & Mike** ([4aca35e](https://github.com/neverinfamous/memory-journal-mcp/commit/4aca35e9063246fb2c6c40f1ed0338235daf8523))
- implement comprehensive git history mining tools by **Chris & Mike** ([f071158](https://github.com/neverinfamous/memory-journal-mcp/commit/f07115809ffa7d0631409d52ca4a9fe13071dee7))
- auto-discover workspace_id from execution context by **Chris & Mike** ([2608752](https://github.com/neverinfamous/memory-journal-mcp/commit/2608752819e0abf10e4ccb53be39f086b4bd4cc3))
- implement workspace_id multi-tenancy support by **Chris & Mike** ([1988fd3](https://github.com/neverinfamous/memory-journal-mcp/commit/1988fd364de1c596a657216b7f65249745399d0e))
- restore sleep and setTimeout within the worker sandbox by **Chris & Mike** ([d0c1ee1](https://github.com/neverinfamous/memory-journal-mcp/commit/d0c1ee1e35a2e261bace1f8971c420e4079b4f9b))
- auto-resolve project_number from active workspace directory by **Chris & Mike** ([c129786](https://github.com/neverinfamous/memory-journal-mcp/commit/c129786ca5b3f05a1aa59459a68e2ea1c6825031))
- optimize token cost with CI staleness, path compression, and empty section elision by **Chris & Mike** ([d0cf1ff](https://github.com/neverinfamous/memory-journal-mcp/commit/d0cf1ffa58c5f64c5e86403c5efcecc5ff027ce3))
- automatically discover global config fallbacks by **Chris & Mike** ([1815e70](https://github.com/neverinfamous/memory-journal-mcp/commit/1815e7073277473b6bba879913d3e4c73bc19a45))
- implement staleness and commit grouping resources by **Chris & Mike** ([b960eb0](https://github.com/neverinfamous/memory-journal-mcp/commit/b960eb0c4ff5d7d180fe38349c50a389a6225661))
- pre-warmed worker pool with lifecycle management by **Chris & Mike** ([0a4d93f](https://github.com/neverinfamous/memory-journal-mcp/commit/0a4d93fb723aea6938c359eb1d49e4f77cc8d167))
- implement phase 2e and 3 of git commit history plan by **Chris & Mike** ([ce003c4](https://github.com/neverinfamous/memory-journal-mcp/commit/ce003c43e1c8045598b84c85b61611bf7aef6cd6))
- implement commit-enriched session summaries and fix flaky test by **Chris & Mike** ([eda39c0](https://github.com/neverinfamous/memory-journal-mcp/commit/eda39c0a90708ab928c5aed0003e8e85756c980e))
- implement dual-instruction strategy for Code Mode reliability by **Chris & Mike** ([ec523cd](https://github.com/neverinfamous/memory-journal-mcp/commit/ec523cd61caa6a3fbf2b8e4b17027b80fa83bad2))
- inject projectName into cross-project insights by **Chris & Mike** ([3e5329d](https://github.com/neverinfamous/memory-journal-mcp/commit/3e5329d61be71da53487db84c6ec0e4d00e83554))
- inject projectName into tool outputs by **Chris & Mike** ([ef9ba9b](https://github.com/neverinfamous/memory-journal-mcp/commit/ef9ba9ba4be772ce1e649db4b9664dcb591610c0))
- promote string-to-number coercion globally to interceptor by **Chris & Mike** ([2f7b956](https://github.com/neverinfamous/memory-journal-mcp/commit/2f7b956ef6ce85e05246f07252b21f630f0df970))
- add Workflow 6 Test Artifact Cleanup to journal-optimizer by **Chris & Mike** ([83dffae](https://github.com/neverinfamous/memory-journal-mcp/commit/83dffae28f33ff4f69d250a526d6e90d392c59c8))
- add context bloat warning and fix markdown tables by **Chris & Mike** ([6d1490b](https://github.com/neverinfamous/memory-journal-mcp/commit/6d1490bf2c5c5ec5f0cfee15ab3f7bbdf590931a))
- anti-hallucination templates for entry creation and session summaries by **Chris & Mike** ([63f9b9c](https://github.com/neverinfamous/memory-journal-mcp/commit/63f9b9ce03e6c807d47dd3f04ac6bc326c9fd6c7))
- surface memory://briefing via get_briefing tool inside Code Mode by **Chris & Mike** ([39ec14f](https://github.com/neverinfamous/memory-journal-mcp/commit/39ec14f3ea8e879a059cd1039ee7121204ccbeae))
- add getProject hallucination alias for smoother execution by **Chris & Mike** ([583d66e](https://github.com/neverinfamous/memory-journal-mcp/commit/583d66e768fc608a08726663b7e7b23b224365a6))
- auto_version opt-in for expected_version auto-population by **Chris & Mike** ([ea0d29a](https://github.com/neverinfamous/memory-journal-mcp/commit/ea0d29a120d6b9c2d6e2b5f2a463d201ba39ac89))
- implement Sandbox Wrapper Pattern for Code Mode by **Chris & Mike** ([ea1dcf1](https://github.com/neverinfamous/memory-journal-mcp/commit/ea1dcf19dfde6508fd5d3b543ee5237bb7e76456))
- implement 11 code mode optimizations by **Chris & Mike** ([c83939e](https://github.com/neverinfamous/memory-journal-mcp/commit/c83939ebb1c4519b67a9110671f9d2fb4b21e165))
- automate documented server instruction gotchas by **Chris & Mike** ([3f328b3](https://github.com/neverinfamous/memory-journal-mcp/commit/3f328b354a8e531a22b49bae71e3da5ec2011bc5))
- add scheduled report delivery and webhook support by **Chris & Mike** ([c6d7f9b](https://github.com/neverinfamous/memory-journal-mcp/commit/c6d7f9b93bfc89019909091eb3f5e09655443b82))
- inject explicit project_number template into session summary prompts by **Chris & Mike** ([5faf3f2](https://github.com/neverinfamous/memory-journal-mcp/commit/5faf3f2165d641b764e5993e087eb70d21b9ee0d))
- implement resources/subscribe capability with explicit security boundaries and update documentation by **Chris & Mike** ([d9561b5](https://github.com/neverinfamous/memory-journal-mcp/commit/d9561b598747ff7b592c09b754ba1ae6c4146237))
- implement database encryption support with SQLCipher and DB_ENCRYPTION_KEY by **Chris & Mike** ([5bfa17d](https://github.com/neverinfamous/memory-journal-mcp/commit/5bfa17d51e1490bad57822eb0ea2f8c21b358929))
- add --dump-config and config validation aggregation by **Chris & Mike** ([477fac6](https://github.com/neverinfamous/memory-journal-mcp/commit/477fac6a2525907eabfc7b07c17d9d85fae3ab14))
- implement configuration file resolver and sync documentation parity by **Chris & Mike** ([a88dd69](https://github.com/neverinfamous/memory-journal-mcp/commit/a88dd69226b67fabb119f7bdf7157806e4132141))
- implement graduated 3-stage data lifecycle by **Chris & Mike** ([12d4362](https://github.com/neverinfamous/memory-journal-mcp/commit/12d4362c91aba14d4011a685b614f516cc8c2a8b))
- add dry-run and exclude-tags configuration by **Chris & Mike** ([03becff](https://github.com/neverinfamous/memory-journal-mcp/commit/03becff7694bfd02dd7a3b91d1d5df1b30e5e675))
- implement metrics persistence and synchronize documentation tool counts by **Chris & Mike** ([d64c145](https://github.com/neverinfamous/memory-journal-mcp/commit/d64c145478567f08bb30e877bbd0d4aab3facf1c))
- add prometheus /metrics export functionality by **Chris & Mike** ([b8e0351](https://github.com/neverinfamous/memory-journal-mcp/commit/b8e03515135c9778d82c0299e196539140f7e362))
- add per-tool latency percentile tracking (p50/p95/p99) by **Chris & Mike** ([23ee4c2](https://github.com/neverinfamous/memory-journal-mcp/commit/23ee4c2d3500cce2d3cc20b9eba7c54f4b6faffe))
- implement author alias management and retro-consolidation tools by **Chris & Mike** ([7b2087d](https://github.com/neverinfamous/memory-journal-mcp/commit/7b2087d7e5bac541e1a2e96d179b3f3ee1142c58))
- add mj-mcp-optimize skill for Code Mode internals by **Chris & Mike** ([6471aca](https://github.com/neverinfamous/memory-journal-mcp/commit/6471aca6b88857642b971f2c67cef21bf48996bf))
- add cross_team_search tool and dynamic additional team DBs configuration by **Chris & Mike** ([dfbe862](https://github.com/neverinfamous/memory-journal-mcp/commit/dfbe86237bfdc0e54625c61a007476ff910a11df))
- implement real-time resources/subscribe support for team and flag resources by **Chris & Mike** ([5afea6d](https://github.com/neverinfamous/memory-journal-mcp/commit/5afea6d79967e43c448a26e7e899afef3d0afbfb))
- add team list/search project method aliases by **Chris & Mike** ([4aaa390](https://github.com/neverinfamous/memory-journal-mcp/commit/4aaa390a183c5223db1e7eb32e83d1c048b14dd4))
- add rate limit resource and passive header capture by **Chris & Mike** ([9a67de1](https://github.com/neverinfamous/memory-journal-mcp/commit/9a67de1937d392d3ebac159b55887812cb4a83e4))
- add safe sleep and setTimeout aliases to vm sandbox by **Chris & Mike** ([8d4fbb3](https://github.com/neverinfamous/memory-journal-mcp/commit/8d4fbb306f0a44c9663e5b4eea550e0af5677d1d))
- implement fuzzy search fallback and swappable vector models by **Chris & Mike** ([2c01b17](https://github.com/neverinfamous/memory-journal-mcp/commit/2c01b17416e0cef297eb888ee7c45ac6f3599cf2))
- complete implementations for migrations, documentation audits, and history e2e testing by **Chris & Mike** ([e187a80](https://github.com/neverinfamous/memory-journal-mcp/commit/e187a80e18aad63141478f8ea968d51c23600f46))
- add composite and partial performance indexes to schema by **Chris & Mike** ([f73da9f](https://github.com/neverinfamous/memory-journal-mcp/commit/f73da9f6393ebcb91f21a857901f69cdf97679c5))
- implement consistent project number validation, fallback resolution, and boundary safety across core & team tools by **Chris & Mike** ([8a1fc50](https://github.com/neverinfamous/memory-journal-mcp/commit/8a1fc5054839e823220ef80fa7e8cbb4d9ade6df))
- implement keyset cursor pagination by **Chris & Mike** ([ce47f46](https://github.com/neverinfamous/memory-journal-mcp/commit/ce47f46cc7d05d7605f6ad6c1cfccbef3c0fb3bb))
- implement batch operations for core and team databases by **Chris & Mike** ([51676e7](https://github.com/neverinfamous/memory-journal-mcp/commit/51676e72ce6c75ca855ee638ce47e9f1017d8c38))

### Bug Fixes

- mock transformers in CLI unit test and resolve remaining CodeQL alerts by **Chris LeRoux** ([70816e8](https://github.com/neverinfamous/memory-journal-mcp/commit/70816e815055e9bbd31aae3e58823805ff96f4ad))
- align pnpm v11 workspace config and resolve CodeQL findings by **Chris LeRoux** ([1429cf1](https://github.com/neverinfamous/memory-journal-mcp/commit/1429cf141d5c2b5138f906f4ac83bfb827b63075))
- use mailmap-aware author placeholders and map legacy author name by **Chris LeRoux** ([05a809c](https://github.com/neverinfamous/memory-journal-mcp/commit/05a809c7ef1cfc2ae483be0c1708ec574b8932b6))
- deduplicate DatabaseAdapter and fix CLI IO/project config resolution by **Chris & Mike** ([5dd2d6a](https://github.com/neverinfamous/memory-journal-mcp/commit/5dd2d6af94d41f46f3679938d348aab7e98e1b75))
- require exp claim on OAuth tokens and log resource URI by **Chris & Mike** ([849fb53](https://github.com/neverinfamous/memory-journal-mcp/commit/849fb53346da2938e42052f3ec6f319a86b8c485))
- declare dotenv/picocolors and verify vendored deps in sync-vendor by **Chris & Mike** ([e430fad](https://github.com/neverinfamous/memory-journal-mcp/commit/e430fad15d9f322b39666b75e79c55820934b3e0))
- use pnpm 11 and copy .pnpmfile.cjs so frozen install works by **Chris & Mike** ([e1e2ffb](https://github.com/neverinfamous/memory-journal-mcp/commit/e1e2ffb546cb86b8a7ca1391ba2d5bcd754e0958))
- heal MCP server guardrails, aliases, and error handlers by **Chris & Mike** ([d41e747](https://github.com/neverinfamous/memory-journal-mcp/commit/d41e747e2cf4a789a321ce6c599b7d16372604f9))
- show and resolve registry project_number in load-briefing instead of list position by **Chris & Mike** ([7bf5f0a](https://github.com/neverinfamous/memory-journal-mcp/commit/7bf5f0aa599a5ff32d48e7fdcbb458393e1d93d8))
- heal valid string literal preservation and cross-group aliases by **Chris & Mike** ([f471da8](https://github.com/neverinfamous/memory-journal-mcp/commit/f471da809389cb64b62b4303fbed0fe385db03ca))
- heal fs and path import tdz reference error by **Chris & Mike** ([c1a87b1](https://github.com/neverinfamous/memory-journal-mcp/commit/c1a87b1c3ba761d742f3df0309bd0002780ba45b))
- heal dynamic mcp imports, execute unwrapping, and prompt synthesis by **Chris & Mike** ([bcf2441](https://github.com/neverinfamous/memory-journal-mcp/commit/bcf2441f64c01f968b25f5129c0caaabe40a072c))
- heal sqlite and db schema introspection and help methods by **Chris & Mike** ([fb0fab9](https://github.com/neverinfamous/memory-journal-mcp/commit/fb0fab9ae7917d627ebc3b536bf0e6f6d53072f7))
- heal dynamic import and safe fs stat inspections by **Chris & Mike** ([9674d4c](https://github.com/neverinfamous/memory-journal-mcp/commit/9674d4c5c8fdd81bd390041701411ac6720dd7a5))
- heal JSON payloads, updateMemory globals, and method help introspection by **Chris & Mike** ([e853029](https://github.com/neverinfamous/memory-journal-mcp/commit/e853029c84a7d8857ba738a03494db42880f93f9))
- resolve strict lint rules on string coercion in entry commands and codemode by **Chris & Mike** ([62770e4](https://github.com/neverinfamous/memory-journal-mcp/commit/62770e4bb1b51ac6a8d87b7ac1b511dfba444ef9))
- heal agent-id resource template alias resolution by **Chris & Mike** ([69e09e5](https://github.com/neverinfamous/memory-journal-mcp/commit/69e09e5d61fa16c793c4148b42ee14220c52109c))
- refine workspace keyword aliases to prevent false-positive tag matches by **Chris & Mike** ([e83371f](https://github.com/neverinfamous/memory-journal-mcp/commit/e83371f568013e431b4b8a93359226affd955a14))
- satisfy strict eslint rules for schema auto-resolution by **Chris & Mike** ([c590d1d](https://github.com/neverinfamous/memory-journal-mcp/commit/c590d1d5a7c0643798158f90c6fcd23713d1cc00))
- maintain fs write security guardrails while preserving healing by **Chris & Mike** ([1124d96](https://github.com/neverinfamous/memory-journal-mcp/commit/1124d9616b7fbbc19e69b485191a6e847e340431))
- resolve logged agent issues from logs/agent-issues.jsonl by **Chris & Mike** ([46dbe8f](https://github.com/neverinfamous/memory-journal-mcp/commit/46dbe8f8456768351063608e867c220e5d4456c9))
- auto-heal better-sqlite3 and child_process execution hallucinations in Code Mode by **Chris & Mike** ([b8610e0](https://github.com/neverinfamous/memory-journal-mcp/commit/b8610e043a9946a2ebf9403bb7e1ab1b39454a9c))
- auto-heal raw SQL queries and database tool hallucinations into Code Mode calls by **Chris & Mike** ([717fe21](https://github.com/neverinfamous/memory-journal-mcp/commit/717fe21fe99e5b9c29516cffe31d5626df750f93))
- unescape backtick to restore missing adversarial security audit prompt by **Chris & Mike** ([26ccab6](https://github.com/neverinfamous/memory-journal-mcp/commit/26ccab69b7c07144373ebf4bff0da675b74b01cd))
- restore adversarial code quality prompt syntax and apply performant search method without breaking template literals by **Chris & Mike** ([5ebc0d1](https://github.com/neverinfamous/memory-journal-mcp/commit/5ebc0d19309503c582447eac3e47d394ef94118c))
- auto-heal FTS5 corruption during AutoPrune lifecycle operations by **Chris & Mike** ([3687f2a](https://github.com/neverinfamous/memory-journal-mcp/commit/3687f2a9e5131ba5170da9be85cd035a08217626))
- add singleton and factory shims for MemoryJournal.getInstance anti-hallucination guardrails by **Chris & Mike** ([745a72c](https://github.com/neverinfamous/memory-journal-mcp/commit/745a72c6ae430a96ecf906d3749831139af01a13))
- harden stale lock directory cleanup against Windows EPERM errors by **Chris & Mike** ([626e3af](https://github.com/neverinfamous/memory-journal-mcp/commit/626e3af33dce0425ab7dde3ab24818f76888e79d))
- add autonomous prompt and resource healing fallbacks by **Chris & Mike** ([8c6ad34](https://github.com/neverinfamous/memory-journal-mcp/commit/8c6ad34dff504a86574b9aee2c449ceecd3dd3e6))
- reject missing code parameter properly in execute_code handler by **Chris & Mike** ([7a5d3b3](https://github.com/neverinfamous/memory-journal-mcp/commit/7a5d3b3487de6135fd4af16635ddd42039cf1133))
- heal CLI option aliases, resource tool fallbacks, and codemode normalizer by **Chris & Mike** ([8748e5a](https://github.com/neverinfamous/memory-journal-mcp/commit/8748e5ab102977cda818acd8effe4adca51930dc))
- standardize http session error status codes by **Chris & Mike** ([e3cf9cb](https://github.com/neverinfamous/memory-journal-mcp/commit/e3cf9cb8692bbfa6941aaceecc7d066a2fb43302))
- resolve test failures caused by test middleware offsets and HTTP 405 vs 400 status codes by **Chris & Mike** ([5fdeb0c](https://github.com/neverinfamous/memory-journal-mcp/commit/5fdeb0c553bf3d4eafe9a3b4659ff575208d4f0b))
- resolve TS4111 typecheck errors for auth subject index signatures by **Chris & Mike** ([223f16f](https://github.com/neverinfamous/memory-journal-mcp/commit/223f16f7c687293273a61a91f5a8dfd1f9dac805))
- resolve lint errors in legacy SSE and http index server transports by **Chris & Mike** ([86538d1](https://github.com/neverinfamous/memory-journal-mcp/commit/86538d19620a5716875651a46ed925732b5b9eca))
- resolve progressToken extraction for progress notifications by **Chris & Mike** ([29e1cb9](https://github.com/neverinfamous/memory-journal-mcp/commit/29e1cb9dd491e7d54fd47203eb043215456e6432))
- resolve strict boolean and return type linting errors by **Chris & Mike** ([4024a45](https://github.com/neverinfamous/memory-journal-mcp/commit/4024a45ff9f16f82e9acc5d64c893ef060f0acb9))
- resolve tool registration any cast and deprecated rule by **Chris & Mike** ([358fe0e](https://github.com/neverinfamous/memory-journal-mcp/commit/358fe0ebb6e95425c04d3f24a6d46072e1458f68))
- align tool registration types with MCP v2 SDK by **Chris & Mike** ([11f8e8d](https://github.com/neverinfamous/memory-journal-mcp/commit/11f8e8dad90695b7b293fa0c47dfd056603676f1))
- fix typo in processOperation handler type definition by **Chris & Mike** ([94ad64d](https://github.com/neverinfamous/memory-journal-mcp/commit/94ad64d56ef31e10e8536c8d51d89b1126f9c43c))
- add process_operation sandbox function to heal hallucinated code mode calls by **Chris & Mike** ([34c52ec](https://github.com/neverinfamous/memory-journal-mcp/commit/34c52ec1be23a0ce95b8b197d11cf982e2db3748))
- type check fix for ALIASED_EXECUTE_CODE_NAMES in tool registration by **Chris & Mike** ([cdc8f52](https://github.com/neverinfamous/memory-journal-mcp/commit/cdc8f528942d79865af6098716b3a51bb98292e4))
- heal empty code payload and add mysql_execute_code tool alias by **Chris & Mike** ([4ecff5a](https://github.com/neverinfamous/memory-journal-mcp/commit/4ecff5af77db90be8779b5ac71502fad64eb390d))
- auto-heal missing code parameter and empty payloads by **Chris & Mike** ([119c363](https://github.com/neverinfamous/memory-journal-mcp/commit/119c3636a1d44143fd1ef0a9046c61b88729187f))
- remove deprecated pnpm field and npm_config_interactive env var by **Chris & Mike** ([2b05385](https://github.com/neverinfamous/memory-journal-mcp/commit/2b05385e3cfc7e79a259a782d0003b1f137acec4))
- add scope mappings for mj_core_ and mj_admin_ prefixed tools by **Chris & Mike** ([c83e29c](https://github.com/neverinfamous/memory-journal-mcp/commit/c83e29c85a3fe224ce79ebcef5e66b3db43b3b0f))
- intercept hallucinated mj_ tool names and harden test suite by **Chris & Mike** ([4a271eb](https://github.com/neverinfamous/memory-journal-mcp/commit/4a271eb2fc88e03baa3064fbb5baeca787265c75))
- harden proxy result unwrapping and add fetch/namespace anti-hallucination shims by **Chris & Mike** ([99e03db](https://github.com/neverinfamous/memory-journal-mcp/commit/99e03dbc3216dfb7641200bff1cf1a243f463516))
- correct failed result array proxy and fix security test auto-healing bypasses by **Chris & Mike** ([44ee6dd](https://github.com/neverinfamous/memory-journal-mcp/commit/44ee6dd1809a5a245e7b000f37f424f4cb0a0e18))
- prefix unused m parameter with underscore in handler regex replacers by **Chris & Mike** ([1d1a826](https://github.com/neverinfamous/memory-journal-mcp/commit/1d1a826797aab66bd13f0137eea6d34988ee91ca))
- fix require-yield eslint rule in empty generator iterator by **Chris & Mike** ([06e65e8](https://github.com/neverinfamous/memory-journal-mcp/commit/06e65e83f505b6ec3e841821e8fd25798532db6b))
- resolve eslint no-empty-function lint error in result proxy by **Chris & Mike** ([43090b3](https://github.com/neverinfamous/memory-journal-mcp/commit/43090b31da2cbcb526faf538c75465421f47805b))
- implement multi-layer anti-hallucination & auto-healing guardrails by **Chris & Mike** ([817d3a7](https://github.com/neverinfamous/memory-journal-mcp/commit/817d3a76f36f0f407c57d2c38d1a652cb5b53682))
- harden parameter schemas and anti-hallucination instruction guardrails by **Chris & Mike** ([be5f1a9](https://github.com/neverinfamous/memory-journal-mcp/commit/be5f1a9fc250bf2a8fe9150e4813cce69ce72684))
- preserve missing code validation error when code parameter and context payload are absent by **Chris & Mike** ([968a878](https://github.com/neverinfamous/memory-journal-mcp/commit/968a878a4aedd43975f383adce0bc9f38d8b6fc5))
- remove unused eslint-disable comments in handler by **Chris & Mike** ([167ea9f](https://github.com/neverinfamous/memory-journal-mcp/commit/167ea9fac3986ce37563744143e9f6aed6f9f08c))
- satisfy eslint dot-notation and typescript strict indexed access by **Chris & Mike** ([8390bfd](https://github.com/neverinfamous/memory-journal-mcp/commit/8390bfd9a8c8558725fd42ae0946d7ad8b612d99))
- resolve TS4111 indexed property access in execution code handler by **Chris & Mike** ([0b99076](https://github.com/neverinfamous/memory-journal-mcp/commit/0b99076f757a5dcea19c1af22bab1bb9c3a6e3a1))
- heal failed result property access and missing code auto-healing by **Chris & Mike** ([e1c9576](https://github.com/neverinfamous/memory-journal-mcp/commit/e1c95762696d09711f0347cb23b6fac274886a4a))
- heal project method/property hallucinations and clarify security hint by **Chris & Mike** ([05704fe](https://github.com/neverinfamous/memory-journal-mcp/commit/05704fea120b0f7cd7e301814ed93a5b2b64a66c))
- disable clean in tsup config to prevent EBUSY crashes on Windows by **Chris & Mike** ([74fce41](https://github.com/neverinfamous/memory-journal-mcp/commit/74fce41279d43e35a04518648b64bd316b37270e))
- correct project breakdown instructions and schema descriptions to prevent workspace id misallocations by **Chris & Mike** ([d8536c9](https://github.com/neverinfamous/memory-journal-mcp/commit/d8536c94d3b6e274b08ad03f1054c1edc23ec4c2))
- normalize security regexes and update auth scope mappings by **Chris & Mike** ([f35437c](https://github.com/neverinfamous/memory-journal-mcp/commit/f35437c612a9329de067751090bf05a64e28a5c2))
- update codemode process security check to use process.cwd by **Chris & Mike** ([3a01a22](https://github.com/neverinfamous/memory-journal-mcp/commit/3a01a22cdc21ac5d959c394b7004b513a353d125))
- resolve ESLint no-unsafe-assignment error in project-tools by **Chris & Mike** ([59b7eb7](https://github.com/neverinfamous/memory-journal-mcp/commit/59b7eb722608a8ba98c28671c6156664eaf6894c))
- add dotted tool fallback handlers and enhance project lookup by number by **Chris & Mike** ([7f5aa54](https://github.com/neverinfamous/memory-journal-mcp/commit/7f5aa540a2792f20313558bc98828e1b08ebc469))
- revert dozzle version to latest to prevent drift by **Chris & Mike** ([36ce0fd](https://github.com/neverinfamous/memory-journal-mcp/commit/36ce0fd05d345838eb7e7610239990ef4757f841))
- satisfy strict ESLint rules for JSON string pre-parsing by **Chris & Mike** ([a522162](https://github.com/neverinfamous/memory-journal-mcp/commit/a522162c6584f329fc77ff2c88e0d28f3faa340f))
- enhance auto-healing for process.env, JSON strings, CLI flags, and worker errors by **Chris & Mike** ([8d38d43](https://github.com/neverinfamous/memory-journal-mcp/commit/8d38d43fbdc28186d85700d4d107fef79ba00f35))
- surface sanitized runtime errors and refine security string stripping by **Chris & Mike** ([28117af](https://github.com/neverinfamous/memory-journal-mcp/commit/28117afbcb9c7d55fe5659d708cc95c5e930dea4))
- fix check-unassigned-entries script decryption key mapping and schema drift by **Chris & Mike** ([73ad326](https://github.com/neverinfamous/memory-journal-mcp/commit/73ad326998850dea49f6c8bb895b81c1e836f1b5))
- preserve MAX_QUERY_LIMIT validation contract for explicit limit bounds by **Chris & Mike** ([a949b84](https://github.com/neverinfamous/memory-journal-mcp/commit/a949b842792650f46afb1b3c250cee6bc50b5f15))
- heal Code Mode hallucination edge cases and limit validation by **Chris & Mike** ([9a63526](https://github.com/neverinfamous/memory-journal-mcp/commit/9a63526ece67139517bcb7c961421dd5bd8e8971))
- preserve import statements for security validation and handle import syntax errors by **Chris & Mike** ([87271f4](https://github.com/neverinfamous/memory-journal-mcp/commit/87271f4594f55bf14aa8d96045103e46afb97d9b))
- render journal status row in briefing by **Chris & Mike** ([21c0e3f](https://github.com/neverinfamous/memory-journal-mcp/commit/21c0e3f7548819739e6fd6042913797d9545b60f))
- block proxy mutations on groupProxyWrapped to prevent prototype pollution by **Chris & Mike** ([cba39cd](https://github.com/neverinfamous/memory-journal-mcp/commit/cba39cd088770231c4c4dd1e67d6dd46d214c5ab))
- preserve non-mcp require and import statements for security validation by **Chris & Mike** ([300f1cb](https://github.com/neverinfamous/memory-journal-mcp/commit/300f1cb02053fca1d7ee3ae881c46ced3cfe38fc))
- enhance missing project_number resolution errors and add memory://agent-id resource alias by **Chris & Mike** ([2799c6d](https://github.com/neverinfamous/memory-journal-mcp/commit/2799c6d8fc9293a2031e0b47c174a0e7c1e8e3e6))
- auto-heal imports requires group function calls and globalThis hallucinations by **Chris & Mike** ([cc7f64f](https://github.com/neverinfamous/memory-journal-mcp/commit/cc7f64fe63442ccbb542a95322f696abe6ccb6eb))
- correct openmetrics port 9466→9465 to match --metrics-port in mcp_config.json by **Chris & Mike** ([102be91](https://github.com/neverinfamous/memory-journal-mcp/commit/102be91d8ca858466c3a268b1435ed5f1987f149))
- resolve lint type assertions and dynamic property deletion by **Chris & Mike** ([29663d7](https://github.com/neverinfamous/memory-journal-mcp/commit/29663d722202344aeaf5a3b44ca55f4dace7e908))
- restore input declaration and resolve lint deprecation warnings by **Chris & Mike** ([f27d498](https://github.com/neverinfamous/memory-journal-mcp/commit/f27d498a348b81194ec844e9c59dbf3fc1163de6))
- heal missing code parameter and handle raw strings and parameter aliases by **Chris & Mike** ([ed54020](https://github.com/neverinfamous/memory-journal-mcp/commit/ed540200f3cd2504437ff352f286b50195c3b154))
- heal agent hallucinations and update workflow validation by **Chris & Mike** ([cb89390](https://github.com/neverinfamous/memory-journal-mcp/commit/cb893903049fbc0cee3dc21c08a492d05e418a3d))
- optimize MCP tool resolution and anti-hallucination guardrails by **Chris & Mike** ([5e61416](https://github.com/neverinfamous/memory-journal-mcp/commit/5e6141635245d7464ea868d9902e1823f13c70e5))
- satisfy strict boolean expression rules in handler.ts by **Chris & Mike** ([0852b26](https://github.com/neverinfamous/memory-journal-mcp/commit/0852b26260379d9db464df7df59d03153bf1a568))
- auto-heal raw markdown payloads and enrich syntax errors in Code Mode by **Chris & Mike** ([28c3b65](https://github.com/neverinfamous/memory-journal-mcp/commit/28c3b655279afd3195ade87dc8affdece1a3abfe))
- enforce MAX_QUERY_LIMIT validation on out-of-bounds limit parameters by **Chris & Mike** ([9a18b00](https://github.com/neverinfamous/memory-journal-mcp/commit/9a18b0070dd0125a1f7e4cdb209f9f48655302f6))
- preserve security-sensitive keywords during string literal stripping by **Chris & Mike** ([b5a4087](https://github.com/neverinfamous/memory-journal-mcp/commit/b5a40879fa3c1e22e7bd9b028bfa5595f25d7bee))
- optimize code mode anti-hallucination guardrails and security scanning by **Chris & Mike** ([565cec2](https://github.com/neverinfamous/memory-journal-mcp/commit/565cec27a6ae884ffebe6029dc587a0672c15b9b))
- support project_number filtering in getRecentEntries by **Chris & Mike** ([0e880dc](https://github.com/neverinfamous/memory-journal-mcp/commit/0e880dc705ff7ef33244b4193cc6d56f7941f8b7))
- forward projectNumber and workspaceId in DatabaseAdapter getRecentEntries and fix optimizer prompt template literal by **Chris & Mike** ([a14a725](https://github.com/neverinfamous/memory-journal-mcp/commit/a14a725096e43d92c73958e48b9d4f0003f90993))
- optimize MCP server and add anti-hallucination guardrails by **Chris & Mike** ([f9a3fee](https://github.com/neverinfamous/memory-journal-mcp/commit/f9a3fee211972765c568cffce84c69331f574043))
- fix Commander option flags syntax for summary and project aliases by **Chris & Mike** ([8bbbb1f](https://github.com/neverinfamous/memory-journal-mcp/commit/8bbbb1f2b421716fc715265f5c600294662dcac2))
- optimize MCP server & add anti-hallucination guardrails by **Chris & Mike** ([94d00c7](https://github.com/neverinfamous/memory-journal-mcp/commit/94d00c7574670547c1060c251fe9fc9da0d0a799))
- pass ids to run method for hard deletes by **Chris & Mike** ([71ce90b](https://github.com/neverinfamous/memory-journal-mcp/commit/71ce90beebd1593e266bd9992cdb1f502f6f348c))
- pass missing IDs parameter to sqlite run method during hard delete by **Chris & Mike** ([224398b](https://github.com/neverinfamous/memory-journal-mcp/commit/224398bb0f4a27b81ae85bb7f91107c02d17728a))
- update mj-datadog-unified image to 7.81.2 by **Chris & Mike** ([1c9c8bd](https://github.com/neverinfamous/memory-journal-mcp/commit/1c9c8bd1a9486cb4fbe8c0a8d741bd20379ac02f))
- update grafana healthcheck to use curl and remove broken distroless healthchecks by **Chris & Mike** ([97949f3](https://github.com/neverinfamous/memory-journal-mcp/commit/97949f3cf4458ade9f14dd74ddfe47a4acd6e9c6))
- add cli script alias for pnpm tsx execution by **Chris & Mike** ([9fbf1b2](https://github.com/neverinfamous/memory-journal-mcp/commit/9fbf1b2a27d78fcea9bdf0d57c5b825c53e9d98e))
- heal agent hallucinations for missing globals, parameter mappings, and cli flag aliases by **Chris & Mike** ([d7fecc5](https://github.com/neverinfamous/memory-journal-mcp/commit/d7fecc5a45d79a548d66cef71e2de4cf731d2bf1))
- optimize worker sandbox shims and prompt guardrails to heal agent hallucinations by **Chris & Mike** ([e707489](https://github.com/neverinfamous/memory-journal-mcp/commit/e707489ebb6281d2816d9b191b61b89f3811a3aa))
- align 5 MCP prompts with current lib-agent-exec and commit.ts infrastructure by **Chris & Mike** ([ca69dd3](https://github.com/neverinfamous/memory-journal-mcp/commit/ca69dd3cdeaeee84712cc8065b85d5e6b75c4fe4))
- harden workspace resolver against hallucinated project numbers by **Chris & Mike** ([f96e122](https://github.com/neverinfamous/memory-journal-mcp/commit/f96e1221007f90a3565e8fc554eac64c9bf2bd73))
- validate explicit project_number against registry to prevent ghost projects by **Chris & Mike** ([c6eac53](https://github.com/neverinfamous/memory-journal-mcp/commit/c6eac530fd518cc367df671e7f920c1aff1c96ee))
- resolve metrics port validation, schema defaults, and logger typing by **Chris & Mike** ([b3f9045](https://github.com/neverinfamous/memory-journal-mcp/commit/b3f9045876f942ccb91b44b3adbbe647f5c5195f))
- resolve E2E timeouts and metrics port collisions by **Chris & Mike** ([462a4b3](https://github.com/neverinfamous/memory-journal-mcp/commit/462a4b3be8af79b19b205a99415ccbb539c239f0))
- use type-safe toStr helper in healAgentHallucinations by **Chris & Mike** ([f1b03b1](https://github.com/neverinfamous/memory-journal-mcp/commit/f1b03b135d1e41758218c95eacd16d7691697590))
- resolve ESLint strict-boolean, base-to-string, and dynamic-delete rules by **Chris & Mike** ([0d68db7](https://github.com/neverinfamous/memory-journal-mcp/commit/0d68db75cf1243af9db031140af12cf5c2971df1))
- type assertion for function calls on shimMj group objects by **Chris & Mike** ([109884b](https://github.com/neverinfamous/memory-journal-mcp/commit/109884ba18b6f1f84c6d44e79a0ad9d38d08bf5c))
- import resolveProjectContext in batch-tools.ts by **Chris & Mike** ([28a74dc](https://github.com/neverinfamous/memory-journal-mcp/commit/28a74dc344808ed342a623e9a03990adbd19255c))
- enforce strict project resolution and tag alias matching to eliminate unassigned entries by **Chris & Mike** ([b1b8b78](https://github.com/neverinfamous/memory-journal-mcp/commit/b1b8b789f3904f54a84b98ac635030c92376d0d1))
- isolate test config resolution and fix tag casing in entry type healing by **Chris & Mike** ([9fb9b7f](https://github.com/neverinfamous/memory-journal-mcp/commit/9fb9b7feeb98f0b7071766557db5652b6ea7065a))
- eliminate unassigned journal entries and isolate test config by **Chris & Mike** ([964c298](https://github.com/neverinfamous/memory-journal-mcp/commit/964c29808d9956da3c550ed41e5110aba2f94dd8))
- build worker-script to dist/ in worker-sandbox.test.ts by **Chris & Mike** ([00ced67](https://github.com/neverinfamous/memory-journal-mcp/commit/00ced67cbdbe0bf4b5865f24bce177d76e342ce6))
- force fresh compilation of worker-script.ts in worker-sandbox.test.ts by **Chris & Mike** ([82d5d7e](https://github.com/neverinfamous/memory-journal-mcp/commit/82d5d7e394b5faa186bec9151df16cbf14b99811))
- add global sandbox aliases and param fallback handling by **Chris & Mike** ([586b86f](https://github.com/neverinfamous/memory-journal-mcp/commit/586b86fcb9f4efb50c736da979e50e2ba5e13c77))
- preserve project_number for team tools in param-normalizer and format structured validation errors by **Chris & Mike** ([7f09769](https://github.com/neverinfamous/memory-journal-mcp/commit/7f0976930ced10727592b66a831224a9c54614a4))
- integrate param normalizer into tool registration by **Chris & Mike** ([310f07a](https://github.com/neverinfamous/memory-journal-mcp/commit/310f07ac44c40a0ae8e8595dc22fc9e2b496d9c9))
- resolve workspace and project assignment anomalies and update tests by **Chris & Mike** ([8ca1dcb](https://github.com/neverinfamous/memory-journal-mcp/commit/8ca1dcbd5a6ecaa9f500fe785c76befc519b2de0))
- preserve author parameter in team_create_entry by **Chris & Mike** ([74e60eb](https://github.com/neverinfamous/memory-journal-mcp/commit/74e60ebf59d22c52ab2d9f7d19efd78745415d29))
- resolve typescript-eslint stringification and dynamic delete errors by **Chris & Mike** ([2c2e9ea](https://github.com/neverinfamous/memory-journal-mcp/commit/2c2e9ea5814fc5107f45fe3f3fb779d2ecb63cec))
- harden MCP server against hallucinations and parameter errors by **Chris & Mike** ([2cd3977](https://github.com/neverinfamous/memory-journal-mcp/commit/2cd3977859aa96b4beb66b2e9b70d818cd459f95))
- return structured validation error for invalid keep_count by **Chris & Mike** ([558c5b9](https://github.com/neverinfamous/memory-journal-mcp/commit/558c5b92bb46bce823f5423056558b243c92ee58))
- log tool execution errors to agent-issues.jsonl by **Chris & Mike** ([c2347f7](https://github.com/neverinfamous/memory-journal-mcp/commit/c2347f754490d6e0f63efb759e143bf1da3d6b69))
- use enabled tool in metrics load generator by **Chris & Mike** ([6e659fd](https://github.com/neverinfamous/memory-journal-mcp/commit/6e659fd35a9376669d32ed563d536e8ba5bc146b))
- correct Grafana dashboard metric queries to match Prometheus output by **Chris & Mike** ([1995ead](https://github.com/neverinfamous/memory-journal-mcp/commit/1995ead84960d1c7a8f3472f40c896a80a2b29d9))
- prevent cross-network autodiscovery timeouts by **Chris & Mike** ([c0e3c94](https://github.com/neverinfamous/memory-journal-mcp/commit/c0e3c943594270aca74249895bd3c6dd8ae68528))
- remove count suffix from gauges and correct metrics by **Chris & Mike** ([0fd238b](https://github.com/neverinfamous/memory-journal-mcp/commit/0fd238be66b9cb8f20fb18bca1523535c87ff191))
- isolate infra stack and correct prometheus gauges by **Chris & Mike** ([be5f89c](https://github.com/neverinfamous/memory-journal-mcp/commit/be5f89c8b989f9576e276cde41f7cdac2c7b2caa))
- fix dashboard metric queries mapping for tool calls and errors by **Chris & Mike** ([fc24938](https://github.com/neverinfamous/memory-journal-mcp/commit/fc2493886a2ad3dc01dfbb3011c119d30e0d0f5f))
- make datadog-unified optional in check-status by **Chris & Mike** ([b098cad](https://github.com/neverinfamous/memory-journal-mcp/commit/b098cadd16022af2e83c49b4641b753c2e85e9fb))
- intercept hallucinated methods with dummy tools by **Chris & Mike** ([fa5b8f2](https://github.com/neverinfamous/memory-journal-mcp/commit/fa5b8f2207dbddd1c54723e6ee2bf4fb970f73e6))
- resolve typescript errors in entry.ts error handling by **Chris & Mike** ([24a84e0](https://github.com/neverinfamous/memory-journal-mcp/commit/24a84e027d5c469160e561d8e86d2e458ba883bc))
- safely handle ZodError rendering in updateEntryAction by **Chris & Mike** ([7edd66e](https://github.com/neverinfamous/memory-journal-mcp/commit/7edd66ed530503af49184e6ea43101c41d15b222))
- mandate workspace_id for all entries by **Chris & Mike** ([9274c93](https://github.com/neverinfamous/memory-journal-mcp/commit/9274c93fda77884836725e2dffaeb9355fd87263))
- resolve safe-outputs report-as-issue config for noop by **Chris & Mike** ([03831f1](https://github.com/neverinfamous/memory-journal-mcp/commit/03831f1eb76cdb0a61af9373846343268a423eaf))
- resolve project breakdown names from registry by **Chris & Mike** ([72e2706](https://github.com/neverinfamous/memory-journal-mcp/commit/72e27065759ce7f307ca6af563f01a05d0c5fbd4))
- correctly resolve project names from config registry in statistics, and cleanup scratch file by **Chris & Mike** ([a443469](https://github.com/neverinfamous/memory-journal-mcp/commit/a443469df79ac9fd70fa80543cec59c98016f222))
- align e2e tests with globally enabled tool updates by **Chris & Mike** ([3686abf](https://github.com/neverinfamous/memory-journal-mcp/commit/3686abf556ba08057cf302bd57222dfee3d01206))
- update stale tool count comment in tool-constants.ts by **Chris & Mike** ([bddf7ce](https://github.com/neverinfamous/memory-journal-mcp/commit/bddf7ce07f3faa0dcfc3e271c3058240f7086abe))
- restore optional argsSchema to fix client validation by **Chris & Mike** ([d4c79cc](https://github.com/neverinfamous/memory-journal-mcp/commit/d4c79cc49c06203e4d3ae825221bbd6466347a65))
- patch dynamic context gaps and parameter hallucinations by **Chris & Mike** ([0789f82](https://github.com/neverinfamous/memory-journal-mcp/commit/0789f820252ba712cc7c1fd8db6102233a3bdc26))
- intercept git commit --amend natively by **Chris & Mike** ([72bce2b](https://github.com/neverinfamous/memory-journal-mcp/commit/72bce2be5cba0c905d31a2c5fa59984b115eb751))
- remove hallucinated project_number param in codemode tests by **Chris & Mike** ([e63efc6](https://github.com/neverinfamous/memory-journal-mcp/commit/e63efc64dc69b3bf0d039b2a82abafaa28da263b))
- correct parameter drift in server instructions by **Chris & Mike** ([e6c2a19](https://github.com/neverinfamous/memory-journal-mcp/commit/e6c2a1974ed78cf71f367e8e498f85cc198fba1f))
- synchronize testing prompts with tool map SSoT by **Chris & Mike** ([f4aba0b](https://github.com/neverinfamous/memory-journal-mcp/commit/f4aba0b1cce177dca0b0bb91ac5caa783aa1dcde))
- heal mj.search.entries hallucination via alias by **Chris & Mike** ([d1599e5](https://github.com/neverinfamous/memory-journal-mcp/commit/d1599e5c27cbad711867217f57600a63cb9cb7ca))
- stabilize cli parsing and aliases mapping by **Chris & Mike** ([7b434d0](https://github.com/neverinfamous/memory-journal-mcp/commit/7b434d0d6d78e6164dc7c2f81e154abca7e49b09))
- use __dirname instead of cwd for agent issues log by **Chris & Mike** ([1ff224b](https://github.com/neverinfamous/memory-journal-mcp/commit/1ff224b8984f5184d766a570daada8255e7d9fd7))
- heal missing workspace id assumptions and update vendor lib-agent-exec by **Chris & Mike** ([6dee68b](https://github.com/neverinfamous/memory-journal-mcp/commit/6dee68bef63653b576b7ec0fd8a333271bce0669))
- implement agent hallucination healing interceptor for session command by **Chris & Mike** ([8beb44c](https://github.com/neverinfamous/memory-journal-mcp/commit/8beb44c4461fdffb31c2b3be0ef413da5f4e0c20))
- fix project create --db option fallback ignoring config by **Chris & Mike** ([fbaa747](https://github.com/neverinfamous/memory-journal-mcp/commit/fbaa747079a76a451d92c0bc1704818816e8d499))
- adjust optimize-journal output for graceful copilot fallback and clearer user options by **Chris & Mike** ([01baf6a](https://github.com/neverinfamous/memory-journal-mcp/commit/01baf6a66675b654962a383f9c04eab0c2325168))
- implement mcp-heal rules to prevent agent hallucinations by **Chris & Mike** ([94a2206](https://github.com/neverinfamous/memory-journal-mcp/commit/94a2206a6787e5c087f18556c90dcd8143868740))
- add total unique tags and relationship breakdown to optimize-journal by **Chris & Mike** ([ec42d87](https://github.com/neverinfamous/memory-journal-mcp/commit/ec42d87aecbb42ce3287de1b92411cf11b5d2a46))
- calculate true orphans in briefing metric based on importance threshold by **Chris & Mike** ([9e068b0](https://github.com/neverinfamous/memory-journal-mcp/commit/9e068b0f42b9b6647f50b850f40a93c33f268a71))
- auto-resolve workspaceId from projectNumber in code mode createEntry by **Chris & Mike** ([b36f82a](https://github.com/neverinfamous/memory-journal-mcp/commit/b36f82af78a38f2f8a349e5688b7a8d8692cc708))
- intercept foreign key errors for autonomous agent healing by **Chris & Mike** ([23294f8](https://github.com/neverinfamous/memory-journal-mcp/commit/23294f8ca90080900f186148ee1ad257f285d89e))
- always include importance score and scope journal to active workspace by **Chris & Mike** ([b636af1](https://github.com/neverinfamous/memory-journal-mcp/commit/b636af107bc6df94991d201b46c74eb90c880227))
- accurately scope summary searches to target workspace and sort by timestamp by **Chris & Mike** ([8bda3b5](https://github.com/neverinfamous/memory-journal-mcp/commit/8bda3b5608521bdb0140a84bfc2f5bd92785fbda))
- migrate run-checks.ts from npx to pnpm exec to follow project rules and avoid npm warnings by **Chris & Mike** ([f932d9c](https://github.com/neverinfamous/memory-journal-mcp/commit/f932d9c710b9966b372b3f13ebe517cbbd0248df))
- remove obsolete NPM_CONFIG_INTERACTIVE to prevent npm warnings by **Chris & Mike** ([d5b744d](https://github.com/neverinfamous/memory-journal-mcp/commit/d5b744d1301891ffb5c6b2f0f4ffdd3f31789c39))
- accurately scope entry counts and searches to workspace by **Chris & Mike** ([4ae7396](https://github.com/neverinfamous/memory-journal-mcp/commit/4ae739614eeaaa04d4096de7d4788948b35a7557))
- resolve orphan percentage calculation and empty entries list by **Chris & Mike** ([1b7899e](https://github.com/neverinfamous/memory-journal-mcp/commit/1b7899eb56316c43e63130ce40f0ceca14f92852))
- add mcp-heal guardrails and fix workspace orphan count by **Chris & Mike** ([560bf55](https://github.com/neverinfamous/memory-journal-mcp/commit/560bf55df2aad30616f8c455078afd9f1dc0d08b))
- ensure enough items are fetched before importance filtering by **Chris & Mike** ([62a4c54](https://github.com/neverinfamous/memory-journal-mcp/commit/62a4c547e2dbb87b207b9e5483949b8a1a55bc9e))
- add AUTONOMOUS HEALING prefix to proxy interceptor errors by **Chris & Mike** ([b6ac599](https://github.com/neverinfamous/memory-journal-mcp/commit/b6ac599aa68423e01b0123cc7267ae67807931ee))
- remove debug file artifacts and harden e2e cleanup by **Chris & Mike** ([6ac421d](https://github.com/neverinfamous/memory-journal-mcp/commit/6ac421d93bb3760145dc71750af4726b320af021))
- seamlessly heal node and python eval payloads and support pnpm.cmd intercept by **Chris & Mike** ([57fd05e](https://github.com/neverinfamous/memory-journal-mcp/commit/57fd05eda05d5764c0809b4c8601b85d43d9ef69))
- align orphan counts with workspace scopes by **Chris & Mike** ([deabe80](https://github.com/neverinfamous/memory-journal-mcp/commit/deabe806ffe5419be8f5bf7ad4076abd2f1a420a))
- add autonomous healing dummy command for entry delete hallucination by **Chris & Mike** ([ca359ee](https://github.com/neverinfamous/memory-journal-mcp/commit/ca359eedfe0e23003c4f5d929ab3283a6d7295bb))
- allow fractional days for pruning and clarify table names in gotchas by **Chris & Mike** ([a7c3f4d](https://github.com/neverinfamous/memory-journal-mcp/commit/a7c3f4daa8a8dafe0e73e719b4442a99813d6abb))
- resolve typescript strictness and linting errors in workspace and entry resolution by **Chris & Mike** ([3ac9156](https://github.com/neverinfamous/memory-journal-mcp/commit/3ac9156d9b08e4ea41486881b4572f254b052571))
- resolve workspace and project from cwd by **Chris & Mike** ([9885ef8](https://github.com/neverinfamous/memory-journal-mcp/commit/9885ef8e72888f11c89df70c452099828d6612b6))
- resolve workspace_id split-brain in agent-context by **Chris & Mike** ([8d49f80](https://github.com/neverinfamous/memory-journal-mcp/commit/8d49f802bd688701321392531283d5ec410d51f2))
- resolve unused variable lint error in system interceptor by **Chris & Mike** ([120579f](https://github.com/neverinfamous/memory-journal-mcp/commit/120579f7cd80192c121603e2e23893de9e11631b))
- enforce mcp-heal layer 5 guardrails for missing flags by **Chris & Mike** ([02832c3](https://github.com/neverinfamous/memory-journal-mcp/commit/02832c33837f1d69f3cb77b47639befc3c04ed56))
- add --category alias to entry create and update commands to prevent agent hallucination by **Chris & Mike** ([1bdd2f5](https://github.com/neverinfamous/memory-journal-mcp/commit/1bdd2f5aafc2ef8a64e368402eee2d7eccc8d577))
- add --project-number alias to prevent agent hallucinations by **Chris & Mike** ([5de957b](https://github.com/neverinfamous/memory-journal-mcp/commit/5de957bead30d433a4835a07ad8767274503b690))
- resolve CLI command typecheck and import errors by **Chris & Mike** ([62ed775](https://github.com/neverinfamous/memory-journal-mcp/commit/62ed775c2a599f0bdbfc9fa63b897fa32aa4360f))
- prevent blanket staging in git workflows by **Chris & Mike** ([232c289](https://github.com/neverinfamous/memory-journal-mcp/commit/232c28971712cbc07bf00976068870a3bb00d571))
- add fallback support to config resolver to prevent fatal cli initialization errors by **Chris & Mike** ([e61df9c](https://github.com/neverinfamous/memory-journal-mcp/commit/e61df9c219f3cdf2d520dcf448bbee2a519415fb))
- auto-heal api namespace and arguments hallucinations by **Chris & Mike** ([93cb136](https://github.com/neverinfamous/memory-journal-mcp/commit/93cb136b3fb6d614fbf69264e9a0fa31bc042d4b))
- improve error message for filtered tools by **Chris & Mike** ([d9e467c](https://github.com/neverinfamous/memory-journal-mcp/commit/d9e467c16d66aca5fb9abfe153b57da1ec50c15b))
- correct validation error message to prevent agent hallucinations by **Chris & Mike** ([0691ffa](https://github.com/neverinfamous/memory-journal-mcp/commit/0691ffa1e58b56ea1cc430ee634e0a30150d5434))
- make verify-work lookback argument optional by **Chris & Mike** ([b2a1e19](https://github.com/neverinfamous/memory-journal-mcp/commit/b2a1e19f3af9c22112a24e645cec9776fa47f948))
- heal tool schema, proxy hallucination shapes, and sync interceptor plugins by **Chris & Mike** ([0102ee1](https://github.com/neverinfamous/memory-journal-mcp/commit/0102ee138141de5a66061611b91a7e366b1e511a))
- add native file flags for json arguments to eliminate shell quoting friction by **Chris & Mike** ([25c8eae](https://github.com/neverinfamous/memory-journal-mcp/commit/25c8eae0a22de15ab49a71ef134f8eb44f73c097))
- add help text guardrails to subcommands by **Chris & Mike** ([fc474b2](https://github.com/neverinfamous/memory-journal-mcp/commit/fc474b2f2ec803e8155c30b64659ffb83e1fd57f))
- add flag aliases to commander to prevent agent hallucination errors by **Chris & Mike** ([5401a4c](https://github.com/neverinfamous/memory-journal-mcp/commit/5401a4cdcdb9a56fc6629335a1c575f122a382c1))
- inject project registry map into prompts and resolve strict typescript lint errors by **Chris & Mike** ([993ff06](https://github.com/neverinfamous/memory-journal-mcp/commit/993ff065e2cd6be4a928ec4087b854cb7c3f2a6d))
- skip git history in vitest and resolve TS property access error by **Chris & Mike** ([1ebcd62](https://github.com/neverinfamous/memory-journal-mcp/commit/1ebcd62263f33bb2934a6db4decbda72712c2e9e))
- inject MJ_DB_ENCRYPTION_KEY during backup restoration integrity check by **Chris & Mike** ([f60ffcd](https://github.com/neverinfamous/memory-journal-mcp/commit/f60ffcd7f7331de4ef4f5619083611fd5ada987a))
- resolve global secrets.env from ~/.gemini/config to prevent encryption key misses across workspaces by **Chris & Mike** ([8e7044c](https://github.com/neverinfamous/memory-journal-mcp/commit/8e7044c5f0cae2feab9b249d451deca7272f47ed))
- resolve RelationshipType import errors in entry.ts by **Chris & Mike** ([a6c75de](https://github.com/neverinfamous/memory-journal-mcp/commit/a6c75de6004f5a91693d8159b40ad407aa68714f))
- support stdin for native entry creation and fallback to MJ_DB_ENCRYPTION_KEY by **Chris & Mike** ([37b03fd](https://github.com/neverinfamous/memory-journal-mcp/commit/37b03fd6399cff66da9746b8f0fa7dac0ba911e4))
- heal hallucinated target_id to camelCase targetId for relationships schema by **Chris & Mike** ([f327d4a](https://github.com/neverinfamous/memory-journal-mcp/commit/f327d4a582b4015094d15352df9bac3bd3553d0a))
- auto-normalize hallucinated filter object wrappers by **Chris & Mike** ([1ac4db9](https://github.com/neverinfamous/memory-journal-mcp/commit/1ac4db91bb66652938ca10fdb001417a4b6a5b7f))
- add anti-import hardening to team prompt targets by **Chris & Mike** ([83f21e4](https://github.com/neverinfamous/memory-journal-mcp/commit/83f21e45b03a5ab7d3b1d61153c016a2f2cffe72))
- heal session-summary hallucinated parameters and imports by **Chris & Mike** ([eddd123](https://github.com/neverinfamous/memory-journal-mcp/commit/eddd123a4ebfd793418b6b0f20c10aa8464028a6))
- unescape markdown source files by **Chris & Mike** ([a1b2f30](https://github.com/neverinfamous/memory-journal-mcp/commit/a1b2f300197820a6a3e9d1cae5f9ea065b727e1f))
- schemas missing parameters in TeamCreateEntrySchema by **Chris & Mike** ([68dc842](https://github.com/neverinfamous/memory-journal-mcp/commit/68dc842cfdb535b8ca1e72841a8ee7109cfbc8f3))
- resolve duplicate options and isolate db init by **Chris & Mike** ([ab2519e](https://github.com/neverinfamous/memory-journal-mcp/commit/ab2519e5f0fb265796ee19534a67e4457bcf8300))
- implement missing prompts and resolve isolated test db crashes by **Chris & Mike** ([21cb009](https://github.com/neverinfamous/memory-journal-mcp/commit/21cb009b616427ab816a2621e8ccf6958a30997f))
- add explicit await keywords to update-entry instructions by **Chris & Mike** ([164c270](https://github.com/neverinfamous/memory-journal-mcp/commit/164c2703c82f815ab97b6291d53f2b3afede8a29))
- add missing environment config flags to commander options by **Chris & Mike** ([64ba138](https://github.com/neverinfamous/memory-journal-mcp/commit/64ba1387539e52d55c83849b20167844aa58b7a2))
- update git-audit-trust path and optimize parsing to avoid pipeline errors by **Chris & Mike** ([0d5aed9](https://github.com/neverinfamous/memory-journal-mcp/commit/0d5aed9fbf13521f3ca92be44dd1a0ec510a9dfb))
- add return types to workflow and align team tool progress by **Chris & Mike** ([517d718](https://github.com/neverinfamous/memory-journal-mcp/commit/517d718fada469de6e5da69fbd6e7b43cfb3b98d))
- implement dedicated test db routing and resolve e2e test hangs by **Chris & Mike** ([f68a44c](https://github.com/neverinfamous/memory-journal-mcp/commit/f68a44c3c27459ef52e70747ced133273abf70e6))
- resolve simpleGit lint errors and consistent-type-imports by **Chris & Mike** ([b0d6e99](https://github.com/neverinfamous/memory-journal-mcp/commit/b0d6e991eb4d7abc84139f0b1e0f1cc33b08757b))
- resolve simpleGit typescript errors after adding spawnOptions by **Chris & Mike** ([013fb0a](https://github.com/neverinfamous/memory-journal-mcp/commit/013fb0a0cd1e752db8e113fa3ceec725807c512a))
- resolve remaining window popup sources during testing by **Chris & Mike** ([46580de](https://github.com/neverinfamous/memory-journal-mcp/commit/46580de27d0de8cc8943f5982a7bf437a6b4005b))
- prevent execFileSync git calls from popping windows by **Chris & Mike** ([46d4181](https://github.com/neverinfamous/memory-journal-mcp/commit/46d418110b4349a79e0fc9097a4f46f786217597))
- prevent spawn terminal windows popping up on Windows by **Chris & Mike** ([a25619e](https://github.com/neverinfamous/memory-journal-mcp/commit/a25619e4deb72fc45070ff38fe96d3d070f6bbd3))
- resolve windows spawn execution and URL package paths for background code-map generation by **Chris & Mike** ([c0d715e](https://github.com/neverinfamous/memory-journal-mcp/commit/c0d715e6a9434e6475710dfed2c4311ed9275a27))
- map create_entry proxy alias to fix ReferenceError by **Chris & Mike** ([9f3235c](https://github.com/neverinfamous/memory-journal-mcp/commit/9f3235c3d96dffb7b94ef47a91e39d34b6d1ccb7))
- resolve agent-context config dynamically by **Chris & Mike** ([eb451c2](https://github.com/neverinfamous/memory-journal-mcp/commit/eb451c2d6cbcb710710d2ba73b96c0e2de0301df))
- remove duplicate briefing resource registration by **Chris & Mike** ([1ed1af7](https://github.com/neverinfamous/memory-journal-mcp/commit/1ed1af748b861c6bffcb4df2db22ff94b99602e6))
- correct session-summary validation_status constraint by **Chris & Mike** ([fc05bf3](https://github.com/neverinfamous/memory-journal-mcp/commit/fc05bf35982cd2aae858792f275566e23393c2bd))
- harden native git engine parser and scripts by **Chris & Mike** ([9707cf3](https://github.com/neverinfamous/memory-journal-mcp/commit/9707cf302bd050b51bc8b8055cbbe6ce76ebd97b))
- heal auto_context commits hallucination via dispatcher by **Chris & Mike** ([156c7c8](https://github.com/neverinfamous/memory-journal-mcp/commit/156c7c80f7db6a0832b4c6cad025a813279baf47))
- bypass MCP SDK validation bug by making arguments empty arrays for remaining prompts by **Chris & Mike** ([d7e372b](https://github.com/neverinfamous/memory-journal-mcp/commit/d7e372b41a993d903ec70efc1589922f3bd5c5c1))
- resolve schema validation crash for time-period-analysis prompt by **Chris & Mike** ([64f44c8](https://github.com/neverinfamous/memory-journal-mcp/commit/64f44c83fd16c90badea51e09f1caad32cf95377))
- resolve sdk validation crash for prompts with all optional arguments by **Chris & Mike** ([1aebb53](https://github.com/neverinfamous/memory-journal-mcp/commit/1aebb53fc18ffa1bda764ec85b630a9d9f350391))
- fix typescript assertions in resources-expanded e2e test by **Chris & Mike** ([e88e0f7](https://github.com/neverinfamous/memory-journal-mcp/commit/e88e0f78857d059a49153f14d9243a166e1eeb84))
- prevent sync unhandled exceptions in proxy handlers by **Chris & Mike** ([7690a3c](https://github.com/neverinfamous/memory-journal-mcp/commit/7690a3cbcb6fc9c46321a1107d8889e28c4caa7a))
- resolve failing e2e suites and add explicit lint types by **Chris & Mike** ([e23d89d](https://github.com/neverinfamous/memory-journal-mcp/commit/e23d89db095f98b3cdc22573c2d02d7c9f70ca56))
- implement frictionless fallback healing for hallucinated tags and enums by **Chris & Mike** ([2a33bb4](https://github.com/neverinfamous/memory-journal-mcp/commit/2a33bb4ab4a951d8d0e59ca477ec15368cb5538f))
- prevent llm prompt hallucination failures during execution by **Chris & Mike** ([d61f66e](https://github.com/neverinfamous/memory-journal-mcp/commit/d61f66eb6e4ca33249e3bb2e03e3e626c53ed6dc))
- implement session summary hallucination healing and team aliases by **Chris & Mike** ([bf84508](https://github.com/neverinfamous/memory-journal-mcp/commit/bf845080790859943384103fd616f634d5e305e7))
- heal agent hallucinations for session summaries and auto_context traps by **Chris & Mike** ([2c4943d](https://github.com/neverinfamous/memory-journal-mcp/commit/2c4943d31e4e98bc8fb227bffc25bcc88783f0c0))
- heal hallucinatory payload entry_type and tags by **Chris & Mike** ([18edf6a](https://github.com/neverinfamous/memory-journal-mcp/commit/18edf6a3cbaf6374db267dc06cba157156fc34b4))
- healed hallucination edges in entry and session summaries by **Chris & Mike** ([cb82161](https://github.com/neverinfamous/memory-journal-mcp/commit/cb821618559218a58551ecc0334584c737d23ff0))
- heal execute_code payload parsing and resolve test failures by **Chris & Mike** ([352d379](https://github.com/neverinfamous/memory-journal-mcp/commit/352d3791920cbd79b1de148268edf6fd438ecd25))
- align tool counts and prompt templates with SSoT by **Chris & Mike** ([dcd5664](https://github.com/neverinfamous/memory-journal-mcp/commit/dcd566474b94e00d8c4a8bad571b0dfd39abbabb))
- enhance formatting and scope git history to active workspace by **Chris & Mike** ([1131780](https://github.com/neverinfamous/memory-journal-mcp/commit/1131780843c44705ba544c5d7e3d5049491d3a9d))
- resolve formatting truncation and html escaping in markdown table by **Chris & Mike** ([d62fe4b](https://github.com/neverinfamous/memory-journal-mcp/commit/d62fe4b35866776c0b672c074218fcb72357b30a))
- finalize esbuild override in lockfile by **Chris & Mike** ([a07b89b](https://github.com/neverinfamous/memory-journal-mcp/commit/a07b89bb36af9c6cd5068b092067d747281aca8e))
- override esbuild to resolve CVE vulnerability by **Chris & Mike** ([66e5861](https://github.com/neverinfamous/memory-journal-mcp/commit/66e586148109271b9eed3037ea123c43a0808215))
- restore missing metadata fields and coerce hallucinated significance types by **Chris & Mike** ([ac49f6d](https://github.com/neverinfamous/memory-journal-mcp/commit/ac49f6d32d7b0a771ad7cae88c52f4a466370705))
- bypass copilot CLI permission prompts by **Chris & Mike** ([bcee187](https://github.com/neverinfamous/memory-journal-mcp/commit/bcee187f556a6a9e74ba612ef5d7184906479afc))
- normalize windows paths during auto-injection by **Chris & Mike** ([483d06b](https://github.com/neverinfamous/memory-journal-mcp/commit/483d06b3be7f72302a3e71b568d98a0802902068))
- stringify auto_context objects instead of stripping by **Chris & Mike** ([a88e650](https://github.com/neverinfamous/memory-journal-mcp/commit/a88e6505fd0bfb07748f6fe70080e07588c6e849))
- resolve unhandled proxy exceptions by **Chris & Mike** ([d5a05d6](https://github.com/neverinfamous/memory-journal-mcp/commit/d5a05d67ee60480d22f8b907cd250ac9617b20d2))
- make expected_version optional in delete_entry schema by **Chris & Mike** ([d2b1c18](https://github.com/neverinfamous/memory-journal-mcp/commit/d2b1c18b5df46bb616c9bf12dde90a237cfe0ce6))
- null setTimeout and sleep in sandbox by **Chris & Mike** ([64338fa](https://github.com/neverinfamous/memory-journal-mcp/commit/64338fafa94c066b0f32a668c3a37349b258b83e))
- resolve empty latest entries due to missing importance scores by **Chris & Mike** ([6eceb49](https://github.com/neverinfamous/memory-journal-mcp/commit/6eceb492858ac0192dabb1f32b6b07b09b558c2f))
- eliminate unsafe casts, remove rate-limit resource, improve check script and briefing format by **Chris & Mike** ([4d8be3c](https://github.com/neverinfamous/memory-journal-mcp/commit/4d8be3c62583862b614fe3f49eae9fbf746caac1))
- remove _execute_raw_query_unsafe tool and all references by **Chris & Mike** ([7743350](https://github.com/neverinfamous/memory-journal-mcp/commit/77433505965b7c740b5f988e19fe2a4390c0dc46))
- support raw hex keys in PRAGMA key by **Chris & Mike** ([321cb3a](https://github.com/neverinfamous/memory-journal-mcp/commit/321cb3a4c86573db586f94bc65c2cafd3e5e037a))
- schema validation and e2e config isolation by **Chris & Mike** ([7d92f2f](https://github.com/neverinfamous/memory-journal-mcp/commit/7d92f2f48988c6290a54dbb9635da32da7bd3a90))
- enforce static default db paths for strict precedence resolution by **Chris & Mike** ([3af2d19](https://github.com/neverinfamous/memory-journal-mcp/commit/3af2d19ae44d47ddf784afc5ee02b1fc747f0527))
- provide safe setTimeout wrapper in Code Mode sandbox by **Chris & Mike** ([00164d9](https://github.com/neverinfamous/memory-journal-mcp/commit/00164d9f578d4e57b2b60d0e48252729ed0eda92))
- Correct deleteEntry hallucination guard and hasMore injection logic by **Chris & Mike** ([8056ae8](https://github.com/neverinfamous/memory-journal-mcp/commit/8056ae83012b3867b535d41c36b3d3a9082374c3))
- add update_entry and delete_entry to VERSION_AWARE_TOOL_NAMES by **Chris & Mike** ([160bb94](https://github.com/neverinfamous/memory-journal-mcp/commit/160bb941220c6ec05df8939c49f7838977f0b993))
- update TOOL_GROUPS imports across codebase by **Chris & Mike** ([2675415](https://github.com/neverinfamous/memory-journal-mcp/commit/2675415a35bc213785db04e1767647e606b6625d))
- update package.json files array and team tool JSDoc count by **Chris & Mike** ([f0eaa69](https://github.com/neverinfamous/memory-journal-mcp/commit/f0eaa698f7da99331bfdb7622a645239d0ee4a53))
- remediate trigger collision and progressive disclosure gaps from audit by **Chris & Mike** ([3d3e328](https://github.com/neverinfamous/memory-journal-mcp/commit/3d3e3284fe536ebe798540041054e6eb0faf4750))
- clamp pre-warmed worker pool minInstances to maxInstances to prevent capacity bounds errors by **Chris & Mike** ([9fe0b2b](https://github.com/neverinfamous/memory-journal-mcp/commit/9fe0b2bd6f9ff414f21636f71550e054b922f084))
- Code Mode Proxy invariant violation on frozen target properties by **Chris & Mike** ([789c5e1](https://github.com/neverinfamous/memory-journal-mcp/commit/789c5e1b6edf7cdc5f17662204094883ef5f79c7))
- heal tool name hallucination and add testing guardrails by **Chris & Mike** ([9f704a0](https://github.com/neverinfamous/memory-journal-mcp/commit/9f704a086a9dce10e6e6dce1748efd993316d9a7))
- add missing skills to package manifest and readme by **Chris & Mike** ([d12b78c](https://github.com/neverinfamous/memory-journal-mcp/commit/d12b78cc1e4e29f5d9aaab4192975d8b36a6b5ad))
- resolve syntax errors in expected_version payloads for e2e tests by **Chris & Mike** ([c1af241](https://github.com/neverinfamous/memory-journal-mcp/commit/c1af2410c5d1d123431d43c0709006311d63bdb7))
- integrate adversarial-seo skill and patch expected_version test payloads by **Chris & Mike** ([0b1eb68](https://github.com/neverinfamous/memory-journal-mcp/commit/0b1eb6875afcdb68c273e9a01dd4c8804134d763))
- pass auto_context to team entry database operations by **Chris & Mike** ([5b1faa3](https://github.com/neverinfamous/memory-journal-mcp/commit/5b1faa3cd7d0b1f72737ad078470141e9cb18229))
- add auto_context to team entry schemas by **Chris & Mike** ([597cd49](https://github.com/neverinfamous/memory-journal-mcp/commit/597cd490c5666db6874dfbd72441e2da6aa82119))
- add missing auto_context field to entry tools by **Chris & Mike** ([fe3b893](https://github.com/neverinfamous/memory-journal-mcp/commit/fe3b893f3b1701d3fc396b4612bffd7fec437a5a))
- implement parameter hallucination smoothing and fix worker sandbox tests by **Chris & Mike** ([2d243d3](https://github.com/neverinfamous/memory-journal-mcp/commit/2d243d38b86c6a159cd2d6bbb255968dd60e5cf0))
- update codemode handler by **Chris & Mike** ([3661039](https://github.com/neverinfamous/memory-journal-mcp/commit/3661039dcfbc04dd9bfbfdf73a4883052b3f5cbb))
- prevent leaking raw MCP exceptions by wrapping rpcCall with safe error boundary by **Chris & Mike** ([35c18b6](https://github.com/neverinfamous/memory-journal-mcp/commit/35c18b6747650a84b131a5de7c67adecab45133c))
- fix array proxy and listDeletedEntries arguments by **Chris & Mike** ([6d9e77b](https://github.com/neverinfamous/memory-journal-mcp/commit/6d9e77ba0bb1e3e25d953c1f9a09d4f965ac3d7b))
- intercept auto_context parameter hallucination in create_entry by **Chris & Mike** ([5ea3525](https://github.com/neverinfamous/memory-journal-mcp/commit/5ea35257e857a99c236ebf057c84e2aab66194c9))
- resolve ESLint and TypeScript dynamic delete issues in Code Mode proxy by **Chris & Mike** ([7fdb323](https://github.com/neverinfamous/memory-journal-mcp/commit/7fdb32331fb0187de7da7ba5ae5ec65739636737))
- Update test server database fallback documentation by **Chris & Mike** ([4c658d2](https://github.com/neverinfamous/memory-journal-mcp/commit/4c658d2d30f2371d7cd797cffc6e7ef0196c2e7e))
- heal id to entry_id hallucinations in team schemas by **Chris & Mike** ([a0254d2](https://github.com/neverinfamous/memory-journal-mcp/commit/a0254d24847a316800f843493f61398e7dc5aaf9))
- apply parameter intercepts to top-level aliased bindings by **Chris & Mike** ([3bdb6c0](https://github.com/neverinfamous/memory-journal-mcp/commit/3bdb6c0cb2d68e6c4998d9974d117fad5bd7c90c))
- harden admin tools against parameter hallucinations by **Chris & Mike** ([6ff67c4](https://github.com/neverinfamous/memory-journal-mcp/commit/6ff67c4b37228a49979a9e0731d95d6882c795da))
- export injectProjectNames for codemode payload enrichment by **Chris & Mike** ([6353ecd](https://github.com/neverinfamous/memory-journal-mcp/commit/6353ecdc4c51b50cf162a69d91488d541d046583))
- inject projectName into Code Mode sandbox payloads by **Chris & Mike** ([e9b9f78](https://github.com/neverinfamous/memory-journal-mcp/commit/e9b9f781a7f34e4804e256ef71903786be70eeb9))
- enforce validation error when requested cross-team db is not configured by **Chris & Mike** ([cf4a8bb](https://github.com/neverinfamous/memory-journal-mcp/commit/cf4a8bb673050fa5fd1fe86262925b1bacaa44e6))
- support metadata filters in semantic_search by **Chris & Mike** ([b4dc69f](https://github.com/neverinfamous/memory-journal-mcp/commit/b4dc69f24db3f85fdbe665768a3b183342ae1cfa))
- enforce search isolation bypass validation for global queries by **Chris & Mike** ([48d8766](https://github.com/neverinfamous/memory-journal-mcp/commit/48d8766d779436f1e6a8574365ef0204431b0ffe))
- intercept create_entry_minimal hallucination at SDK layer by **Chris & Mike** ([0de118a](https://github.com/neverinfamous/memory-journal-mcp/commit/0de118ab4f3cfd8a3246debb22323256b92d4c47))
- add create_entry_minimal interceptor by **Chris & Mike** ([77ee967](https://github.com/neverinfamous/memory-journal-mcp/commit/77ee967d9fc8c3384bc798cbf034f3fff2c45569))
- intercept create_entry_minimal tool hallucination natively by **Chris & Mike** ([aeee19f](https://github.com/neverinfamous/memory-journal-mcp/commit/aeee19ff4baa4404ec7b01d834f91fd86bd77549))
- resolve zod 4 pipeline schema parsing and document parameter mappings by **Chris & Mike** ([12a98d9](https://github.com/neverinfamous/memory-journal-mcp/commit/12a98d998501a74a6616960613632b94605fce13))
- intercept parameter hallucinations in tool schemas by **Chris & Mike** ([f35079c](https://github.com/neverinfamous/memory-journal-mcp/commit/f35079c037d04d8c06da4f616ac36ee860868c14))
- ensure batch created entries are not personal by **Chris & Mike** ([fdcc565](https://github.com/neverinfamous/memory-journal-mcp/commit/fdcc565e0abb7600b07c57079c4a78d8ee013d65))
- make project_number schema optional to unblock handler-level validation and batch tool fallbacks by **Chris & Mike** ([3893639](https://github.com/neverinfamous/memory-journal-mcp/commit/3893639803ea90f43e3cac1dfce5094c6ba1faa9))
- allow local environment fallback for team boundary validation by **Chris & Mike** ([73e17a8](https://github.com/neverinfamous/memory-journal-mcp/commit/73e17a832030036dc2d592dfec5eafa15234988d))
- enforce AGGREGATE_ERROR for missing batch entries and relax get_recent_entries output schema by **Chris & Mike** ([d71482a](https://github.com/neverinfamous/memory-journal-mcp/commit/d71482a5a8693c44a8b505315bf0d2c975f558cb))
- resolve -32602 schema validation and batch aggregate errors by **Chris & Mike** ([6681398](https://github.com/neverinfamous/memory-journal-mcp/commit/6681398725183e43293e68bb7f2ad87d47ab9e9d))
- add structural anti-hallucination descriptions to MCP tool schemas and test instructions by **Chris & Mike** ([a52b6a8](https://github.com/neverinfamous/memory-journal-mcp/commit/a52b6a867cb250e45b02f06069480353eada782f))
- apply effectiveAutoCorrect to searchOptions by **Chris & Mike** ([a47dfdd](https://github.com/neverinfamous/memory-journal-mcp/commit/a47dfdd58e6a185ea4ff1cc96b69d22e49416640))
- intercept exact_match hallucination by **Chris & Mike** ([cc21e8d](https://github.com/neverinfamous/memory-journal-mcp/commit/cc21e8d98f122130dd9a6077616ee361c046c70b))
- enforce ErrorFieldsMixin on _execute_raw_query_unsafe and update coverage by **Chris & Mike** ([33051ce](https://github.com/neverinfamous/memory-journal-mcp/commit/33051ce5b9af532959a87da3d8e37b5a363a7d64))
- resolve z.any schema issue in _execute_raw_query_unsafe by **Chris & Mike** ([9d78f50](https://github.com/neverinfamous/memory-journal-mcp/commit/9d78f50f2bbcf3068cbc412b818a9cc2607d702d))
- pass progress context to sandbox bindings by **Chris & Mike** ([0ec7d3d](https://github.com/neverinfamous/memory-journal-mcp/commit/0ec7d3dddc523e5123f91fc6b6af7ee5e8db9848))
- correct idempotentHint values for admin and team alias tools by **Chris & Mike** ([a522cef](https://github.com/neverinfamous/memory-journal-mcp/commit/a522cefb725a80a58b957108a580065050b3c13a))
- auto-resolve repo/project string params in native tool calls by **Chris & Mike** ([fde3ada](https://github.com/neverinfamous/memory-journal-mcp/commit/fde3adab0e92153b47c227a35cb2540b84ec0a91))
- auto-inject defaultProjectNumber and map get_entry_history schema by **Chris & Mike** ([e9df75d](https://github.com/neverinfamous/memory-journal-mcp/commit/e9df75db73391dc45c45103a899c0bbe35fe4487))
- resolve ConfigManager persistence and instructionLevel sync in briefing by **Chris & Mike** ([a20e380](https://github.com/neverinfamous/memory-journal-mcp/commit/a20e3803fdc7df6ae1bcf835f5297fc7631c2f81))
- inject error code into proxy error messages by **Chris & Mike** ([f6af8ad](https://github.com/neverinfamous/memory-journal-mcp/commit/f6af8ad3c1586c61296619d449dcee55df74ab2c))
- Nullify setTimeout in sandbox by **Chris & Mike** ([f821458](https://github.com/neverinfamous/memory-journal-mcp/commit/f821458fa32c5cd13441474e0d1337b54142de29))
- hallucination smoothing fixes for parameter mapping and global builtins by **Chris & Mike** ([b9dc02e](https://github.com/neverinfamous/memory-journal-mcp/commit/b9dc02e6aad748840325db8e241f99f44925fc96))
- Code Mode Alias assertion for remove success by **Chris & Mike** ([b99fe73](https://github.com/neverinfamous/memory-journal-mcp/commit/b99fe73d4408d8ce410b96bfc0ff0d46043b0dfc))
- Code Mode RBAC assertions and duplicate upsert bug by **Chris & Mike** ([d385729](https://github.com/neverinfamous/memory-journal-mcp/commit/d385729a414b9f43b27bd1e7e62264b3a77a9579))
- prevent target_user normalizer override by **Chris & Mike** ([f6dff1e](https://github.com/neverinfamous/memory-journal-mcp/commit/f6dff1ee6a3b387b4a73d798c70b0217db0cb9d3))
- throw validation error for cross-project searches with non-flag tags by **Chris & Mike** ([656d633](https://github.com/neverinfamous/memory-journal-mcp/commit/656d6337e21e9182889063b3937f87c37af133a5))
- safely cast batch elements to satisfy TS and eslint by **Chris & Mike** ([4cc0634](https://github.com/neverinfamous/memory-journal-mcp/commit/4cc06344466f436b7a219b581bd94e6283636154))
- resolve linting errors for parameter normalizer by **Chris & Mike** ([76d6ef3](https://github.com/neverinfamous/memory-journal-mcp/commit/76d6ef3388310104e5d0fa404d6a1e501086fb6e))
- propagate project_number in batch arrays by **Chris & Mike** ([394f061](https://github.com/neverinfamous/memory-journal-mcp/commit/394f061a299afd8dff0899090fe8618e18a583a2))
- explicitly null setTimeout in sandbox context by **Chris & Mike** ([1453187](https://github.com/neverinfamous/memory-journal-mcp/commit/14531878b052722dc7c1d56205de0c86f85b39ad))
- transparent routing for team tools and cross-group hallucinations by **Chris & Mike** ([a2a6d39](https://github.com/neverinfamous/memory-journal-mcp/commit/a2a6d39d6b835fa4abd1347b9f433d66fa23c96f))
- intercept camelCase search method aliases for parameter mapping by **Chris & Mike** ([8c2ef95](https://github.com/neverinfamous/memory-journal-mcp/commit/8c2ef951736ba3744fb8288464f5f283f93c0622))
- correctly convert L2 distance to Cosine Similarity for normalized unit vectors by **Chris & Mike** ([6f1284f](https://github.com/neverinfamous/memory-journal-mcp/commit/6f1284f5df23b3bcb76ee3915aeea3f76e5abd72))
- intercept exact_match hallucination in search tools by **Chris & Mike** ([f94cb13](https://github.com/neverinfamous/memory-journal-mcp/commit/f94cb1327b59261198c00ce2d6cd63944e0fc9cc))
- enforce include_archived flags in fts and semantic search modes by **Chris & Mike** ([1129fb3](https://github.com/neverinfamous/memory-journal-mcp/commit/1129fb3dea38d27634e41ba60b63046db437b491))
- intercept hallucinated query string for _executeRawQueryUnsafe by **Chris & Mike** ([2348b84](https://github.com/neverinfamous/memory-journal-mcp/commit/2348b84fafc4b43ebe4b6dd2ac1145ed9a809d49))
- strip string literals before static security scans to prevent false positives by **Chris & Mike** ([898b795](https://github.com/neverinfamous/memory-journal-mcp/commit/898b795993fc927b84fa189bec9eb072bfe77322))
- fix readonly paradox when tool-filter restricts core tools by **Chris & Mike** ([56cfb69](https://github.com/neverinfamous/memory-journal-mcp/commit/56cfb69fc8dec02eaa8af38408997fba26e8793b))
- sandbox basics, timeout mapping, fetch proxy, and internal schema tools by **Chris & Mike** ([d7095be](https://github.com/neverinfamous/memory-journal-mcp/commit/d7095be633a8e023ab954954c576daf8f4a99d0f))
- enforce global readonly config and support readonly tool parameter by **Chris & Mike** ([c6bcb72](https://github.com/neverinfamous/memory-journal-mcp/commit/c6bcb7243d2c6f95df6cadecbce8e57c68527741))
- intercept hallucinated script parameter in mj_execute_code by **Chris & Mike** ([b7a947e](https://github.com/neverinfamous/memory-journal-mcp/commit/b7a947e22ef7ce9dd3f18100259b3bf59c354855))
- semanticSearch gracefully falls back to full text search when vector results are empty by **Chris & Mike** ([d8cd5d1](https://github.com/neverinfamous/memory-journal-mcp/commit/d8cd5d16aa3058819a8f1da7c00e437814e6fe5b))
- relax context schema to z.any() to allow arbitrary injection by **Chris & Mike** ([74cc1d0](https://github.com/neverinfamous/memory-journal-mcp/commit/74cc1d0847a5c9fd00fe62ccec1352521e06706a))
- hallucination smoothing aliases and success schema by **Chris & Mike** ([f447b56](https://github.com/neverinfamous/memory-journal-mcp/commit/f447b56767258d4c51b1dd52ec77599e44be6ea1))
- propagate uriError formatting into worker script for test compliance by **Chris & Mike** ([3fdd0f1](https://github.com/neverinfamous/memory-journal-mcp/commit/3fdd0f1dc11bb60470a12734db59666055b2c35a))
- sandbox resilience, param aliases, and built-in global mapping by **Chris & Mike** ([af79bb2](https://github.com/neverinfamous/memory-journal-mcp/commit/af79bb24c62537e5d7bb25e49640cf1cbfda0e18))
- fix author resolution and history hallucination by **Chris & Mike** ([83665e9](https://github.com/neverinfamous/memory-journal-mcp/commit/83665e95494c47f56df8d2f244f9267ab920b6e4))
- code mode crud parity by **Chris & Mike** ([f352313](https://github.com/neverinfamous/memory-journal-mcp/commit/f3523138ff7341021e881809cb2ce8e41b484cfe))
- prevent filename alias hallucination during backup restore by **Chris & Mike** ([7534dbe](https://github.com/neverinfamous/memory-journal-mcp/commit/7534dbe8477b353f64cbbc4d21298d132daa6e7f))
- align API signatures and test payloads for Phase 20 completion by **Chris & Mike** ([aed4101](https://github.com/neverinfamous/memory-journal-mcp/commit/aed41010763235b37feba3110970a31405f5b72f))
- intercept empty code payload for schema probing by **Chris & Mike** ([a89898c](https://github.com/neverinfamous/memory-journal-mcp/commit/a89898ccc433551c2301e750aa8442b66a64480f))
- integrate createJournalApi for full discoverability and parameter resolution by **Chris & Mike** ([a57636a](https://github.com/neverinfamous/memory-journal-mcp/commit/a57636a83ff12483aa7fdb1aa566429d2a81acf4))
- intercept parameter hallucinations, fix restore encryption and audit logs by **Chris & Mike** ([d4479c3](https://github.com/neverinfamous/memory-journal-mcp/commit/d4479c319b868be17b76f567bd6e601ca8be8450))
- add cross-group method search fallback in Code Mode by **Chris & Mike** ([3300f07](https://github.com/neverinfamous/memory-journal-mcp/commit/3300f0752590c2c389ac3b5a5d500a55cd30cc6c))
- intercept unresolved project_number strings in Code Mode by **Chris & Mike** ([434778f](https://github.com/neverinfamous/memory-journal-mcp/commit/434778fe93c551d3663f51a196f6ba20d70942c9))
- display project numbers in Workspaces list to prevent truncation by **Chris & Mike** ([239b264](https://github.com/neverinfamous/memory-journal-mcp/commit/239b264f1ac6dacba72517cee6cd054a96476acf))
- resolve outer projectId and move dry_run after normalization by **Chris & Mike** ([65876dd](https://github.com/neverinfamous/memory-journal-mcp/commit/65876dd94a36fbb0a28ea8842ce3408d509b2b54))
- widen project_number string resolution to all tools in secureDispatcher by **Chris & Mike** ([dbef7f7](https://github.com/neverinfamous/memory-journal-mcp/commit/dbef7f717838b8cd08972a960b7ebd1fcaa2bb9f))
- Unify dynamic method alias mapping and fix schema type validation by **Chris & Mike** ([0dc49c2](https://github.com/neverinfamous/memory-journal-mcp/commit/0dc49c2b2896c1de04b9cafaff30d8d4f78c5e34))
- remaining string escaping issues in vector search manager by **Chris & Mike** ([f21598b](https://github.com/neverinfamous/memory-journal-mcp/commit/f21598b48d38eaf3a8e6f10a999033ce59b0a580))
- imports and schemas after codemode and cli modularization by **Chris & Mike** ([559125c](https://github.com/neverinfamous/memory-journal-mcp/commit/559125c210ff7e6b7c56feeeb8f731790efafa9d))
- update SKILL.md §9 with three-layer alias architecture and shadowing warning by **Chris & Mike** ([70e05e4](https://github.com/neverinfamous/memory-journal-mcp/commit/70e05e4cb8441d9a7b4d80b8e4b0705fb7482ac1))
- move listProjects help example from core to analytics group by **Chris & Mike** ([ff61bcc](https://github.com/neverinfamous/memory-journal-mcp/commit/ff61bcc403829bb550b7d85deaed4b5c7f55ec3a))
- broken core.getProjects alias pointing to non-existent listProjects by **Chris & Mike** ([12a9cad](https://github.com/neverinfamous/memory-journal-mcp/commit/12a9cad9db9d52de0d3bb4b13236a2347565b93c))
- fix get_briefing type error and remove duplicate registration by **Chris & Mike** ([a47267a](https://github.com/neverinfamous/memory-journal-mcp/commit/a47267a04f702d3df7e45ce675d6108d49506e07))
- unsafe assignment of error typed value in core.ts by **Chris & Mike** ([38dfd78](https://github.com/neverinfamous/memory-journal-mcp/commit/38dfd7812b060c0689672b3d7b0beb1ebc9b833b))
- intercept getBriefing calls in Code Mode sandbox by **Chris & Mike** ([3e11d1a](https://github.com/neverinfamous/memory-journal-mcp/commit/3e11d1a38d9ba1f353c00d5722295b3a945ee37a))
- widen project_number schema and improve owner/repo string resolution by **Chris & Mike** ([10ac8a3](https://github.com/neverinfamous/memory-journal-mcp/commit/10ac8a356a5aa2c94f4ef3891f1107d40e467db9))
- map listEntries alias to searchEntries to prevent hallucination by **Chris & Mike** ([a5d4fb5](https://github.com/neverinfamous/memory-journal-mcp/commit/a5d4fb59ed4a33f5a7ee67993e8c7375faba4742))
- project registry resolution and analytics fallback parsing by **Chris & Mike** ([70d98dc](https://github.com/neverinfamous/memory-journal-mcp/commit/70d98dce8746288b6e66a4a750aa151c91bb57ae))
- smooth out hallucinated getConfig and readResource method calls in Code Mode by **Chris & Mike** ([496a17f](https://github.com/neverinfamous/memory-journal-mcp/commit/496a17fd25bd14e2a598981150561090d1f793bc))
- enforce strict project_number for core batch_create_entries by **Chris & Mike** ([e9a53a8](https://github.com/neverinfamous/memory-journal-mcp/commit/e9a53a8e8d5656a120feb3dd4f0b974d83b1a852))
- resolve test suite failures related to strict project_number enforcement by **Chris & Mike** ([cd98538](https://github.com/neverinfamous/memory-journal-mcp/commit/cd985384bbede8e512d2ebed8ac0761b2b3dc07a))
- make limit and offset optional in list_deleted_entries by **Chris & Mike** ([592df47](https://github.com/neverinfamous/memory-journal-mcp/commit/592df473b89f1e8d2667962bbb3f597581f655ed))
- automate Markdown escaping bug prevention via context parameter by **Chris & Mike** ([2db727f](https://github.com/neverinfamous/memory-journal-mcp/commit/2db727f3007b408ec071556e2b55cab82dc1ac2c))
- typecheck warning for unsafe return in wrapResult by **Chris & Mike** ([b25fc14](https://github.com/neverinfamous/memory-journal-mcp/commit/b25fc14f53ad907edf96c7d407438d0c4244a4ba))
- ensure test database debris is cleaned up and remove deprecated pnpm config by **Chris & Mike** ([1d24683](https://github.com/neverinfamous/memory-journal-mcp/commit/1d246831f10db4b0295114ef8dbe7b36edfd092a))
- smooth out listProjects proxy interception and array unwrapping by **Chris & Mike** ([65bbb75](https://github.com/neverinfamous/memory-journal-mcp/commit/65bbb7575e2f2f6eebcf3b03e981f7bbddda34ca))
- resolve json config parsing for complex objects by **Chris & Mike** ([214b00b](https://github.com/neverinfamous/memory-journal-mcp/commit/214b00be763a648e3fcc93a82e002bc3ed5f79ec))
- resolve regression in batch operations to support partial successes via AggregateMcpError by **Chris & Mike** ([6b37f08](https://github.com/neverinfamous/memory-journal-mcp/commit/6b37f086e938475dcb697e9296f3e8f0e96492cb))
- Complete getProjects alias interception through deep worker sandbox bindings and shimMj proxy by **Chris & Mike** ([4f8c654](https://github.com/neverinfamous/memory-journal-mcp/commit/4f8c654239391de5d76a41571bf6b0edc8bfd98b))
- Map mj.core.getProjects to listProjects to prevent LLM hallucinations by **Chris & Mike** ([3304759](https://github.com/neverinfamous/memory-journal-mcp/commit/330475954aacac4bbb31dcb09f90db40ed13fc7e))
- explicitly intercept fetch hallucinations in sandbox to return descriptive SandboxNetworkError by **Chris & Mike** ([05157bb](https://github.com/neverinfamous/memory-journal-mcp/commit/05157bb6044cbb793399fa8c9258509592dc8cde))
- update tool aliases and configuration by **Chris & Mike** ([92642de](https://github.com/neverinfamous/memory-journal-mcp/commit/92642de0a85b70d8d7d57985226bec0b05ccb0de))
- route top-level readQuery alias to rows wrapper by **Chris & Mike** ([ec45774](https://github.com/neverinfamous/memory-journal-mcp/commit/ec457742353152288ee7628fbc9d420ef2001ff7))
- type safety for snake_case mapping by **Chris & Mike** ([f881656](https://github.com/neverinfamous/memory-journal-mcp/commit/f881656a643c9de466f2a3d51c5a829a7a313bc0))
- smooth searchProjects and array method hallucinations by **Chris & Mike** ([67ba7f4](https://github.com/neverinfamous/memory-journal-mcp/commit/67ba7f44abcfa805b4731b50690551286dcdd2ad))
- resolve eslint warnings in rate limit implementation by **Chris & Mike** ([95edaba](https://github.com/neverinfamous/memory-journal-mcp/commit/95edaba02aacb959b12932b3a5f4c0b1881c15da))
- correct isArchived cast in getEntriesByIds and update AI test prompts for search boundary validations by **Chris & Mike** ([e87109a](https://github.com/neverinfamous/memory-journal-mcp/commit/e87109ad3881655d26b2b3047b88332e7fd5dc2f))
- code mode hallucination mapping and windows lock race condition by **Chris & Mike** ([e230ea2](https://github.com/neverinfamous/memory-journal-mcp/commit/e230ea2efdbb1c01987645f93aa28e4d1c19aa61))
- change team search error code to VALIDATION_ERROR when project number is missing by **Chris & Mike** ([be20bf9](https://github.com/neverinfamous/memory-journal-mcp/commit/be20bf9ea1e3514b8c6cb8a4fab157f09a259d74))
- correct history eviction logic and remove restrictive update project number check by **Chris & Mike** ([c107a74](https://github.com/neverinfamous/memory-journal-mcp/commit/c107a745f315a2e01ced6aeaefd88d4b94894321))
- import sendProgress in admin and team batch tools by **Chris & Mike** ([a3a6eca](https://github.com/neverinfamous/memory-journal-mcp/commit/a3a6eca68e960f63a1d9f9bde2f5f7a61caec068))
- add alias fallbacks for new batch tools to prevent agent hallucinations by **Chris & Mike** ([4b63d21](https://github.com/neverinfamous/memory-journal-mcp/commit/4b63d21c178e168cd5f15146846ce33ebcbff2d8))
- trigger docker hub description update on tag pushes by **Chris & Mike** ([4b9a470](https://github.com/neverinfamous/memory-journal-mcp/commit/4b9a4709cc4922c08e17a254e5a30f8a4bda8da1))
- Add journalDb to expected_version injection in codemode handler by **Chris & Mike** ([64f36b6](https://github.com/neverinfamous/memory-journal-mcp/commit/64f36b699770cc4ce1f341ed0c8c248a586cca5a))
- secure codemode sandbox by nullifying setTimeout by **Chris & Mike** ([fc86c00](https://github.com/neverinfamous/memory-journal-mcp/commit/fc86c00e92c17baa4aa87ee20edf83d3cecfc5d7))
- implement P401 exception sanitization and resolve type errors by **Chris & Mike** ([de849e1](https://github.com/neverinfamous/memory-journal-mcp/commit/de849e12167f3d12655385fba59b8857adb77b89))

### Performance

- deduplicate mkdirSync calls in sync-vendor.ts by **Chris & Mike** ([372a165](https://github.com/neverinfamous/memory-journal-mcp/commit/372a165c67ec685154bcfd766869c31144927dee))
- split js and types build in memory-journal-mcp for faster hot reloads by **Chris & Mike** ([27ce24e](https://github.com/neverinfamous/memory-journal-mcp/commit/27ce24e13272c6684787ddae0d9215df11acd243))
- optimize vitest and playwright test suites for parallel execution and faster runtimes by **Chris & Mike** ([cbd1d27](https://github.com/neverinfamous/memory-journal-mcp/commit/cbd1d27b1fbf7d88c2dc4c64ab684ad6132be293))
- optimize memory-journal-mcp with batching and rbac caching by **Chris & Mike** ([f0d507f](https://github.com/neverinfamous/memory-journal-mcp/commit/f0d507fbc52eed1e2ff47f6d986bda13d7fd9765))

### Security

- replace regex quote/backtick escaping with single-pass backslash-aware scanner by **Chris LeRoux** ([0915524](https://github.com/neverinfamous/memory-journal-mcp/commit/0915524356a5af7acdf100cf58ce1a02680c370b))

### Code Quality

- refine nullish coalescing in server diagnostics healing by **Chris & Mike** ([4cc3674](https://github.com/neverinfamous/memory-journal-mcp/commit/4cc3674754b2f554ca0732b402e5475bd752ad0d))
- improve regex and type-safety instructions for adversarial audit by **Chris & Mike** ([e722647](https://github.com/neverinfamous/memory-journal-mcp/commit/e7226475e867232ce3b0b5fb7a3ff02b5bbf92f6))
- update adversarial audit to use native agent tools instead of raw powershell scripts by **Chris & Mike** ([f58e481](https://github.com/neverinfamous/memory-journal-mcp/commit/f58e48166b7f60907264c9c81ed1e6e779bcf6ac))
- remove journaling from all adversarial prompts, add 500-line file-size priority to code-quality audit by **Chris & Mike** ([6cfbb48](https://github.com/neverinfamous/memory-journal-mcp/commit/6cfbb48790fcf6e68a2b2442a8eac95651e03e0c))
- redesign commit prompt for semantic validation by **Chris & Mike** ([f30b991](https://github.com/neverinfamous/memory-journal-mcp/commit/f30b9919c43e79c62ec20b2453fed26bc83ab729))
- simplify journal summaries in context section by **Chris & Mike** ([9bc21d9](https://github.com/neverinfamous/memory-journal-mcp/commit/9bc21d9b262365f129d1a3f41b36e98338e71a81))
- migrate instruction docs to markdown subfolder and fix tests by **Chris & Mike** ([374ab23](https://github.com/neverinfamous/memory-journal-mcp/commit/374ab236545b9a32eaee85f9531aeeb3f05e1c07))
- synchronize dynamic context for MCP testing prompts by **Chris & Mike** ([5aedcec](https://github.com/neverinfamous/memory-journal-mcp/commit/5aedcec8e6d6d442f42ad427236e69fa3ce26d63))
- align server instructions with tool reference SSoT by **Chris & Mike** ([cd51a5f](https://github.com/neverinfamous/memory-journal-mcp/commit/cd51a5f535f2ee725dfece27e808f38f3f1a782a))
- remove 'do not ask for help' from interceptor message by **Chris & Mike** ([e60d531](https://github.com/neverinfamous/memory-journal-mcp/commit/e60d5315b7f202d27f9ef8f68ddfba17bffd22f4))
- enforce subagent pattern for optimize-journal by **Chris & Mike** ([18a60a5](https://github.com/neverinfamous/memory-journal-mcp/commit/18a60a5f7c9c74678e3947e9e91ee5c90e4b3815))
- pull latest system interceptor bugfixes from adamic by **Chris & Mike** ([ca6e4b8](https://github.com/neverinfamous/memory-journal-mcp/commit/ca6e4b8bea4db9b9ae242526b71b5b0b2e11da70))
- extract param normalization and fix type boundary issues by **Chris & Mike** ([e387913](https://github.com/neverinfamous/memory-journal-mcp/commit/e38791394f029878c32db3765672b984cab4b8e4))
- resolve adversarial code quality issues by **Chris & Mike** ([221828e](https://github.com/neverinfamous/memory-journal-mcp/commit/221828e26324a62d92064fe15104d30dc556bb2c))
- update prompt instructions to use agent-id and fix lib-agent-exec TS errors by **Chris & Mike** ([bf78a16](https://github.com/neverinfamous/memory-journal-mcp/commit/bf78a16366a9e301a4905b8d0bc9b06ed6e027ec))
- route decorative success logs to stderr for pure stdout streams by **Chris & Mike** ([a811e9d](https://github.com/neverinfamous/memory-journal-mcp/commit/a811e9dc4de3c1d6d2beed07ff8c8a1b581b5227))
- enforce type-safe boundaries and non-interactive fallbacks by **Chris & Mike** ([863a095](https://github.com/neverinfamous/memory-journal-mcp/commit/863a09585f9934eebcbdd3995015daa99960ca65))
- decouple analytics from workflow mutations by **Chris & Mike** ([e0dbf9e](https://github.com/neverinfamous/memory-journal-mcp/commit/e0dbf9efb21e328081deb8dee82fce6f8243b296))
- extract option groups to separate file by **Chris & Mike** ([c4653d5](https://github.com/neverinfamous/memory-journal-mcp/commit/c4653d57fe253402958999d61ff4a59a90a7c878))
- consolidate CLI schemas and add clack fallback by **Chris & Mike** ([6458e45](https://github.com/neverinfamous/memory-journal-mcp/commit/6458e455deff55174b9de3dbd05da1b548e089b2))
- enforce strictly typed zod validations and deduplicate json output options across commands by **Chris & Mike** ([0f60cc5](https://github.com/neverinfamous/memory-journal-mcp/commit/0f60cc5bfd0dda9fd052fb1abf4cd1742f1fa692))
- extract vector and workspace options from database option builder by **Chris & Mike** ([f1a4967](https://github.com/neverinfamous/memory-journal-mcp/commit/f1a496756d2ca2909c062f5956f4cfb0cfa6a37c))
- categorize and scope option builders to eliminate help bloat by **Chris & Mike** ([88c375e](https://github.com/neverinfamous/memory-journal-mcp/commit/88c375e1ad9f6493916aa8928ca9cdb9f61b8431))
- enforce mcp-builder zero-arg schema compliance by **Chris & Mike** ([9e7ffe8](https://github.com/neverinfamous/memory-journal-mcp/commit/9e7ffe8140b6b989276eccfc217d4b559277bde2))
- harmonize and optimize memory journal prompts by **Chris & Mike** ([beb9dbc](https://github.com/neverinfamous/memory-journal-mcp/commit/beb9dbc2f36819f1c3197c8ec304e65149712783))
- optimize server instructions via dynamic help routing by **Chris & Mike** ([49eea3e](https://github.com/neverinfamous/memory-journal-mcp/commit/49eea3eff976324230b9ba8760f9cfc6d87c3d3b))
- remove legacy Hush Protocol flag infrastructure by **Chris & Mike** ([dc0fab5](https://github.com/neverinfamous/memory-journal-mcp/commit/dc0fab56c075bcfd0e15556dfb851c99cf42fdfb))
- optimize context section deduplication and remove fluff by **Chris & Mike** ([a1da2b3](https://github.com/neverinfamous/memory-journal-mcp/commit/a1da2b33033503a4fd7a9a0ea7dbed5954b3304c))
- remove outdated git module tests by **Chris & Mike** ([a9db66e](https://github.com/neverinfamous/memory-journal-mcp/commit/a9db66e9401c6c76f0498ace7f19012dbcc4427f))
- remove legacy git integration by **Chris & Mike** ([a8cb414](https://github.com/neverinfamous/memory-journal-mcp/commit/a8cb414c66dfaf45bb04496c5c78e64a9119ecc4))
- relocate adversarial-skill-builder to adamic repo by **Chris & Mike** ([24fc3db](https://github.com/neverinfamous/memory-journal-mcp/commit/24fc3db969835d8446425c6d9b6b35e779fdffe8))
- use dynamic module loading for code map generation by **Chris & Mike** ([d30bab4](https://github.com/neverinfamous/memory-journal-mcp/commit/d30bab4fbb43ef4776d016a72d585da71f12313a))
- extract seo from docs audit by **Chris & Mike** ([6396009](https://github.com/neverinfamous/memory-journal-mcp/commit/639600974ed34ef4cb7e5c74f38ed09e63bab632))
- harden optimize-journal logic and add Code Mode snippet by **Chris & Mike** ([0b8ea27](https://github.com/neverinfamous/memory-journal-mcp/commit/0b8ea27a3f81438d567506b6eb2e419c6abd5f30))
- prune unused MCP resources and fix prompt arguments by **Chris & Mike** ([75e8e76](https://github.com/neverinfamous/memory-journal-mcp/commit/75e8e76168a6214a505501634f88fcacd30ec654))
- prune unused static and template resources by **Chris & Mike** ([61bdd25](https://github.com/neverinfamous/memory-journal-mcp/commit/61bdd251e760c1d96cfc50ca67629c85d2e5cb26))
- migrate file-based skills to native MCP prompts by **Chris & Mike** ([e96d5f0](https://github.com/neverinfamous/memory-journal-mcp/commit/e96d5f0979fc5152138fb78872cb7e81f3f35444))
- consolidate and optimize workflow prompts by **Chris & Mike** ([7e2948c](https://github.com/neverinfamous/memory-journal-mcp/commit/7e2948cc46211530b85cf91a80b4f8a495ca6a9d))
- relax strict enums in SDK schemas to prevent hallucination errors by **Chris & Mike** ([5c67291](https://github.com/neverinfamous/memory-journal-mcp/commit/5c6729195f94dfacb01edc3e5292f2de7e02192f))
- enforce project_number validation and fix branding links by **Chris & Mike** ([9d75439](https://github.com/neverinfamous/memory-journal-mcp/commit/9d7543999f070fee044739e93e8702d3f75328ed))
- remove deprecated instructionLevel and align workspace configuration by **Chris & Mike** ([7465cac](https://github.com/neverinfamous/memory-journal-mcp/commit/7465caceefc2179ea9f6fd26bc4515357a606868))
- use project_number for workspace isolation by **Chris & Mike** ([6633c2b](https://github.com/neverinfamous/memory-journal-mcp/commit/6633c2bbdd1dff30124f32b5ebc53fac14d2999b))
- migrate mj-mcp-heal to generalized adamic workflow by **Chris & Mike** ([5e04daf](https://github.com/neverinfamous/memory-journal-mcp/commit/5e04daf748596b5097aa534d81d60ec91662e25e))
- extract tool filtering groups to constants file by **Chris & Mike** ([1d952c3](https://github.com/neverinfamous/memory-journal-mcp/commit/1d952c31efcbb583edeee86e1245ca124767cd30))
- standardize adversarial protocols and resolve trigger collisions by **Chris & Mike** ([584977a](https://github.com/neverinfamous/memory-journal-mcp/commit/584977a139ac58f7fc849282861ba28b5265038c))
- integrate web-perf into adversarial-performance and align docs-marketer by **Chris & Mike** ([b30f21d](https://github.com/neverinfamous/memory-journal-mcp/commit/b30f21d5dd47aa40ccbcf1bd67b2aa825e260b12))
- implement adversarial audit improvements, split github-commander, prune unused skills by **Chris & Mike** ([0599ad6](https://github.com/neverinfamous/memory-journal-mcp/commit/0599ad643e6c8b538314ed45772b55126bcd257e))
- remove redundant workflows and promote code quality audit to adversarial skill by **Chris & Mike** ([7bcf3d3](https://github.com/neverinfamous/memory-journal-mcp/commit/7bcf3d3f3e97cc0bc0649b0c933a92ef51cf28d6))
- prune ecosystem skills to adamic, standardize adversarial-skill-builder, and bundle changelog workflows into github-commander by **Chris & Mike** ([053fa89](https://github.com/neverinfamous/memory-journal-mcp/commit/053fa89aeb335402a13382c8aff1bc87b63ef205))
- rename skills for clarity — mj-mcp-optimize→mj-mcp-heal (codebase), journal-optimizer→mj-mcp-optimize (data) by **Chris & Mike** ([a54e15b](https://github.com/neverinfamous/memory-journal-mcp/commit/a54e15b0d3f16b4bceffe311874f38aae4ba6698))
- modularize codemode/worker-script.ts — extract worker-result-proxy and worker-api-proxy by **Chris & Mike** ([47276a2](https://github.com/neverinfamous/memory-journal-mcp/commit/47276a2b46a941a8bfe73ed48d3b964c5363b1de))
- modularize codemode/api.ts into api/ directory (types, param-normalizer, group-factory, journal-api) by **Chris & Mike** ([5f8607d](https://github.com/neverinfamous/memory-journal-mcp/commit/5f8607d4ad5e6f571f4cbbc1bc8be886018b148f))
- modularize team/admin-tools.ts into admin-tools/ directory (crud, batch) by **Chris & Mike** ([b810831](https://github.com/neverinfamous/memory-journal-mcp/commit/b810831b4298881704b96c12cb14634bf7cc49f6))
- modularize entries/search.ts into search/ directory (cursor, fts-sanitizer, query) by **Chris & Mike** ([2448bfc](https://github.com/neverinfamous/memory-journal-mcp/commit/2448bfccbc9e436d3f4b70c78208a9f995338518))
- modularize search/index.ts monolith by **Chris & Mike** ([947ad01](https://github.com/neverinfamous/memory-journal-mcp/commit/947ad01bf5b70a8703d80615c819f4b6cd2ab70c))
- modularize admin.ts monolith into admin directory by **Chris & Mike** ([309b571](https://github.com/neverinfamous/memory-journal-mcp/commit/309b571d480178cfcc49e5461262548ab88e7c0e))
- modularize mcp-server.ts into submodules by **Chris & Mike** ([0a6b348](https://github.com/neverinfamous/memory-journal-mcp/commit/0a6b348d90f9b6e3a2671499d0b83536f4d988da))
- modularize sqlite-adapter into logical submodules by **Chris & Mike** ([4497a8a](https://github.com/neverinfamous/memory-journal-mcp/commit/4497a8a1add2153d59d24178ff5996169b026332))
- standardize error handling, tighten type boundaries, and enforce linting rules by **Chris & Mike** ([eab6883](https://github.com/neverinfamous/memory-journal-mcp/commit/eab6883ad40ad6175f482fab6ad7481f19a8ba48))

### Reverts

- remove incorrectly added create_entry_minimal tool by **Chris & Mike** ([e94a11e](https://github.com/neverinfamous/memory-journal-mcp/commit/e94a11eba3fdbcb36b0f3df5b6414869583b78c0))

### Other

- v9.0.0 - Multi-tenant workspaces, native CLI, Git mining, and observability (#649) by **Chris LeRoux** ([c5dfdc5](https://github.com/neverinfamous/memory-journal-mcp/commit/c5dfdc5600e3786bc6696ecd7de259eb2fc2e41b))
- Update code-map.md. by **Chris & Mike** ([48b28f3](https://github.com/neverinfamous/memory-journal-mcp/commit/48b28f34e04fde99170c170cb73c68e9633ed5bf))
- Remove scratch fle. by **Chris & Mike** ([3dbbd17](https://github.com/neverinfamous/memory-journal-mcp/commit/3dbbd172d89670d429cc01784cd8f2badeb7d485))
- Update agent -issues.jsonl and code-map.md. by **Chris & Mike** ([9e15edc](https://github.com/neverinfamous/memory-journal-mcp/commit/9e15edc0339ec15fc6a82b9423f3676fdcc8d447))
- index on main: 8d49f802 fix(core): resolve workspace_id split-brain in agent-context by **Chris & Mike** ([fa84ed6](https://github.com/neverinfamous/memory-journal-mcp/commit/fa84ed616d97aa59da06517d2457816c48c1a9ae))
- Update doc-audit.md by **Chris & Mike** ([5d25c55](https://github.com/neverinfamous/memory-journal-mcp/commit/5d25c552e06b5a750cea309b6be640eaeaf7b077))
- add test by **Chris & Mike** ([1270336](https://github.com/neverinfamous/memory-journal-mcp/commit/1270336792e69601f4b29be15de60d6365ab7ac3))
- Add test-import diagnostic script and integrate code-map generation into run-checks by **Chris & Mike** ([6cfe5b1](https://github.com/neverinfamous/memory-journal-mcp/commit/6cfe5b13d75d09352fc43da1d6fe1e23a432264e))
- Update scripts README with test-import and update-code-map by **Chris & Mike** ([b40fd6a](https://github.com/neverinfamous/memory-journal-mcp/commit/b40fd6aea762dc8c47d93308fe367e2b44bf7f0a))
- Fix code-map generator parsing bugs for resources and prompts by **Chris & Mike** ([1ae669b](https://github.com/neverinfamous/memory-journal-mcp/commit/1ae669b4b6c245e6f5fe82afe6f649ab5f4a8c64))
- Removed hallucinated Journal instructions from adversarial-skill-audit references by **Chris & Mike** ([ac5f35f](https://github.com/neverinfamous/memory-journal-mcp/commit/ac5f35f77c311a709117c95d01a719569d53a999))
- Refactor adversarial-planner: Remove hallucinated Journal instructions by **Chris & Mike** ([dc642d5](https://github.com/neverinfamous/memory-journal-mcp/commit/dc642d516e2cd4b611bad55b343c0516a4115135))
- Fix Vitest test database root directory pollution by **Chris & Mike** ([7ce718c](https://github.com/neverinfamous/memory-journal-mcp/commit/7ce718c3796e6e516d96ed0389a96e39245465b1))
- Fixed setTimeout and sleep in Code Mode sandbox by **Chris & Mike** ([96b5b47](https://github.com/neverinfamous/memory-journal-mcp/commit/96b5b47c92bc988565b2361c9d56fbb5644810c4))
- Fix ZodSchema introspection for project_number injection in handler.ts by **Chris & Mike** ([18cdd87](https://github.com/neverinfamous/memory-journal-mcp/commit/18cdd8703763622af9ee8aa273b41215e5acfd5b))
- Optimize team rbac tool usage by **Chris & Mike** ([4ffca80](https://github.com/neverinfamous/memory-journal-mcp/commit/4ffca80574c5a606f9b5149f3c94b3191a4dc434))
- Optimize team flags tool usage by **Chris & Mike** ([40a64d0](https://github.com/neverinfamous/memory-journal-mcp/commit/40a64d00469062f2b09b94b7aeafef863edcaef2))
- Optimize team io admin tool usage by **Chris & Mike** ([c7751db](https://github.com/neverinfamous/memory-journal-mcp/commit/c7751db48742259a315fdec731db612a5e89a815))
- Optimize team search analytics tool usage by **Chris & Mike** ([9733a25](https://github.com/neverinfamous/memory-journal-mcp/commit/9733a25a8023619afe027e3f52da7419d4b9f1b6))
- Optimize team core tool usage by **Chris & Mike** ([d7817e9](https://github.com/neverinfamous/memory-journal-mcp/commit/d7817e9b035190e8dcdb8f8abee3aac8e2339320))
- Optimize backup tool usage by **Chris & Mike** ([9d398c9](https://github.com/neverinfamous/memory-journal-mcp/commit/9d398c9ec9c377ed795d70e71cf7add8fa5a4d89))
- Optimize github projects tool usage by **Chris & Mike** ([89d87c0](https://github.com/neverinfamous/memory-journal-mcp/commit/89d87c0774f5c2a6e68df055b14d0b63dd793060))
- Optimize github issues tool usage by **Chris & Mike** ([9c0ba33](https://github.com/neverinfamous/memory-journal-mcp/commit/9c0ba3373c56709bf86d21cb303fa204aa6bf262))
- Optimize admin tool usage by **Chris & Mike** ([37bede5](https://github.com/neverinfamous/memory-journal-mcp/commit/37bede5d0cef61dfefe4b7adc2e9447d70544a0d))
- Optimize io tool usage by **Chris & Mike** ([bdbaa5a](https://github.com/neverinfamous/memory-journal-mcp/commit/bdbaa5a2f8fee229748e313ef56e65088066e00d))
- Optimize relationships tool usage by **Chris & Mike** ([9d90aa6](https://github.com/neverinfamous/memory-journal-mcp/commit/9d90aa6e383346cc3dfa5d610ce12ae04870fb3f))
- Optimize analytics tool usage by **Chris & Mike** ([1770c23](https://github.com/neverinfamous/memory-journal-mcp/commit/1770c23227f89eec0187e5d05d4ec75e793b539a))
- Optimize search tool usage by **Chris & Mike** ([a972815](https://github.com/neverinfamous/memory-journal-mcp/commit/a97281554b8680c2dc6de614b884880bd88e2fa0))
- Optimize core tool usage by **Chris & Mike** ([122bcff](https://github.com/neverinfamous/memory-journal-mcp/commit/122bcfff5bbfefead8f285489a6cf754f74fb809))
- Fix worker-api-proxy alias interception by **Chris & Mike** ([9858535](https://github.com/neverinfamous/memory-journal-mcp/commit/98585356bcaf990f1bd5f3a0873c70958f2296cf))
- Fix schema aliasing bugs by **Chris & Mike** ([f2c7ece](https://github.com/neverinfamous/memory-journal-mcp/commit/f2c7ece7357f45f6228bbd4500cd42d2ffecfcb9))
- Optimize team-rbac tool usage by **Chris & Mike** ([2761414](https://github.com/neverinfamous/memory-journal-mcp/commit/2761414720aa053468ba423e99e8a514cacb560c))
- Optimize team-flags tool usage by **Chris & Mike** ([4b1d6df](https://github.com/neverinfamous/memory-journal-mcp/commit/4b1d6df9a1ab85ace147272c4cf103ef38ecd7ef))
- Optimize team-io-admin tool usage by **Chris & Mike** ([4122181](https://github.com/neverinfamous/memory-journal-mcp/commit/4122181c8cf1a0a06ab7fd0db1282310f03639e5))
- Optimize team-search-analytics tool usage by **Chris & Mike** ([b229db2](https://github.com/neverinfamous/memory-journal-mcp/commit/b229db27636a22c236d3ecafd84c5a2618f643fb))
- Optimize codemode tool usage by **Chris & Mike** ([1365028](https://github.com/neverinfamous/memory-journal-mcp/commit/1365028c03e55f81df0d2b52fd4bd501ae251ceb))
- Optimize team tool usage by **Chris & Mike** ([092fbf2](https://github.com/neverinfamous/memory-journal-mcp/commit/092fbf295a6d116a52e22304615b74ec023be021))
- Optimize github tool usage by **Chris & Mike** ([fd146d5](https://github.com/neverinfamous/memory-journal-mcp/commit/fd146d5cec0bf1dd27dae28e2b30127a127a2ddc))
- Update UNRELEASED.md with usability testing fixes by **Chris & Mike** ([54429eb](https://github.com/neverinfamous/memory-journal-mcp/commit/54429ebc52a0cfe002c65af55d4f26bc7966ab8f))
- Revert message alias to fix e2e test failures by **Chris & Mike** ([963e080](https://github.com/neverinfamous/memory-journal-mcp/commit/963e0800d77ec96c44a1b5b3f1982d700ab9afa5))
- Update UNRELEASED.md with Admin Code Mode schema strictness fixes by **Chris & Mike** ([2452583](https://github.com/neverinfamous/memory-journal-mcp/commit/2452583159c7d3406c7353dbf4d7cae620567f2a))
- Update test-usability-admin.md with Code Mode findings by **Chris & Mike** ([b0aec8c](https://github.com/neverinfamous/memory-journal-mcp/commit/b0aec8cc02635260fdbfa1284a40f7a691cb0c44))
- Update UNRELEASED.md with Code Mode hallucination trap fixes by **Chris & Mike** ([6d771b9](https://github.com/neverinfamous/memory-journal-mcp/commit/6d771b9293002c8ae76c2eed024fdabaaa7b2864))
- Add mcp server name to prompt titles. by **Chris & Mike** ([c4748e1](https://github.com/neverinfamous/memory-journal-mcp/commit/c4748e152c435647d777488c32ad710d137cdd4e))
- Update UNRELEASED.md with admin group optimization fixes by **Chris & Mike** ([225005d](https://github.com/neverinfamous/memory-journal-mcp/commit/225005dbaae0b9116997adaaf0de610d3c9a0cf1))
- Optimize admin tool usage and fix TypeScript errors by **Chris & Mike** ([8518c68](https://github.com/neverinfamous/memory-journal-mcp/commit/8518c68467b679c58b3033a58355db4125857910))
- Fix Code Mode transparent cross-group routing validation error interception by **Chris & Mike** ([e8d7d8b](https://github.com/neverinfamous/memory-journal-mcp/commit/e8d7d8b9cb833b475afa860e6ae12a3daa888647))
- Fix deletedCount proxy in Code Mode by **Chris & Mike** ([a93b493](https://github.com/neverinfamous/memory-journal-mcp/commit/a93b49352872865878d7de0ef149c167cf9b09b8))
- Fix Code Mode async/await proxy, IPC serialization, and deep normalizer stability issues by **Chris & Mike** ([a24ace0](https://github.com/neverinfamous/memory-journal-mcp/commit/a24ace02b050c89d5e8b5538ca5d6475b086de19))
- Cleaned up UNRELEASED.md. by **Chris & Mike** ([d24581d](https://github.com/neverinfamous/memory-journal-mcp/commit/d24581db2e6bbf7368e2c4737c26ffbe616a77c8))
- Optimize Code Mode sandbox and resolve GitHub resource fallback issues by **Chris & Mike** ([8d147d1](https://github.com/neverinfamous/memory-journal-mcp/commit/8d147d1c17d386b6c4037d7d23aaa1c47897025e))
- Fix hallucinated parameter in Code Mode error matrix test by **Chris & Mike** ([da4b058](https://github.com/neverinfamous/memory-journal-mcp/commit/da4b058bb39eae4aaeedbefbbc7c904a216bd877))
- Fix cross_team_search schema validation regression and add comprehensive tests by **Chris & Mike** ([c976b7f](https://github.com/neverinfamous/memory-journal-mcp/commit/c976b7fbfcfcd6582708ed120ac82ef11ad9892f))
- Add cross_team_search to testing prompts by **Chris & Mike** ([cc42369](https://github.com/neverinfamous/memory-journal-mcp/commit/cc42369a530e886a0ba5c9268a948858986bde93))
- Fix cross_team_search missing primary db and TS errors by **Chris & Mike** ([5c655a9](https://github.com/neverinfamous/memory-journal-mcp/commit/5c655a93219af6836dea3546bfe5c3c1adb82833))
- Update badges. by **Chris & Mike** ([2bb060e](https://github.com/neverinfamous/memory-journal-mcp/commit/2bb060ed6cba37f5afb4b5835a44ef57d2dc056b))
- Fix codemode bypass for team tools and add code mode aliases by **Chris & Mike** ([bac3f2f](https://github.com/neverinfamous/memory-journal-mcp/commit/bac3f2f037c4d7bcda30db1bfd5c2bbdf85362de))

### Sync

- pull latest vendor updates from adamic and fix lint by **Chris & Mike** ([e62b9c2](https://github.com/neverinfamous/memory-journal-mcp/commit/e62b9c29e87feaaf8c9eda377fb5f231507d05b6))

### Vendor

- sync lib-git-history updates from adamic by **Chris & Mike** ([73c73b9](https://github.com/neverinfamous/memory-journal-mcp/commit/73c73b94ab5f23aaa9081375059087a71654c589))

_617 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v8.0.1 - 2026-05-31]

### Bug Fixes

- compile sqlite-vec from source on alpine to eliminate CVEs (#602) by **Chris LeRoux** ([d9212ae](https://github.com/neverinfamous/memory-journal-mcp/commit/d9212aec8b526eff977b4f8e08f39b5e3c0263ec))

### Other

- v8.0.1 - Alpine migration and sqlite-vec compilation fix (#605) by **Chris LeRoux** ([13ec4c6](https://github.com/neverinfamous/memory-journal-mcp/commit/13ec4c6c253cf44dcc9f9be3194c81e3b1aba98a))

_1 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v8.0.0 - 2026-05-31]

### Other

- Release v8.0.0 (#598) by **Chris LeRoux** ([fcab2d7](https://github.com/neverinfamous/memory-journal-mcp/commit/fcab2d750ac51334a6d138c952f47ac7843e14a3))

_8 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v7.7.1 - 2026-05-15]

### Other

- v7.7.1 - Dependency and Security Patches (#541) by **Chris LeRoux** ([73326a5](https://github.com/neverinfamous/memory-journal-mcp/commit/73326a520ce4e6db5f086ac7b901ff9d9cfa8ed3))

_4 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v7.7.0 - 2026-05-06]

### Other

- v7.7.0 - Release (#530) by **Chris LeRoux** ([118dfd0](https://github.com/neverinfamous/memory-journal-mcp/commit/118dfd0a1a451e47fb61926901d8cee9128b9f7f))

_5 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v7.6.1 - 2026-04-22]

_1 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v7.6.0 - 2026-04-22]

### Other

- Release v7.6.0 (#492) by **Chris LeRoux** ([b66c375](https://github.com/neverinfamous/memory-journal-mcp/commit/b66c375a5f0c6f4b54e73f63996631b139681e82))

_5 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v7.5.0 - 2026-04-13]

### Other

- v7.5.0 - Agent Skills, Hush Protocol, Pre-Push Automation & Security Updates (#466) by **Chris LeRoux** ([d74a852](https://github.com/neverinfamous/memory-journal-mcp/commit/d74a852ee0c2a8df99abd3522aead19cfd51d28e))

_3 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v7.4.0 - 2026-04-11]

### Other

- v7.4.0 - Adaptive Analytics and Context Enhancements (#437) by **Chris LeRoux** ([67853d1](https://github.com/neverinfamous/memory-journal-mcp/commit/67853d18cf5a093b0280f35d147e888b118b8849))

## [v7.3.0 - 2026-04-11]

### Other

- Release v7.3.0 (#429) by **Chris LeRoux** ([14d9c70](https://github.com/neverinfamous/memory-journal-mcp/commit/14d9c70ea17deb637cde33b8b45fa57063c9e217))

## [v7.2.0 - 2026-04-09]

_1 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v7.1.0 - 2026-04-08]

### Other

- v7.1.0 - IO Tool Group, Markdown Interoperability & CI Security Hardening (#380) by **Chris LeRoux** ([899057e](https://github.com/neverinfamous/memory-journal-mcp/commit/899057eb263f59766b0649bb3547b49615e9d21d))

## [v7.0.1 - 2026-04-07]

### Other

- v7.0.1 - CI Validation & Documentation Cleanup (#377) by **Chris LeRoux** ([2e25973](https://github.com/neverinfamous/memory-journal-mcp/commit/2e25973aa8e9e26760ac40666671391748f4af44))

_1 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v7.0.0 - 2026-04-07]

### Other

- v7.0.0 - Observability, Hybrid Search & Breaking Env Cleanup (#373) by **Chris LeRoux** ([8dc855b](https://github.com/neverinfamous/memory-journal-mcp/commit/8dc855b2109c069f96e19f3201d52353d89f852c))

_9 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v6.3.0 - 2026-03-27]

### Other

- v6.3.0 - Multi-Project Workflows & Release Readiness (#337) by **Chris LeRoux** ([fdec93d](https://github.com/neverinfamous/memory-journal-mcp/commit/fdec93de6eea2dd532bbf613b971b2f199fcab8b))

_1 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v6.2.1 - 2026-03-23]

### Other

- v6.2.1 - CI gatekeeper, SDK Zod validation fixes, dual-schema docs (#325) by **Chris LeRoux** ([968ea6e](https://github.com/neverinfamous/memory-journal-mcp/commit/968ea6ed1bb484c98a70048e4ef70e8c5eb13b72))

## [v6.1.2 - 2026-03-23]

### Other

- v6.1.2 - Remove ref from Docker checkout, remove orphaned jose import (#309) by **Chris LeRoux** ([40f6155](https://github.com/neverinfamous/memory-journal-mcp/commit/40f615566e5e03f145d6a3b8c9dfdf185476fd79))

## [v6.1.1 - 2026-03-23]

### Other

- v6.1.1 - CodeQL security and hygiene patch (#308) by **Chris LeRoux** ([c733b1e](https://github.com/neverinfamous/memory-journal-mcp/commit/c733b1e87b8dea63214fb79bfe632fe049d54e7e))

## [v6.1.0 - 2026-03-22]

### Other

- v6.1.0 - Team Parity, Dynamic Help, Code Mode Auto-Return (#307) by **Chris LeRoux** ([f86e1a3](https://github.com/neverinfamous/memory-journal-mcp/commit/f86e1a374a332d829bb8db6e8ca087a9e7f4a3a2))

## [v6.0.1 - 2026-03-14]

### Features

- wire --enable-hsts CLI flag and MCP_ENABLE_HSTS env var to HTTP transport by **Chris & Mike** ([b4c9fb0](https://github.com/neverinfamous/memory-journal-mcp/commit/b4c9fb0646cc22c3d53a3ca647725e017cc9fcfe))
- migrate to dual-backend sqlite with better-sqlite3 and sql.js fallback by **Chris & Mike** ([4a72e04](https://github.com/neverinfamous/memory-journal-mcp/commit/4a72e0422c3cec34fbd80511cb4ec0f17a52816e))
- integrate UNRELEASED.md workflow by **Chris & Mike** ([8b166cf](https://github.com/neverinfamous/memory-journal-mcp/commit/8b166cf542db94e79473f47474a914156d133798))
- add agentic workflows - deps maintenance, docs drift, CI health (#238) by **Chris LeRoux** ([3bd1f64](https://github.com/neverinfamous/memory-journal-mcp/commit/3bd1f642a56dbaa55ee536e8ca964d7a0160db9b))

### Bug Fixes

- close-before-reconnect transport pattern, Copilot fixes, docs by **Chris & Mike** ([f42f067](https://github.com/neverinfamous/memory-journal-mcp/commit/f42f067092277420554b3535305ce7464016030d))
- correct milestoneCount field from total to count in codemode2 tests by **Chris & Mike** ([6e48013](https://github.com/neverinfamous/memory-journal-mcp/commit/6e48013496be8da75d131fdadf2dc3d568310486))
- correct 3 field name mismatches in codemode2 test spec - Kanban status: 'In Progress' -> 'In progress' (matches actual status option) - Traffic assertion: traffic.clones -> traffic.traffic?.clones (nested structure) - Export assertion: entry_type -> entryType (camelCase in export JSON) by **Chris & Mike** ([fe4ccbf](https://github.com/neverinfamous/memory-journal-mcp/commit/fe4ccbf2318f2b583c54afc1b4b85ed03d6c36fa))
- correct camelCase field names in code mode test spec (entry_type → entryType, remove importance/importanceBreakdown expectations) by **Chris & Mike** ([cc081ee](https://github.com/neverinfamous/memory-journal-mcp/commit/cc081ee7f1bf543db7332067fe1bda58b0bdab94))
- honor is_personal filter in cross-DB queries by **Chris & Mike** ([78dab33](https://github.com/neverinfamous/memory-journal-mcp/commit/78dab339a936d567424195035a427e7ceb6be97b))
- code mode admin help examples and readonly docs by **Chris & Mike** ([7b315cf](https://github.com/neverinfamous/memory-journal-mcp/commit/7b315cf9d1fa01e1f1e6954619a8366b421f39d1))
- cross-DB search limit drops entries during mergeAndDedup by **Chris & Mike** ([c61dc1e](https://github.com/neverinfamous/memory-journal-mcp/commit/c61dc1e0760552f96d0c6cf06f3df5a651891dcf))
- mermaid graph resources return raw text instead of JSON envelopes by **Chris & Mike** ([6e7275b](https://github.com/neverinfamous/memory-journal-mcp/commit/6e7275b5b96cb66d961e14dbf97e8f599f697be5))
- eliminate kanban race condition using idempotent addProjectItem by **Chris & Mike** ([c2dc563](https://github.com/neverinfamous/memory-journal-mcp/commit/c2dc5636f1b5f86b1c95b685880e0aad814a4389))
- add 1s delay before kanban board query in close_github_issue_with_entry by **Chris & Mike** ([0b1cffc](https://github.com/neverinfamous/memory-journal-mcp/commit/0b1cffcc02349e40e3e2bb45477e84da6ffd15cd))
- merge_tags FOREIGN KEY constraint + briefing format spec by **Chris & Mike** ([1a029f8](https://github.com/neverinfamous/memory-journal-mcp/commit/1a029f8e3322e9bfd0f3f6973b8805b88d7dde20))
- use relaxedNumber() in get_github_issues/prs inputSchema for structured validation errors by **Chris & Mike** ([e33decc](https://github.com/neverinfamous/memory-journal-mcp/commit/e33decc4bda6fefa3e53e5943799dfed3a6f0fa7))
- export_entries entry_types filter scans full database instead of truncated window by **Chris & Mike** ([3eaf694](https://github.com/neverinfamous/memory-journal-mcp/commit/3eaf694192cb78dbd7f0b3b66b52edb7691a52b7))
- quality gate hint always shown regardless of hint_on_empty by **Chris & Mike** ([8b48c7a](https://github.com/neverinfamous/memory-journal-mcp/commit/8b48c7a00a5ae27e45e02e30feaeef3e1f94aba1))
- semantic_search hint_on_empty quality gate - treat low-similarity results as noise by **Chris & Mike** ([2c8309f](https://github.com/neverinfamous/memory-journal-mcp/commit/2c8309f3c1549bd34164cd867e89574898760eee))
- vector index reports failed entries, add Code Mode getRecent alias by **Chris & Mike** ([9b0410f](https://github.com/neverinfamous/memory-journal-mcp/commit/9b0410f1e0af57a34c2f1d9354fc1df1bfeffef4))
- correct invalid significance_type in test-tools.md (minor_improvement → lesson_learned) by **Chris & Mike** ([f33fc95](https://github.com/neverinfamous/memory-journal-mcp/commit/f33fc95d357bee312de8015d468d25dbc4ea107d))
- standardize native wrapper mapping for rawDb exec routines by **Chris & Mike** ([4e7d2a2](https://github.com/neverinfamous/memory-journal-mcp/commit/4e7d2a20168219d239576518a398349eedeec58f))
- resolve zod version conflict with openai by **Chris & Mike** ([ea08b43](https://github.com/neverinfamous/memory-journal-mcp/commit/ea08b43bff04d687fc8316d0896d8f404e11defa))
- resolve native driver test failures by **Chris & Mike** ([61739e5](https://github.com/neverinfamous/memory-journal-mcp/commit/61739e56d57b045386cc1faa9a7108b39e8b4288))
- resolve ESLint type imports and unused variable warnings in HTTP server by **Chris & Mike** ([57608ba](https://github.com/neverinfamous/memory-journal-mcp/commit/57608babfd3ad12b95279b3093bb96a5f47f0ed3))
- revert docker/scout-action to v1.18.2 — v1.20.1 returns 403 on asset download (#235) by **Chris LeRoux** ([78ef35e](https://github.com/neverinfamous/memory-journal-mcp/commit/78ef35e341756eba84b8dfa7757b0fd17551caf8))

### Performance

- enable tsup splitting, migrate tags/relationships to direct prepare by **Chris & Mike** ([151dd4c](https://github.com/neverinfamous/memory-journal-mcp/commit/151dd4ce69e4d57a12f22d9ad87a5c728b8e3cd4))
- migrate to @huggingface/transformers v3, add tsup build, batch semantic search, parallelize briefing by **Chris & Mike** ([a908bf0](https://github.com/neverinfamous/memory-journal-mcp/commit/a908bf0181463851757c7b86d67d5bde7e173f6e))
- serialize bounds, query columns, and defer WASM imports by **Chris & Mike** ([57a7f57](https://github.com/neverinfamous/memory-journal-mcp/commit/57a7f574a003a1ef2361408f1f415ea4e854ddd2))
- optimize sqlite projections and bound github api cache by **Chris & Mike** ([43f2e91](https://github.com/neverinfamous/memory-journal-mcp/commit/43f2e911d0bb5cbcb8b2310d666d0715cffd9892))

### Code Quality

- tighten briefing format spec in server-instructions by **Chris & Mike** ([792e532](https://github.com/neverinfamous/memory-journal-mcp/commit/792e532aba1ce7bd0c443e9fb4e33f15fa1654a5))
- rename ErrorResponseFields → ErrorFieldsMixin, formatHandlerErrorResponse → formatHandlerError for cross-server naming consistency by **Chris & Mike** ([9bd18f8](https://github.com/neverinfamous/memory-journal-mcp/commit/9bd18f856d042805f2376115122322b118f71083))
- sharpen Session Start directive in server instructions by **Chris & Mike** ([4ba74e9](https://github.com/neverinfamous/memory-journal-mcp/commit/4ba74e969fc4d899d66286106ec7dd0d3be99e8d))
- extract magic values into named constants (audit round 10) by **Chris & Mike** ([e4b1a75](https://github.com/neverinfamous/memory-journal-mcp/commit/e4b1a75cd2767ca6a9ed934c8595dc06e43c15ce))
- code quality audit round 5 — deduplicate GitHub guards, add vector debug logging, extract constants, parallelize API calls by **Chris & Mike** ([6c2f176](https://github.com/neverinfamous/memory-journal-mcp/commit/6c2f176e1a921414cc554869532d6bd43c803213))
- code quality audit fixes (round 3) — 13 findings resolved by **Chris & Mike** ([38c573a](https://github.com/neverinfamous/memory-journal-mcp/commit/38c573ad5479f3c4b526e67180d9d66ed5064bca))
- code quality audit - dedup resolveAuthor, fix type cast, split briefing, batch N+1 queries by **Chris & Mike** ([5019e2a](https://github.com/neverinfamous/memory-journal-mcp/commit/5019e2a86eaf96ad7825333e3e9df2bde1874394))
- modularize EntriesManager into crud, search, importance, statistics modules by **Chris & Mike** ([52785a2](https://github.com/neverinfamous/memory-journal-mcp/commit/52785a23494849ad00346aef2ddfc27172112bcd))
- remove WASM sql.js fallback and streamline native driver by **Chris & Mike** ([ffd26b0](https://github.com/neverinfamous/memory-journal-mcp/commit/ffd26b069bd85c5e77e36bc7e274753887cf33df))
- extract HTTP server logic into submodules (Phase 4) by **Chris & Mike** ([3aae1c0](https://github.com/neverinfamous/memory-journal-mcp/commit/3aae1c02c6d46ef01ad4eec1fb8aa575116a9837))
- extract core resources into submodules (Phase 3) by **Chris & Mike** ([57d5d1d](https://github.com/neverinfamous/memory-journal-mcp/commit/57d5d1d2922578bb58904666fbe5d1ea2cb8c9d9))
- Convert bare errors to typed classes and fix naming inconsistencies by **Chris & Mike** ([9386fcd](https://github.com/neverinfamous/memory-journal-mcp/commit/9386fcd3e837fdc199ffaee6a2a1820bb0f57af3))

### Other

- v6.0.1 - Docker image optimization, CI dependency updates (#268) by **Chris LeRoux** ([f8ea705](https://github.com/neverinfamous/memory-journal-mcp/commit/f8ea705f36257fc8b65cdbd27725d967143b4509))
- v6.0.0 - Code Mode, OAuth 2.1, FTS5, architecture overhaul by **Chris & Mike** ([6ccb6c4](https://github.com/neverinfamous/memory-journal-mcp/commit/6ccb6c48c6d4eeacd235a33e499ebe6f6f757225))
- Add Code Mode comprehensive test coverage (Phases 16-27) by **Chris & Mike** ([02bd56b](https://github.com/neverinfamous/memory-journal-mcp/commit/02bd56b4ffa2e760699470fbe8bacc84e16878ed))
- Generated server-instruictions.ts by **Chris & Mike** ([3a6dae6](https://github.com/neverinfamous/memory-journal-mcp/commit/3a6dae6d9d59f86216136b7ea2d3b4d97e4d66cd))
- Update license. by **Chris & Mike** ([9c47c6b](https://github.com/neverinfamous/memory-journal-mcp/commit/9c47c6bbbb8b31ac4b84f3a6edee977a315d5618))
- Fix vec0 upsert: DELETE+INSERT instead of INSERT OR REPLACE by **Chris & Mike** ([54a3aaa](https://github.com/neverinfamous/memory-journal-mcp/commit/54a3aaac7d2bc6929ce0a7cb44a6b37e4da6eeda))
- Fix sqlite-vec: use BigInt() for vec0 PKs per official example by **Chris & Mike** ([b1edfe0](https://github.com/neverinfamous/memory-journal-mcp/commit/b1edfe07c5e7e14553dd64b6343d398c9d17ab73))
- Fix sqlite-vec integer PK rejection by coercing entry IDs with Number() by **Chris & Mike** ([19839f5](https://github.com/neverinfamous/memory-journal-mcp/commit/19839f50887a26ff51cd0fd20393107b7ed87a66))
- Surface real error messages in vector index tool responses by **Chris & Mike** ([a7460f9](https://github.com/neverinfamous/memory-journal-mcp/commit/a7460f968f21c4d837fbc7127b698177b3b1596f))
- Enforce LF line endings via .gitattributes by **Chris & Mike** ([abdb61c](https://github.com/neverinfamous/memory-journal-mcp/commit/abdb61c463f67819ebef8e906175cea5ba4439c2))
- FTS5 full-text search, generator script fix, test prompt updates by **Chris & Mike** ([4319e2f](https://github.com/neverinfamous/memory-journal-mcp/commit/4319e2fc0671eec559060a96bc4f4fee2542c4f1))
- Consolidate test output and docs to standard locations by **Chris & Mike** ([67720ba](https://github.com/neverinfamous/memory-journal-mcp/commit/67720ba8a99de05c23748ce8203c206d423bd893))
- Replace vectra with sqlite-vec for vector search by **Chris & Mike** ([64f1423](https://github.com/neverinfamous/memory-journal-mcp/commit/64f14235a3103fa9b26740c6ee3372ebc5568252))
- Refactor SELECT * queries to use explicit ENTRY_COLUMNS projections by **Chris & Mike** ([eeec647](https://github.com/neverinfamous/memory-journal-mcp/commit/eeec64781a6ff5a2a27e45a34ecdbe879dc68efa))
- Code quality audit (round 2): type safety, duplication, magic values, performance by **Chris & Mike** ([c56a4be](https://github.com/neverinfamous/memory-journal-mcp/commit/c56a4be3db392f524d87f5e4b77e70a5eadb8471))
- Perf - Async I/O refactoring and source map removal by **Chris & Mike** ([c1ab68d](https://github.com/neverinfamous/memory-journal-mcp/commit/c1ab68d1b37de97f37441ebf89c4e80ae7d6947a))
- Migrate all handlers to enriched formatHandlerErrorResponse with ErrorResponseFields output schema extension by **Chris & Mike** ([cfd764c](https://github.com/neverinfamous/memory-journal-mcp/commit/cfd764cbd126acd3e14fc4fc4379cbb6d32ed4e0))

_47 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v5.1.1 - 2026-03-10]

### Other

- v5.1.1 - Dependency Updates (#234) by **Chris LeRoux** ([d0464d2](https://github.com/neverinfamous/memory-journal-mcp/commit/d0464d2d5a7b6b69fead126b08f7abf7c41f7b65))

## [v5.1.0 - 2026-03-07]

### Other

- v5.1.0 - Session Summary and Performance Optimization (#228) by **Chris LeRoux** ([5abef17](https://github.com/neverinfamous/memory-journal-mcp/commit/5abef17b955b53b72198e2a6953ea4f1165a6bcf))

## [v5.0.1 - 2026-03-06]

### Other

- v5.0.1 - GHSA-qffp-2rhf-9h96 (tar) security patch (#209) by **Chris LeRoux** ([1e4b7bd](https://github.com/neverinfamous/memory-journal-mcp/commit/1e4b7bd94ec62a249381190acaa509ceafcd2999))

## [v5.0.0 - 2026-03-06]

### Other

- v5.0.0 - Major Architecture & Security Release (#206) by **Chris LeRoux** ([0698f4f](https://github.com/neverinfamous/memory-journal-mcp/commit/0698f4fd16f942d4cb4620ee9b5833c405d7d3c8))

## [v4.5.0 - 2026-03-02]

### Other

- v4.5.0 - Automated scheduling, security hardening, and quality improvements (#176) by **Chris LeRoux** ([2b46c60](https://github.com/neverinfamous/memory-journal-mcp/commit/2b46c60e6f9e32b97d2a60c7ca5c40faa3161062))

## [v4.4.2 - 2026-02-28]

### Other

- v4.4.2 - CVE Remediation: patch npm bundled minimatch in Dockerfile (#157) by **Chris LeRoux** ([af64aac](https://github.com/neverinfamous/memory-journal-mcp/commit/af64aac975bdb9dd49b99cade53ac08f3d4653ed))

## [v4.4.1 - 2026-02-28]

### Other

- v4.4.1 - CVE Remediation (minimatch) (#156) by **Chris LeRoux** ([67943cf](https://github.com/neverinfamous/memory-journal-mcp/commit/67943cfe6d9fc550b42fc90e3a5a7658debbdb25))

## [v4.4.0 - 2026-02-28]

### Features

- add --server-host CLI option and MCP_HOST env var for HTTP bind address (#98) by **Chris LeRoux** ([74e6965](https://github.com/neverinfamous/memory-journal-mcp/commit/74e6965699a1932da9e24791cc614d21a6cd46f0))

### Bug Fixes

- patch CVE-2026-26960 (tar 7.5.7 -> 7.5.8) (#127) by **Chris LeRoux** ([1528cec](https://github.com/neverinfamous/memory-journal-mcp/commit/1528cec88244940ea5eee4a9ea33fadad5a7b57f))
- P154 proactive existence checks for delete_entry, link_entries, visualize_relationships (#100) by **Chris LeRoux** ([a57b447](https://github.com/neverinfamous/memory-journal-mcp/commit/a57b447a919fb36ff5c2fef454935371e5c18383))
- update qs 6.14.1 to 6.14.2 (GHSA-w7fw-mjwx-w883) (#99) by **Chris LeRoux** ([c3ff58a](https://github.com/neverinfamous/memory-journal-mcp/commit/c3ff58afb805bec44134c852aac408dd49a88992))

### Other

- v4.4.0 - Milestones, Insights, Security Hardening & Performance (#155) by **Chris LeRoux** ([65653df](https://github.com/neverinfamous/memory-journal-mcp/commit/65653dfdbe4a55c957100a1c66dee12c75841c08))

_11 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v4.3.1 - 2026-02-05]

### Bug Fixes

- update tar to 7.5.7 for CVE-2026-24842 (#92) by **Chris LeRoux** ([0d62c26](https://github.com/neverinfamous/memory-journal-mcp/commit/0d62c26d696fa6c120c5e2e4c1b768312423b7e7))
- get_cross_project_insights outputSchema validation for empty results (#90) by **Chris LeRoux** ([d7a49ee](https://github.com/neverinfamous/memory-journal-mcp/commit/d7a49ee21fa71184a6d96502d03587effe300405))

### Security

- patch npm bundled tar@7.5.3 to 7.5.4 in Dockerfile for CVE-2026-23950 by **Chris & Mike** ([a6da3be](https://github.com/neverinfamous/memory-journal-mcp/commit/a6da3be9912aff2585996f8f8ef57abe19723574))
- fix CVE-2026-23950 by adding tar@^7.5.4 override by **Chris & Mike** ([22e5766](https://github.com/neverinfamous/memory-journal-mcp/commit/22e5766fe8cd71ca230dbfa156cb7c9fd77aa416))

_8 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v4.3.0 - 2026-01-18]

### Features

- add secondary sort, issueUrl auto-population, and harmonized graph arrows by **Chris & Mike** ([88b2dcb](https://github.com/neverinfamous/memory-journal-mcp/commit/88b2dcbf0295e3c6c9f12c6a596d0d623d81b5ac))
- add significance gradients with computed importance scores by **Chris & Mike** ([e87a137](https://github.com/neverinfamous/memory-journal-mcp/commit/e87a137a4b83bff5e34348e32f72202509024649))
- add enhanced analytics metrics to get_statistics by **Chris & Mike** ([5970be7](https://github.com/neverinfamous/memory-journal-mcp/commit/5970be7ecbad60ee3a1b63b8639d3677690b24d7))
- add causal relationship types (blocked_by, resolved, caused) by **Chris & Mike** ([fab18e7](https://github.com/neverinfamous/memory-journal-mcp/commit/fab18e7c9fe5e474af31ccc6f8e13ac3aa24676d))

### Bug Fixes

- remove tag trigger from Docker workflow to prevent duplicate builds by **Chris & Mike** ([20c87f8](https://github.com/neverinfamous/memory-journal-mcp/commit/20c87f85d59407750888fa35f8782c3cfd0bc389))

### Other

- v4.3.0 - Causal relationships, enhanced analytics, significance gradients by **Chris & Mike** ([879303d](https://github.com/neverinfamous/memory-journal-mcp/commit/879303d1fd0b67dafa48d4bc76d3e2bcbe6f11c5))
- Update last modified dates on readmes. by **Chris & Mike** ([229510f](https://github.com/neverinfamous/memory-journal-mcp/commit/229510fe200955116e7a2167be1004e96de9df02))
- Standardize release notes filenames to v{version}.md format by **Chris & Mike** ([2ee650c](https://github.com/neverinfamous/memory-journal-mcp/commit/2ee650c7aeb92cf1cf8823e910b7062c94228454))

_1 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v4.2.0 - 2026-01-18]

### Features

- expand outputSchema coverage to 31 tools, fix CI status cancelled handling by **Chris & Mike** ([135b7c9](https://github.com/neverinfamous/memory-journal-mcp/commit/135b7c9e2ed6c58efefa451aac28e4c1acb44e01))
- enhance restore_backup warning and PR timeline metadata by **Chris & Mike** ([32508c7](https://github.com/neverinfamous/memory-journal-mcp/commit/32508c7b364f08439411100b00c305d10c6c80bc))
- add duplicate relationship detection to link_entries by **Chris & Mike** ([a7073cf](https://github.com/neverinfamous/memory-journal-mcp/commit/a7073cfcc6ff3b35de5be1af463f36418f9797fe))
- add cleanup_backups tool, merge_tags tool, enhance semantic_search hint by **Chris & Mike** ([90d512b](https://github.com/neverinfamous/memory-journal-mcp/commit/90d512b5e321eb74a49ea0e5676d9c721e76b636))
- add stateless HTTP mode for serverless deployments by **Chris & Mike** ([d845c0e](https://github.com/neverinfamous/memory-journal-mcp/commit/d845c0ef0e2dd5b1021ed890092faf6a5795c11e))
- implement HTTP/SSE transport with StreamableHTTPServerTransport by **Chris & Mike** ([b8c5ca9](https://github.com/neverinfamous/memory-journal-mcp/commit/b8c5ca9204918ae5a80ab715f03c7074c26b94e6))

### Bug Fixes

- add CORS support for browser-based MCP clients (e.g., MCP Inspector) by **Chris & Mike** ([2a26e94](https://github.com/neverinfamous/memory-journal-mcp/commit/2a26e945516d1e71b2be3324c03efa40609a993b))
- apply version tag on both releases and main branch deploys by **Chris & Mike** ([93e1002](https://github.com/neverinfamous/memory-journal-mcp/commit/93e10029092539194c2ad2f0f850f657ee4c1aff))
- apply latest tag on both releases and main branch deploys by **Chris & Mike** ([cac1585](https://github.com/neverinfamous/memory-journal-mcp/commit/cac1585c3f80f565265cf3554c5681ab672869b3))
- update version references to 4.1.0 in source files, server.json, DOCKER_README by **Chris & Mike** ([78c90ff](https://github.com/neverinfamous/memory-journal-mcp/commit/78c90fffc208a636f7d44cba27c9012115e93593))

### Code Quality

- simplify version management - read from package.json by **Chris & Mike** ([c7aac51](https://github.com/neverinfamous/memory-journal-mcp/commit/c7aac5122b5c6b6e6c5893a753a15cd4948e5949))

### Other

- v4.2.0 - HTTP/SSE Transport & Maintenance by **Chris & Mike** ([8ca3e75](https://github.com/neverinfamous/memory-journal-mcp/commit/8ca3e750147f5da93a8b1fd894559622ec66c6d8))
- Update Docker repository short description. by **Chris & Mike** ([52d659c](https://github.com/neverinfamous/memory-journal-mcp/commit/52d659cf0cbb8975e6bacbbc9705068636de5743))

_8 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v4.1.0 - 2026-01-17]

### Features

- add auto-rebuild index, move_to_done, and autoContext docs by **Chris & Mike** ([c519443](https://github.com/neverinfamous/memory-journal-mcp/commit/c5194432fbd1b85a0467a04389df16333a9933db))
- add semantic_search hint_on_empty flag, PR resource hints, GitHub fallback docs by **Chris & Mike** ([6f358c8](https://github.com/neverinfamous/memory-journal-mcp/commit/6f358c880003504c23ad037aebd0ea8e2264b678))
- expand structuredContent coverage from 5 to 24 tools by **Chris & Mike** ([86ad8fc](https://github.com/neverinfamous/memory-journal-mcp/commit/86ad8fc9689debd2c0e49f088e86ccca5cb1b7de))
- add MCP icons array support (2025-11-25 spec) by **Chris & Mike** ([0da8950](https://github.com/neverinfamous/memory-journal-mcp/commit/0da89509b38d9c8eb898f899c947f14e7a3ff4b0))
- add MCP progress notifications for long-running operations by **Chris & Mike** ([04a27a6](https://github.com/neverinfamous/memory-journal-mcp/commit/04a27a693b6fbe990849dd9475884913a81180de))

### Bug Fixes

- npm publish checkout handles release and workflow_dispatch triggers by **Chris & Mike** ([65caf57](https://github.com/neverinfamous/memory-journal-mcp/commit/65caf5745498a628b4cdc8230cb8a6fc25a29e34))
- latest and version tags only on releases, not workflow_run by **Chris & Mike** ([6d1ca83](https://github.com/neverinfamous/memory-journal-mcp/commit/6d1ca83e50c6bda5476edabf3704796d717f8e24))
- update VERSION file to 4.1.0 (was missed during release) by **Chris & Mike** ([ca07bd4](https://github.com/neverinfamous/memory-journal-mcp/commit/ca07bd488cecbe0faa4831bfca31719cf4911e43))
- checkout correct ref for release/tag events, restrict latest tag to workflow_run only by **Chris & Mike** ([be9ef75](https://github.com/neverinfamous/memory-journal-mcp/commit/be9ef75f85844f04ea0f3d17c44704ff6a265d2a))
- patch CVE-2026-23745 - npm bundled tar 7.5.2 -> 7.5.3 by **Chris & Mike** ([4c7b9a4](https://github.com/neverinfamous/memory-journal-mcp/commit/4c7b9a412ca931474428455f87082d4dabcc5fef))
- delete_entry now removes from vector index, remove misleading instructions query param docs by **Chris & Mike** ([fa980e2](https://github.com/neverinfamous/memory-journal-mcp/commit/fa980e2c91a041e04ded796d437b56dc381826b7))
- align field naming and default backlog status for Kanban issues by **Chris & Mike** ([d9a7891](https://github.com/neverinfamous/memory-journal-mcp/commit/d9a789146e466b9271c1a5daa39c5ffea1454889))
- list_tags schema, semantic_search hint, deterministic ordering by **Chris & Mike** ([7b3dd8c](https://github.com/neverinfamous/memory-journal-mcp/commit/7b3dd8cf9513a2ff21a5ad1c4aff5a46ad1b5030))
- properly capture progress primitives before db reinitialization by **Chris & Mike** ([7d02610](https://github.com/neverinfamous/memory-journal-mcp/commit/7d026101b347a7b2a08ebb5e8ba269d63ce38170))
- skip final progress notification for restore_backup by **Chris & Mike** ([f570799](https://github.com/neverinfamous/memory-journal-mcp/commit/f5707995b006d8bbfdfb462208d5e7d9013cd887))
- capture progress context before async db operation by **Chris & Mike** ([0a52937](https://github.com/neverinfamous/memory-journal-mcp/commit/0a529372e55f93ceb920e76f6c797395eeee0c82))
- patch diff@8.0.3 for GHSA-73rr-hh4g-fpgx + scan before push by **Chris & Mike** ([e51e863](https://github.com/neverinfamous/memory-journal-mcp/commit/e51e8638438564fca6a8796eb12f838c9174ad21))
- GHSA-73rr-hh4g-fpgx (diff DoS) + stricter Docker security gate by **Chris & Mike** ([ec79238](https://github.com/neverinfamous/memory-journal-mcp/commit/ec792382a38a2e3f9abe7b1b75a5a9f8adad007e))
- update trivy-action from non-existent 0.29.1 to 0.33.1 by **Chris & Mike** ([c39f318](https://github.com/neverinfamous/memory-journal-mcp/commit/c39f3189b55b9128a87e1ba1aa6df2127d1891aa))

### Other

- v4.1.0 - Auto-rebuild index, MCP icons, progress notifications, structured output expansion by **Chris & Mike** ([6f32bf8](https://github.com/neverinfamous/memory-journal-mcp/commit/6f32bf8a30be87aff0bbe45709a55bcbe596aaaf))
- Fix ASCII diagram in DOCKER_README. by **Chris & Mike** ([3827d40](https://github.com/neverinfamous/memory-journal-mcp/commit/3827d408e578fdfa01f8f81397910bdca1f1608e))

_4 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v4.0.0 - 2026-01-16]

### Features

- add initial_status parameter to create_github_issue_with_entry by **Chris & Mike** ([fc3df64](https://github.com/neverinfamous/memory-journal-mcp/commit/fc3df644f640c1720448daf7024748f53305b72f))
- Add GitHub Actions virtualization and Project Board automation by **Chris & Mike** ([7da5d09](https://github.com/neverinfamous/memory-journal-mcp/commit/7da5d0914b0eff885ee70c8841a3840bf2d31c8e))
- add memory://instructions resource for unified client briefing by **Chris & Mike** ([1f41a5f](https://github.com/neverinfamous/memory-journal-mcp/commit/1f41a5f92d3e41ebe1e661e892ecc78bf0849b97))
- add text content fallback for structuredContent responses by **Chris & Mike** ([fb7d903](https://github.com/neverinfamous/memory-journal-mcp/commit/fb7d90394fcb5d20a86615910792647aa11c653a))
- Add MCP 2025-11-25 outputSchema to 5 high-value tools by **Chris & Mike** ([2661f21](https://github.com/neverinfamous/memory-journal-mcp/commit/2661f210e8529a41ff909042b86acb811a4155b2))
- add GitHub issue lifecycle tools with automatic journal entries by **Chris & Mike** ([eccae61](https://github.com/neverinfamous/memory-journal-mcp/commit/eccae6159107ccbe1f576fa069077fcbdb3abe5f))
- update ServerInstructions for Cursor compatibility, update client-specific notes by **Chris & Mike** ([7087c80](https://github.com/neverinfamous/memory-journal-mcp/commit/7087c803e6f3a12e00d3d52d009c367074e985da))
- add templateResources to memory://briefing for AntiGravity discoverability by **Chris & Mike** ([54ef052](https://github.com/neverinfamous/memory-journal-mcp/commit/54ef052df008b10f14e64e2452283ce6ffff2a9a))
- add auto-subscribe hints and userMessage for briefing acknowledgment by **Chris & Mike** ([777eb2c](https://github.com/neverinfamous/memory-journal-mcp/commit/777eb2cc712bdb404e1be545a5ca8a29cfe16ff1))
- add confirm-briefing prompt for session acknowledgment (v3.1.7) by **Chris & Mike** ([7858d54](https://github.com/neverinfamous/memory-journal-mcp/commit/7858d54b6bef02060816853f41d35f7c45123144))
- add MCP 2025-11-25 lastModified resource annotations by **Chris & Mike** ([6b65749](https://github.com/neverinfamous/memory-journal-mcp/commit/6b65749885cfc43e0677c7f20ff1e953458392fe))
- add memory://briefing resource for token-efficient session initialization by **Chris & Mike** ([560acc1](https://github.com/neverinfamous/memory-journal-mcp/commit/560acc1fc3b826d8848dadc610c79852d379ae00))

### Bug Fixes

- use getIndexStats() for authoritative vector stats by **Chris & Mike** ([400c4be](https://github.com/neverinfamous/memory-journal-mcp/commit/400c4be9c7e467f73165ece244b3f342a45c2266))
- address 8 issues from testing feedback by **Chris & Mike** ([c2b38fe](https://github.com/neverinfamous/memory-journal-mcp/commit/c2b38fe0503f2241bb2a64651f74d963671cdee4))
- search filters & add default project support by **Chris & Mike** ([614d778](https://github.com/neverinfamous/memory-journal-mcp/commit/614d778fc2e95d107fb36fbdb6ac4dad92161b4d))
- semantic search timing, auto-indexing, and CI status discrepancy by **Chris & Mike** ([9e9f4b8](https://github.com/neverinfamous/memory-journal-mcp/commit/9e9f4b8dfe865aef1d6d3d4b2c0731db0ea2c996))
- correct tool count from 29 to 31 in TOOL_GROUPS and health resource by **Chris & Mike** ([c7fd0fa](https://github.com/neverinfamous/memory-journal-mcp/commit/c7fd0faa87126eec0ebbd62561f46ff927abf61c))
- ensure security-scan and merge-and-push run on workflow_run by **Chris & Mike** ([2e1755e](https://github.com/neverinfamous/memory-journal-mcp/commit/2e1755ee78de3cf525fbaa022ccc753ee8f1e8a1))
- apply latest tag for workflow_run events by **Chris & Mike** ([77682c3](https://github.com/neverinfamous/memory-journal-mcp/commit/77682c368d3a2104b34c69bba2f48d233469b29e))
- pin vectra to v0.11.1 (v0.12.x missing type definitions) by **Chris & Mike** ([1d3d3c4](https://github.com/neverinfamous/memory-journal-mcp/commit/1d3d3c4a44921da6ddb4d43e87a4588664a09481))

### Other

- v4.0.0 - GitHub Issue Lifecycle, MCP 2025-11-25 compliance, Dynamic Context Management by **Chris & Mike** ([e76029e](https://github.com/neverinfamous/memory-journal-mcp/commit/e76029e27b06b12b1933d79c3f38d949fd178b4e))
- Update Docker repository short description in docker-publish.yml. by **Chris & Mike** ([1b6a4b1](https://github.com/neverinfamous/memory-journal-mcp/commit/1b6a4b12dbc11b522febd813a58eb90aaed6f2e8))
- Convert diagram in Docker readme to ASCII. by **Chris & Mike** ([43c222d](https://github.com/neverinfamous/memory-journal-mcp/commit/43c222df2e62951d24bdf5f37e6bc0823e531bd1))
- Adjust tool group placeholder in mcp-config-example.json. by **Chris & Mike** ([3286f3a](https://github.com/neverinfamous/memory-journal-mcp/commit/3286f3a58786da913dbf1692f3dd7c3eb8447470))
- Update legacy reference in readme. by **Chris & Mike** ([248a48c](https://github.com/neverinfamous/memory-journal-mcp/commit/248a48c87fa99b16afc70200fa18642c5eac8326))

_17 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v3.1.5 - 2026-01-12]

### Other

- v3.1.5 - Remove protobufjs CLI to eliminate taffydb CVE-2019-10790 by **Chris & Mike** ([b29c7a3](https://github.com/neverinfamous/memory-journal-mcp/commit/b29c7a3437a738d13eee2978e335fc1aace33e6d))

## [v3.1.4 - 2026-01-12]

### Other

- v3.1.4 - Add npm upgrade to production stage for glob/tar CVE fixes by **Chris & Mike** ([e417156](https://github.com/neverinfamous/memory-journal-mcp/commit/e417156f1c8086f6fea8766602ee2aa27b11d18a))

## [v3.1.3 - 2026-01-12]

### Other

- v3.1.3 - Security fixes: npm upgrade, Alpine edge curl, protobufjs cleanup by **Chris & Mike** ([3102ff2](https://github.com/neverinfamous/memory-journal-mcp/commit/3102ff27ff6a61d59de18b4c87312ad37fda05e4))

_1 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v3.1.2 - 2026-01-12]

### Other

- v3.1.2 - CI/CD pipeline fix: .npmrc legacy-peer-deps, Docker workflow gating by **Chris & Mike** ([73148fb](https://github.com/neverinfamous/memory-journal-mcp/commit/73148fb187c45d25fa59f9a6e921c001c7f63fa9))

## [v3.1.1 - 2026-01-12]

### Other

- v3.1.1 - Security patch: Alpine upgrades, glob override, lock file fix by **Chris & Mike** ([7d40f41](https://github.com/neverinfamous/memory-journal-mcp/commit/7d40f41d28038dc8880a2c34ac12342d4191044f))

## [v3.1.0 - 2026-01-12]

### Features

- add GitHub Projects v2 Kanban support - Add 2 new tools: get_kanban_board, move_kanban_item - Add 2 new resources: memory://kanban/{project_number}, memory://kanban/{project_number}/diagram - Add Kanban types and GraphQL methods in GitHubIntegration - Enhance get-context-bundle prompt with Kanban info - Update README with 29 tools, 16 resources by **Chris & Mike** ([2d062b3](https://github.com/neverinfamous/memory-journal-mcp/commit/2d062b31de2a362b6b2332ed1ac20fef85398915))

### Bug Fixes

- regenerate package-lock.json for CI sync by **Chris & Mike** ([27551dc](https://github.com/neverinfamous/memory-journal-mcp/commit/27551dcbd019e5407536889aeee9ed5237043da6))
- improve Kanban project discovery and add AI agent instructions by **Chris & Mike** ([9ded186](https://github.com/neverinfamous/memory-journal-mcp/commit/9ded1866ff0463f1bcedf38f16c052e759aa717d))
- regenerate package-lock.json for CI compatibility by **Chris & Mike** ([cd48b7f](https://github.com/neverinfamous/memory-journal-mcp/commit/cd48b7f8fbe6075c2d61f42f4594f09388f051d3))
- migrate Dependabot from pip to npm ecosystem by **Chris & Mike** ([2fc3641](https://github.com/neverinfamous/memory-journal-mcp/commit/2fc364112871fd98f4ca3ff12719344e97fb75fd))

### Other

- v3.1.0 - GitHub Projects v2 Kanban Support by **Chris & Mike** ([fa1d852](https://github.com/neverinfamous/memory-journal-mcp/commit/fa1d85230a2d40ef13d9e12d5ae5924300ccb4cb))
- Fix automatic loading of ServerInstructions.md. by **Chris & Mike** ([85ebc54](https://github.com/neverinfamous/memory-journal-mcp/commit/85ebc5449d5a35c09bdc8cadca5d3e5abc980769))
- Update dependencies. by **Chris & Mike** ([1cc5d99](https://github.com/neverinfamous/memory-journal-mcp/commit/1cc5d993baeed0a8a49196f0d0bf8227b537b140))

_7 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v3.0.0 - 2025-12-28]

### Features

- modernize GitHub workflows for TypeScript v3.0.0 by **Chris & Mike** ([46c0909](https://github.com/neverinfamous/memory-journal-mcp/commit/46c0909ee720d2bdf17e2e804ec2ea07fc9dd2a1))

### Bug Fixes

- gate Docker publish on lint-and-test success by **Chris & Mike** ([906b332](https://github.com/neverinfamous/memory-journal-mcp/commit/906b332f16f3f23a284be93f47368b6e2295b59d))
- add LOW severity CVEs to trivyignore (protobufjs bundled deps) by **Chris & Mike** ([e4c9748](https://github.com/neverinfamous/memory-journal-mcp/commit/e4c9748f778b5970bb0fa8c085608fdd9c040d3c))
- skip Node.js base image npm directory in Trivy scan (glob CVE) by **Chris & Mike** ([346af25](https://github.com/neverinfamous/memory-journal-mcp/commit/346af25fd958df65c07d4c92e41212aff3db9cd9))
- add exit-code 0 to SARIF Trivy step to ensure file is always generated by **Chris & Mike** ([8b879d1](https://github.com/neverinfamous/memory-journal-mcp/commit/8b879d1113dba0f2ef3bc3a6d7b97f862f009552))
- add overrides for brace-expansion/tmp CVEs, ignore glob base image CVE by **Chris & Mike** ([d4833f5](https://github.com/neverinfamous/memory-journal-mcp/commit/d4833f5beeaf9fe2ad5fdc0d1b737074697e1455))
- reorder Trivy scans so SARIF is generated before blocking scan by **Chris & Mike** ([e347c40](https://github.com/neverinfamous/memory-journal-mcp/commit/e347c40474bae50530d2297f717944e4df2f712d))
- override axios to 1.13.2 (CVE fixes for SSRF and DoS) by **Chris & Mike** ([d4ae5d0](https://github.com/neverinfamous/memory-journal-mcp/commit/d4ae5d0135acba2f68ee3a21eb5e46b9637aab05))

_3 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [python-v2-archive - 2025-12-08]

### Other

- Bump workflow python version to 3.14. by **Chris & Mike** ([53c168a](https://github.com/neverinfamous/memory-journal-mcp/commit/53c168a425def1d8f910a8177979c6397bf8e4f7))

## [2.2.0 - 2025-12-08]

### Bug Fixes

- use unpinned Alpine packages to get latest security patches by **Chris & Mike** ([a679bff](https://github.com/neverinfamous/memory-journal-mcp/commit/a679bff814146bc978d4dcc68025c7e8f6726d8c))
- Update dependencies for CVE-2025-66416 and CVE-2025-66418 by **Chris LeRoux** ([a500d32](https://github.com/neverinfamous/memory-journal-mcp/commit/a500d327446c31bca997768291460c420b1ef142))
- Remove invalid 'attestations' input from docker-publish workflow by **Chris & Mike** ([eb20e5d](https://github.com/neverinfamous/memory-journal-mcp/commit/eb20e5da6e334a54d455a8495c1ef5e0ad355d7e))

### Other

- Bump PyPi version to v2.20. by **Chris & Mike** ([fc3e6cc](https://github.com/neverinfamous/memory-journal-mcp/commit/fc3e6cc9ea5e4bc0ec999c373a8a25204fb995f3))
- Add tool filtering and bump to v2.20. by **Chris & Mike** ([09a6855](https://github.com/neverinfamous/memory-journal-mcp/commit/09a68551eea26ce3dd18aa3c45184c68cd4a0b6b))
- Update documentatio.n. by **Chris & Mike** ([b2066c5](https://github.com/neverinfamous/memory-journal-mcp/commit/b2066c5082a4346d7ea60a0817eb136ae8a6bda4))
- Update readmes. by **Chris & Mike** ([51ff8ce](https://github.com/neverinfamous/memory-journal-mcp/commit/51ff8cefd43eec98fd23ffcfadf1d85ff5bddbd4))
- Update release article links in readmes. by **Chris & Mike** ([99cb04e](https://github.com/neverinfamous/memory-journal-mcp/commit/99cb04e27641610e23074673ca127efb9472bc5c))

## [v2.1.0 - 2025-11-26]

### Security

- Fix Starlette DoS Vulnerability (Dependabot Alert #1) by **Chris LeRoux** ([82cc1f0](https://github.com/neverinfamous/memory-journal-mcp/commit/82cc1f018dfd8a15bc549fbcc36b50db7a4c44b5))

### Other

- Release v2.1.0: GitHub Actions integration, Issues/PRs auto-linking, Pyright strict compliance by **Chris & Mike** ([35eb353](https://github.com/neverinfamous/memory-journal-mcp/commit/35eb353fe9e9a2ca0de61a2c329805880ef254ea))
- Revise readmes for brevity. by **Chris & Mike** ([6886b11](https://github.com/neverinfamous/memory-journal-mcp/commit/6886b116b2e8977d6ed10a2efc3347531a42a713))
- Updated release article urls in readmes. by **Chris & Mike** ([8cd9c61](https://github.com/neverinfamous/memory-journal-mcp/commit/8cd9c61acf6407517a6f420e59db2cede104e7af))
- v2.0.0: Complete GitHub Issues & Pull Requests Integration by **Chris LeRoux** ([62b1e3e](https://github.com/neverinfamous/memory-journal-mcp/commit/62b1e3ee86f9ffe4f5d9ae247fa121930a9ab5d7))
- Upgrade to v2.0.0. by **Chris & Mike** ([2eb44be](https://github.com/neverinfamous/memory-journal-mcp/commit/2eb44be3fa2bd559f4fdb4b31458e6dde1eca86c))
- Add new Gists to Memory Journal readmes. by **Chris & Mike** ([b62883a](https://github.com/neverinfamous/memory-journal-mcp/commit/b62883a43ddc7a9c836a0d25a43890148b610f0b))

_1 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v1.2.2 - 2025-10-26]

### Other

- Security fix v1.2.2: Fix URL substring sanitization (CodeQL #110, #111) by **Chris & Mike** ([aa7ed19](https://github.com/neverinfamous/memory-journal-mcp/commit/aa7ed19375a3a72ecd762b7da1e5a48ed0e14ca1))

## [v1.2.1 - 2025-10-26]

### Features

- Add MCP Registry support v1.1.3 by **Chris & Mike** ([23a5165](https://github.com/neverinfamous/memory-journal-mcp/commit/23a5165ad2c4896c554d622587d4e396439412e5))

### Bug Fixes

- Address CVE-2025-8869 (pip tar extraction vulnerability) by **Chris & Mike** ([8c88ef1](https://github.com/neverinfamous/memory-journal-mcp/commit/8c88ef193301750ea0cb8e90ddb7b3f10161f057))
- Update MCP Registry URLs to include /v0/ API prefix by **Chris & Mike** ([4805c3a](https://github.com/neverinfamous/memory-journal-mcp/commit/4805c3a96129a1b66c9bb66fd3ac33c6fff5eeec))

### Security

- Fix CVE-2025-58050 (CRITICAL) - Upgrade pcre2 to 10.46-r0 by **Chris & Mike** ([ada1edf](https://github.com/neverinfamous/memory-journal-mcp/commit/ada1edf3e2387e023d7ce8b9c1c4f43df46b840d))

### Other

- Updated Docker and GitHub readmes. by **Chris & Mike** ([9d18a0d](https://github.com/neverinfamous/memory-journal-mcp/commit/9d18a0d2e14bb9de4a5a8607977d93598b0ce7c7))
- Upgrade to V1.2.1. by **Chris & Mike** ([a6b47c8](https://github.com/neverinfamous/memory-journal-mcp/commit/a6b47c8cb68efab6152c2f2fb24cfe7f68a644b7))
- Moved DOCKER_README.md to root. by **Chris & Mike** ([c1e0717](https://github.com/neverinfamous/memory-journal-mcp/commit/c1e07179bef2200b0934c921e43fbdad374ac8d3))
- Updated readmes with links to release articles. by **Chris & Mike** ([352605c](https://github.com/neverinfamous/memory-journal-mcp/commit/352605ce4adcf480b898ce4acc97183f1f48dc13))
- Removed unneeded status document by **Chris & Mike** ([5b813ee](https://github.com/neverinfamous/memory-journal-mcp/commit/5b813eea3f7c522bbb438f64110882559609e7e1))
- Fixed copy buttons copying comments with commands in readme. by **Chris & Mike** ([99e5afb](https://github.com/neverinfamous/memory-journal-mcp/commit/99e5afbbd89adeb0472c85f4f093f71d3373543e))
- Added Cursor deep link to readme by **Chris & Mike** ([c2773f2](https://github.com/neverinfamous/memory-journal-mcp/commit/c2773f2abb3273fa9a78b68d6d2be0e7a8f46f0b))
- Update server.json for new github mcp registry format. by **Chris & Mike** ([f954050](https://github.com/neverinfamous/memory-journal-mcp/commit/f954050865206deac176805eb194b60c02fa3efd))
- Fixed second mcp registry url in readme by **Chris & Mike** ([e58db11](https://github.com/neverinfamous/memory-journal-mcp/commit/e58db1115dc65838a0cb80837b26aa83690112a8))
- Fixed mcp registry url in readme badge. by **Chris & Mike** ([519d56c](https://github.com/neverinfamous/memory-journal-mcp/commit/519d56cfa18c85f3b551f3a0bee43fdd86ffc9c0))
- Updated readme timestamp by **Chris & Mike** ([1734125](https://github.com/neverinfamous/memory-journal-mcp/commit/1734125cbac04b7550de44a405636df50d30a7cd))
- Updated license and docker deploy readme by **Chris & Mike** ([f9e6716](https://github.com/neverinfamous/memory-journal-mcp/commit/f9e6716f1d39ae94e05732958f37e452646bc2d7))

_6 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v1.1.3 - 2025-10-09]

### Security

- fix CVE-2025-8869 pip symbolic link vulnerability by **Chris & Mike** ([ab23fcf](https://github.com/neverinfamous/memory-journal-mcp/commit/ab23fcf3067e2804cf01a943376025bac294422b))

### Other

- Version bump to v1.1.3 - PyPI publication and version consistency by **Chris & Mike** ([1ae8a14](https://github.com/neverinfamous/memory-journal-mcp/commit/1ae8a14ab759aeb2b619f791a041433ed734c75f))
- Fix PyPI workflow: Use correct secret name PYPI_TOKEN by **Chris & Mike** ([3424104](https://github.com/neverinfamous/memory-journal-mcp/commit/3424104d6bd546f99cbcf89c483380885e9913c2))
- Add PyPI publishing workflow with GitHub deployments integration by **Chris & Mike** ([8473cb1](https://github.com/neverinfamous/memory-journal-mcp/commit/8473cb1dbb6f3419ea7b88a1dfdce1247091a999))
- Update Docker deployment documentation to reflect v1.1.2 production status by **Chris & Mike** ([862feac](https://github.com/neverinfamous/memory-journal-mcp/commit/862feac19525c7145356db34d407445e2b61efd1))
- Update Docker base image to latest Python 3.13-alpine with security fixes by **Chris & Mike** ([294c0e5](https://github.com/neverinfamous/memory-journal-mcp/commit/294c0e5c94dee7101b2ea4064e7f6a80b121e2b2))
- Remove unnecessary -main suffix tag by **Chris & Mike** ([a5db7d5](https://github.com/neverinfamous/memory-journal-mcp/commit/a5db7d59bd9bfa9afe8d1c1d24e560eecb7fdac5))
- Remove v1.1 and v1 tags - only keep exact version v1.1.2 by **Chris & Mike** ([dc5bfe8](https://github.com/neverinfamous/memory-journal-mcp/commit/dc5bfe8d4c9b84a2ad8f2b406f8e0ee2bb0ed6d7))
- Add version tags from pyproject.toml and master-timestamp tags by **Chris & Mike** ([86b6ea0](https://github.com/neverinfamous/memory-journal-mcp/commit/86b6ea06b5de72eab55f6060dda84c07da867a78))
- Fix Docker workflow to use v-prefixed version tags from Git by **Chris & Mike** ([7dfa15e](https://github.com/neverinfamous/memory-journal-mcp/commit/7dfa15e8defaae6431df9d54022e24fbccb48154))
- Update readme timestamp by **Chris & Mike** ([ae08422](https://github.com/neverinfamous/memory-journal-mcp/commit/ae08422f0f114240adca838f4327c09859c1fa34))
- Update README to v1.1.2 with comprehensive feature highlights by **Chris & Mike** ([f84cecf](https://github.com/neverinfamous/memory-journal-mcp/commit/f84cecfe594a90a0836d0f91e8da9373ea0604bf))

## [v1.1.2 - 2025-10-04]

### Other

- Bump to v1.1.2 - fix migration check for fresh installs by **Chris & Mike** ([045b4f7](https://github.com/neverinfamous/memory-journal-mcp/commit/045b4f7bfb7cb6f56d97eda08b61b75cefdc4325))
- Fix migration to check if table exists before running by **Chris & Mike** ([f868eed](https://github.com/neverinfamous/memory-journal-mcp/commit/f868eede32579dde540a08438e17d3895743e1d0))
- Update memory journal with files not pushed with upgrades for some reason. by **Chris & Mike** ([5b6e54b](https://github.com/neverinfamous/memory-journal-mcp/commit/5b6e54bc661ae460fde7ceea902276efc1500075))
- Update Dockerfile to v1.1.1 by **Chris & Mike** ([7084814](https://github.com/neverinfamous/memory-journal-mcp/commit/70848145356e86a2ff59d38a6c5d96afec3b955f))

## [v1.1.1 - 2025-10-04]

### Other

- Bump to v1.1.1 - patch release with syntax fix by **Chris & Mike** ([2f2d950](https://github.com/neverinfamous/memory-journal-mcp/commit/2f2d9504242ba3bc37dacd8bfa298c2bc7617ba9))
- Fix f-string syntax error - cannot include backslash in expression by **Chris & Mike** ([dd4f378](https://github.com/neverinfamous/memory-journal-mcp/commit/dd4f3787d5f65f091bffc0aece520f89bcfb16bf))
- Update Dockerfile labels for v1.1.0 by **Chris & Mike** ([338ad17](https://github.com/neverinfamous/memory-journal-mcp/commit/338ad17ed1147712c4be072ef567a646484e1228))

## [v1.1.0 - 2025-10-04]

### Other

- Bump version to v1.1.0 - Production/Stable release with relationships and visualization by **Chris & Mike** ([bf62335](https://github.com/neverinfamous/memory-journal-mcp/commit/bf62335f8945fe0676b81d2c4a20ea8dbfefd26d))
- Fix invalid Mermaid arrow syntax for visualization - use --> instead of -->> for evolves_from relationships by **Chris & Mike** ([587d17f](https://github.com/neverinfamous/memory-journal-mcp/commit/587d17fbd041df8cd944ae1b029cb836fb301369))
- Implement strict type testing in pyright by **Chris & Mike** ([02d076b](https://github.com/neverinfamous/memory-journal-mcp/commit/02d076bd406c7b75340b1acc19a379d87e68bbca))
- Update docker version number to v1.0.2 to match github and pypi. by **Chris & Mike** ([49a7bdc](https://github.com/neverinfamous/memory-journal-mcp/commit/49a7bdc727f515bcf7f9d176236a3e8be6fd62bb))

## [v1.0.2 - 2025-10-03]

### Features

- Add Docker supply chain attestations by **Chris & Mike** ([82bc10a](https://github.com/neverinfamous/memory-journal-mcp/commit/82bc10a1e0d2496cf8097b4459c7261d5c2807d2))

### Bug Fixes

- Use sha- prefix instead of sha256- for Git commit tags by **Chris & Mike** ([b67dae7](https://github.com/neverinfamous/memory-journal-mcp/commit/b67dae7f1bab577685f4d2f1d00dc320363843a5))
- Add missing SHA and master-xxx tags to Docker workflow by **Chris & Mike** ([016390e](https://github.com/neverinfamous/memory-journal-mcp/commit/016390ef4cb7d3a0c68f67f9daef7cba15bae2d3))

### Security

- Fix CVE-2025-9086 by upgrading curl to 8.14.1-r2 by **Chris & Mike** ([e612c5d](https://github.com/neverinfamous/memory-journal-mcp/commit/e612c5d728c672d1d4fc193ce57976a2d1853ed1))
- Add MCP Registry tokens and temp files to .gitignore by **Chris & Mike** ([2fd2f8f](https://github.com/neverinfamous/memory-journal-mcp/commit/2fd2f8f9134cc712772ca5a01d7554b172d02232))
- Fix HIGH severity CVE-2025-59375 in expat by **Chris & Mike** ([10299c8](https://github.com/neverinfamous/memory-journal-mcp/commit/10299c802b8bac275a53216a47ab50ea021cefbf))

### Code Quality

- Remove redundant attestation step creating sha256 tag by **Chris & Mike** ([b8639c9](https://github.com/neverinfamous/memory-journal-mcp/commit/b8639c9f7544b73aa6b58f9ee98b648a4022eff2))

### Other

- Bump version to 1.0.2 - Security update for CVE-2025-9230 and CVE-2025-9086 by **Chris & Mike** ([41272b9](https://github.com/neverinfamous/memory-journal-mcp/commit/41272b90f1112fead0d143ec9bd56c30199c4d26))
- Update PyPi version number and author by **Chris & Mike** ([e0ed8ac](https://github.com/neverinfamous/memory-journal-mcp/commit/e0ed8ac2e785b1e9b69e939255ef71c5804027ff))
- Update OpenSSL to fix CVE. by **Chris & Mike** ([d5d05a1](https://github.com/neverinfamous/memory-journal-mcp/commit/d5d05a1ae779ee1341114b38306b547564f72672))
- Separated copy buttons for individual commands. by **Chris & Mike** ([0477320](https://github.com/neverinfamous/memory-journal-mcp/commit/047732064412a2d84d11b7f9355e774bbbf68ee9))
- Update readme by **Chris & Mike** ([b2d9d84](https://github.com/neverinfamous/memory-journal-mcp/commit/b2d9d84c9a1239ed95ecbda83d3be2afbbe3d268))
- Added to PyPi by **Chris & Mike** ([a0b5d27](https://github.com/neverinfamous/memory-journal-mcp/commit/a0b5d27a23c74805cff3c0f4e880c17a1e8c2f9d))
- Add server.json for MCP Registry publishing by **Chris & Mike** ([c081c20](https://github.com/neverinfamous/memory-journal-mcp/commit/c081c20248fe9d604476ac43150ecc25f6fb6c73))
- Add TOC and internal links to readme.md by **Chris & Mike** ([092526c](https://github.com/neverinfamous/memory-journal-mcp/commit/092526c6d1ad58c137381a19a342aaacbaf380d4))

_5 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v1.0.0 - 2025-09-20]

### Features

- comprehensive flake8 cleanup and remove redundant Trivy scanner by **Chris & Mike** ([f44aea3](https://github.com/neverinfamous/memory-journal-mcp/commit/f44aea35a587834c7bdd75bfb4b7bacccc36c560))
- optimize Docker tags and add Docker Scout security scanning by **Chris & Mike** ([0a25059](https://github.com/neverinfamous/memory-journal-mcp/commit/0a2505966899d6147d7fd5bab365696f5d48d27e))
- deploy FULL-FEATURED remote MCP server with ALL original functionality by **Chris & Mike** ([d1354bf](https://github.com/neverinfamous/memory-journal-mcp/commit/d1354bf1d59c5b97b27a320c509f4c905cb6c76a))
- deploy proper remote MCP server to Cloudflare Workers by **Chris & Mike** ([9aa04c8](https://github.com/neverinfamous/memory-journal-mcp/commit/9aa04c8ad7fbe5456a6d8eb4f67b801758c44104))
- add Cloudflare Workers deployment by **Chris & Mike** ([53f79e0](https://github.com/neverinfamous/memory-journal-mcp/commit/53f79e07f59865b80b467e6c49765e15de11147a))
- add Smithery metadata and description by **Chris & Mike** ([4a1df4e](https://github.com/neverinfamous/memory-journal-mcp/commit/4a1df4efb159d2f4e224f7f7d5057fee5eb711b3))

### Bug Fixes

- Update Docker workflow to support multi-arch builds for version tags by **Chris & Mike** ([8a4fcc8](https://github.com/neverinfamous/memory-journal-mcp/commit/8a4fcc85c08798ab98796e77114cf942412dd7f1))
- skip Docker Scout for large 'latest' image and fix final E127/E128 indentation by **Chris & Mike** ([835e87e](https://github.com/neverinfamous/memory-journal-mcp/commit/835e87eccd960b71f9a1c3e4f18c878adab2ec22))
- add timeout handling for Docker Scout scan to prevent exit code 143 by **Chris & Mike** ([e764dfe](https://github.com/neverinfamous/memory-journal-mcp/commit/e764dfea53b035ba675dc5ec77b2d7da98ce4e99))
- Docker Scout logic - allow builds with only low/medium severity vulnerabilities by **Chris & Mike** ([7f6328e](https://github.com/neverinfamous/memory-journal-mcp/commit/7f6328efe0d935017403a06fd6e4274e7d227c36))
- implement correct Docker Scout severity filtering with --only-severity by **Chris & Mike** ([ad33fc8](https://github.com/neverinfamous/memory-journal-mcp/commit/ad33fc80d7621b4a21c1b3426d47ac2712109e40))
- correct Docker Scout command syntax and make scan non-blocking by **Chris & Mike** ([861542c](https://github.com/neverinfamous/memory-journal-mcp/commit/861542c720ccf7c2ea9f6fb1042857aa13ef7f36))
- add debugging for missing Docker Scout and flake8 steps, suppress man page warnings by **Chris & Mike** ([2028faa](https://github.com/neverinfamous/memory-journal-mcp/commit/2028faa0f96ee2fd6482060c98e2b18786bda8e4))
- restore Docker Scout with correct syntax and revert unnecessary env changes by **Chris & Mike** ([9500b9c](https://github.com/neverinfamous/memory-journal-mcp/commit/9500b9cf4f9c734ee4b3f453db6e3ffbefa4a5bc))
- streamline workflow, remove problematic Docker Scout, and clean up build warnings by **Chris & Mike** ([7421965](https://github.com/neverinfamous/memory-journal-mcp/commit/7421965b8cb8ab938151b2fe1507ab62049fb7da))
- resolve GitHub Actions secrets syntax error and final indentation issues by **Chris & Mike** ([43fb602](https://github.com/neverinfamous/memory-journal-mcp/commit/43fb6025b05c03dcecee9d78664204e46e1afff2))
- resolve final E127/E128 indentation issues and workflow YAML problems by **Chris & Mike** ([5a2912b](https://github.com/neverinfamous/memory-journal-mcp/commit/5a2912b7af09e9c0bdeb6df05c668364f31f0a45))
- systematically resolve all remaining flake8 issues and simplify Docker tags by **Chris & Mike** ([283508e](https://github.com/neverinfamous/memory-journal-mcp/commit/283508efb1de8356ea37ff12628cc825ba97087b))
- resolve remaining flake8 issues and correct Docker tag generation by **Chris & Mike** ([a066126](https://github.com/neverinfamous/memory-journal-mcp/commit/a066126a8aa8a406020c3557eec18e658f279bd2))
- resolve Docker tag generation and clean up flake8 issues by **Chris & Mike** ([1bd4d22](https://github.com/neverinfamous/memory-journal-mcp/commit/1bd4d224a42756a6ef9c8f161357b9bd0617feba))
- restore complete workflow with proper tag generation and job dependencies by **Chris & Mike** ([aa51178](https://github.com/neverinfamous/memory-journal-mcp/commit/aa51178b1ca59104738ae668ee821a3fdfcb8503))
- Docker Scout integration and workflow issues by **Chris & Mike** ([bf1990c](https://github.com/neverinfamous/memory-journal-mcp/commit/bf1990c7be3d57538fe7ff2b9b7f77309562a67a))
- improve MCP protocol compliance and update Alpine base images by **Chris & Mike** ([f4ed442](https://github.com/neverinfamous/memory-journal-mcp/commit/f4ed4422b2b607fd755f3f75ca2bb5e3a29d1f90))
- restore full Dockerfile with ML dependencies for Docker Hub latest tag by **Chris & Mike** ([46c5860](https://github.com/neverinfamous/memory-journal-mcp/commit/46c5860b30692789a5f80eac9b1a8f57d0a045a2))
- add aiohttp dependencies to Dockerfile.smithery for HTTP server by **Chris & Mike** ([61db5ee](https://github.com/neverinfamous/memory-journal-mcp/commit/61db5ee8f2f9e5005b32ac3bb99a6b0341ddb6db))
- restore Docker variants and configure HTTP MCP for Smithery by **Chris & Mike** ([0aa6948](https://github.com/neverinfamous/memory-journal-mcp/commit/0aa6948c2309040ffb7a64474f37c87937f5eba6))
- make Alpine Dockerfile the default for Smithery compatibility by **Chris & Mike** ([e73f190](https://github.com/neverinfamous/memory-journal-mcp/commit/e73f1906778c8315380425cf9e9dda6b1319c85f))
- use Alpine Dockerfile for Smithery to match enableSemanticSearch: false default by **Chris & Mike** ([6a9fffb](https://github.com/neverinfamous/memory-journal-mcp/commit/6a9fffbe078756e3e9daee920a40f2b55007a3cb))
- correct Smithery configuration for proper MCP server deployment by **Chris & Mike** ([b0fcd6f](https://github.com/neverinfamous/memory-journal-mcp/commit/b0fcd6f98dca2f703a36599a516a58cc294c819a))
- resolve HTTP server CORS issue for Smithery deployment by **Chris & Mike** ([f44ae5b](https://github.com/neverinfamous/memory-journal-mcp/commit/f44ae5b55e3f710be4fef4d8f2aaffd95abaf8d1))

### Security

- Remove exposed GitHub token from auth script by **Chris & Mike** ([e92bd69](https://github.com/neverinfamous/memory-journal-mcp/commit/e92bd698681631da9c571ef427428ed9cbc59dea))

### Reverts

- roll back Alpine version update due to critical security regression by **Chris & Mike** ([5265099](https://github.com/neverinfamous/memory-journal-mcp/commit/52650990e2c5ed124ddb4acf4f2c1d8eda28926a))

### Other

- Remove workspace file by **Chris & Mike** ([12e4c96](https://github.com/neverinfamous/memory-journal-mcp/commit/12e4c963c855d39b829b52da9e8646fe4f8600ed))
- Add readme badges by **Chris & Mike** ([268057c](https://github.com/neverinfamous/memory-journal-mcp/commit/268057c2f10baf422f8c7cbaacda9984575ab5c2))
- Remove cloudflare mcp integration by **Chris & Mike** ([67228f8](https://github.com/neverinfamous/memory-journal-mcp/commit/67228f8bb2e1dba78b465f8809d187c085be55cf))
- Update docker tags by **Chris & Mike** ([94356e4](https://github.com/neverinfamous/memory-journal-mcp/commit/94356e487f3ad42b091f2b8e314d067812373988))
- Update readme date by **Chris & Mike** ([d5b162d](https://github.com/neverinfamous/memory-journal-mcp/commit/d5b162dafcd77430c53f3f8a940aab46d4baf418))
- Update readme by **Chris & Mike** ([8156174](https://github.com/neverinfamous/memory-journal-mcp/commit/8156174e471b1047c153221ca4d2a5ec352403c1))
- Remove smithery ci/cd by **Chris & Mike** ([88bc6fb](https://github.com/neverinfamous/memory-journal-mcp/commit/88bc6fb5199f72cdbef2eca42a145ed1fc1d4925))
- Fix dependabot linting errors, remove old alpine lite docker config, update cloudflare by **Chris & Mike** ([4c26b21](https://github.com/neverinfamous/memory-journal-mcp/commit/4c26b214e65df1755af98ef08a5fa4ce42576ebe))
- Fix minor linting errors. by **Chris & Mike** ([2d7177b](https://github.com/neverinfamous/memory-journal-mcp/commit/2d7177b3ed58f76c57856c41c4eef2f9d092a8db))
- Updare readme for alpine only image by **Chris & Mike** ([518e64c](https://github.com/neverinfamous/memory-journal-mcp/commit/518e64c332e4f69055bc7fb20d85ca57f8be6e02))
- Activate docker scout pre-scanning on latest. by **Chris & Mike** ([7a8261b](https://github.com/neverinfamous/memory-journal-mcp/commit/7a8261b67a19db7a6ad93e7ba17f0d8c7642da42))
- Update readme to reflect single Alpine based, full featured image approach. by **Chris & Mike** ([4099ee2](https://github.com/neverinfamous/memory-journal-mcp/commit/4099ee25449920ec067017c8f0d78b05726751dd))
- Fix alpine dependencies. by **Chris & Mike** ([6ca4fda](https://github.com/neverinfamous/memory-journal-mcp/commit/6ca4fda3321a98e5beef6b3a355def4c302fcb60))
- Fix alpine latest dependencies by **Chris & Mike** ([fd9792d](https://github.com/neverinfamous/memory-journal-mcp/commit/fd9792dd4f013a7e50b4d7366eaa3b3ceb41e7fd))
- Switch latest to debian for security reasons by **Chris & Mike** ([aff73db](https://github.com/neverinfamous/memory-journal-mcp/commit/aff73dbf457c6e3017a0a1d22436c9764d27ea2d))
- Remove docker scout pre-scan for latest by **Chris & Mike** ([6f1b4cb](https://github.com/neverinfamous/memory-journal-mcp/commit/6f1b4cb4a4fcbcb9f982bde30aec3a032246ffc8))
- Fix docker scout pre-scan by **Chris & Mike** ([467fd46](https://github.com/neverinfamous/memory-journal-mcp/commit/467fd4674ae8450fd804a0a4ae578f86ee540edf))
- Adjust docker scout scan severity level by **Chris & Mike** ([5a449ba](https://github.com/neverinfamous/memory-journal-mcp/commit/5a449bae28cb9b08db0a983b5344598e3b6f450b))
- Fix docker scout pre-scanning by **Chris & Mike** ([47ef492](https://github.com/neverinfamous/memory-journal-mcp/commit/47ef492ac5d389fa4f32b71ae4d24922cdb1898c))
- Clean up flake7 linting issues and adjust tags by **Chris & Mike** ([71b636e](https://github.com/neverinfamous/memory-journal-mcp/commit/71b636eed1e946af31a54e43930ad6e1129a5d58))
- Refine docker tags and add docker scout scanning to pipeline by **Chris & Mike** ([1844982](https://github.com/neverinfamous/memory-journal-mcp/commit/1844982404488884f3d4167a5512b56ced3f7ce8))
- Fix smithery config conflict with docker by **Chris & Mike** ([622562d](https://github.com/neverinfamous/memory-journal-mcp/commit/622562df625822fb618e9effd4bc5dbfc9768ee2))
- Fix smithery dockerfile conflict by **Chris & Mike** ([cfd5a87](https://github.com/neverinfamous/memory-journal-mcp/commit/cfd5a879d8f3405eaa5948ac7d4ffc76f7734a6d))
- Fix smithery dockerfile by **Chris & Mike** ([a1e69fa](https://github.com/neverinfamous/memory-journal-mcp/commit/a1e69fa768912564e87e831893c286c0d869f0c7))
- Fix smithery configuration by **Chris & Mike** ([a780826](https://github.com/neverinfamous/memory-journal-mcp/commit/a780826e2e74d45adf098b68ebe2f0f09813e70e))
- Add smithery configuration by **Chris & Mike** ([1a98e30](https://github.com/neverinfamous/memory-journal-mcp/commit/1a98e30d758e29b13bc5fa5fff77f8517b92d27e))
- Adjust ci/cd by **Chris & Mike** ([d82ae64](https://github.com/neverinfamous/memory-journal-mcp/commit/d82ae64f0a1fe808a5bf66de0259d1cbc11ce3b6))
- Fix ci/ci for alpine again by **Chris & Mike** ([7cd00bb](https://github.com/neverinfamous/memory-journal-mcp/commit/7cd00bb23bf598c9ed9aa3cf5cc94a5311880812))
- Fix ci/cd workflow for new alpine package by **Chris & Mike** ([bd599c0](https://github.com/neverinfamous/memory-journal-mcp/commit/bd599c082fb04ea5fb3a942d0cb2f8c9e8efd181))
- Update readme for debian and alpine version options by **Chris & Mike** ([7898a4b](https://github.com/neverinfamous/memory-journal-mcp/commit/7898a4b40e0f871c61242e420677bc1303e82490))
- Use debian for latest and alpine for lite base images by **Chris & Mike** ([9122d53](https://github.com/neverinfamous/memory-journal-mcp/commit/9122d53f0ba9361bf86f46895d931c7f0ad1e2f5))
- Change base image to alpine for security by **Chris & Mike** ([7cbe9cb](https://github.com/neverinfamous/memory-journal-mcp/commit/7cbe9cb8027a761e17e828d9d35ef83cae8238f0))
- Update libcurl in base image and set up automated vulnerability detection with trivy by **Chris & Mike** ([8cd9f3e](https://github.com/neverinfamous/memory-journal-mcp/commit/8cd9f3eec0db965f885b5498f22400a124a6aea2))
- Fix ci/cid pipeline version compatibility by **Chris & Mike** ([e970549](https://github.com/neverinfamous/memory-journal-mcp/commit/e970549b2ad0b61036ea247fd8f3fc41345b7020))
- Complete github to docker pipeline by **Chris & Mike** ([434a7c9](https://github.com/neverinfamous/memory-journal-mcp/commit/434a7c9973e497da62b4055dd6abd81af864c8d0))
- Add Github to Docker CI/CD by **Chris & Mike** ([1aa16e1](https://github.com/neverinfamous/memory-journal-mcp/commit/1aa16e1722094d01014399b8ebc2078baf3aff89))
- Set up dependabot by **Chris & Mike** ([d87091c](https://github.com/neverinfamous/memory-journal-mcp/commit/d87091cc19c173dd13f596575a57447d66ab1d49))
- Fix python compatibility warning by **Chris & Mike** ([0f6d23b](https://github.com/neverinfamous/memory-journal-mcp/commit/0f6d23bc08103d85a1e641903cbd0832bd9b7d0a))
- Configure repo for community stanndards by **Chris & Mike** ([9955dbb](https://github.com/neverinfamous/memory-journal-mcp/commit/9955dbb9d9c56eb0db673a045fd403639a3f2947))
- Final cleanup by **Chris & Mike** ([bcbd714](https://github.com/neverinfamous/memory-journal-mcp/commit/bcbd714d0bacf0b26e6831b27951ae76db75a047))
- 🛡️ Prevent future development scripts from being committed by **Chris & Mike** ([8621185](https://github.com/neverinfamous/memory-journal-mcp/commit/8621185bb7d4c8e5fe82039a5903d959d66d5ba1))
- 🧹 Remove development authentication script by **Chris & Mike** ([57b627f](https://github.com/neverinfamous/memory-journal-mcp/commit/57b627f406cb1866300399ec637d0a9b0b3c1a6b))
- Clean up remnant files and provide example docker config by **Chris & Mike** ([e46ae16](https://github.com/neverinfamous/memory-journal-mcp/commit/e46ae1662e228c671cc505fcc4559adf04e26589))
- 🧹 Clean up repository for public release by **Chris & Mike** ([7bf1f37](https://github.com/neverinfamous/memory-journal-mcp/commit/7bf1f37a2bdb50d56f0ad7033df92b0a2cb4e369))
- Add license file. by **Chris & Mike** ([c7620ba](https://github.com/neverinfamous/memory-journal-mcp/commit/c7620ba643f6e480f3f5b37a8761a2bd3ff5c06d))
- 📋 Add Docker Hub links and LICENSE to Docker images by **Chris & Mike** ([526537c](https://github.com/neverinfamous/memory-journal-mcp/commit/526537c0786fced968c6fd48042c6f99a262d07c))
- 📄 Add MIT License and tools.json for Docker MCP Registry by **Chris & Mike** ([5415d73](https://github.com/neverinfamous/memory-journal-mcp/commit/5415d73cb1bad059677cb6287f90f5cc1476c0d2))
- Fix docker scout security warnings by **Chris & Mike** ([8ce91df](https://github.com/neverinfamous/memory-journal-mcp/commit/8ce91df9ece65a0d37b0eb07af6405a4f09d60ad))
- Update github token by **Chris & Mike** ([822603a](https://github.com/neverinfamous/memory-journal-mcp/commit/822603a13e7ddd7a4b65a4c66c81c1e040173b84))
- Clean up remnant files used for debugging github cli by **Chris & Mike** ([36af838](https://github.com/neverinfamous/memory-journal-mcp/commit/36af838fac3d548a64d8c7cfc0ab0c6f20e93698))
- Update gihub cli to work in desktop commander by **Chris & Mike** ([67d4b6b](https://github.com/neverinfamous/memory-journal-mcp/commit/67d4b6b91b72cfa69e0a2c2f5b2c657c76f41a00))
- ✅ Add Desktop Commander authentication setup script by **Chris & Mike** ([d514363](https://github.com/neverinfamous/memory-journal-mcp/commit/d514363b1ff265c8c0ca803ccd25456631009181))
- Github release by **Chris & Mike** ([9b7fa57](https://github.com/neverinfamous/memory-journal-mcp/commit/9b7fa574322fd0ef7664146f81217ffe26fd5a34))
- Fix lite version and add docker links to readme. by **Chris & Mike** ([83fd97a](https://github.com/neverinfamous/memory-journal-mcp/commit/83fd97a3c0dad08145f7ad73d8871ae76aa5f13c))
- 🚀 Docker Hub Release v1.0.0 by **Chris & Mike** ([e33b733](https://github.com/neverinfamous/memory-journal-mcp/commit/e33b7330ed3aa5bcdcbe8c3cf93e522481ac7f88))
- Build for docker hub/mcp toolkit by **Chris & Mike** ([3a42046](https://github.com/neverinfamous/memory-journal-mcp/commit/3a42046d0b5c022bfa648745833917cdba559ae4))
- Refine readme by **Chris & Mike** ([45143bb](https://github.com/neverinfamous/memory-journal-mcp/commit/45143bb800e625a712a1c10e5227c365d0e03096))
- Transform README to developer-focused approach - compelling dev tool narrative while preserving all technical details by **Chris & Mike** ([02016dc](https://github.com/neverinfamous/memory-journal-mcp/commit/02016dcd8b5f121a6d83ba9f8aa26ce4314adc35))
- Transform README to developer-focused approach by **Chris & Mike** ([a7c297c](https://github.com/neverinfamous/memory-journal-mcp/commit/a7c297cbce8d6313d5a09855c11cb5c3c23fc88b))
- Final documentation and system validation for public release by **Chris & Mike** ([2d18a14](https://github.com/neverinfamous/memory-journal-mcp/commit/2d18a143001679c089f1ee9de6bba65fc8e64aae))
- Implement comprehensive database security and optimization by **Chris & Mike** ([de49a45](https://github.com/neverinfamous/memory-journal-mcp/commit/de49a451125dd3008c4002ad2b466ff545f06adf))
- Update memory journal mpc readme with semantic search by **Chris & Mike** ([546b44b](https://github.com/neverinfamous/memory-journal-mcp/commit/546b44bb7da668e3fbd834513445a4967045741f))
- Implement Docker containerization for Memory Journal MCP by **Chris & Mike** ([6d10d37](https://github.com/neverinfamous/memory-journal-mcp/commit/6d10d3722cd9ffa81871ca405a6dd3bc6c776827))
- Fix SQL syntax error in embedding trigger by **Chris & Mike** ([0d8f2ed](https://github.com/neverinfamous/memory-journal-mcp/commit/0d8f2ed4d76ed00dd633ce7405868ca516519650))
- Implement semantic/vector search with sentence-transformers and FAISS by **Chris & Mike** ([2c6a2ec](https://github.com/neverinfamous/memory-journal-mcp/commit/2c6a2ec2226ae57b1ef86de8f17b9895666fd56c))
- Add GitHub issue integration to context bundles by **Chris & Mike** ([54d2a31](https://github.com/neverinfamous/memory-journal-mcp/commit/54d2a31420a5d9216646c145c6729ba908996986))
- Update memory journal readme by **Chris & Mike** ([5ee4651](https://github.com/neverinfamous/memory-journal-mcp/commit/5ee465100593c2f2374c8a436b5ff44a3ab3f6af))
- Update README with MCP prompts documentation by **Chris & Mike** ([a994941](https://github.com/neverinfamous/memory-journal-mcp/commit/a9949412cb2ae76bc75c21170a3b796f094468c2))
- Add MCP prompts functionality by **Chris & Mike** ([95a48d4](https://github.com/neverinfamous/memory-journal-mcp/commit/95a48d40cedfe996cf19e80b9f94a866370d1ace))
- Complete project cleanup and comprehensive README by **Chris & Mike** ([f0e9712](https://github.com/neverinfamous/memory-journal-mcp/commit/f0e97120e3283dad02557fdcb29eb23a46a016bc))
- Journal MCP now working. by **Chris & Mike** ([4d63d7c](https://github.com/neverinfamous/memory-journal-mcp/commit/4d63d7cab1f40b1bdc40c740599394b33fe120a3))
- Implement async Git operations for context capture by **Chris & Mike** ([d4a0c69](https://github.com/neverinfamous/memory-journal-mcp/commit/d4a0c69b66ed3fd0012dea04ff8c7e7c5c09a5e7))
- Temporarily disable Git operations in get_project_context by **Chris & Mike** ([cceb416](https://github.com/neverinfamous/memory-journal-mcp/commit/cceb416826e90786cd90ec1821783bbf4842e762))
- CRITICAL FIX: Add missing conn.commit() in create_entry - was causing hangs by **Chris & Mike** ([b753596](https://github.com/neverinfamous/memory-journal-mcp/commit/b753596e8d9e2c31bf58c93e9a3be8deb249f32d))
- Add simple test tool to isolate hanging issue by **Chris & Mike** ([26721a5](https://github.com/neverinfamous/memory-journal-mcp/commit/26721a5f42352c2a5adb1d8d424eb1e5a5df84e7))
- Fix performance issues with async database operations by **Chris & Mike** ([f0ed5f9](https://github.com/neverinfamous/memory-journal-mcp/commit/f0ed5f98e3b24538b39d337fcecc77f6297c074a))
- Add granular debug logging to create_entry function by **Chris & Mike** ([d8c9f23](https://github.com/neverinfamous/memory-journal-mcp/commit/d8c9f2311148c8b749ffbcec6b75c9aed0131cbb))
- Fix URI handling in resource reader - convert AnyUrl to string by **Chris & Mike** ([bafd4d3](https://github.com/neverinfamous/memory-journal-mcp/commit/bafd4d3271b1b4cf1dfa3c70a7a07c651cab8182))
- Add debug logging to identify MCP server issues by **Chris & Mike** ([c3b8c4c](https://github.com/neverinfamous/memory-journal-mcp/commit/c3b8c4c14ad51d17466c8a58c7364830cc85ee55))
- Attempt repair on resource/response return haning by **Chris & Mike** ([d67484e](https://github.com/neverinfamous/memory-journal-mcp/commit/d67484e695072de59edf9698015a96ee89d80261))
- Add comprehensive Memory Journal MCP Server brief by **Chris & Mike** ([5f4fd68](https://github.com/neverinfamous/memory-journal-mcp/commit/5f4fd688045c06456ba3ea22b3838908a1305027))
- Add timeouts to git subprocess calls to prevent hanging by **Chris & Mike** ([6efb23c](https://github.com/neverinfamous/memory-journal-mcp/commit/6efb23c27f4579c0fd9969631c8a47d385c2d033))
- Remove consciousness metrics - cleaner practical journaling system by **Chris & Mike** ([a45d659](https://github.com/neverinfamous/memory-journal-mcp/commit/a45d659816c48944cf81f35217cc80a7ffb5653d))
- Add comprehensive architecture documentation by **Chris & Mike** ([9a390ee](https://github.com/neverinfamous/memory-journal-mcp/commit/9a390ee53a6b85642c3327955208f251e23b52e7))
- Initial commit: Memory Journal MCP Server by **Chris & Mike** ([6c2a7fd](https://github.com/neverinfamous/memory-journal-mcp/commit/6c2a7fd0c3e65e2357d95e768111bef25442102f))

_5 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._
