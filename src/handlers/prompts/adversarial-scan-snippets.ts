/**
 * Memory Journal MCP Server - Shared Polyglot File-Size, Complexity & Comment Baseline Scanners
 * [INTENT] Provides a single source of truth for `SCAN_OK` (500-line ceiling across TS/JS,
 * Python, PowerShell, Go, Rust, and `skills/` markdown files), `COMPLEXITY_OK` (>80-line
 * functions, >4 control-flow nesting), and `COMMENT_SCAN_OK` (`COMMENT_SCAN_CONTRACT`)
 * referenced consistently across all four core adversarial audit prompts.
 */

export const TEMP_SCRIPT_RULE =
    "write the script to a temporary file in the session's scratch/temp directory outside the repository (parent-owned only — read-only subagents do not run shell scripts) and run it with the repository as the working directory (never an inline `-e` here-string, which Windows execution proxies rewrite). Propagate `$LASTEXITCODE` across cleanup (`$ec = 0; try { node $scratchFile; $ec = $LASTEXITCODE } finally { Remove-Item -LiteralPath $scratchFile -Force -ErrorAction SilentlyContinue }; if ($ec -ne 0) { exit $ec }`)"

export const POLYGLOT_SCAN_METHOD_1 = `     \`\`\`powershell
     $skip = @('.git','vendor','third_party','node_modules','dist','coverage','build','target','.venv','venv','__pycache__','.mypy_cache','.ruff_cache','.pytest_cache','.next','out','.wrangler','.turbo','.output','.svelte-kit','.test-output','benches')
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
         $isTestFile = $item.Name -cmatch '(\\.(test|spec|bench)\\.|\\.d\\.ts$|_test\\.go$|\\.pb\\.go$|^test_.*\\.py$|_test\\.py$|^conftest\\.py$|\\.(Tests|Specs)\\.ps1$)' -or ($inTests -and $item.Name -cmatch '\\.rs$')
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

export const POLYGLOT_SCAN_METHOD_2 = `     \`\`\`javascript
import {readdirSync as r,lstatSync as s,readFileSync as f} from 'fs';import {join as j} from 'path';const skip=new Set(['.git','vendor','third_party','node_modules','dist','coverage','build','target','.venv','venv','__pycache__','.mypy_cache','.ruff_cache','.pytest_cache','.next','out','.wrangler','.turbo','.output','.svelte-kit','.test-output','benches']);const codeRe=/\\.(ts|tsx|js|mjs|cjs|py|ps1|psm1|psd1|go|rs)$/;const testRe=/(\\.(test|spec|bench)\\.|\\.d\\.ts$|_test\\.go$|\\.pb\\.go$|^test_.*\\.py$|_test\\.py$|^conftest\\.py$|\\.(Tests|Specs)\\.ps1$)/;let n=0,over=0;function w(d,sk=false,inT=false){const st0=s(d,{throwIfNoEntry:false});if(!st0||st0.isSymbolicLink()||!st0.isDirectory())return;const inS=sk||d==='skills'||/(?:^|[\\\\/])skills$/.test(d);const isT=inT||d==='tests'||/(?:^|[\\\\/])tests$/.test(d);for(const x of r(d)){if(skip.has(x))continue;const p=j(d,x);const st=s(p,{throwIfNoEntry:false});if(!st||st.isSymbolicLink())continue;if(st.isDirectory())w(p,inS,isT);else if((codeRe.test(x)||(inS&&/\\.md$/.test(x)))&&!testRe.test(x)&&!(isT&&/\\.rs$/.test(x))){n++;const parts=f(p,'utf8').split(/\\r?\\n/);const l=parts.length>0&&parts[parts.length-1]===''?parts.length-1:parts.length;if(l>500){over++;console.log(l,p)}else if(l>=451)console.log('WATCH',l,p)}}}const canon=['src','cmd','internal','pkg','crates','app','apps','packages','components','lib','workers'].filter(d=>{const st=s(d,{throwIfNoEntry:false});return Boolean(st&&!st.isSymbolicLink()&&st.isDirectory())});if(canon.length>0){for(const d of new Set([...canon,'scripts','tests','skills']))w(d,d==='skills',d==='tests');}else{for(const top of r('.')){if(!top.startsWith('.')&&!skip.has(top)){const st=s(top,{throwIfNoEntry:false});if(st&&!st.isSymbolicLink()&&st.isDirectory())w(top,top==='skills',top==='tests');}}}console.log('SCAN_OK scanned='+n+' over500='+over);
     \`\`\``

/** Compact baseline contract shared with `performance` and `security` prompts so standalone runs have exact thresholds. */
export const SHARED_BASELINE_SCAN_CONTRACT =
    '(`SCAN_OK`: non-test `.ts/.tsx/.js/.mjs/.cjs/.py/.ps1/.psm1/.psd1/.go/.rs` and `skills/**/*.md` >500 lines flagged, 451–500 `WATCH`; `COMPLEXITY_OK`: functions >80 lines or control-flow nesting >4 via a temporary scratch AST/lexer script outside the repo with `try/finally` cleanup per `memory://help/audit/{lang}`)'

/** Parent-owned deterministic comment & docstring baseline scanner contract for `adversarial-audit-comments`. */
export const COMMENT_SCAN_CONTRACT = `Run a parent-owned comment baseline scan before auditing (${TEMP_SCRIPT_RULE}): use the TypeScript compiler API for TS/JS; use language-native tokenizers when the toolchain is present (Python \`tokenize\`, Go \`go/parser\` with \`parser.ParseComments\`, PowerShell \`[System.Management.Automation.Language.Parser]::ParseFile\` tokens); otherwise run a portable $O(N)$ Node lexer aware of string/template literals, raw strings (\`r#"..."#\`), and nested \`/* */\` comments (Rust). Print \`COMMENT_SCAN_OK files=<n> comments=<n> aoc=<n> nonCanonAoc=<n> todos=<n> bareSuppressions=<n> commentedCode=<n> pathLeaks=<n> detachedDoc=<n> highDensity=<n>\`.`
