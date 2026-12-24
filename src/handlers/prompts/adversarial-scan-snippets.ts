/**
 * Memory Journal MCP Server - Shared Polyglot File-Size, Complexity & Comment Baseline Scanners
 * [INTENT] Provides a single source of truth for `SCAN_OK` (500-line ceiling across TS/JS,
 * Python, PowerShell, Go, Rust, and `skills/` markdown files), `COMPLEXITY_OK` (>80-line
 * functions, >4 control-flow nesting), and `COMMENT_SCAN_OK` (`COMMENT_SCAN_CONTRACT`)
 * referenced consistently across all four core adversarial audit prompts.
 */

export const TEMP_SCRIPT_EXECUTION =
    'write the script to a temporary file outside the repository (parent-owned only — read-only subagents do not run shell scripts) and run it with the repository as cwd (never an inline `-e` here-string, which shell/proxy wrappers rewrite)'

export const TEMP_SCRIPT_CLEANUP =
    'Clean up while preserving exit code: PowerShell `$ec = 0; try { node $scratchFile; $ec = $LASTEXITCODE } finally { Remove-Item -LiteralPath $scratchFile -Force -ErrorAction SilentlyContinue }; if ($ec -ne 0) { exit $ec }` or POSIX `trap \'rm -f "$f"\' EXIT`'

export const TEMP_SCRIPT_RULE = `${TEMP_SCRIPT_EXECUTION}. ${TEMP_SCRIPT_CLEANUP}`

export const POLYGLOT_SCAN_METHOD_1 = `     \`\`\`powershell
     $skip = @('.git','vendor','third_party','node_modules','dist','coverage','build','target','.venv','venv','__pycache__','.mypy_cache','.ruff_cache','.pytest_cache','.next','out','.wrangler','.turbo','.output','.svelte-kit','.test-output','benches','migrations')
     $n = 0
     $over = 0
     function Walk($dir, [bool]$inSkills = $false, [bool]$inTests = $false) {
       if (-not (Test-Path -LiteralPath $dir)) { return }
       if ((Get-Item -LiteralPath $dir -Force).Attributes -band [System.IO.FileAttributes]::ReparsePoint) { return }
       foreach ($item in (Get-ChildItem -LiteralPath $dir -Force)) {
         if ($skip -contains $item.Name) { continue }
         if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { continue }
         if ($item.PSIsContainer) {
           Walk $item.FullName ($inSkills -or $item.Name -eq 'skills') ($inTests -or $item.Name -eq 'tests')
           continue
         }
         $isCode = $item.Name -cmatch '\\.(ts|tsx|js|mjs|cjs|py|ps1|psm1|psd1|go|rs)$'
         $isSkillMd = $inSkills -and $item.Name -cmatch '\\.md$'
         $isTestFile = $item.Name -cmatch '(\\.(test|spec|bench)\\.|\\.d\\.ts$|_test\\.go$|_gen\\.go$|\\.pb\\.go$|^test_.*\\.py$|_test\\.py$|^conftest\\.py$|\\.(Tests|Specs)\\.ps1$)' -or ($inTests -and $item.Name -cmatch '\\.rs$')
         if (($isCode -or $isSkillMd) -and -not $isTestFile) {
           $script:n++
           $parts = [System.IO.File]::ReadAllText($item.FullName) -split '\\r?\\n'
           $lines = $parts.Length
           if ($lines -gt 0 -and $parts[$lines - 1] -eq '') { $lines-- }
           if ($lines -gt 500) { $script:over++; Write-Output ($lines.ToString() + ' ' + $item.FullName) }
           elseif ($lines -ge 451) { Write-Output ('WATCH ' + $lines.ToString() + ' ' + $item.FullName) }
         }
       }
     }
     $canon = @(@('src','cmd','internal','pkg','crates','app','apps','packages','components','lib','workers') | Where-Object { Test-Path -LiteralPath $_ -PathType Container })
     if ($canon.Count -gt 0) {
       foreach ($d in ($canon + @('scripts','tests','skills') | Select-Object -Unique)) { Walk $d ($d -eq 'skills') ($d -eq 'tests') }
     } else {
       foreach ($top in (Get-ChildItem -LiteralPath '.' -Directory)) {
         if (-not $top.Name.StartsWith('.') -and ($skip -notcontains $top.Name) -and -not ($top.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { Walk $top.FullName ($top.Name -eq 'skills') ($top.Name -eq 'tests') }
       }
     }
     Write-Output ('SCAN_OK scanned=' + $n + ' over500=' + $over)
     \`\`\``

/** Compact baseline contract shared with `performance` and `security` prompts so standalone runs have exact thresholds. */
export const SHARED_BASELINE_SCAN_CONTRACT =
    '(`SCAN_OK`: non-test `.ts/.tsx/.js/.mjs/.cjs/.py/.ps1/.psm1/.psd1/.go/.rs` and `skills/**/*.md` >500 lines flagged, 451–500 `WATCH`; `COMPLEXITY_OK`: functions >80 lines or control-flow nesting >4 via a temporary scratch AST/lexer script outside the repo with `try/finally` cleanup per `memory://help/audit/{lang}`)'

/** Parent-owned deterministic comment & docstring baseline scanner contract for `adversarial-audit-comments`. */
export const COMMENT_SCAN_CONTRACT = `Run a parent-owned comment baseline scan before auditing:
   - *Tokenizers*: Use the TypeScript compiler API for TS/JS; use language-native tokenizers when present (Python \`tokenize\`, Go \`go/parser\` with \`parser.ParseComments\`, PowerShell \`[System.Management.Automation.Language.Parser]::ParseFile\` tokens); otherwise run a portable $O(N)$ Node lexer aware of string/template literals, raw strings (\`r#"..."#\`), and nested \`/* */\` comments (Rust).
   - *Scratch execution*: ${TEMP_SCRIPT_EXECUTION}.
   - *Cleanup*: ${TEMP_SCRIPT_CLEANUP}.
   - *Output*: Print \`COMMENT_SCAN_OK files=<n> comments=<n> aoc=<n> nonCanonAoc=<n> todos=<n> bareSuppressions=<n> commentedCode=<n> pathLeaks=<n> detachedDoc=<n> highDensity=<n>\`.`
