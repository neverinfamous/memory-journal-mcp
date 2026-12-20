/**
 * Shared Mermaid relationship diagram builder for MCP `visualize_relationships`
 * and CLI `memory-journal-mcp visualize`, supporting workspace-grouped `subgraph`
 * blocks when rendered nodes span multiple workspaces.
 */

import { createHash } from 'node:crypto'
import { extractPreview } from '../resources/core/briefing/preview-helpers.js'

const MERMAID_CONTENT_PREVIEW_LENGTH = 40
const MAX_SUBGRAPH_LABEL_LENGTH = 64
// eslint-disable-next-line no-control-regex -- ESC (\x1B) and BEL (\x07) matching is required to strip ANSI OSC/CSI escape sequences from untrusted Mermaid labels.
const ANSI_OSC_OR_CSI_RE = /\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)|\x1B\[[0-?]*[ -/]*[@-~]/g
const CONTROL_OR_LINE_SEP_RE = /[\p{Cc}\u2028\u2029]+/gu
const TRAILING_BACKSLASH_RE = /\\+$/g
const MERMAID_NODE_ID_CLEAN_RE = /[^A-Za-z0-9_-]/g
const MERMAID_LABEL_TOKEN_RE = /[\r\n`"[\]&<>]/g
const MERMAID_SUBGRAPH_TOKEN_RE = /[\r\n`";[\]&<>]/g
const MERMAID_EDGE_TOKEN_RE = /[\r\n`|&<>]/g

const MERMAID_LABEL_CHAR_MAP: Readonly<Record<string, string>> = {
    '\r': ' ',
    '\n': ' ',
    '`': ' ',
    ';': ' ',
    '"': "'",
    '[': '(',
    ']': ')',
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
}

const MERMAID_EDGE_CHAR_MAP: Readonly<Record<string, string>> = {
    '\r': '_',
    '\n': '_',
    '`': '_',
    '|': '_',
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
}

export const MERMAID_REL_SYMBOLS: Readonly<Record<string, string>> = {
    references: '-->',
    implements: '==>',
    clarifies: '-.->',
    evolves_from: '-->',
    response_to: '<-->',
    blocked_by: '--x',
    resolved: '==>',
    caused: '-.->',
}

export interface MermaidGraphNode {
    id: string | number
    label: string
    group?: string | undefined
    metadata?: Record<string, unknown> | undefined
}

export interface MermaidGraphEdge {
    from: string | number
    to: string | number
    label?: string | undefined
    type: string
}

export interface MermaidGraphInput {
    nodes: readonly MermaidGraphNode[]
    edges: readonly MermaidGraphEdge[]
}

export interface BuildRelationshipMermaidOptions {
    /**
     * `'first-line'` (default, MCP `visualize_relationships`) extracts the cleaned first line via `extractPreview`;
     * `'raw-slice'` (CLI `visualize`) flattens multi-line 40-char raw slices for CLI parity.
     */
    previewMode?: 'first-line' | 'raw-slice' | undefined
    /** Emit a `NoData[...]` placeholder node when `nodes` is empty (default `false`). */
    includeEmptyPlaceholder?: boolean | undefined
    /** Optional ANSI/control-char stripper supplied by CLI callers in `'raw-slice'` mode. */
    stripText?: ((raw: string) => string) | undefined
}

function defaultStripControlChars(raw: string): string {
    return raw.replace(ANSI_OSC_OR_CSI_RE, '').replace(CONTROL_OR_LINE_SEP_RE, ' ')
}

function sanitizeMermaidNodeId(id: string | number): string {
    const cleaned = String(id).replace(MERMAID_NODE_ID_CLEAN_RE, '_')
    return cleaned !== '' ? cleaned : '0'
}

export function sanitizeMermaidLabelText(
    raw: string,
    stripFn: (s: string) => string = defaultStripControlChars
): string {
    return stripFn(raw)
        .replace(CONTROL_OR_LINE_SEP_RE, ' ')
        .replace(MERMAID_LABEL_TOKEN_RE, (ch) => MERMAID_LABEL_CHAR_MAP[ch] ?? ch)
        .replace(TRAILING_BACKSLASH_RE, '')
}

export function sanitizeMermaidEdgeText(
    raw: string,
    stripFn: (s: string) => string = defaultStripControlChars
): string {
    return stripFn(raw)
        .replace(CONTROL_OR_LINE_SEP_RE, '_')
        .replace(MERMAID_EDGE_TOKEN_RE, (ch) => MERMAID_EDGE_CHAR_MAP[ch] ?? ch)
}

function sanitizeSubgraphLabel(rawWorkspaceId: string): string {
    // [BOUNDARY] Back off one code unit if MAX_SUBGRAPH_LABEL_LENGTH splits a UTF-16 surrogate pair,
    // then neutralize Mermaid/HTML syntax tokens and trailing quote-escaping backslashes.
    const cleaned = defaultStripControlChars(rawWorkspaceId).trim()
    let capped = cleaned
    if (cleaned.length > MAX_SUBGRAPH_LABEL_LENGTH) {
        let end = MAX_SUBGRAPH_LABEL_LENGTH
        const last = cleaned.charCodeAt(end - 1)
        const next = cleaned.charCodeAt(end)
        if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
            end -= 1
        }
        capped = cleaned.slice(0, end)
    }
    return capped
        .replace(MERMAID_SUBGRAPH_TOKEN_RE, (ch) => MERMAID_LABEL_CHAR_MAP[ch] ?? ch)
        .replace(TRAILING_BACKSLASH_RE, '')
}

function renderNodeLine(
    node: MermaidGraphNode,
    previewMode: 'first-line' | 'raw-slice',
    indent: string,
    stripFn: (s: string) => string
): string {
    const safeId = sanitizeMermaidNodeId(node.id)
    const rawContent = node.metadata?.['content']
    const content = typeof rawContent === 'string' ? rawContent : ''
    const groupStr = node.group ?? ''

    if (previewMode === 'raw-slice') {
        if (content === '') {
            const safeLabel = sanitizeMermaidLabelText(node.label.slice(0, 50), stripFn)
            return `${indent}E${safeId}["#${safeId}: ${safeLabel}"]`
        }
        let contentPreview = sanitizeMermaidLabelText(
            content.slice(0, MERMAID_CONTENT_PREVIEW_LENGTH),
            stripFn
        )
        if (content.length > MERMAID_CONTENT_PREVIEW_LENGTH) {
            contentPreview += '...'
        }
        const entryTypeShort = sanitizeMermaidLabelText(groupStr.slice(0, 20), stripFn)
        return `${indent}E${safeId}["#${safeId}: ${contentPreview}<br/>${entryTypeShort}"]`
    }

    const extracted = extractPreview(content, MERMAID_CONTENT_PREVIEW_LENGTH, {
        firstLineOnly: true,
    })
    const contentPreview = sanitizeMermaidLabelText(extracted, stripFn)
    const entryTypeShort = sanitizeMermaidLabelText(groupStr.slice(0, 20), stripFn)
    return `${indent}E${safeId}["#${safeId}: ${contentPreview}<br/>${entryTypeShort}"]`
}

function renderEdgeLine(
    edge: MermaidGraphEdge,
    stripFn: (s: string) => string
): string {
    const arrow = Object.hasOwn(MERMAID_REL_SYMBOLS, edge.type)
        ? (MERMAID_REL_SYMBOLS[edge.type] ?? '-->')
        : '-->'
    const safeEdgeType = stripFn(edge.type)
        .replace(CONTROL_OR_LINE_SEP_RE, '_')
        .replace(MERMAID_EDGE_TOKEN_RE, (ch) => MERMAID_EDGE_CHAR_MAP[ch] ?? ch)
    return `    E${sanitizeMermaidNodeId(edge.from)} ${arrow}|${safeEdgeType}| E${sanitizeMermaidNodeId(edge.to)}`
}

function renderStyleLine(
    node: MermaidGraphNode,
    previewMode: 'first-line' | 'raw-slice'
): string {
    const isPersonal =
        previewMode === 'raw-slice'
            ? node.metadata !== undefined && 'is_personal' in node.metadata
                ? Boolean(node.metadata['is_personal'])
                : node.group === 'target'
            : Boolean(node.metadata?.['is_personal'])
    return `    style E${sanitizeMermaidNodeId(node.id)} fill:${isPersonal ? '#E3F2FD' : '#FFF3E0'}`
}

function resolveNodeWorkspace(node: MermaidGraphNode): string | undefined {
    const rawWs = node.metadata?.['workspace_id']
    if (typeof rawWs !== 'string') return undefined
    const trimmed = rawWs.trim()
    return trimmed !== '' ? trimmed : undefined
}

export function buildRelationshipMermaid(
    results: MermaidGraphInput,
    options?: BuildRelationshipMermaidOptions
): string {
    const previewMode = options?.previewMode ?? 'first-line'
    const stripFn = options?.stripText ?? defaultStripControlChars
    const mermaidLines: string[] = ['```mermaid', 'graph TD']

    if (results.nodes.length === 0 && options?.includeEmptyPlaceholder === true) {
        mermaidLines.push('    NoData["No entries found with relationships matching your criteria"]')
        mermaidLines.push('```')
        return mermaidLines.join('\n')
    }

    const nodesByWorkspace = new Map<string, MermaidGraphNode[]>()
    for (const node of results.nodes) {
        const ws = resolveNodeWorkspace(node) ?? 'default'
        const list = nodesByWorkspace.get(ws)
        if (list !== undefined) list.push(node)
        else nodesByWorkspace.set(ws, [node])
    }

    // [INVARIANT] Emit workspace subgraphs only when >1 workspace is rendered (preserving flat
    // single-workspace diagrams), using a 12-hex SHA-256 subgraph ID so punctuation or reserved
    // keywords like 'end' in workspace_id cannot break Mermaid grammar.
    if (nodesByWorkspace.size > 1) {
        const sortedWorkspaces = Array.from(nodesByWorkspace.keys()).sort((a, b) =>
            a < b ? -1 : a > b ? 1 : 0
        )
        for (const ws of sortedWorkspaces) {
            const wsNodes = nodesByWorkspace.get(ws)
            if (!wsNodes || wsNodes.length === 0) continue
            const wsHash = createHash('sha256').update(ws).digest('hex').slice(0, 12)
            const safeWsLabel = sanitizeSubgraphLabel(ws)
            mermaidLines.push(`    subgraph ws_${wsHash}["${safeWsLabel}"]`)
            for (const node of wsNodes) {
                mermaidLines.push(renderNodeLine(node, previewMode, '        ', stripFn))
            }
            mermaidLines.push('    end')
        }
    } else {
        for (const node of results.nodes) {
            mermaidLines.push(renderNodeLine(node, previewMode, '    ', stripFn))
        }
    }

    mermaidLines.push('')
    for (const edge of results.edges) {
        mermaidLines.push(renderEdgeLine(edge, stripFn))
    }
    mermaidLines.push('')
    for (const node of results.nodes) {
        mermaidLines.push(renderStyleLine(node, previewMode))
    }
    mermaidLines.push('```')
    return mermaidLines.join('\n')
}
