/**
 * Memory Journal MCP Server - PowerShell Adversarial Audit Profile
 */

import type { LanguageAuditProfile } from './types.js'

const FULL_MARKDOWN = `# PowerShell Adversarial Audit Gates (\`code-quality\`, \`comments\`, \`performance\`, \`security\`)

## 1. Parent Baseline & Complexity Scan (\`COMPLEXITY_OK\`)

- **File Ceiling (\`SCAN_OK\`)**: Non-test \`.ps1\`, \`.psm1\`, \`.psd1\` files (excluding \`*.Tests.ps1\`, \`*.Specs.ps1\`, and vendored modules) must stay \`<= 500\` physical lines (\`451–500\` watch list).
- **AST Complexity (\`COMPLEXITY_OK\`)**:
  - Flag \`function\` / \`filter\` definitions \`> 80\` lines or control-flow nesting \`> 4\` (\`IfStatementAst\`, \`ForStatementAst\`, \`ForEachStatementAst\`, \`WhileStatementAst\`, \`SwitchStatementAst\`, \`TryStatementAst\`).
  - Use PowerShell's native \`[System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$errors)\` AST API in a temporary scratch \`.ps1\` script outside the repository (reporting any syntax \`$errors\` immediately).

## 2. Code Quality Detectors

1. **Non-Terminating Error Masking & \`$LASTEXITCODE\` Drops**:
   - Scripts/functions missing \`[CmdletBinding()]\` or \`$ErrorActionPreference = 'Stop'\` (causing cmdlet failures inside \`try { ... } catch { ... }\` to continue silently without entering \`catch\`!).
   - Native binary calls (\`git\`, \`node\`, \`go\`, \`docker\`, \`robocopy\`) whose \`$LASTEXITCODE\` is not checked immediately (or gets overwritten by a cleanup command inside \`finally\` before \`exit $ec\`; note \`robocopy\` exit codes \`0–7\` indicate success while \`>= 8\` indicate failure).
   - Empty \`catch {}\` blocks or \`ErrorAction SilentlyContinue\` on mutating operations without inspecting \`-ErrorVariable\`.
2. **PowerShell 5.1 vs. \`pwsh\` 7 Compatibility & Pipeline Corruption**:
   - Using \`pwsh\` 7-only operators (\`&&\`, \`||\`, ternary \`?:\`, null-coalescing \`??\`, \`ForEach-Object -Parallel\`) in scripts targeting Windows PowerShell \`5.1\` (\`powershell.exe\`) without \`#Requires -Version 7.0\`.
   - Polluting function return pipelines with uncaptured stdout objects (e.g., \`New-Item\`, \`[System.Collections.ArrayList]::Add()\` returning an index) or using \`Write-Host\` instead of structured output/streams (\`Write-Output\`, \`Write-Warning\`, \`Write-Error\`), corrupting JSON stdout envelopes or caller return values.
   - Single-item array unrolling traps (\`ConvertTo-Json\` omitting outer \`[...]\` on 1-element pipelines unless wrapped with \`ConvertTo-Json -InputObject @($items)\` or comma operator \`,@($items)\`).
3. **\`switch\` Fallthrough, Scope Leakage & Alias Fragility**:
   - \`switch\` / \`switch -Regex\` blocks omitting \`break\` or \`continue\`, unintentionally executing multiple matching branches on the same input!
   - Implicit parent-scope variable reads/mutations instead of explicit \`[Parameter()]\` inputs, \`==\` typos or \`$null\` placed on the **right** side of \`-eq\`/\`-ne\` (\`$arr -eq $null\` filters an array instead of testing nullability — always write \`$null -eq $val\`!), and interactive aliases (\`gci\`, \`?\`, \`%\`, \`cat\`, \`curl\`, \`wget\`) in production scripts.
4. **Path Wildcard (\`-Path\` vs. \`-LiteralPath\`) & Parameter Drift**:
   - Passing arbitrary file paths (which may contain \`[\` or \`]\` characters, e.g. \`app/[id]/page.tsx\`!) to \`-Path\` instead of \`-LiteralPath\` across \`Test-Path\`, \`Get-ChildItem\`, \`Get-Content\`, \`Copy-Item\`, \`Move-Item\`, and \`Remove-Item\`.
   - Accepted \`[Parameter()]\` arguments ignored in the body, blank \`[string]\` path parameters resolving to CWD without \`[ValidateNotNullOrEmpty()]\`, or missing \`SupportsShouldProcess\` (\`-WhatIf\` / \`-Confirm\`) on destructive functions.
5. **Structural Parsing Over Fragile Regex**:
   - Reserve \`-match\`/\`switch -Regex\` strictly for flat, bounded, single-token checks; replace multi-token regexes over PowerShell/CLI/JSON, URLs, or paths with \`[System.Management.Automation.Language.Parser]::ParseFile\`, \`ConvertFrom-Json\`, \`[uri]\`, \`[System.IO.Path]\`, or exact \`switch\`/\`Hashtable\` dispatch.

## 3. Performance Gates

1. **$O(N^2)$ Array/String Reallocation & Pipeline Overhead**:
   - \`$arr += $item\` inside loops (reallocates and copies the entire fixed-size \`[object[]]\` array on every iteration — replace with \`$items = foreach ($x in $src) { ... }\` direct assignment or \`[System.Collections.Generic.List[object]]::new()\`).
   - \`$str += $line\` in large loops (use \`[System.Text.StringBuilder]::new()\` or \`-join\`).
   - \`ForEach-Object\` cmdlet pipeline overhead on large in-memory collections (\`> 1,000\` items) where the \`foreach ($item in $collection)\` language statement is 5–10x faster.
2. **File I/O & Filtering Push-Down**:
   - \`Get-Content\` line-by-line object wrapping on large files without \`-Raw\` (when full text is needed) or \`[System.IO.File]::ReadLines($path)\` / \`switch -File\` (when streaming).
   - \`Get-ChildItem -Recurse | Where-Object { $_.Extension -eq '.log' }\` instead of pushing \`-Filter '*.log'\` down to the filesystem provider, or forgetting ReparsePoint/symlink cycle guards (\`$item.Attributes -band [System.IO.FileAttributes]::ReparsePoint\`) during manual recursion.

## 4. Security Gates & Shift-Left Graduation

1. **Command Injection, \`Invoke-Expression\` & Double-Quote \`$\` Expansion**:
   - Ban \`Invoke-Expression\` (\`iex\`), \`[ScriptBlock]::Create($untrusted)\`, and \`Add-Type -TypeDefinition $untrusted\`.
   - Flag double-quoted strings \`"..."\` interpolating untrusted text or regex anchors (\`$()\`, \`\` \` \`\` backtick escapes, \`$env:...\`), and \`Start-Process\` / \`cmd.exe /c\` string concatenation (pass argument arrays directly via \`& $binary @argList\` and beware \`cmd.exe\` \`%VAR%\` expansion + trailing-backslash quote escapes).
2. **Credential Hygiene, Execution Flags & Path Containment**:
   - Never accept plain-text \`[string]$Password\` parameters (\`PSAvoidUsingPlainTextForPassword\` — use \`[PSCredential]\` or \`[SecureString]\`, and never echo secrets in \`ConvertTo-Json\`, verbose streams, or transcripts).
   - Mechanical \`pwsh\`/\`powershell\` child invocations must pass \`-NoProfile -NonInteractive\` (and \`-File\` with explicit args rather than interpolated \`-Command\` strings).
   - Validate resolved paths stay within allowed roots via \`[System.IO.Path]::GetFullPath\` + case-insensitive separator-bounded prefix checks, rejecting ReparsePoints, UNC (\`\\\\\`), device (\`\\\\.\\\`, \`\\\\?\\\`), reserved Win32 names (\`CON\`, \`NUL\`, \`COM1\`), and ADS (\`:\`) streams.
3. **Shift-Left Mechanical Graduation Targets**:
   - Graduate recurring PowerShell defects into \`PSScriptAnalyzer\` (\`Invoke-ScriptAnalyzer\` + custom AST rules), \`#Requires\` / \`Set-StrictMode -Version Latest\`, and Pester v5 unit invariant tests.

## 5. Comment & Docstring Hygiene

- **Scanner (\`COMMENT_SCAN_OK\`)**: Extract \`Comment\` tokens via \`[System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$errors)\` in a temporary scratch script outside the repo (separating \`#\` and \`<# ... #>\` comments from here-strings).
- **High-Signal Checks**:
  - Flag Comment-Based Help (\`.SYNOPSIS\`, \`.PARAMETER\`, \`.EXAMPLE\`) drifting from \`param(...)\` signatures, comments contradicting runtime behavior, dead commented-out pipeline blocks, bare \`SuppressMessageAttribute\` lacking \`Justification\` rationale wording (presence stays owned by \`code-quality\`), and hardcoded host path leaks.
  - Preserve \`#Requires\` directives, SPDX headers, and valid Comment-Based Help.`

export const POWERSHELL_AUDIT_PROFILE: LanguageAuditProfile = {
    id: 'powershell',
    displayName: 'PowerShell (5.1 & pwsh 7+)',
    manifests: '`*.psd1`, `*.psm1`, `*.ps1`, `PSScriptAnalyzerSettings.psd1`',
    extensions: ['.ps1', '.psm1', '.psd1'],
    helpUri: 'memory://help/audit/powershell',
    shiftLeftTooling: '`PSScriptAnalyzer` rules (`Invoke-ScriptAnalyzer`), `Set-StrictMode -Version Latest`, `#Requires`, or Pester v5 invariant tests',
    fullMarkdown: FULL_MARKDOWN,
    inlineOverlays: {
        'code-quality': `- **Active Language Overlay — PowerShell** (full checklist: \`memory://help/audit/powershell\`; load host \`powershell\` skill if installed):
     - *AST Complexity*: Measure \`COMPLEXITY_OK\` (\`function\` \`> 80\` lines, nesting \`> 4\`, zero parse errors) via \`[System.Management.Automation.Language.Parser]::ParseFile\`.
     - *Error & Version Traps*: Flag missing \`$ErrorActionPreference = 'Stop'\` / \`[CmdletBinding()]\` (non-terminating errors bypassing \`catch\`), unchecked or \`finally\`-clobbered \`$LASTEXITCODE\`, and \`pwsh\`-7-only \`&&\`/\`||\`/\`??\`/\`?:\` in PS 5.1 scripts without \`#Requires -Version 7.0\`.
     - *Path, Switch & Pipeline Traps*: Flag \`-Path\` instead of \`-LiteralPath\` (breaking on \`[\`/\`]\`), \`$val -eq $null\` instead of \`$null -eq $val\`, \`switch\` fallthrough missing \`break\`/\`continue\`, uncaptured pipeline output corrupting return/JSON values, 1-item \`ConvertTo-Json\` unrolling, and cmdlet aliases.`,
        comments: `- **Active Language Overlay — PowerShell** (full checklist: \`memory://help/audit/powershell\`; load host \`powershell\` skill if installed):
     - *Comment Probe*: Extract \`Comment\` tokens via \`[System.Management.Automation.Language.Parser]::ParseFile\` in a parent scratch script (or portable $O(N)$ here-string-aware lexer).
     - *PowerShell Comment Traps*: Flag Comment-Based Help (\`.PARAMETER\`/\`.SYNOPSIS\`) drift against \`param(...)\`, stale comments, dead commented-out commands, \`SuppressMessageAttribute\` missing rationale wording (presence stays owned by \`code-quality\`), and host path leaks. Preserve \`#Requires\` directives and SPDX headers.`,
        performance: `- **Active Language Overlay — PowerShell** (full checklist: \`memory://help/audit/powershell\`; load host \`powershell\` skill if installed):
     - *Collection & Loop Hot Paths*: Flag \`$arr += $item\` ($O(N^2)$ array copies — use \`List[T]\` or \`$res = foreach (...)\`), \`$str += ...\` (use \`StringBuilder\`/\`-join\`), and \`ForEach-Object\` over large in-memory arrays instead of \`foreach\`.
     - *I/O & Provider Filtering*: Flag \`Get-Content\` without \`-Raw\` or \`[IO.File]::ReadLines\`/\`switch -File\`, post-pipeline \`Where-Object\` instead of provider \`-Filter\`, and missing \`ReparsePoint\` recursion guards.`,
        security: `- **Active Language Overlay — PowerShell** (full checklist: \`memory://help/audit/powershell\`; load host \`powershell\` skill if installed):
     - *Injection & Execution Flags*: Ban \`Invoke-Expression\` (\`iex\`), \`[ScriptBlock]::Create($untrusted)\`, and \`Add-Type\` on untrusted strings. Flag double-quote \`"$()"\` subexpression expansion, \`cmd.exe /c\` string concatenation (use \`& $bin @args\`), and missing \`-NoProfile -NonInteractive\` on child shells.
     - *Secrets & Win32 Path Boundaries*: Flag plain-text \`[string]$Password\` parameters (\`[SecureString]\`/\`[PSCredential]\` only), \`-Path\` wildcard injection (require \`-LiteralPath\`), and \`[IO.Path]::GetFullPath\` containment missing ReparsePoint/UNC/device/ADS/reserved-name rejections.`,
        'plan-review': `- **Language Profile — PowerShell** (\`memory://help/audit/powershell\`; load host \`powershell\` skill if installed):
  - Specify PS 5.1 vs \`pwsh\` 7 compatibility (\`#Requires\`), \`$ErrorActionPreference = 'Stop'\` + \`$LASTEXITCODE\` propagation across \`try/finally\`, and \`-LiteralPath\` everywhere.
  - Use single-quoted literals + \`& $bin @args\` (zero \`Invoke-Expression\`), \`List[T]\` over \`+=\`, and \`Invoke-ScriptAnalyzer\` + Pester v5 verification.`,
    },
}
