# Changelog

All notable changes to this project are documented in this file.
This changelog is auto-generated from Git history using lib-git-history.

## [Unreleased]

### Features

- tag use_test_db audit entries and document compactionBacklog.byWorkspace.sampleIds by **Chris LeRoux** ([e03af97](https://github.com/neverinfamous/memory-journal-mcp/commit/e03af97e19dbf470ae330bf152957ed05a7e04bb))
- return project itemId on issue creation and refresh 2027 checklist windows by **Chris LeRoux** ([e2d9c9b](https://github.com/neverinfamous/memory-journal-mcp/commit/e2d9c9b7139b3dc41ae3bb1f621c0a6465a3e5ac))
- warn and support --prune for orphaned instructions, align coordinator docs by **Chris LeRoux** ([17beda2](https://github.com/neverinfamous/memory-journal-mcp/commit/17beda2125d8580b1c6c9a0c459fbb48ba2e7f21))
- redirect bare memory://agent-id to memory://agent-context in starter lifecycle-hook by **Chris LeRoux** ([d11c1bf](https://github.com/neverinfamous/memory-journal-mcp/commit/d11c1bf97a870b40d711de7bbbdfd06ed6154a33))
- add env-less pup dashboard ID discovery fallback to backup/upload scripts by **Chris LeRoux** ([e123d82](https://github.com/neverinfamous/memory-journal-mcp/commit/e123d8260e12979aba2dcd83f49dc8408641ced0))
- wire defaultOrg through CLI, ToolHandlerConfig, and Code Mode dispatch by **Chris LeRoux** ([6e17543](https://github.com/neverinfamous/memory-journal-mcp/commit/6e175433f759816bf8611465e2ea03201c06aed8))
- add active-RPC timeout diagnostics, usability spot-checks, and instruction bullet guard by **Chris LeRoux** ([d92199c](https://github.com/neverinfamous/memory-journal-mcp/commit/d92199ca10815c5dfba9309e69b0eda220342045))
- add autonomous healing guard for recordAuditRun scope_paths > 200 by **Chris LeRoux** ([96e7573](https://github.com/neverinfamous/memory-journal-mcp/commit/96e75732b7ed7461f201e3ab21178e642851e89d))
- add redact-before-slice and null-body Response checks to code-quality audit prompt by **Chris LeRoux** ([f96f7a4](https://github.com/neverinfamous/memory-journal-mcp/commit/f96f7a4e2f6e2a4842cdf732366d01f10ca1452f))
- add standalone commit-remap SHA remapper for --amend and --rescore by **Chris LeRoux** ([b18d3aa](https://github.com/neverinfamous/memory-journal-mcp/commit/b18d3aafe298a30330c9408551b61b2a0abc33b2))
- add lookahead and paired-scanner parity rule to adversarial-audit-code-quality (AP1) by **Chris LeRoux** ([1c41d55](https://github.com/neverinfamous/memory-journal-mcp/commit/1c41d5530c737e36ada05a663b01904ff5f24559))
- align optimize-journal with CMS-02 and filter baseline commit-narrative noise by **Chris LeRoux** ([0a02a3f](https://github.com/neverinfamous/memory-journal-mcp/commit/0a02a3fd0bc551a6a026e0820a286d0210899ac2))
- point commit vendor manifest to standalone commit repo and update commit MCP prompts by **Chris LeRoux** ([c045307](https://github.com/neverinfamous/memory-journal-mcp/commit/c045307cb49e43d8462fe2d9bbb99921f00146ee))
- add portable Antigravity lifecycle-hook.mjs and Suggestions bullet to CMS templates by **Chris LeRoux** ([deb4fa9](https://github.com/neverinfamous/memory-journal-mcp/commit/deb4fa948e575f88ab41549d9edf394fefdeaa8b))
- add fail-closed --metadata-only mode to sync-vendor by **Chris LeRoux** ([e6a23b3](https://github.com/neverinfamous/memory-journal-mcp/commit/e6a23b3ce0a158a73f24f52468fbe7ae408fe520))
- add anchorBacklog, staleness transitions_only summary, and convergence conflict filter by **Chris LeRoux** ([572d63c](https://github.com/neverinfamous/memory-journal-mcp/commit/572d63c3a42bda540efd0a340d49bf93e8178412))
- add get_consolidation_plan, batch staleness, ledger health & since filter by **Chris LeRoux** ([9db0d4a](https://github.com/neverinfamous/memory-journal-mcp/commit/9db0d4a114d43e3f82003fd03624628f7f080ca9))
- align portable adversarial audits to 3/3 partitions, domain cross-axis, and Low-choice HITL by **Chris LeRoux** ([28c7854](https://github.com/neverinfamous/memory-journal-mcp/commit/28c78543f35b518a79f75ed25bf28db88dee06e5))
- add built-in test-audit domain, 4-mode weights, and --query-runs-stdin-json by **Chris LeRoux** ([03f7e16](https://github.com/neverinfamous/memory-journal-mcp/commit/03f7e1613ea30dee6fc6fb5adb79ea7c7176c8ed))
- add telemetry SSRF and statusText/banner sanitization checks (AP1, pass200) by **Chris LeRoux** ([e6d9445](https://github.com/neverinfamous/memory-journal-mcp/commit/e6d9445d0f65540c882fa27767ca10267f2dc216))
- add zero-migration Code Mode sandbox metrics and dashboard panels by **Chris LeRoux** ([0793693](https://github.com/neverinfamous/memory-journal-mcp/commit/07936935ec6a9d8fa6d91e2b6767c759c9d98717))
- promote dynamic-test to first-class 0.20 runtime slot by **Chris LeRoux** ([b046c0f](https://github.com/neverinfamous/memory-journal-mcp/commit/b046c0f90fe9faac05013f1cdfa0347f45bf0aa4))
- add read-only audit-trust ledger hygiene checks to optimize-journal by **Chris LeRoux** ([71eb7a7](https://github.com/neverinfamous/memory-journal-mcp/commit/71eb7a79a416781c329632a30d0e9f71ddc24e95))
- add polyglot header labels and maintain-code-map prompt by **Chris LeRoux** ([7211e40](https://github.com/neverinfamous/memory-journal-mcp/commit/7211e400a5ccd7ba5fd2ec496979c6679601dce6))
- harden adversarial-security prompt (AP1) and bump revision by **Chris LeRoux** ([85874d4](https://github.com/neverinfamous/memory-journal-mcp/commit/85874d48d42362712b2b846887d437edf90907c7))
- auto-commit docs/benchmarks.jsonl on bench:record by **Chris LeRoux** ([41b11d6](https://github.com/neverinfamous/memory-journal-mcp/commit/41b11d6cbe3517bda8c31599dee37a2ffa5f915c))
- add bench:record script for docs/benchmarks.jsonl retention by **Chris LeRoux** ([9b11181](https://github.com/neverinfamous/memory-journal-mcp/commit/9b11181a12e1dbf3cc187b14a4702b863af91c01))
- add directional peer-trust authority and supersession discount by **Chris LeRoux** ([b4f25fe](https://github.com/neverinfamous/memory-journal-mcp/commit/b4f25fe4392f98c4e7ff20bc349c4ff685efd358))
- add recall feedback calibration and init client onboarding by **Chris LeRoux** ([3c576ce](https://github.com/neverinfamous/memory-journal-mcp/commit/3c576ce1d3afc181c5cb9be3040e5dba9d85547c))
- add opt-in cross-workspace linking, Mermaid subgraphs, and multi-signal insights by **Chris LeRoux** ([204a54f](https://github.com/neverinfamous/memory-journal-mcp/commit/204a54f4d568612111707a8f9ee6e530378460c5))
- add tiered upstream/third-party scope to adversarial-audit-skill by **Chris LeRoux** ([8337413](https://github.com/neverinfamous/memory-journal-mcp/commit/83374139a3d717a63263da5034c57f8a01ecd65e))
- harden adversarial-performance gates for DB/native-addon/bench patterns (AP1) by **Chris LeRoux** ([bcc11b4](https://github.com/neverinfamous/memory-journal-mcp/commit/bcc11b46d7bf65f2a2c811e0b807cfdc17cce36a))
- isolate benchmarks project, add observability/security suite, and remediate Big Four audit by **Chris LeRoux** ([cf12b88](https://github.com/neverinfamous/memory-journal-mcp/commit/cf12b889aedf1174f71522b5c60d1be719f8aa83))
- expand built-in observability-audit domain path matcher by **Chris LeRoux** ([b64a02e](https://github.com/neverinfamous/memory-journal-mcp/commit/b64a02ed0d2302815a3211a4d65a4c060dd4f99a))
- add audit-trust-audit domain slug, acyclic critical helpers, and v2 blast-radius gate by **Chris LeRoux** ([4eaaa1b](https://github.com/neverinfamous/memory-journal-mcp/commit/4eaaa1b4f41dc1d2ca29530ad08398ac2f6dd15b))
- add conditional MCP blast-radius gate and code-map matrix by **Chris LeRoux** ([c672e84](https://github.com/neverinfamous/memory-journal-mcp/commit/c672e840670bb87f74e7acf043f9b2aa59d42a91))
- make all audit prompts closed-loop and default to deepest scan depth by **Chris LeRoux** ([ad7a8e1](https://github.com/neverinfamous/memory-journal-mcp/commit/ad7a8e128b1d0e63620b412b8bd7a4e33a987e28))
- respect .gitignore in repo-map and add portable CMS automation templates by **Chris LeRoux** ([a414e8e](https://github.com/neverinfamous/memory-journal-mcp/commit/a414e8ee1311a2fbbcc6e7c66f96656263be24a8))
- add adversarial-audit-comments and onboard-audit prompts with pass180 revision by **Chris LeRoux** ([f91d49e](https://github.com/neverinfamous/memory-journal-mcp/commit/f91d49ebd73bd99aa5bda7a07decc4d281417ebd))

### Bug Fixes

- allow angle-bracket placeholders in vendor-doc-neutralizer by **Chris LeRoux** ([25deaca](https://github.com/neverinfamous/memory-journal-mcp/commit/25deaca48340825449babb6a9e9a62bc41aa5819))
- tighten healing hints, bound method previews, align empty audit_matchers, and harden codemode prompts by **Chris LeRoux** ([f67c94d](https://github.com/neverinfamous/memory-journal-mcp/commit/f67c94d6d35ca49afac74028ba17288b0af06a4a))
- normalize JSON config writers to 2-space LF output by **Chris LeRoux** ([cab402d](https://github.com/neverinfamous/memory-journal-mcp/commit/cab402db35c93d64685612f22d64856a52389499))
- note useTestDb filter for mcp-audit.jsonl in cms-rem-supervisor by **Chris LeRoux** ([79e57e1](https://github.com/neverinfamous/memory-journal-mcp/commit/79e57e18b37904cb83330709a478bf01a74d4808))
- shorten optimize-journal bullet, refine team conflict/healing errors, and sync codemode SSoT by **Chris LeRoux** ([494b11a](https://github.com/neverinfamous/memory-journal-mcp/commit/494b11a4572638f05ff5f23b88bdf6c5623b7034))
- pass explicit wildcard workspace_id in getConsolidationPlan codemode check by **Chris LeRoux** ([38b4225](https://github.com/neverinfamous/memory-journal-mcp/commit/38b4225b2b9d306ba925cd3ced83ed17218bccd9))
- deduplicate restore_backup empty error, add readResource worker test, and clarify warm-server telemetry rows by **Chris LeRoux** ([861f6fc](https://github.com/neverinfamous/memory-journal-mcp/commit/861f6fc7057dcf261ba5d991145c9bc68a11c575))
- restore readResource top-level delegation and URI-aware hints by **Chris LeRoux** ([fed2017](https://github.com/neverinfamous/memory-journal-mcp/commit/fed2017f85937d737a4cd086ff77d768625cae43))
- remove is_personal filter from part-2b cleanup search by **Chris LeRoux** ([2f6b343](https://github.com/neverinfamous/memory-journal-mcp/commit/2f6b343066076604fdd75a5b47abbcad4e1bb281))
- extend check-status HTTP 503 backoff and cancel unread fetch bodies by **Chris LeRoux** ([10baeb7](https://github.com/neverinfamous/memory-journal-mcp/commit/10baeb7a47a8de48fb9a3089c0b382d608a41a22))
- track SDK 2.6 per-session UUID standalone SSE stream ID in EventStore by **Chris LeRoux** ([606357c](https://github.com/neverinfamous/memory-journal-mcp/commit/606357c7dbc17de92530515e183137841ed4a87c))
- guide audit-axis slugs on memory://help/audit/{lang} to adversarial-audit prompts by **Chris LeRoux** ([7cef2f0](https://github.com/neverinfamous/memory-journal-mcp/commit/7cef2f0946a15c92e8c3e9c1d254b704c9a6d914))
- harden validate-domain-checks win32 guard and honor --no-agent-healing in team relationship aliases by **Chris LeRoux** ([3b6d119](https://github.com/neverinfamous/memory-journal-mcp/commit/3b6d1195f5be941aea5ec8e2ac33c78136c7985c))
- harden POSITIONAL_PARAM_MAP prototype safety and scope validator by **Chris LeRoux** ([708dc0b](https://github.com/neverinfamous/memory-journal-mcp/commit/708dc0b82b51a917d2de056dcb40c6e5d9cddead))
- isolate default rate-limit throughput test on dedicated server by **Chris LeRoux** ([35ee4ae](https://github.com/neverinfamous/memory-journal-mcp/commit/35ee4ae0a7aa5c8c06b6e8184c93da14cdc70bf0))
- enforce test-ws scope parity in codemode suites and strip healing banners in callTool by **Chris LeRoux** ([aaa6d3b](https://github.com/neverinfamous/memory-journal-mcp/commit/aaa6d3be6dd5bea87dc88e9d1224e070babe2aac))
- remove shadowed analytics.describe alias and guard introspection keys by **Chris LeRoux** ([6d936dd](https://github.com/neverinfamous/memory-journal-mcp/commit/6d936dd8a454c4f564462d8b5b70ffac13157219))
- harden codemode truthy assertions and usability isolation sync by **Chris LeRoux** ([6aadee3](https://github.com/neverinfamous/memory-journal-mcp/commit/6aadee302bd440bd078d93c170fe8b27919db637))
- restore undefined allowedIoRoots sentinel in network registry helpers by **Chris LeRoux** ([5ad2433](https://github.com/neverinfamous/memory-journal-mcp/commit/5ad2433e681cb8deaf592a49fc869cf3f9ff7585))
- fail closed on undefined allowedIoRoots under network transport and strict graph query ints by **Chris LeRoux** ([5448175](https://github.com/neverinfamous/memory-journal-mcp/commit/5448175761c0b3c30a2f7917e46ae88f75fa06b8))
- block FORBIDDEN_PROXY_KEYS across group namespace proxy traps by **Chris LeRoux** ([5304649](https://github.com/neverinfamous/memory-journal-mcp/commit/5304649f645349427ab32c8132bf6c74f600b3ff))
- harden worker proxy guards, optimize-journal scan, and test-ws scope parity by **Chris LeRoux** ([47c4fff](https://github.com/neverinfamous/memory-journal-mcp/commit/47c4fff124773822f8be5d197fa40238065446a2))
- short-circuit empty graph context, harden prompt scope numeric guards, and sync AGENT_README counts by **Chris LeRoux** ([dfe5e3c](https://github.com/neverinfamous/memory-journal-mcp/commit/dfe5e3caa7b45f826721feace5ca1aa667ff297a))
- strip healing banners in no-agent-healing paths and tighten test-server SSoT checks by **Chris LeRoux** ([ab2c3cc](https://github.com/neverinfamous/memory-journal-mcp/commit/ab2c3ccd38df3034fedc197eb437104abb6c4b32))
- harden assurance head-token caching, freeze schema param cache, and align config/skill hygiene by **Chris LeRoux** ([4ababa4](https://github.com/neverinfamous/memory-journal-mcp/commit/4ababa48e4978834ddf43a283f4a0cff24a387ec))
- resolve fresh 20-partition session-briefing audit findings by **Chris LeRoux** ([b6264e3](https://github.com/neverinfamous/memory-journal-mcp/commit/b6264e3d1eb6011551b60e368ba25e82121ac5ae))
- align comments with runtime behavior and tighten cross-axis perf hygiene by **Chris LeRoux** ([dce0421](https://github.com/neverinfamous/memory-journal-mcp/commit/dce0421cec7b6a37b87c19ea106c5dbabc420534))
- harden tag-scope parity scanner and add team_visualize_relationships wildcard coverage by **Chris LeRoux** ([e74aecf](https://github.com/neverinfamous/memory-journal-mcp/commit/e74aecfeab057ee2539462e30887859b099e4959))
- fold slugs in default-scope precedence and strip healing banner on pre-heal denials by **Chris LeRoux** ([7f918c8](https://github.com/neverinfamous/memory-journal-mcp/commit/7f918c8822f0e30636344c969b92f47817723eb4))
- resolve fresh comments/AOC audit and YAML alias fail-closed bug by **Chris LeRoux** ([e195a30](https://github.com/neverinfamous/memory-journal-mcp/commit/e195a308af27c03b323efdb784ad9cc82a826d93))
- gate nested executeCode validation banner and cache key on agentHealing by **Chris LeRoux** ([44b16e6](https://github.com/neverinfamous/memory-journal-mcp/commit/44b16e60a831841bc2424e5c89f1f63fc68356ea))
- resolve fresh comments/AOC audit and 2 out-of-scope IO/codemode bugs by **Chris LeRoux** ([237c086](https://github.com/neverinfamous/memory-journal-mcp/commit/237c08692da87a2c207adc0bd252aa27a29bbeb5))
- resolve fresh dynamic-audit findings across fallback category, healing banners, and SSoT suites by **Chris LeRoux** ([c40e3df](https://github.com/neverinfamous/memory-journal-mcp/commit/c40e3df09dc6d9389599329c1941d3fb70dfef38))
- tighten pin_session parsing, neutralize instructions, and sync AGENT_README count by **Chris LeRoux** ([14f4004](https://github.com/neverinfamous/memory-journal-mcp/commit/14f400418b4e92b2bc51249c1228382e8c410ffd))
- resolve fresh comments/AOC audit and 3 out-of-scope scope/RBAC bugs by **Chris LeRoux** ([47a5689](https://github.com/neverinfamous/memory-journal-mcp/commit/47a56893b31ffddb83728f8cb9c139be97e839ff))
- heal grouped commit anchors, gate --no-agent-healing banners, and align milestone state hints by **Chris LeRoux** ([e10d1c0](https://github.com/neverinfamous/memory-journal-mcp/commit/e10d1c0bfe591c61d05e6a859e601693f6a9f386))
- strip experience_type metadata in backup-dashboards script by **Chris LeRoux** ([0ff201b](https://github.com/neverinfamous/memory-journal-mcp/commit/0ff201b5c093feae335ba0558ade02a4ecb3702f))
- resolve fresh session-briefing audit and cross-axis findings by **Chris LeRoux** ([216d73a](https://github.com/neverinfamous/memory-journal-mcp/commit/216d73a4bcb2a24efb80c52dd02ce7865bd1c9bb))
- resolve fresh full-repo code-quality findings by **Chris LeRoux** ([666fae1](https://github.com/neverinfamous/memory-journal-mcp/commit/666fae1375f2232928da7230f1681fca3a362418))
- resolve comments/AOC hygiene findings and surfaced runtime bugs by **Chris LeRoux** ([bc65db5](https://github.com/neverinfamous/memory-journal-mcp/commit/bc65db5a8448378938986a05b071f9f922d9d6a2))
- harden --no-agent-healing proxies and dynamic-audit SSoT validators by **Chris LeRoux** ([6877aec](https://github.com/neverinfamous/memory-journal-mcp/commit/6877aec6c5355d41d523f86efbf7ad8405cdff36))
- reject forbidden CLI keys in mergeNetworkAwareCliAndDiskRegistry by **Chris LeRoux** ([c71a024](https://github.com/neverinfamous/memory-journal-mcp/commit/c71a0241bb13c8a777f00dc41c629378d20ccb9b))
- preserve in-sandbox disk scope over hidden CLI entries on network transport by **Chris LeRoux** ([9f1e46f](https://github.com/neverinfamous/memory-journal-mcp/commit/9f1e46f619aa8c8e80d2066b5bc7e3fab0eea40e))
- remediate fresh full-repo code-quality audit findings by **Chris LeRoux** ([fa00171](https://github.com/neverinfamous/memory-journal-mcp/commit/fa0017172ce36e4b34f16a68537db3df190c7da5))
- heal grouped code_files anchors and close fast-path/healing parity gaps by **Chris LeRoux** ([5ab064b](https://github.com/neverinfamous/memory-journal-mcp/commit/5ab064ba4929bb0b571c536ad9a037c260fd6935))
- fence commit metadata timestamps and validate recent lastModified by **Chris LeRoux** ([18b39d6](https://github.com/neverinfamous/memory-journal-mcp/commit/18b39d64011a6a81e31974f2cf156176eb389beb))
- remediate fresh comment audit findings and fail closed on nested RPC container bounds by **Chris LeRoux** ([197322b](https://github.com/neverinfamous/memory-journal-mcp/commit/197322b2b198d850614a399b080300a87f28819c))
- remediate fresh dynamic-audit findings and harden --no-agent-healing parity by **Chris LeRoux** ([c6b593b](https://github.com/neverinfamous/memory-journal-mcp/commit/c6b593bc76b8795abb2e7b1fe85dec6d68c80c20))
- prune phantom tool-map mappings, add word-boundary validator, and align prompt/doc parity by **Chris LeRoux** ([329af7b](https://github.com/neverinfamous/memory-journal-mcp/commit/329af7bc31ebbbae594f2d347d05cc1daf266729))
- align team_list_backups admin scope and remediate doc-audit findings by **Chris LeRoux** ([bda137f](https://github.com/neverinfamous/memory-journal-mcp/commit/bda137fddd69af60df23180715056ef1451068c2))
- remediate fresh session-briefing audit findings by **Chris LeRoux** ([21a6b8c](https://github.com/neverinfamous/memory-journal-mcp/commit/21a6b8c50962dd6c8539ca1d1dc301ab1a8facb9))
- remediate fresh comment audit findings and surfaced runtime bugs by **Chris LeRoux** ([931fdd0](https://github.com/neverinfamous/memory-journal-mcp/commit/931fdd039005297766bc78cdbb420bd008dc5559))
- authorize cross-workspace moves before registry pairing and cache update statements by **Chris LeRoux** ([5790ba0](https://github.com/neverinfamous/memory-journal-mcp/commit/5790ba0c5c9329b1d8a63cf5c66a05f32e82bf55))
- harden alias shadowing guard, align prompt remediation defaults, and trim init-toml under 500 lines by **Chris LeRoux** ([e8470af](https://github.com/neverinfamous/memory-journal-mcp/commit/e8470af058ed1bd223929c4aff6a9a373f746fa3))
- clarify inner workspace_id wildcard in Code Mode move hint by **Chris LeRoux** ([4d9c548](https://github.com/neverinfamous/memory-journal-mcp/commit/4d9c54852ce99c36a5bf39030bc3dc0ad9b0a688))
- harden server-host, auth-token, and Codex TOML escape validation by **Chris LeRoux** ([defb958](https://github.com/neverinfamous/memory-journal-mcp/commit/defb9581a60a5504cab064af5df39a96aee43e08))
- remediate fresh 20-partition code-quality audit and hardening findings by **Chris LeRoux** ([2482d4f](https://github.com/neverinfamous/memory-journal-mcp/commit/2482d4f964bfa3c53001c6e90be21a4c1fe74743))
- move code-map Directory Tree below top-6 H2 window and pin core.abbrev=7 by **Chris LeRoux** ([dbff805](https://github.com/neverinfamous/memory-journal-mcp/commit/dbff8051327e174c30c8e6aec1017108161aa4dd))
- remediate fresh 872-file comment/AOC audit and 8 runtime TTL/registry guards by **Chris LeRoux** ([8c3ff8e](https://github.com/neverinfamous/memory-journal-mcp/commit/8c3ff8e2054d488215b288afcf40338afc80405c))
- gate healing banners, add cross-workspace move hint, and harden SSoT validators by **Chris LeRoux** ([0718a11](https://github.com/neverinfamous/memory-journal-mcp/commit/0718a1119d6db9a4e1be2c34f514efc16fedc6db))
- harden OAuth/CORS URI validation, search dump-config scope, and CLI output/alias parity by **Chris LeRoux** ([5f92b85](https://github.com/neverinfamous/memory-journal-mcp/commit/5f92b858572794d9feec4b16378eba2d9290ad3d))
- harden admin audit-log leaf check, auto-context validation, and file/content alias conflicts by **Chris LeRoux** ([f365554](https://github.com/neverinfamous/memory-journal-mcp/commit/f3655547f31ce0f0b2d5e31fc908ba91abc16f1f))
- harden ConfigManager scope validation, debounce timer, and TTL cache clock-skew guards by **Chris LeRoux** ([d330157](https://github.com/neverinfamous/memory-journal-mcp/commit/d330157174023006577163aa102820a54f5b3ca7))
- resolve 12 fresh-audit defects and 14 cross-axis findings by **Chris LeRoux** ([bda31d1](https://github.com/neverinfamous/memory-journal-mcp/commit/bda31d176ca9de0ce443f96bf302920ab1f02163))
- guard ASSURANCE_CACHE backwards-clock TTL and split project-tools persistence by **Chris LeRoux** ([381161e](https://github.com/neverinfamous/memory-journal-mcp/commit/381161ebb3e64caeb22531ea38c820ed91f5bd0d))
- guard cache backwards-clock TTL, log unexpected file-read errors, and harden prompt/briefing inputs by **Chris LeRoux** ([f46bbe2](https://github.com/neverinfamous/memory-journal-mcp/commit/f46bbe2b77bfcb29270a168abac607cc2025e83d))
- align JSDoc, add AOC anchors, and fix anchor-ID error hint by **Chris LeRoux** ([4f522cd](https://github.com/neverinfamous/memory-journal-mcp/commit/4f522cd53df97e26294321b97a397c696f18bdf1))
- preserve id/ids alias conflicts, harden context/namespace proxies, and tighten coordinator checks by **Chris LeRoux** ([a904ab1](https://github.com/neverinfamous/memory-journal-mcp/commit/a904ab1037d1a936099755cb959de47a78104f2c))
- enforce fail-closed query validation in session command by **Chris LeRoux** ([cde6d80](https://github.com/neverinfamous/memory-journal-mcp/commit/cde6d80a520be067330bea0d43b4937d67f97686))
- enforce layered scope validation, slug uniqueness, and SQL/repo-map hardening by **Chris LeRoux** ([cd5e94f](https://github.com/neverinfamous/memory-journal-mcp/commit/cd5e94f655e688f6e253288be3ba90d0dfc1681f))
- enforce no-agent-healing parity, audit_matchers scope hint, and IO/SSE/search hardening by **Chris LeRoux** ([f318c59](https://github.com/neverinfamous/memory-journal-mcp/commit/f318c59b800ee0331762cfafdb91ffd09709e317))
- enforce slug-equivalent project conflict checks and fail-closed backfill env config by **Chris LeRoux** ([2c853f4](https://github.com/neverinfamous/memory-journal-mcp/commit/2c853f461f53b336662646671f41ed5b6f2ad39c))
- reject malformed repo-map URIs and hash-prefixed query ints by **Chris LeRoux** ([f5edb7b](https://github.com/neverinfamous/memory-journal-mcp/commit/f5edb7b17ed09ff8edb39290216493086929a999))
- gate syntax healing, align worker error stubs, cap session_id, and harden ignore/docs by **Chris LeRoux** ([91889dd](https://github.com/neverinfamous/memory-journal-mcp/commit/91889dd3246b5f217e65c4d2edf256bb2df12b16))
- gate codemode healing, preserve alias conflicts, split git-schemas, and harden ignore hygiene by **Chris LeRoux** ([201c82b](https://github.com/neverinfamous/memory-journal-mcp/commit/201c82b188e19fdca2c455e254898d1c4533c4b1))
- fail closed on blank or conflicting search queries and redact init warnings by **Chris LeRoux** ([01a9926](https://github.com/neverinfamous/memory-journal-mcp/commit/01a9926f196a864da38ef2ba37724c6b68a68957))
- fail closed on trailing-slash graph URIs, harden config teardown and search containment by **Chris LeRoux** ([7edddb4](https://github.com/neverinfamous/memory-journal-mcp/commit/7edddb42b2fce3a58dd27ff41c50ce03755fea70))
- remediate fresh full-repo code-quality audit and hardening findings by **Chris LeRoux** ([f901a0c](https://github.com/neverinfamous/memory-journal-mcp/commit/f901a0c45b8d74de52fa48d7f074b0db8b704fa1))
- align adapter tier validation, support audit_profile null clear, and harden registry guards by **Chris LeRoux** ([1a3117c](https://github.com/neverinfamous/memory-journal-mcp/commit/1a3117cd155df975b6ba2e65b740a33697e34017))
- prevent premature null returns in label extractors and harden briefing guards by **Chris LeRoux** ([612b6ca](https://github.com/neverinfamous/memory-journal-mcp/commit/612b6ca22489370e3890ba5d6ca7f6344f6bc940))
- remediate fresh full-repo comments audit and cross-axis findings by **Chris LeRoux** ([2896b76](https://github.com/neverinfamous/memory-journal-mcp/commit/2896b769f2534b7e69f0b839a74a3911b7ce0dff))
- remediate fresh dynamic-audit SSoT, healing, and error parity findings by **Chris LeRoux** ([a231b53](https://github.com/neverinfamous/memory-journal-mcp/commit/a231b5350cf6017a101841e73e685f68af982366))
- harden entry alias precedence, blank title rejection, and conflicting payload flags by **Chris LeRoux** ([03e1a89](https://github.com/neverinfamous/memory-journal-mcp/commit/03e1a8985c8515bc43ec9072404df94acd84a351))
- enforce prompt alias filter targets and selective mutatedFields persistence by **Chris LeRoux** ([f0a5189](https://github.com/neverinfamous/memory-journal-mcp/commit/f0a5189f7832b61ba62151e91766d44dbac8465a))
- accept journal/ alias prefix in agent-context URI regex by **Chris LeRoux** ([b82cc39](https://github.com/neverinfamous/memory-journal-mcp/commit/b82cc3960d6385bcca4122c9c8aa6c4be2f1a128))
- clone frozen registry egress in list_projects and harden critical cache by **Chris LeRoux** ([6e88887](https://github.com/neverinfamous/memory-journal-mcp/commit/6e8888778d324e8b40c33083f2fb7299171ac794))
- strip repeated leading ./ prefixes in anchor path normalization by **Chris LeRoux** ([27ac679](https://github.com/neverinfamous/memory-journal-mcp/commit/27ac6793c81f8ad39c48e842398c16d201f29247))
- harden opaque audit_matchers, alias conflict preservation, and --no-agent-healing parity by **Chris LeRoux** ([fdd7528](https://github.com/neverinfamous/memory-journal-mcp/commit/fdd75286b98b92fda4ded42b1cd2a9ddc39118f0))
- reject self-links before update DB open and harden TOML string escapes by **Chris LeRoux** ([f37b7c1](https://github.com/neverinfamous/memory-journal-mcp/commit/f37b7c14068434057560632b5425000cc7c60aa1))
- remediate fresh session-briefing audit and cross-axis findings by **Chris LeRoux** ([f31605b](https://github.com/neverinfamous/memory-journal-mcp/commit/f31605ba1a02820b1f3fb066d47ccc2dd57f944c))
- harden prompt error scrubbing, arg bounds, and workflow scope by **Chris LeRoux** ([0438bb1](https://github.com/neverinfamous/memory-journal-mcp/commit/0438bb16adef63b6912c6a4d483285b8973deaf7))
- add legacy project id fallback and harden registry/CLI guards by **Chris LeRoux** ([8e6b317](https://github.com/neverinfamous/memory-journal-mcp/commit/8e6b3179160b50b4a1699b6ddee1cf4bca22529d))
- continue scanning TOML sections after empty description by **Chris LeRoux** ([3094151](https://github.com/neverinfamous/memory-journal-mcp/commit/3094151971e6fb23eb92a2a3c46355877366a496))
- heal recent include_team and harden dynamic SSoT suites by **Chris LeRoux** ([e199546](https://github.com/neverinfamous/memory-journal-mcp/commit/e199546384b283387f2e62eb7fd7b38b8868b81c))
- fail closed on conflicting or blank entry flag aliases by **Chris LeRoux** ([04ce8ae](https://github.com/neverinfamous/memory-journal-mcp/commit/04ce8ae7d15b1ef07c5fa15490eb056c19fc8cd0))
- harden network scope fallback, canonical assurance lookup, and resource timestamp fencing by **Chris LeRoux** ([cc1640f](https://github.com/neverinfamous/memory-journal-mcp/commit/cc1640fb185b225fe0b8ee857dde8943d45d4e1e))
- sanitize prompt error echoes and harden tools-catalog/github fencing by **Chris LeRoux** ([e923cb4](https://github.com/neverinfamous/memory-journal-mcp/commit/e923cb4b8494d3a8d722926d03b600f2e6e83d7e))
- harden normalizer, scope aliases, registry freeze, error cause, and complexity by **Chris LeRoux** ([5498fce](https://github.com/neverinfamous/memory-journal-mcp/commit/5498fceed25338a1ae93289a1b36530323854c45))
- guard cat-file whitespace paths and normalize backfill timestamps by **Chris LeRoux** ([d97597f](https://github.com/neverinfamous/memory-journal-mcp/commit/d97597ff59f01b33ca7a0b58398033e432ed0120))
- harden staleness/graph/shared fencing, unsubscribe fragment parity, and complexity by **Chris LeRoux** ([16f1cbd](https://github.com/neverinfamous/memory-journal-mcp/commit/16f1cbdc72a8421daa7574177200623e9d0cbf51))
- redact secret values after consecutive sensitive CLI flags by **Chris LeRoux** ([86ac4a9](https://github.com/neverinfamous/memory-journal-mcp/commit/86ac4a9b36acc383304fbd3ccc40e46cc3a5c280))
- remediate fresh full-repo code-quality audit findings and hardening by **Chris LeRoux** ([17bc993](https://github.com/neverinfamous/memory-journal-mcp/commit/17bc99364e3bb7dbced529eb04eeb658880e5436))
- remediate fresh repo-map audit findings and hardening by **Chris LeRoux** ([06395d2](https://github.com/neverinfamous/memory-journal-mcp/commit/06395d2b5a91b7bcc35ec7c29866807d000bb03c))
- pass bigint: true to lstatSync and fstatSync in update-code-map by **Chris LeRoux** ([b1c3784](https://github.com/neverinfamous/memory-journal-mcp/commit/b1c378486a794b7ad03bdc9444279b9fe8a35c10))
- remediate 17 comment/AOC defects and 5 runtime bugs by **Chris LeRoux** ([465bab4](https://github.com/neverinfamous/memory-journal-mcp/commit/465bab42462961e4d66a7b3a7fde67cca203eda6))
- sync worker prompt trap, add cross-workspace suite checks, and harden standardizer by **Chris LeRoux** ([e66ba53](https://github.com/neverinfamous/memory-journal-mcp/commit/e66ba53277f99b9fec6d1752be033f3e266277d4))
- narrow withValidation try/catch and surface issue-logger catch errors by **Chris LeRoux** ([0cecf7d](https://github.com/neverinfamous/memory-journal-mcp/commit/0cecf7d8ebd294a86a0ef03acff1ed1bf312236c))
- block slug-equivalent hidden network registry collisions and redact disk scope errors by **Chris LeRoux** ([2108572](https://github.com/neverinfamous/memory-journal-mcp/commit/21085727b510d706c3285c39adb8dbb3e4d6b9a5))
- forward teamVectorManager in help/catalog loaders and fix admin auto-prune conflict doc by **Chris LeRoux** ([1513198](https://github.com/neverinfamous/memory-journal-mcp/commit/15131988d64bc9732baf9a73ceae9210eb4c9b96))
- remediate 9 audit findings and 5 cross-axis fixes by **Chris LeRoux** ([58ff6da](https://github.com/neverinfamous/memory-journal-mcp/commit/58ff6dae4f48939a6a816c16b011897ecc320120))
- enforce adapter tier parity and document Mode 1 weights in onboard-audit by **Chris LeRoux** ([b8a5b6b](https://github.com/neverinfamous/memory-journal-mcp/commit/b8a5b6b25cc8691ceed5db5af6d788095d860314))
- tighten agent-issues log permissions before append by **Chris LeRoux** ([45b9d4f](https://github.com/neverinfamous/memory-journal-mcp/commit/45b9d4f725157a648e44ddf1b65876ba962c89b1))
- enforce briefing network allowedIoRoots containment and reject whitespace-padded query URIs by **Chris LeRoux** ([77fffa3](https://github.com/neverinfamous/memory-journal-mcp/commit/77fffa3c01d63132680af10f2898762c5b6c0905))
- refresh AOC anchors, fix stale docstrings, and harden prometheus empty-block join by **Chris LeRoux** ([14ef50e](https://github.com/neverinfamous/memory-journal-mcp/commit/14ef50e3fed8d684d86bcdc6d4b6ccacb3248061))
- gate git/search aliases under --no-agent-healing and harden SSoT hygiene by **Chris LeRoux** ([35fdc2f](https://github.com/neverinfamous/memory-journal-mcp/commit/35fdc2fccb0d82fba142dac2baff02c7cd399051))
- harden serve fatal logging, exec dump-config parity, scope guards, and parser bounds by **Chris LeRoux** ([7aee4e8](https://github.com/neverinfamous/memory-journal-mcp/commit/7aee4e80b37e258e69a82b4f914bcf97f76681d9))
- reject URI fragments on read, sanitize fallback URI echoes, and sync unit count by **Chris LeRoux** ([183b8cf](https://github.com/neverinfamous/memory-journal-mcp/commit/183b8cf3797fa65ab7b0e4cc61b4163f6451d0ac))
- reject whitespace-padded subscription URIs, fence team insights authors, and fix admin scope doc by **Chris LeRoux** ([c4aeb7b](https://github.com/neverinfamous/memory-journal-mcp/commit/c4aeb7b24bc36b05664b09a3b74e3b63796736d6))
- harden audit URI/batch scope, logger flush recovery, and infra docs by **Chris LeRoux** ([738e568](https://github.com/neverinfamous/memory-journal-mcp/commit/738e5682daa55a4db909fbb6481ef9334c4c71b2))
- remediate full fresh 14-partition code-quality audit by **Chris LeRoux** ([b1c8a48](https://github.com/neverinfamous/memory-journal-mcp/commit/b1c8a48853e6fe72a7cd62248583b59ba23eddf7))
- align IMMUTABLE_TREE_CACHE key ceiling and guard alias control chars by **Chris LeRoux** ([30a3d70](https://github.com/neverinfamous/memory-journal-mcp/commit/30a3d70b4a9946cb7d797d76fc64c0e512989e25))
- eliminate quadratic indexOf and continuation scans in healer and fuzzy scanner by **Chris LeRoux** ([b1834ef](https://github.com/neverinfamous/memory-journal-mcp/commit/b1834ef82df4adef81478d5c35fae550938b11a5))
- harden subscription fragment checks, code-map probe errors, and update-code-map nesting by **Chris LeRoux** ([4448247](https://github.com/neverinfamous/memory-journal-mcp/commit/4448247397fcb8d2718b57c89f36320082387ca1))
- remediate full fresh comments and AOC hygiene audit by **Chris LeRoux** ([18bbf48](https://github.com/neverinfamous/memory-journal-mcp/commit/18bbf481e8f38400f1f7b346453a0e398031ca6e))
- harden --no-agent-healing, relationship/anchor healing, and test-server SSoT by **Chris LeRoux** ([c09cc97](https://github.com/neverinfamous/memory-journal-mcp/commit/c09cc9748b7808557eed7202573c616787b720ba))
- guard undefined significanceType, fence team author/metadata fields, and align 9 stale unit tests by **Chris LeRoux** ([7fd4227](https://github.com/neverinfamous/memory-journal-mcp/commit/7fd4227dbffb5ddce3a81469c521c7ff66d66ae6))
- accept --default-org in workspaceOptionsSchema and harden io/repo-map CLI boundaries by **Chris LeRoux** ([8cd2f18](https://github.com/neverinfamous/memory-journal-mcp/commit/8cd2f18ea6a20cfdafd33c8ed57a86a336da11ac))
- harden config-manager symlink/freeze guards, assurance roots, and audit-trust checks by **Chris LeRoux** ([2af2a6c](https://github.com/neverinfamous/memory-journal-mcp/commit/2af2a6c04d3932bb5117e1872446d02a4ed3fb4d))
- harden prompt convergence, unsubscribe session guard, and resource alias parity by **Chris LeRoux** ([7156f7b](https://github.com/neverinfamous/memory-journal-mcp/commit/7156f7b206c1cf8dbe7fb8400791664166322ef8))
- include Low defects in portable Unified Cross-Axis Guard wording by **Chris LeRoux** ([c0f21ea](https://github.com/neverinfamous/memory-journal-mcp/commit/c0f21ea7e974185a13837fa023c0966e4ca2606b))
- remediate fresh full observability audit findings by **Chris LeRoux** ([63c1f08](https://github.com/neverinfamous/memory-journal-mcp/commit/63c1f088faa6a4d9631e34b8599bade3f01caa7c))
- remediate full fresh code-quality audit findings by **Chris LeRoux** ([0b4bf49](https://github.com/neverinfamous/memory-journal-mcp/commit/0b4bf492bb08953afff26c8495fbe212374cb531))
- remediate fresh audit-trust-audit findings across CLI, registry, and SQLite by **Chris LeRoux** ([ca866b0](https://github.com/neverinfamous/memory-journal-mcp/commit/ca866b0b05874752593d7eef5089de6ad61bf47c))
- enforce deep-frozen registry caches and escape stderr audit C1 controls by **Chris LeRoux** ([d44a100](https://github.com/neverinfamous/memory-journal-mcp/commit/d44a100d74c332ecc936b72e6f3fa1c89e932418))
- remediate fresh 4-partition dynamic-audit findings by **Chris LeRoux** ([1141059](https://github.com/neverinfamous/memory-journal-mcp/commit/1141059db07d610a0fdff9e79d0f11aabc378ec2))
- replace truthy object checks with explicit nullish guards by **Chris LeRoux** ([8b070d5](https://github.com/neverinfamous/memory-journal-mcp/commit/8b070d5787665ecc6bcb19cf5e2f3e6ced99bb36))
- remediate fresh 6-partition cli-audit findings and split entry-option-aliases by **Chris LeRoux** ([ac65cb5](https://github.com/neverinfamous/memory-journal-mcp/commit/ac65cb5f5e6fea356db5e50a242b7e3a7296b03f))
- remediate fresh 20-partition session-briefing audit findings by **Chris LeRoux** ([3f885f2](https://github.com/neverinfamous/memory-journal-mcp/commit/3f885f23fa6485cbf68ec6d63247a9af238ccf4d))
- fence registry hints and team types, harden language-profile lookup by **Chris LeRoux** ([0fc6669](https://github.com/neverinfamous/memory-journal-mcp/commit/0fc66698156a80e8a29b6d20d28c94a80f1a3ad1))
- remediate fresh observability-audit findings and split oversized modules by **Chris LeRoux** ([81d339a](https://github.com/neverinfamous/memory-journal-mcp/commit/81d339af21d56f7bf2e5ce2d56eb3518d2f0bebf))
- align Antigravity SessionStart injectSteps schema in starter hook by **Chris LeRoux** ([d4ea744](https://github.com/neverinfamous/memory-journal-mcp/commit/d4ea744b8770b84c85d09e43e8a1fd429a765ffa))
- remediate fresh audit-trust-audit findings by **Chris LeRoux** ([c8d032c](https://github.com/neverinfamous/memory-journal-mcp/commit/c8d032c8e6726bb58eb41a543ab705273205f665))
- remediate fresh full-repo security audit findings by **Chris LeRoux** ([7ac7d0e](https://github.com/neverinfamous/memory-journal-mcp/commit/7ac7d0ec40d1b0c93d62b6be228a97b448f68c15))
- narrow originPersonalId and align code-map/SKILL docs by **Chris LeRoux** ([0e50baa](https://github.com/neverinfamous/memory-journal-mcp/commit/0e50baa8d5336b19736a6c1a17d1756a7daa9caf))
- harden relationship/recent healing, SSoT generators, and validate-tools guards by **Chris LeRoux** ([0cef32b](https://github.com/neverinfamous/memory-journal-mcp/commit/0cef32b974ec8229cad4b81f5b1d960f247c7723))
- report not-found instead of readonly-blocked for misspelled group methods by **Chris LeRoux** ([31a800b](https://github.com/neverinfamous/memory-journal-mcp/commit/31a800bc929e95227621ea68c8272ca8d45c50f2))
- restore disposed-slot respawn fallback in WorkerSandboxPool and heal 10 stale unit tests by **Chris LeRoux** ([8308daf](https://github.com/neverinfamous/memory-journal-mcp/commit/8308daf21652e1922d3d1155c680322c7c193f43))
- remediate fresh cli-audit findings across option parsing, scope, and I/O by **Chris LeRoux** ([c270c41](https://github.com/neverinfamous/memory-journal-mcp/commit/c270c41e8a48a23a6364324a4ac79ce940600734))
- alias r.id as id in getRelationships UNION ALL for SQLite ORDER BY by **Chris LeRoux** ([3eae742](https://github.com/neverinfamous/memory-journal-mcp/commit/3eae74246d73e2d1f2c4f537a7b9f17acaffed5c))
- remediate prompt-resource-audit findings (M1-M4, L1-L4, L6) by **Chris LeRoux** ([c087392](https://github.com/neverinfamous/memory-journal-mcp/commit/c087392ae994d81e276649705de2a9de0bc3113b))
- coalesce metrics saves, harden audit/infra scripts, and add regression tests by **Chris LeRoux** ([98302f9](https://github.com/neverinfamous/memory-journal-mcp/commit/98302f9d9d49b1580abb0d9eed6740f8306e6d5f))
- harden WWW-Authenticate header to printable US-ASCII and precompute realm by **Chris LeRoux** ([fa9d296](https://github.com/neverinfamous/memory-journal-mcp/commit/fa9d296cdb5e077272e7c59ba05277f6278a6f22))
- remediate full fresh audit-trust audit findings by **Chris LeRoux** ([555cc69](https://github.com/neverinfamous/memory-journal-mcp/commit/555cc695057841f25c775af655984a973f43ccaa))
- remediate full fresh security audit findings by **Chris LeRoux** ([17288c1](https://github.com/neverinfamous/memory-journal-mcp/commit/17288c149f6b51e436e001d488756bc619c656c6))
- remediate fresh 4-pillar repo-map audit and cross-axis findings by **Chris LeRoux** ([266f416](https://github.com/neverinfamous/memory-journal-mcp/commit/266f4160d83fb0242092b1bfab084d6b3f2e6183))
- remediate fresh audit findings and cross-axis guards by **Chris LeRoux** ([2d0eaac](https://github.com/neverinfamous/memory-journal-mcp/commit/2d0eaac1b26eb99ecbad024f176ee72a5335bb5b))
- harden project list registry validation, workspace guards, db path parsing, and rebuild error redaction by **Chris LeRoux** ([656dd4c](https://github.com/neverinfamous/memory-journal-mcp/commit/656dd4c480723579dba9b52a8d628da84812645e))
- harden network status scope, config-manager registry guards, and briefing audit findings by **Chris LeRoux** ([c1d82e9](https://github.com/neverinfamous/memory-journal-mcp/commit/c1d82e92623d3e8ead15d5b311631eba23ed3bc8))
- harden zero-arg prompt callbacks, split cms-supervisor builder, and align prompt parity by **Chris LeRoux** ([c3d1c91](https://github.com/neverinfamous/memory-journal-mcp/commit/c3d1c91c56fe9d4f8867809c97e20a8fe5c178cd))
- harden issue-logger open flags, fix token-estimator existing-meta byte count, and propagate WSLENV DD_API_KEY by **Chris LeRoux** ([86a16d7](https://github.com/neverinfamous/memory-journal-mcp/commit/86a16d74fe876242f673fd50f254f8fa8aa6664c))
- add head_sha recovery hint and enforce execAction config isolation in unit tests by **Chris LeRoux** ([ce47790](https://github.com/neverinfamous/memory-journal-mcp/commit/ce47790e84392933fa525f989015cbd5816ee47d))
- tighten audit_runs invariants, split watch-list modules, and unify CLI probe discovery by **Chris LeRoux** ([83fc8f7](https://github.com/neverinfamous/memory-journal-mcp/commit/83fc8f7c546ae4e998e2bb98b4f9fd168fa77e4f))
- heal production regressions and align stale test assertions by **Chris LeRoux** ([3295d08](https://github.com/neverinfamous/memory-journal-mcp/commit/3295d0816e9682389f35bd943f04d740120e5ffa))
- remediate fresh repo-map-audit findings and sync AGENT_README counts by **Chris LeRoux** ([e340071](https://github.com/neverinfamous/memory-journal-mcp/commit/e34007103e427da00240a420c450c83433c1caf8))
- align audit-resource wording, getStatistics default, and DatabaseAdapter log label by **Chris LeRoux** ([4174bcf](https://github.com/neverinfamous/memory-journal-mcp/commit/4174bcf94c4271399324beeffee0093b1425e47e))
- remediate fresh dynamic-audit (4M/2L) and cross-axis guard (4M) by **Chris LeRoux** ([834db49](https://github.com/neverinfamous/memory-journal-mcp/commit/834db49af91e043841e0f33b45dced59f7909686))
- remediate fresh cli-audit (3M/2L) and cross-axis guard by **Chris LeRoux** ([864036e](https://github.com/neverinfamous/memory-journal-mcp/commit/864036e77b6079fb58ef6d86130f446c0786e275))
- remediate fresh session-briefing audit (2M/8L) and cross-axis guard by **Chris LeRoux** ([b4159df](https://github.com/neverinfamous/memory-journal-mcp/commit/b4159dff9b5374f4c9c0dccbef2ff218af20b105))
- remediate fresh prompt-resource audit (6M/7L) and cross-axis guard by **Chris LeRoux** ([36a0316](https://github.com/neverinfamous/memory-journal-mcp/commit/36a0316acc8b42c8107f8aade46edaa19688086c))
- remediate fresh observability audit (1H/5L) and cross-axis guard by **Chris LeRoux** ([2998228](https://github.com/neverinfamous/memory-journal-mcp/commit/29982281823edf5927c638f28627387f07da3fcf))
- remediate full fresh code-quality audit (4H/22M/59L) and cross-axis guard by **Chris LeRoux** ([00ff4e8](https://github.com/neverinfamous/memory-journal-mcp/commit/00ff4e8fb1fbfa51ddb25f5b1fb798e269efdc50))
- remediate fresh audit-trust audit (2M/3L) and cross-axis security guard (2M) by **Chris LeRoux** ([7baa60e](https://github.com/neverinfamous/memory-journal-mcp/commit/7baa60eaa920eab53ccebaecc0ed66251d19841c))
- remediate full fresh security audit (15M/36L) and cross-axis guard (2M) by **Chris LeRoux** ([3dd5581](https://github.com/neverinfamous/memory-journal-mcp/commit/3dd5581ef12686b35bc83b6fd67934e704582617))
- remediate fresh repo-map audit findings and cross-axis guard by **Chris LeRoux** ([f389462](https://github.com/neverinfamous/memory-journal-mcp/commit/f3894624a6ae013828850de9e9e063490c67d81c))
- gate audit-trust aliases on agentHealing and harden dynamic SSoT suites by **Chris LeRoux** ([40e2fdf](https://github.com/neverinfamous/memory-journal-mcp/commit/40e2fdf547e8cb7a77eb5cb31a05f0992e37fbd2))
- remediate full fresh cli-audit findings (M1-M3, L1-L2) and cross-axis checks by **Chris LeRoux** ([2caa42a](https://github.com/neverinfamous/memory-journal-mcp/commit/2caa42ae64069602f613bf2b93e46668d2170738))
- remediate full fresh session-briefing audit findings (M1-M3, L1-L8) by **Chris LeRoux** ([4c9ca3c](https://github.com/neverinfamous/memory-journal-mcp/commit/4c9ca3ccdcf0e74ab194039d5b26f505856eb9e9))
- remediate full fresh prompt-resource-audit findings (L1-L7) by **Chris LeRoux** ([6ef326a](https://github.com/neverinfamous/memory-journal-mcp/commit/6ef326a15992f5253b53bc4b5b58ef0d7f023036))
- harden audit scrubber, prompt scope, check-status timeouts, and Grafana dashboards by **Chris LeRoux** ([72a2637](https://github.com/neverinfamous/memory-journal-mcp/commit/72a26374e25145c6ec359b4188f9d6f61a9b9f9f))
- remediate full fresh audit-trust-audit findings by **Chris LeRoux** ([2277abd](https://github.com/neverinfamous/memory-journal-mcp/commit/2277abdb80a9b6ec93de92e357800f2c94a33d74))
- remediate comments/AOC hygiene findings and guard anchors impact_score SQL by **Chris LeRoux** ([3070c7d](https://github.com/neverinfamous/memory-journal-mcp/commit/3070c7d10cb5c3a22e1d6347d1e3fbf340255be7))
- enforce use_test_db isolation and dynamic-audit SSoT parity by **Chris LeRoux** ([9331e73](https://github.com/neverinfamous/memory-journal-mcp/commit/9331e730402cff3729f04265fb83fdb669f4946d))
- remediate full fresh cli-audit findings by **Chris LeRoux** ([42f983c](https://github.com/neverinfamous/memory-journal-mcp/commit/42f983c437bb8bc4420d7f4dbbba83ccbd308f87))
- push status_filter into getRecentAnchoredEntries SQL by **Chris LeRoux** ([ebcf95f](https://github.com/neverinfamous/memory-journal-mcp/commit/ebcf95fb9af15935e4c9f4bc178c654bfc876982))
- suggest canonical Big Four slugs when -audit suffix is passed by **Chris LeRoux** ([43690cb](https://github.com/neverinfamous/memory-journal-mcp/commit/43690cb1b181b631940fb05401ffd62484d3bba2))
- add full_scope_only query filter and align starter Antigravity hook by **Chris LeRoux** ([f5bc4c9](https://github.com/neverinfamous/memory-journal-mcp/commit/f5bc4c918dd5e23caf5c069b012ea58d6e2a71d9))
- fix buffer-slice bounds, simple-git allowConfig, badge exitCode isolation, and stale test expectations by **Chris LeRoux** ([587f356](https://github.com/neverinfamous/memory-journal-mcp/commit/587f35622028c27a03874a8573c4ad5b3065531b))
- resolve full fresh prompt-resource-audit findings by **Chris LeRoux** ([210ebf5](https://github.com/neverinfamous/memory-journal-mcp/commit/210ebf5cf5b2ee0dc0d40830402c5c9930ea7ddf))
- harden metric guards, audit scrubbing, and infra scripts by **Chris LeRoux** ([4df9a3d](https://github.com/neverinfamous/memory-journal-mcp/commit/4df9a3dae8e487629c56156747c21a31e90c24b3))
- resolve full fresh code-quality audit findings by **Chris LeRoux** ([96dbfb1](https://github.com/neverinfamous/memory-journal-mcp/commit/96dbfb1ab85e4b10b81810adbb13d6446e80ef91))
- keep narrow cat-file fast path on truncated history and fix FIELD_SEPARATOR subject slicing by **Chris LeRoux** ([31208fc](https://github.com/neverinfamous/memory-journal-mcp/commit/31208fc336454350bad2014eaef7ec3e2afb57ec))
- resolve full fresh audit-trust-audit findings by **Chris LeRoux** ([6dd8f04](https://github.com/neverinfamous/memory-journal-mcp/commit/6dd8f0474c254015640e52aa8f682033ad13d356))
- resolve full fresh session-briefing audit findings by **Chris LeRoux** ([2add5fc](https://github.com/neverinfamous/memory-journal-mcp/commit/2add5fcbf39281784925c84ae85cbfb6b6bdd0ed))
- resolve Pass 204 full fresh code-quality audit findings by **Chris LeRoux** ([f6a8240](https://github.com/neverinfamous/memory-journal-mcp/commit/f6a82400fb73c1dbb2f69745ed31cf94fdbc04cc))
- harden config paths, dump-config flush, io roots, and scope validation by **Chris LeRoux** ([af996c1](https://github.com/neverinfamous/memory-journal-mcp/commit/af996c11cee8ca6b15222c61deb16ab8598b910a))
- harden config path guards, reload invariants, and resource error scrubbing by **Chris LeRoux** ([48fb9a5](https://github.com/neverinfamous/memory-journal-mcp/commit/48fb9a5d0e7d5fa0ae89b860c6943a345b93b2ee))
- validate DASHBOARD_ID_RE, pass --read-only, and strip null pause_auto_refresh in backup-dashboards.mjs by **Chris LeRoux** ([e902eba](https://github.com/neverinfamous/memory-journal-mcp/commit/e902ebafa2b3dd4ca22dc2e4a0179825dabf7ab8))
- harden unmatched resource authz, required PR args, and prompt scannability by **Chris LeRoux** ([b0158c1](https://github.com/neverinfamous/memory-journal-mcp/commit/b0158c19cd82324df4c55cb6cf6ce887501b6a75))
- harden query validation, backfill git guards, and sync vendored commit by **Chris LeRoux** ([006d5aa](https://github.com/neverinfamous/memory-journal-mcp/commit/006d5aa46abbb6c88c4b95cb0a53383dda5f0cc8))
- harden literal pathspecs, anchor drive checks, and code-map BLAST_RADIUS by **Chris LeRoux** ([4bc8ba7](https://github.com/neverinfamous/memory-journal-mcp/commit/4bc8ba753ad10cda339eb2a6298b82932e1b1561))
- harden usability templates, method aliases, git healing, and prompt schemas by **Chris LeRoux** ([533c904](https://github.com/neverinfamous/memory-journal-mcp/commit/533c90426c27a87c0271dbd522158eab46f50456))
- validate raw audit log env paths and isolate cli-commands test env by **Chris LeRoux** ([4756130](https://github.com/neverinfamous/memory-journal-mcp/commit/47561307121566bf535cecdce614a310008f4764))
- clear missing-file cache on write, guard badge/commit counts, and sync repo-map/skill by **Chris LeRoux** ([7be6848](https://github.com/neverinfamous/memory-journal-mcp/commit/7be68487b08e7a748b49e2d1760d3dd1618242c2))
- split optimizer-snippets complexity, tighten rendered prompt bullets, and expand fencing tests by **Chris LeRoux** ([50cd3a4](https://github.com/neverinfamous/memory-journal-mcp/commit/50cd3a497eb3a0a6ff6e7f4cc5312bb2f423f8fa))
- harden auto-prune allowedIoRoots, CLI path guard, team schema strictness, and sync-vendor checks by **Chris LeRoux** ([8e96156](https://github.com/neverinfamous/memory-journal-mcp/commit/8e961564e1377a08e3640fcf3d183b34694cdeea))
- harden backfill CLI arg guards, Win32 ref checks, ENOENT cache isolation, and git fsmonitor flag by **Chris LeRoux** ([1955dbe](https://github.com/neverinfamous/memory-journal-mcp/commit/1955dbe2eb49db96f164866a9018beed78ef55e2))
- harden team lifecycle RBAC, git repo boundaries, vendor sync confinement, and kanban URL fencing by **Chris LeRoux** ([8020bda](https://github.com/neverinfamous/memory-journal-mcp/commit/8020bda0767af85fd214f2c9944e4a0d36e426ff))
- guard non-finite commitCount, harden rel segments, and document admin repo-map CLI by **Chris LeRoux** ([bbdbfec](https://github.com/neverinfamous/memory-journal-mcp/commit/bbdbfecdc35085cc8c65b3fa701b73e660325210))
- remediate dynamic-audit findings and harden CLI/example guards by **Chris LeRoux** ([4080174](https://github.com/neverinfamous/memory-journal-mcp/commit/4080174e8af00102e0dfe34dfc7b83ba52fafc1c))
- harden admin/io/audit-trust CLI commands and align repo-map help polarity by **Chris LeRoux** ([e64075b](https://github.com/neverinfamous/memory-journal-mcp/commit/e64075bcf4ad9c6fa492dec03d8486ad72d33f94))
- remediate session-briefing audit findings and sync skill/instructions by **Chris LeRoux** ([a03982b](https://github.com/neverinfamous/memory-journal-mcp/commit/a03982b8819f07ed738e1088ce072d69dc148af7))
- harden tools-catalog filter rendering, help.ts guards, and error logging by **Chris LeRoux** ([99217fe](https://github.com/neverinfamous/memory-journal-mcp/commit/99217febb69217f9203770ccf693a45d157da295))
- resolve CMS-07 #21577 batch keys, pre-trim CLI bounds, and compose hardening by **Chris LeRoux** ([52fce1d](https://github.com/neverinfamous/memory-journal-mcp/commit/52fce1da8140ba01cc0ea83124eae5148a96023f))
- harden CLI input path guards and resolve Pass 202 audit findings by **Chris LeRoux** ([84fa224](https://github.com/neverinfamous/memory-journal-mcp/commit/84fa224702d604518008893493b6cf62dbca6a55))
- pre-trim MEMORY_JOURNAL_CONFIG check in audit-trust-env and sync commit vendor by **Chris LeRoux** ([cbe31f3](https://github.com/neverinfamous/memory-journal-mcp/commit/cbe31f3ddec69c1b9cdffcee9eeb5be570ce2621))
- harden pre-trim path guards, safe YAML parse, and FIFO cache eviction (3/3 convergence) by **Chris LeRoux** ([9cd698f](https://github.com/neverinfamous/memory-journal-mcp/commit/9cd698f12398ddac9ad73a9feadf0c57475404ad))
- harden git-staleness, cli io export, sync-vendor, lifecycle-hook, and example compose stacks by **Chris LeRoux** ([dc5e0c8](https://github.com/neverinfamous/memory-journal-mcp/commit/dc5e0c89cc77328d56cafe34eeef19f86b0b14ea))
- sync AGENT_README counts, harden admin-repo-map and briefing helpers by **Chris LeRoux** ([2449b01](https://github.com/neverinfamous/memory-journal-mcp/commit/2449b019985a5ba55d41af9c896467f38b250d78))
- add auto_index parity to create_entry/team_create_entry and sync dynamic-audit SSoT (3/3 convergence) by **Chris LeRoux** ([8ca4fdb](https://github.com/neverinfamous/memory-journal-mcp/commit/8ca4fdb675f827671f3b8b6bc05f7b6cad5a91e7))
- sanitize SessionStart context and log non-sensitive stderr error in lifecycle-hook by **Chris LeRoux** ([5f46411](https://github.com/neverinfamous/memory-journal-mcp/commit/5f46411a762e83e8ca4ff089deaf02ab4b4c56d2))
- disable deprecated fullScopeAllowed in Keycloak realm export by **Chris LeRoux** ([0a14eb7](https://github.com/neverinfamous/memory-journal-mcp/commit/0a14eb787be4dd10ee3a3c575792a0fb4194cca6))
- return immediately after dumpConfigAndExit across CLI callers by **Chris LeRoux** ([d667872](https://github.com/neverinfamous/memory-journal-mcp/commit/d667872ace1abc9e4dbfc9e444ffb221ece7a60e))
- harden validate-before-open, darwin symlinks, output polarity, and audit-trust parsing by **Chris LeRoux** ([c953456](https://github.com/neverinfamous/memory-journal-mcp/commit/c953456d03c92d4a41e3e0949482501f9f43f9bd))
- harden CLI git containment, subscription parity, audit scope, and cache fallback by **Chris LeRoux** ([5c2f8c1](https://github.com/neverinfamous/memory-journal-mcp/commit/5c2f8c1128962a93f2bcb706559f466411a14911))
- harden CLI input/error sanitization, schema bounds, alias parity, and docs by **Chris LeRoux** ([0c501d7](https://github.com/neverinfamous/memory-journal-mcp/commit/0c501d7ac9555b0cd0802897e0586e6e8d4a752e))
- harden help wildcard validation, kanban not-found status, workflow fencing, and portable audit prompts by **Chris LeRoux** ([f4d2092](https://github.com/neverinfamous/memory-journal-mcp/commit/f4d20920bbc27bbab8c18b8a74357e0223d2aae5))
- avoid negative-caching transient git history failures by **Chris LeRoux** ([4428a84](https://github.com/neverinfamous/memory-journal-mcp/commit/4428a842c02676e2344e26987206532143c08aa1))
- harden atomic temp fd lifecycle, registry path checks, numeric workspace coercion, and 3 stale tests by **Chris LeRoux** ([437e367](https://github.com/neverinfamous/memory-journal-mcp/commit/437e3678ae2a699e714e99613978201a2cfc17e1))
- harden init stderr TTY/TOCTOU checks, registry env injection, and audit-trust error sanitization by **Chris LeRoux** ([14932ed](https://github.com/neverinfamous/memory-journal-mcp/commit/14932ed51b885cb85faeaf5be3ddac5d38d5699f))
- apply deferred defense-in-depth hardening across serializer, healer fast-path, registry cache, and codemode-fixes-2 by **Chris LeRoux** ([7dad281](https://github.com/neverinfamous/memory-journal-mcp/commit/7dad28111008a830429eb9bf20a9d7f0e2924ccc))
- harden healer fast-paths, audit line cap, anomaly order, and registry lstat cache by **Chris LeRoux** ([4458e31](https://github.com/neverinfamous/memory-journal-mcp/commit/4458e319694717e200b543d7b254e929b9436edf))
- enforce shared Win32 reserved-device and trailing-dot guards in staleness prefetch by **Chris LeRoux** ([e822c0e](https://github.com/neverinfamous/memory-journal-mcp/commit/e822c0e741c3042699aeb81d6ece1ac08c373768))
- harden fast-path workspace/flag guards, registry mtime cache, and backfill script by **Chris LeRoux** ([498bad2](https://github.com/neverinfamous/memory-journal-mcp/commit/498bad2ed2f4a50e580f92de5cb85c90d46283aa))
- bypass generic fast-path for grep/file search methods (M3) by **Chris LeRoux** ([e0bac0c](https://github.com/neverinfamous/memory-journal-mcp/commit/e0bac0c75fd3337cb02a63097d7cbbffd6102c83))
- resolve Pass 201 H1/M1/M2 findings and extract backfill helpers by **Chris LeRoux** ([1b588f3](https://github.com/neverinfamous/memory-journal-mcp/commit/1b588f361a596703fbd756d9359b78f509ebb65f))
- add native --title flag to cms-08 sidecar template by **Chris LeRoux** ([30eee54](https://github.com/neverinfamous/memory-journal-mcp/commit/30eee54dfdca2f699fe666e7249a1625578db535))
- harden briefing .git confinement, Win32 TOCTOU, staleness fencing, and prompt CLI flags by **Chris LeRoux** ([934da2b](https://github.com/neverinfamous/memory-journal-mcp/commit/934da2bf1bb5c8e570b73f0af53bbd0b319d8a9d))
- harden get_consolidation_plan healing and sync 117-tool SSoT by **Chris LeRoux** ([97cc285](https://github.com/neverinfamous/memory-journal-mcp/commit/97cc285b59ffe3e3325096fe24978135bbb20bfa))
- harden config cache, Win32 TOCTOU, URI precedence, and CLI -- by **Chris LeRoux** ([b2d989f](https://github.com/neverinfamous/memory-journal-mcp/commit/b2d989fd1956a9facee3d5c2944ff87d57f719c2))
- harden CLI 0-arg/env validation, strict ISO audited_at, cache epoch, staleness parity, and docs by **Chris LeRoux** ([9b5a724](https://github.com/neverinfamous/memory-journal-mcp/commit/9b5a724e0d3bba4df720d5be74261fa271742fe8))
- add explicit vector-drift threshold and impact-gated doc checks to cms-rem-supervisor by **Chris LeRoux** ([e2d3e9a](https://github.com/neverinfamous/memory-journal-mcp/commit/e2d3e9a9bcf878793828bb14ee5ce6ca98e51abf))
- heal workspace_id/workspaceId/workspace aliases on get_project by **Chris LeRoux** ([76b3379](https://github.com/neverinfamous/memory-journal-mcp/commit/76b337905c43903b522be499a479da86311d5ec0))
- match optional quotes on shas/commits keys in fast-path guard by **Chris LeRoux** ([b437964](https://github.com/neverinfamous/memory-journal-mcp/commit/b4379647c7ab54573714cf392fd709c5c1160398))
- resolve Pass 200 code-quality moderate findings (M1-M6) by **Chris LeRoux** ([6784434](https://github.com/neverinfamous/memory-journal-mcp/commit/678443478f4ab7e1ad829d15c29b87a767993e4a))
- fix build-skill proposal tags, add getConsolidationPlan to codemode help, and harden prompt helpers by **Chris LeRoux** ([420e6ca](https://github.com/neverinfamous/memory-journal-mcp/commit/420e6ca36926ae6bd485c39d3751da88b63a8fc0))
- include sorted allowedIoRoots in scan and git cache keys by **Chris LeRoux** ([0b7e437](https://github.com/neverinfamous/memory-journal-mcp/commit/0b7e437042bfd6774996c5075561f37edf9c402e))
- include sorted allowedIoRoots in cachedGitHistory key by **Chris LeRoux** ([6924198](https://github.com/neverinfamous/memory-journal-mcp/commit/69241986071f00d75c402cc38c2e7e356fe3c1e3))
- forward allowedIoRoots to fetchGitHistoryFromRepoAsync by **Chris LeRoux** ([5caefa9](https://github.com/neverinfamous/memory-journal-mcp/commit/5caefa9d2f404c8ade7d8ab4548b061cc0998f77))
- reject mixed-slash UNC gitdir, canonicalize git cwd, and harden briefing git log by **Chris LeRoux** ([7a802bb](https://github.com/neverinfamous/memory-journal-mcp/commit/7a802bbc3640dd5ac272969caef746adf949bfd0))
- verify local .git dir containment and disable core.fsmonitor by **Chris LeRoux** ([49cd255](https://github.com/neverinfamous/memory-journal-mcp/commit/49cd2554378c22daba5dd41e84000d7051ee8ff6))
- guard EOF slice in validate-tools and detect 3/3 passCount in backfill by **Chris LeRoux** ([b776fef](https://github.com/neverinfamous/memory-journal-mcp/commit/b776fefa141a3f727a46ed15abf419a87a80464b))
- exempt macOS root OS symlinks in hasSymlinkAncestorSync by **Chris LeRoux** ([f227d50](https://github.com/neverinfamous/memory-journal-mcp/commit/f227d50ee6e566db58daefa54e7a61e2452786cb))
- prune stale tool-map entries, add auto_index fast-path, sync audit bounds by **Chris LeRoux** ([653cf2f](https://github.com/neverinfamous/memory-journal-mcp/commit/653cf2f5a61a68fbc208bb89cc51aa70c0343db7))
- use Object.hasOwn in staleness repo keys and anchor container checks by **Chris LeRoux** ([40f6bdd](https://github.com/neverinfamous/memory-journal-mcp/commit/40f6bddf394fa5397f07bb832d0ec72de187cbee))
- tighten audit-trust alias/scope guards, own-property anchor check, and tier doc by **Chris LeRoux** ([2549644](https://github.com/neverinfamous/memory-journal-mcp/commit/2549644f61608b4d7a2e0f5778dc7895305c10a5))
- add run_auto_prune/scope aliases, url anchor inference, and clean requirements table by **Chris LeRoux** ([964a15d](https://github.com/neverinfamous/memory-journal-mcp/commit/964a15d9ab1bec418276b3fcae083839698bada0))
- fix WAL recovery guidance, uppercase audit_kind norm, and test-schemas count by **Chris LeRoux** ([5f4a88f](https://github.com/neverinfamous/memory-journal-mcp/commit/5f4a88fead7dd170b6feb55a3a145b4f3eaab6dd))
- normalize kind alias, promote repo aliases in record_audit_run, restore briefing_entries by **Chris LeRoux** ([d015601](https://github.com/neverinfamous/memory-journal-mcp/commit/d0156018c447af43f2a4fd8145d4cf1b4e68aea8))
- replace nonexistent instruction_level alias with confidence -> trust_score by **Chris LeRoux** ([ac3ace2](https://github.com/neverinfamous/memory-journal-mcp/commit/ac3ace221fc905f3b918846338ab02c431737e24))
- resolve all 5 remaining low findings and enforce standard test-ws scope by **Chris LeRoux** ([3eded92](https://github.com/neverinfamous/memory-journal-mcp/commit/3eded921a40fe9923d0278db8e52101980370719))
- heal live audit-trust/anchor gaps and sync SSoT by **Chris LeRoux** ([01701b9](https://github.com/neverinfamous/memory-journal-mcp/commit/01701b90d6e3a7a7f026c5ca7b32637bbeab45a9))
- harden init flags, env isolation, TOCTOU, and audit-trust guards by **Chris LeRoux** ([9029530](https://github.com/neverinfamous/memory-journal-mcp/commit/90295300cb844080cdca3c4a6bae0e5f49889f96))
- harden CLI audit-trust env, query, and config path guards by **Chris LeRoux** ([2fe0e48](https://github.com/neverinfamous/memory-journal-mcp/commit/2fe0e48c7919a478f04c55ce366ef02a645a3381))
- fail closed on ENOENT when explicit --config or config_path is missing by **Chris LeRoux** ([b17a565](https://github.com/neverinfamous/memory-journal-mcp/commit/b17a5656a77678ccf25b5bcbe3cb99b272c73c27))
- resolve relative --config against caller cwd in resolveProjectConfigPath by **Chris LeRoux** ([5caab35](https://github.com/neverinfamous/memory-journal-mcp/commit/5caab35278757dc1af5e48c86fb9db5dcefac70d))
- resolve relative MEMORY_JOURNAL_CONFIG against payload cwd by **Chris LeRoux** ([2c6837a](https://github.com/neverinfamous/memory-journal-mcp/commit/2c6837a95a9b4a9f21088d2d0603fbd3e683c665))
- resolve relative CLI config_path against payload cwd by **Chris LeRoux** ([8a3299b](https://github.com/neverinfamous/memory-journal-mcp/commit/8a3299b926be2a3aa2f782aefe977e2c31a143d7))
- trim blank optimize-journal mode to undefined before default by **Chris LeRoux** ([4dbe3c3](https://github.com/neverinfamous/memory-journal-mcp/commit/4dbe3c3ad47f9125879718fbb2993234c10f72d3))
- drop malformed project_number entries in extractStoredProjectRegistry by **Chris LeRoux** ([57255cb](https://github.com/neverinfamous/memory-journal-mcp/commit/57255cb5514ea4131ac2c63ca43a5d6c4dead0c1))
- drop malformed projectRegistry entries with invalid project_number by **Chris LeRoux** ([9f604d1](https://github.com/neverinfamous/memory-journal-mcp/commit/9f604d1097f4c62d7896a41aa9a445e2a8289ce0))
- normalize CLI projectRegistry strictly and fail-safe invalid optimize-journal mode by **Chris LeRoux** ([c6b4375](https://github.com/neverinfamous/memory-journal-mcp/commit/c6b4375b81f19ae2a7ee16f6d3f675d0a50a5298))
- fail closed on non-ENOENT config read errors in CLI query/record/probe by **Chris LeRoux** ([7f24737](https://github.com/neverinfamous/memory-journal-mcp/commit/7f24737161a4bc22e059080592b6e92bb2a00823))
- fail closed on non-ENOENT backfill errors and warn on ignored PROJECT_REGISTRY by **Chris LeRoux** ([64adf2b](https://github.com/neverinfamous/memory-journal-mcp/commit/64adf2b383a60bd6518df206eaf6214ff9b06e5e))
- harden CLI symlink ancestor cache, path guards, and backfill cleanup by **Chris LeRoux** ([319cb5e](https://github.com/neverinfamous/memory-journal-mcp/commit/319cb5e53b161632c5f1977e33a751176934b8b8))
- remediate Pass 197 security audit findings across audit, CLI, schema, and compose by **Chris LeRoux** ([2ec7767](https://github.com/neverinfamous/memory-journal-mcp/commit/2ec7767f2697fe179afd675213f8d447370b3668))
- fix optimizer typo, extract cms-supervisor arg parser, and split dense adversarial bullets by **Chris LeRoux** ([c058738](https://github.com/neverinfamous/memory-journal-mcp/commit/c0587389975f17109147a8d45afddcbc9f32b15f))
- derive explicitZeroProject from invalid project_number and sync AGENT_README count by **Chris LeRoux** ([60a30db](https://github.com/neverinfamous/memory-journal-mcp/commit/60a30db79b05a45d5fcf1b491c346deeb22977c0))
- keep outer canonical scope key when recording nested entry/filter conflicts by **Chris LeRoux** ([26095ad](https://github.com/neverinfamous/memory-journal-mcp/commit/26095adcc9fb33f908d8faf6177a31682b1da86d))
- preserve conflicting nested and camel/snake keys across unwrap and flatten helpers by **Chris LeRoux** ([6126128](https://github.com/neverinfamous/memory-journal-mcp/commit/61261282ac1f0a50a9c5b94b0db2e28c70a6fd8b))
- preserve conflicting nested project aliases in flattenFilterObject by **Chris LeRoux** ([2caf918](https://github.com/neverinfamous/memory-journal-mcp/commit/2caf9183f8f5fac806c4331cf7bbccdc36ea8d58))
- fail closed on missing audit adapter methods and preserve nested projectNumber conflicts by **Chris LeRoux** ([5065011](https://github.com/neverinfamous/memory-journal-mcp/commit/50650119537204193469045cef28ecb489b96fa9))
- reject conflicting new_name aliases and trim entry_type alias lookup by **Chris LeRoux** ([38f81d3](https://github.com/neverinfamous/memory-journal-mcp/commit/38f81d3b5f628a79baac928dfadf9521b00919cd))
- trim entry_type fast-path check and anchor session-summary H2 validator by **Chris LeRoux** ([297ce85](https://github.com/neverinfamous/memory-journal-mcp/commit/297ce85c295eea70db56f116bd8ed07d3cabbcc0))
- preserve control chars in audit URI canonicalization and heal snake_case scope_path by **Chris LeRoux** ([55ef604](https://github.com/neverinfamous/memory-journal-mcp/commit/55ef604b143661c9ccdae0b0235997e0c2012bf9))
- clarify findings_open hint and heal get_audit_trust include_details/include_history by **Chris LeRoux** ([82c8b9d](https://github.com/neverinfamous/memory-journal-mcp/commit/82c8b9d653b0759ceb4657a83d6a8ff241efa868))
- log diagnostic on probe fallback in audit-trust CLI by **Chris LeRoux** ([5fb28c4](https://github.com/neverinfamous/memory-journal-mcp/commit/5fb28c4fbd2be099ae906d28a65501ddbbceac40))
- use Object.hasOwn in alias lookup and remove detach TDZ by **Chris LeRoux** ([d6e09b3](https://github.com/neverinfamous/memory-journal-mcp/commit/d6e09b363f5bba92819d3d2276ce739a184cdfe7))
- harden CLI path validation, stdin cleanup, and schema complexity by **Chris LeRoux** ([5429874](https://github.com/neverinfamous/memory-journal-mcp/commit/542987459cd5292d83b73789cd5fb66390c8d3dd))
- treat O_NOFOLLOW === 0 as absent on Windows in audit/metrics/config guards by **Chris LeRoux** ([8640b2c](https://github.com/neverinfamous/memory-journal-mcp/commit/8640b2c99e50ee11232102bdebe1317b8f7431c5))
- harden option parsers, project config isolation, and audit-trust env safety by **Chris LeRoux** ([d6d5ef8](https://github.com/neverinfamous/memory-journal-mcp/commit/d6d5ef8e85f2e5610fcc7da7e6235b83af7e1fe3))
- unify assertAllowedAuditKind with resolveEffectiveAuditProfile by **Chris LeRoux** ([664ddf6](https://github.com/neverinfamous/memory-journal-mcp/commit/664ddf6b3985d4fdd042743c73a8d0e0e3dd25e8))
- remediate Pass 195 security audit findings across normalizers, CLI, git, and prompts by **Chris LeRoux** ([2a11691](https://github.com/neverinfamous/memory-journal-mcp/commit/2a11691c3b7ee358f1c4c48f1e45ff2886373253))
- short-circuit chunked BFS hydration when remaining <= 0 by **Chris LeRoux** ([6dea4ab](https://github.com/neverinfamous/memory-journal-mcp/commit/6dea4ab42730f925257b1558e8a5c03ddf3a0db8))
- close anchor kind fast-path bypass and heal check_entry_staleness entry_ids by **Chris LeRoux** ([2a1b295](https://github.com/neverinfamous/memory-journal-mcp/commit/2a1b295e2419381a02316c5502c311cee1002642))
- reject unregistered rogue audit_kind slugs in record_audit_run by **Chris LeRoux** ([b86c7ff](https://github.com/neverinfamous/memory-journal-mcp/commit/b86c7ff835e69f7bfbaf507968542e8a7a3ef386))
- split security baseline intro and include audit_kind in closing hint by **Chris LeRoux** ([59d25c2](https://github.com/neverinfamous/memory-journal-mcp/commit/59d25c2c5c91d65c8cfb55943909fd784d1762a5))
- split remaining dense bullets in security prompt and audit factory by **Chris LeRoux** ([2d03bcc](https://github.com/neverinfamous/memory-journal-mcp/commit/2d03bcc71536efa50d9f437ca3c075e12f2e4d01))
- split dense security prompt bullets and detect orphaned instruction files by **Chris LeRoux** ([86827d4](https://github.com/neverinfamous/memory-journal-mcp/commit/86827d4d450dd1bcfe3aa2a4881768cb99fcdcdb))
- strip Datadog widget IDs and harden Grafana queries by **Chris LeRoux** ([8784163](https://github.com/neverinfamous/memory-journal-mcp/commit/878416385980ed26b01b3059fc6696cc70f937bc))
- align 116-tool suites, add --check codegen, and heal anchor/repo_path aliases by **Chris LeRoux** ([0640637](https://github.com/neverinfamous/memory-journal-mcp/commit/06406379ebcff99ef88028c029d597fc1745011b))
- harden registry key uniqueness, relative DB_PATH anchoring, and Windows symlink TOCTOU guard by **Chris LeRoux** ([50a14ce](https://github.com/neverinfamous/memory-journal-mcp/commit/50a14ce6f30506feeb71ad13d0dd1fe1576d4f9c))
- restore canonical prompt phrases and align language-neutral perf test assertions by **Chris LeRoux** ([c1d8730](https://github.com/neverinfamous/memory-journal-mcp/commit/c1d873011810a411d423ff20779cba398007770a))
- fence timestamp fields in goal-tracker and actions-failure-digest by **Chris LeRoux** ([60608e2](https://github.com/neverinfamous/memory-journal-mcp/commit/60608e2d63d6ad09279d621fa0a95ac1e39a6a71))
- align cms-supervisor scope prose and split dense audit bullets by **Chris LeRoux** ([e4d46bb](https://github.com/neverinfamous/memory-journal-mcp/commit/e4d46bb93b99a3bf7489a264fe11ee61b51735fc))
- harden repo-map SEP-2549 cache hints and prompt hygiene by **Chris LeRoux** ([54c635d](https://github.com/neverinfamous/memory-journal-mcp/commit/54c635d820206c8f4e565b1a5ca209820ebda7bb))
- validate only selected audit-trust DB candidate and align strict prompt test args by **Chris LeRoux** ([ebb4ff7](https://github.com/neverinfamous/memory-journal-mcp/commit/ebb4ff738a7c12ee17532db2395f4ccba4973c49))
- remediate ReDoS, BFS bounds, CLI/team parity, and Pass 194 audit convergence by **Chris LeRoux** ([1a6f771](https://github.com/neverinfamous/memory-journal-mcp/commit/1a6f771b15f18a5f67a11dd50587e983744dd774))
- fix REPO_ROOT reference and harden record-bench.mjs across Big Four audits by **Chris LeRoux** ([7e31450](https://github.com/neverinfamous/memory-journal-mcp/commit/7e3145057d362bdf93be4f2b48e59ae2610303a9))
- harden argv optional-flag forwarding, comma IO roots, and stderr drain by **Chris LeRoux** ([0e95e94](https://github.com/neverinfamous/memory-journal-mcp/commit/0e95e947956472f6223c8bea6d866acec6713013))
- heal snake_case audit_kind and mitigate outcome:pass on record_audit_run by **Chris LeRoux** ([2a947b1](https://github.com/neverinfamous/memory-journal-mcp/commit/2a947b1eecf62e87f9b3e39a554124085d24433b))
- harden --json help routing, config path validation, and init complexity by **Chris LeRoux** ([565f3a6](https://github.com/neverinfamous/memory-journal-mcp/commit/565f3a6bf2b7698f8c672631775a7a26ca4feef0))
- achieve 17/17 Grafana metric coverage and dashboard parity by **Chris LeRoux** ([6e4fa01](https://github.com/neverinfamous/memory-journal-mcp/commit/6e4fa01a33bd9d8b46978ba83027eaff5e9871d3))
- remediate Big Four and prompt-resource audit findings by **Chris LeRoux** ([d0cf9f6](https://github.com/neverinfamous/memory-journal-mcp/commit/d0cf9f658952e6e9842c74ed34345233b5b213c7))
- bound git cat-file stdout buffers to 4MB by **Chris LeRoux** ([230b2a9](https://github.com/neverinfamous/memory-journal-mcp/commit/230b2a9c755acdbb1437e47a72eaef344511121f))
- forward queryPaths to snapshot builder and harden CLI/backfill guards by **Chris LeRoux** ([b30b7a8](https://github.com/neverinfamous/memory-journal-mcp/commit/b30b7a867934f1f1d1021c7f122a93137a551c8c))
- avoid setting walkTruncated on empty directory at exact budget boundary by **Chris LeRoux** ([de5dc28](https://github.com/neverinfamous/memory-journal-mcp/commit/de5dc28152825ea73480f84bb08f5750df12b36e))
- delegate isStillContainedDirectoryAsync to verifyContainedUnrestrictedDirAsync by **Chris LeRoux** ([14f265c](https://github.com/neverinfamous/memory-journal-mcp/commit/14f265cdfac153ec51b84ac8973b660f839f6d8f))
- enforce post-realpath restricted-segment check in isStillContainedDirectoryAsync by **Chris LeRoux** ([08541f4](https://github.com/neverinfamous/memory-journal-mcp/commit/08541f4b34a2b6d83007406a7282e75beada3664))
- guard empty /**/ block comment and transfer withScanSlot semaphore atomically by **Chris LeRoux** ([7c36010](https://github.com/neverinfamous/memory-journal-mcp/commit/7c3601079173aa47a080f9f6a8f3c19deb707bcc))
- handle Rust license headers before //! docs, shrink walkDirectoryLevelAsync, and sync CMS-08/SECURITY parity by **Chris LeRoux** ([a3dd7c0](https://github.com/neverinfamous/memory-journal-mcp/commit/a3dd7c0ba7248a8a306df748f8a3a76477d9e842))
- tighten adversarial-audit-security copy under 15KB ceiling by **Chris LeRoux** ([f24819c](https://github.com/neverinfamous/memory-journal-mcp/commit/f24819c4d37070c928727564f2931e1ab51097cc))
- use Vitest 5 json reporter outputFile in record-bench.mjs by **Chris LeRoux** ([b0c72c7](https://github.com/neverinfamous/memory-journal-mcp/commit/b0c72c7252f5d2970e75b055f12dd859f30baf6c))
- sync standard-fixes-4.mjs importance score range (0.0-2.07) by **Chris LeRoux** ([029d931](https://github.com/neverinfamous/memory-journal-mcp/commit/029d931ff95b119e46c814d76dc24196b0f8e172))
- heal get_audit_trust aliases and mitigate outcome:'clean' hallucinations by **Chris LeRoux** ([3567feb](https://github.com/neverinfamous/memory-journal-mcp/commit/3567feb0cbf059d14300823a13d2dbf8b923ed5b))
- route init snippet scrubbing through formatCliError and align unit suites by **Chris LeRoux** ([8975cc8](https://github.com/neverinfamous/memory-journal-mcp/commit/8975cc8f2c59b200459340d09fe72e0fa57805fb))
- harden raw audit_matchers __proto__ guard, trust probe parity, and directory check by **Chris LeRoux** ([cef3ada](https://github.com/neverinfamous/memory-journal-mcp/commit/cef3ada15e30e006a11fe469d720840d918ea978))
- guard truncated packed-refs lookup and flatten audit helpers by **Chris LeRoux** ([8d1db0e](https://github.com/neverinfamous/memory-journal-mcp/commit/8d1db0e1b792bc709fdb92f4d2ed341eadecb955))
- detect Alloy 9p rotated-inode loops and Loki query stalls in check-status by **Chris LeRoux** ([d5d0049](https://github.com/neverinfamous/memory-journal-mcp/commit/d5d0049f3a3203f8b908ba505c209f35f407dcab))
- fold win32 gitAllowed keys in tallyScannedDirEntries by **Chris LeRoux** ([2115382](https://github.com/neverinfamous/memory-journal-mcp/commit/2115382d1804b906b79a56e7576561e8017f34d1))
- fix dot-dot filename filter, win32 git-files casing, and transient git negative caching by **Chris LeRoux** ([48d3fbf](https://github.com/neverinfamous/memory-journal-mcp/commit/48d3fbf25ca53f68cc30bb89a92ca17b9de164b9))
- remove non-existent mj.analytics.analyzeEntryDensity from codemode SSoT by **Chris LeRoux** ([4706804](https://github.com/neverinfamous/memory-journal-mcp/commit/470680468b2eaac88bcaf18386ab751a26744ec7))
- relax git.help() binding floor and remove stale codemode telemetry note by **Chris LeRoux** ([da1d436](https://github.com/neverinfamous/memory-journal-mcp/commit/da1d436f934483775cd71658d49175897e590924))
- align SSoT test suites, codemode instructions, prompts, and repo-map git locks by **Chris LeRoux** ([2695e09](https://github.com/neverinfamous/memory-journal-mcp/commit/2695e09f4aab532cd77b0d053fa3221a138f5bab))
- harden domain tier defaults, narrow cat-file probe, and lazy yaml loading by **Chris LeRoux** ([8631cb7](https://github.com/neverinfamous/memory-journal-mcp/commit/8631cb7f3498c9047e4e8c0111dc0839ad0cc03e))
- reject own __proto__ keys in nested projectRegistry audit_matchers by **Chris LeRoux** ([edcb7f5](https://github.com/neverinfamous/memory-journal-mcp/commit/edcb7f51d627a1d669f60f23199a9bbef7acc1f5))
- harden option parsing, validate-before-open, and stream exit hygiene by **Chris LeRoux** ([aad8d9f](https://github.com/neverinfamous/memory-journal-mcp/commit/aad8d9f69a0929a90cea69cc462da1c7c937ece5))
- enforce strict prompt argsSchema and clean help fallbacks by **Chris LeRoux** ([7e23298](https://github.com/neverinfamous/memory-journal-mcp/commit/7e23298ddc021e6a22ec3ecd815cff0af3b12aed))
- remediate Big Four dogfood findings in onboard-audit, scan snippets, and scope-map by **Chris LeRoux** ([bfabc79](https://github.com/neverinfamous/memory-journal-mcp/commit/bfabc797a92bdad262793d98b9dfc780199e7773))
- promote medium alias to moderate in record_audit_run finding counts by **Chris LeRoux** ([d351d55](https://github.com/neverinfamous/memory-journal-mcp/commit/d351d55f9198ad113d3ebed1991f4bc46c1608a6))

### Performance

- check registry WeakMap cache before freeze walk and simplify decimal alias return by **Chris LeRoux** ([27a2d41](https://github.com/neverinfamous/memory-journal-mcp/commit/27a2d41b744b18f4255f1c1682397eb354fdbff4))
- migrate generate:code-map to native Node TS and TOOL_GROUPS SSoT by **Chris LeRoux** ([7dba8d0](https://github.com/neverinfamous/memory-journal-mcp/commit/7dba8d090314f28fb598089e8aa06084f398931c))
- short-circuit unclosed markdown links and bound paren depth by **Chris LeRoux** ([e603ef5](https://github.com/neverinfamous/memory-journal-mcp/commit/e603ef53d33a00e41549dd1df6a24227dab0cd5f))
- cache hot SQLite statements, optimize hot paths, and fix benchmark warmup by **Chris LeRoux** ([3989da1](https://github.com/neverinfamous/memory-journal-mcp/commit/3989da1f3607fcd18504cde41eea4136d562302c))
- replace JSON.stringify cache keys with nested Maps and remove duplicate NUL scans by **Chris LeRoux** ([5bac035](https://github.com/neverinfamous/memory-journal-mcp/commit/5bac035028ce86c3eecf4fd85b1db322c155e521))
- cache path-safety target resolution, single-pass audit scope, O(N) backward scan, and O(1) fallback check by **Chris LeRoux** ([d2acd71](https://github.com/neverinfamous/memory-journal-mcp/commit/d2acd716442f9b64c57a31790dc6d1dbbdef15ca))
- cache tag/update prepared statements and harden benchmark isolation by **Chris LeRoux** ([a19f405](https://github.com/neverinfamous/memory-journal-mcp/commit/a19f40559e8ac203636546de6f778e7ad0ae8913))
- materialize visited_ids and frontier_ids once per BFS hop by **Chris LeRoux** ([9a32a74](https://github.com/neverinfamous/memory-journal-mcp/commit/9a32a74bc7a11925eab25eab1dc2cd0b46d8f02b))
- zero-alloc Prometheus counters, chunked BFS hydration, scalar countTags by **Chris LeRoux** ([7b3b7b9](https://github.com/neverinfamous/memory-journal-mcp/commit/7b3b7b954b734faffcb17e86582b6dc5d42ba4ca))
- eliminate Prometheus/BFS/team-graph/anchor hot-path overhead by **Chris LeRoux** ([2b54228](https://github.com/neverinfamous/memory-journal-mcp/commit/2b54228966a28787b971206394285949e1f571f4))
- materialize BFS tag_ids once and cap tagged BFS frontier by **Chris LeRoux** ([05e21e7](https://github.com/neverinfamous/memory-journal-mcp/commit/05e21e77114556d322de22f554ca1d182fe075a5))
- bound BFS tag filter via json_each and defer resolveProjectContext when project_number is known by **Chris LeRoux** ([ec17c96](https://github.com/neverinfamous/memory-journal-mcp/commit/ec17c96b8dab232e7b2b9e2f6a2ffbe202acbf30))
- optimize graph tag filters, SQL top-tag windowing, and single-pass RPC bounds by **Chris LeRoux** ([ec6b3fc](https://github.com/neverinfamous/memory-journal-mcp/commit/ec6b3fcd6abe7392322abbb16b459344bdb20e26))
- optimize hot-path normalizers, memoize proxy aliases, fix obs benches, and add non-partial audit_runs FK index by **Chris LeRoux** ([64ec1bb](https://github.com/neverinfamous/memory-journal-mcp/commit/64ec1bb66c343c79da03898ce2763b8e350cfde7))
- short-circuit post-budget readdir/sort, O(1) waiter dequeue, and single-lstat containment by **Chris LeRoux** ([39c8eb0](https://github.com/neverinfamous/memory-journal-mcp/commit/39c8eb040f6becf5972e62d0c4aa7b99dc9f56e3))
- optimize Vitest hotspot cohort and restore security prompt phrases by **Chris LeRoux** ([4ec0bd5](https://github.com/neverinfamous/memory-journal-mcp/commit/4ec0bd50a035584860ce255d9124ddddd7fb6dd7))
- optimize supplementary scoring, scanner concurrency, and hot-path allocations by **Chris LeRoux** ([a320d6f](https://github.com/neverinfamous/memory-journal-mcp/commit/a320d6f4a5e4620bf998b6b4285fa361a87ca713))
- cache git ancestry/SHA lookups and fix full-suite Windows EPERM by **Chris LeRoux** ([661de86](https://github.com/neverinfamous/memory-journal-mcp/commit/661de86c50d5eb938f5c4053639a1efbf39185bb))

### Security

- bound readRegularFileNoFollow with fs.readSync cap by **Chris LeRoux** ([bec05f5](https://github.com/neverinfamous/memory-journal-mcp/commit/bec05f5b111290c864db421c3578ec7789e684ed))
- fence validationErrors in fenceCommitEntry by **Chris LeRoux** ([9d2ba81](https://github.com/neverinfamous/memory-journal-mcp/commit/9d2ba81cb5d54aecb94a8bbd3ffb2576f8e80b06))
- remediate Pass 186 security audit findings by **Chris LeRoux** ([cc9928d](https://github.com/neverinfamous/memory-journal-mcp/commit/cc9928d6f96f788dfd525837eb5ce0aef7620c11))

### Code Quality

- extract session-context GitHub helpers and polish comments by **Chris LeRoux** ([cbd5ae3](https://github.com/neverinfamous/memory-journal-mcp/commit/cbd5ae3be3cad322eee89a47dac874fb33cf1acc))
- flatten CLI alias normalizer, defer registry clock read, and align team exclude_tags by **Chris LeRoux** ([a72db51](https://github.com/neverinfamous/memory-journal-mcp/commit/a72db517dbf3e98aa8d27fc6f2863b91467bd27d))
- derive ErrorCategory SSoT, tighten team export fetchLimit, and promote sort_by aliases by **Chris LeRoux** ([1a5ab2a](https://github.com/neverinfamous/memory-journal-mcp/commit/1a5ab2a441e295c2b94b94d5f8ccad2748cf7460))
- harden replaceOutsideNonCode, deduplicate isLoopbackHost, and simplify team project_number schemas by **Chris LeRoux** ([1041e62](https://github.com/neverinfamous/memory-journal-mcp/commit/1041e625084b4acdc803ebbacbb9e16a739565e4))
- split watch-list modules, add fast-path alias parity test, and document eslint override by **Chris LeRoux** ([d9c76bb](https://github.com/neverinfamous/memory-journal-mcp/commit/d9c76bbc1d2a17b64abe5a4b70807ac213bed3f1))
- clarify single-embedding error and polish AOC comment style by **Chris LeRoux** ([2d23aec](https://github.com/neverinfamous/memory-journal-mcp/commit/2d23aec115275933543907d8ddb122ad9f378eba))
- split prompt/resource watch-list modules and add URI invariant test by **Chris LeRoux** ([1d94fa3](https://github.com/neverinfamous/memory-journal-mcp/commit/1d94fa3f6de54eac6743f2e97187d3d62d5c8ba2))
- deduplicate aliases, split watch-list helpers, and refine slug owner match by **Chris LeRoux** ([b4c154e](https://github.com/neverinfamous/memory-journal-mcp/commit/b4c154e0a867e4934be80f64e974e719020ba4ff))
- split project-path-guards and project-validation-helpers from watch-list files by **Chris LeRoux** ([d375137](https://github.com/neverinfamous/memory-journal-mcp/commit/d375137f47907aa95c2ed6f4835e29111682792a))
- split watch-list modules and harden gitdir/code-map reads by **Chris LeRoux** ([c2d26e4](https://github.com/neverinfamous/memory-journal-mcp/commit/c2d26e4d6eaaeeb8d462170c709a6374d04a51ca))
- enforce scrubBoundedLogString lint rule and share rethrowScrubbedProtocolError by **Chris LeRoux** ([6d8c7c7](https://github.com/neverinfamous/memory-journal-mcp/commit/6d8c7c7224915e73ee429adba4f1fbcdd0cdeaf5))
- extract buildUpdatedProjectMutation helper from createUpdateProjectFn by **Chris LeRoux** ([8086f48](https://github.com/neverinfamous/memory-journal-mcp/commit/8086f486e6ba7102658ed06da04ad22a130f449d))
- split optimizer-snippets and add sanitizeErrorEchoToken by **Chris LeRoux** ([0828078](https://github.com/neverinfamous/memory-journal-mcp/commit/0828078d0b2de7dccd8a85f368b4163093453901))
- deduplicate audit/file helpers, split watch-list modules, and add regression tests by **Chris LeRoux** ([ae8296f](https://github.com/neverinfamous/memory-journal-mcp/commit/ae8296fc7dd7dcb0e614ecc5198a43a4042727e2))
- split >=470-line watch-list modules and apply minor polish by **Chris LeRoux** ([bb3b492](https://github.com/neverinfamous/memory-journal-mcp/commit/bb3b492f2ec3fbcc9f0c0e7b0f3c44a0271aeda0))
- flatten extractAuditScopeFromUriDetails nesting by **Chris LeRoux** ([c13f580](https://github.com/neverinfamous/memory-journal-mcp/commit/c13f580b4be4d03ccb12d93630cc16b922dbbc36))
- flatten named-project nesting in extractAuditScopeFromArgs by **Chris LeRoux** ([c51100b](https://github.com/neverinfamous/memory-journal-mcp/commit/c51100b591ec8b8deb126b662e5bd51dd4e6ee45))
- extract shared prefix matcher and response serializer by **Chris LeRoux** ([e1992d3](https://github.com/neverinfamous/memory-journal-mcp/commit/e1992d32910600843013fd6a7a1f459a9f8a4b32))
- deduplicate and streamline adversarial audit prompts (pass 192) by **Chris LeRoux** ([c6faded](https://github.com/neverinfamous/memory-journal-mcp/commit/c6fadedb9e1e80fd720adaacdef51d0fb2ce2564))
- derive E2E prompt count (SP2), import AUDIT_PROMPT_REVISION across 122 tests (SP3), and add AP1 RBAC gate by **Chris LeRoux** ([ab584e0](https://github.com/neverinfamous/memory-journal-mcp/commit/ab584e040c64891de8d6119d6e6f405aef222f7c))

### Other

- Update Docker Hub short description for repository. by **Chris LeRoux** ([d2c81c4](https://github.com/neverinfamous/memory-journal-mcp/commit/d2c81c4d22875ec5a1cf85040ed619745d5b2910))

_277 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v10.4.2 - 2026-12-16]

### Other

- v10.4.2 - Node.js 26.15.0 image and CodeQL fix (#749) by **Chris LeRoux** ([9bafbcb](https://github.com/neverinfamous/memory-journal-mcp/commit/9bafbcbbd4009f7b76d7415d532a13d12c7c9d0f))

## [v10.4.1 - 2026-12-16]

### Other

- v10.4.1 - Node.js 26.15.0 base image (#748) by **Chris LeRoux** ([c189fe6](https://github.com/neverinfamous/memory-journal-mcp/commit/c189fe60bf63b68313f390a654d098c4f334c014))

## [v10.4.0 - 2026-12-16]

### Other

- v10.4.0 - Audit trust ledger, config engine, HTTP hardening (#747) by **Chris LeRoux** ([54327b1](https://github.com/neverinfamous/memory-journal-mcp/commit/54327b1cc8d9efea75d54bad1f8966fa2f04996e))

## [v10.3.0 - 2026-12-11]

### Other

- v10.3.0 - Per-response nonce fencing, multi-language audit profiles, UTF-8 search byte caps, and decision conflicts (#733) by **Chris LeRoux** ([f378a5c](https://github.com/neverinfamous/memory-journal-mcp/commit/f378a5c94603a17c5082ec5754e6daf61b834da5))

## [v10.2.0 - 2026-12-08]

### Other

- v10.2.0 - graph unlink tools, Migration 035, and Code Mode hardening (#713) by **Chris LeRoux** ([9fa13e6](https://github.com/neverinfamous/memory-journal-mcp/commit/9fa13e6edd28bf0201c5c6d985d1a74dc85bb60d))

## [v10.1.0 - 2026-12-06]

### Bug Fixes

- skip prepublishOnly in publish-npm and enable workflow_dispatch (#690) by **Chris LeRoux** ([5321f65](https://github.com/neverinfamous/memory-journal-mcp/commit/5321f65d74114ff5e9e6161a71dfce93c206b38b))

### Other

- v10.1.0 - Agent-Optimized Search, Vector v2, GitHub Projects v2, and Code Mode Hardening (#703) by **Chris LeRoux** ([036f75c](https://github.com/neverinfamous/memory-journal-mcp/commit/036f75c4620e1f79e53097ab709ceb8b81857520))

## [v10.0.0 - 2026-12-03]

### Bug Fixes

- use distinct concurrency groups in reusable workflows (#689) by **Chris LeRoux** ([c6e228f](https://github.com/neverinfamous/memory-journal-mcp/commit/c6e228f7b8dcde72c1f196b634afd7b7655610f4))

### Other

- v10.0.0 - Live Repo Maps, Graph Briefings, Bundled Skills & Hardened Code Mode (#688) by **Chris LeRoux** ([7e7fbcb](https://github.com/neverinfamous/memory-journal-mcp/commit/7e7fbcb3555b24ba77434c76db59ff5ad60fa99e))
- Correct current version number in changelog from unreleased to v9.1.0. by **Chris LeRoux** ([81f98e4](https://github.com/neverinfamous/memory-journal-mcp/commit/81f98e4a1ad14daf8001ee2e4bacfd1cf579bc5f))
- Fixed mermaid border spacing in readme. by **Chris LeRoux** ([930e32c](https://github.com/neverinfamous/memory-journal-mcp/commit/930e32c37d36ce9e495a66241262dd40ade674b6))

_5 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v9.1.0 - 2026-11-02]

### Other

- v9.1.0 - Autonomous Cognitive Memory Optimization, Hybrid Search Acceleration, and Sandbox Security Hardening (#653) by **Chris LeRoux** ([9995040](https://github.com/neverinfamous/memory-journal-mcp/commit/99950404b7a6285673ca5c81c1947c91ac5df3c5))

_3 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

## [v9.0.0 - 2026-10-31]

### Other

- v9.0.0 - Multi-tenant workspaces, native CLI, Git mining, and observability (#649) by **Chris LeRoux** ([c5dfdc5](https://github.com/neverinfamous/memory-journal-mcp/commit/c5dfdc5600e3786bc6696ecd7de259eb2fc2e41b))

_2 housekeeping or low-impact commits omitted (docs/chore/ci/build/test/style, impact < 0.4)._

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
- v3.1.3 - Security fixes: npm upgrade, Alpine edge curl, protobufjs cleanup by **Chris & Mike** ([9774cfd](https://github.com/neverinfamous/memory-journal-mcp/commit/9774cfd14745ec4fb5eb22057c38e8813fa207b5))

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
