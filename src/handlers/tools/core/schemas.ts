import { z } from 'zod'
import { ErrorFieldsMixin } from '../error-fields-mixin.js'
import { isRecord } from '../../../utils/type-guards.js'
import {
    ENTRY_TYPES,
    SIGNIFICANCE_TYPES,
    EntryOutputSchema,
    MAX_CONTENT_LENGTH,
    coerceFiniteNumberString,
    coerceIntString,
    relaxedNumber,
    healAgentHallucinations,
    StrictProjectNumberSchema,
    StrictTagNameSchema,
    StrictWorkspaceIdSchema,
    preprocessRelationshipItem,
    rejectRelationshipSourceOnlyKey,
    relationshipTypeEnumError,
} from '../schemas.js'
export {
    GetEntryByIdSchema,
    GetEntryByIdSchemaMcp,
    EntryByIdOutputSchema,
    GetRecentEntriesSchema,
    GetRecentEntriesSchemaMcp,
    GetRecentEntriesOutputSchema,
    GetEntryHistorySchema,
    GetEntryHistorySchemaMcp,
    GetEntryHistoryOutputSchema,
    ListTagsSchema,
    ListTagsSchemaMcp,
    TagsListOutputSchema,
    TestSimpleSchema,
    TestSimpleOutputSchema,
} from './read-schemas.js'

const SESSION_SUMMARY_FENCE_RE = /^ {0,3}(`{3,}|~{3,})/

/**
 * Count required session-summary `## ` headings (exact, case-sensitive after
 * `trimEnd()`), ignoring lines inside fenced code blocks (`` ``` `` / `~~~`).
 * Shared by `CreateEntrySchema` and `TeamCreateEntrySchema`.
 */
export function countSessionSummaryHeaders(content: string): { missing: boolean; duplicate: boolean } {
    let accomplished = 0
    let unfinished = 0
    let context = 0
    let commits = 0
    let fenceChar: string | null = null
    let fenceLen = 0
    for (const rawLine of content.split(/\r?\n/)) {
        const fenceMatch = SESSION_SUMMARY_FENCE_RE.exec(rawLine)
        if (fenceMatch) {
            const marker = fenceMatch[1] ?? ''
            if (fenceChar === null) {
                fenceChar = marker[0] ?? null
                fenceLen = marker.length
            } else if (marker.startsWith(fenceChar) && marker.length >= fenceLen && rawLine.slice(fenceMatch[0].length).trim() === '') {
                fenceChar = null
                fenceLen = 0
            }
            continue
        }
        if (fenceChar !== null) continue
        const line = rawLine.trimEnd()
        if (line === '## Accomplished') accomplished++
        else if (line === '## Unfinished / Blocked') unfinished++
        else if (line === '## Context for Next Session') context++
        else if (line === '## Commits') commits++
    }
    return {
        missing: accomplished === 0 || unfinished === 0 || context === 0 || commits === 0,
        duplicate: accomplished > 1 || unfinished > 1 || context > 1 || commits > 1,
    }
}

export const CreateEntrySchema = z.preprocess(
    (val: unknown) => healAgentHallucinations(val),
    z.object({
        entry_type: z.enum(ENTRY_TYPES).optional().default('personal_reflection'),
        content: z
            .string()
            .min(1)
            .max(MAX_CONTENT_LENGTH)
            .refine((val) => val.trim().length > 0, {
                error: 'content cannot be empty or whitespace.',
            }),
        tags: z.array(StrictTagNameSchema).max(100).optional(),
        is_personal: z.boolean().optional().default(true),
        significance_type: z.enum(SIGNIFICANCE_TYPES).optional(),
        workspace_id: StrictWorkspaceIdSchema.optional(),
        project_number: z.preprocess(coerceIntString, StrictProjectNumberSchema).optional(),
        project_owner: z.string().max(255).optional(),
        issue_number: z.preprocess(coerceIntString, z.number().int().positive()).optional(),
        issue_url: z.string().max(1000).optional(),
        pr_number: z.preprocess(coerceIntString, z.number().int().positive()).optional(),
        pr_url: z.string().max(1000).optional(),
        pr_status: z.enum(['draft', 'open', 'merged', 'closed']).optional(),
        workflow_run_id: z.preprocess(coerceIntString, z.number().int().positive()).optional(),
        workflow_name: z.string().max(255).optional(),
        workflow_status: z.enum(['queued', 'in_progress', 'completed']).optional(),
        impact_score: z.preprocess(coerceFiniteNumberString, z.number().min(0).max(1)).optional(),
        trust_score: z.preprocess(coerceFiniteNumberString, z.number().min(0).max(1)).optional(),
        validation_status: z.enum(['passed', 'none', 'failed']).optional(),
        anchors: z.array(z.object({
            anchor_path: z.string().max(500),
            anchor_type: z.string().max(64),
            status: z.enum(['pending', 'valid', 'stale', 'invalidated', 'unresolvable']).optional().default('pending'),
        }).strict()).max(100).optional(),
        share_with_team: z.boolean().optional().default(false),
        auto_link: z.boolean().optional(),
        auto_index: z.boolean().optional(),
        auto_context: z.string().max(100_000).optional(),
        session_id: z.string().max(255).optional(),
        relationships: z.array(
            z.preprocess(
                preprocessRelationshipItem,
                z.unknown().superRefine(rejectRelationshipSourceOnlyKey).pipe(
                    z.object({
                        targetId: z.number().int().positive(),
                        relationType: z
                            .enum(
                                [
                                    'evolves_from',
                                    'references',
                                    'implements',
                                    'clarifies',
                                    'response_to',
                                    'blocked_by',
                                    'resolved',
                                    'resolves',
                                    'caused',
                                    'relates_to',
                                    'related_to',
                                    'duplicates',
                                    'depends_on',
                                    'builds_on',
                                    'continues',
                                    'evolves',
                                    'supersedes',
                                ],
                                { error: relationshipTypeEnumError }
                            )
                            .optional()
                            .default('references'),
                        description: z.string().max(2000).optional(),
                    }).strict()
                )
            )
        ).max(100).optional(),
    }).strict().superRefine((data, ctx) => {
        if (data.tags?.includes('session-summary')) {
            const { missing, duplicate } = countSessionSummaryHeaders(data.content ?? '');
            if (missing) {
                ctx.addIssue({
                    code: "custom",
                    path: ['content'],
                    message: "[ANTI-HALLUCINATION] Session summaries MUST contain exactly these 4 exact headers: ## Accomplished, ## Unfinished / Blocked, ## Context for Next Session, ## Commits. Please correct the structure. Do not add or remove any top-level headers. You must rewrite the entire content field conforming to this exact structure.",
                });
            }
            if (duplicate) {
                ctx.addIssue({
                    code: "custom",
                    path: ['content'],
                    message: "[ANTI-HALLUCINATION] Session summaries must NOT contain duplicate section headers. Each of the 4 required headers must appear EXACTLY ONCE.",
                });
            }
        }
        if (data.tags?.includes('commit-narrative') || (data.tags?.includes('session-summary') && data.auto_context)) {
            try {
                const ac: unknown = JSON.parse(data.auto_context !== '' ? (data.auto_context ?? '{}') : '{}');
                const commits = isRecord(ac) ? ac['commits'] : undefined;
                if (!Array.isArray(commits) || commits.length === 0) {
                    ctx.addIssue({
                        code: "custom",
                        path: ['auto_context'],
                        message: [
                            "[ANTI-HALLUCINATION] Entries tagged 'commit-narrative' or 'session-summary' (when providing auto_context) MUST include an auto_context with a non-empty 'commits' array.",
                            "In Code Mode, pass it as a plain object: { \"commits\": [\"<sha>\"] }",
                            "or as a pre-stringified JSON string: JSON.stringify({ \"commits\": [\"<sha>\"] }).",
                            "Example: await mj.core.createEntry({ ..., auto_context: { \"commits\": [\"abc1234\"] } })",
                        ].join(' '),
                    });
                }
            } catch {
                ctx.addIssue({
                    code: "custom",
                    path: ['auto_context'],
                    message: "[ANTI-HALLUCINATION] auto_context must be a valid JSON string or plain object for commit narratives. Example: { \"commits\": [\"<sha>\"] }",
                });
            }
        }
    })
)

// [BOUNDARY] Relaxed MCP SDK boundary schema paired with strict CreateEntrySchema inside the handler.
export const CreateEntrySchemaMcp = z.preprocess(
    (val: unknown) => healAgentHallucinations(val),
    z.object({
        entry_type: z.string().optional().default('personal_reflection').describe(
            'Entry type. Use "retrospective" for session summaries, "bug_fix" for bugs, ' +
            '"feature_implementation" for features, "planning" for roadmaps, ' +
            '"technical_note" for implementation notes. Do NOT default to "personal_reflection" ' +
            'unless the entry is genuinely a personal note.'
        ),
        content: z.string().optional().describe(
            'Markdown-formatted entry content. Use ## section headers to organize content. ' +
            'Note: The primary text is stored in the `content` property (not `entry`, `title`, `message`, `name`, `description`, or `text`). ' +
            'For session summaries (entry_type: "retrospective", tagged "session-summary"), ' +
            'MUST use EXACTLY: ## Accomplished, ## Unfinished / Blocked, ## Context for Next Session, ## Commits. ' +
            'Do NOT invent extra top-level sections for session summaries.'
        ),
        tags: z.array(z.string()).optional().describe(
            'Tags for categorization (kebab-case). Session summaries MUST include "session-summary". DO NOT hallucinate fake tags. Only use tags that genuinely match the content or existing repository vocabulary, domain tags (e.g., "security", "performance") and activity tags (e.g., "refactor", "audit"). ' +
            '[ANTI-HALLUCINATION] MUST be an array of strings, e.g. ["tag1", "tag2"]. NEVER pass a single string.'
        ),
        is_personal: z.boolean().optional().default(true),
        significance_type: z.string().optional(),
        workspace_id: z.string().min(1, 'workspace_id is required').describe('REQUIRED. Repository workspace name (e.g. "my-repo"). Do not use numeric project IDs or "workspace" as the key.'),
        project_number: relaxedNumber().optional().describe(
            'Numeric project ID (e.g., 1, 14). Auto-resolved when workspace_id is a registered project; REQUIRED for unregistered workspaces.'
        ),
        project_owner: z.string().optional(),
        issue_number: relaxedNumber().optional(),
        issue_url: z.string().optional(),
        pr_number: relaxedNumber().optional(),
        pr_url: z.string().optional(),
        pr_status: z.string().optional(),
        workflow_run_id: relaxedNumber().optional(),
        workflow_name: z.string().optional(),
        workflow_status: z.string().optional(),
        impact_score: relaxedNumber().optional().describe('Heuristic score (0.0-1.0) indicating blast radius (0.9+ for core architecture, 0.1 for simple docs).'),
        trust_score: relaxedNumber().optional().describe('Audit-driven trust score (0.0-1.0) grounded in get_audit_trust (0.25 unaudited baseline, 0.0 on failed validation/open Critical, 0.85-1.0 for converged Big Four + audit_profile).'),
        validation_status: z.string().optional().describe('Current validation status of the entry (passed, none, failed).'),
        anchors: z.array(z.object({
            anchor_path: z.string(),
            anchor_type: z.string(),
            status: z.string().optional().default('pending'),
        }).strict()).optional().describe('Files or symbols linked to this entry (`[{ anchor_path: "src/foo.ts", anchor_type: "file" }]`). Line-range keys (line_start, line_end) are unsupported; use anchor_path: "src/foo.ts#symbol" for symbol anchors. Stale/invalid anchors reduce entry importance.'),
        share_with_team: z.boolean().optional().default(false).describe('If true, saves a copy of this entry to the Team database (if configured) using your team alias'),
        auto_link: z
            .boolean()
            .optional()
            .describe(
                'When true and relationships is omitted, automatically links up to 2 high-confidence same-session or shared-anchor entries (parity with CLI --auto-link).'
            ),
        auto_index: z
            .boolean()
            .optional()
            .describe('Automatically index entry for semantic search (default: true). Pass false to skip vector indexing.'),
        auto_context: z.string().optional().describe('JSON string with structured metadata. Used for session-commits context.'),
        session_id: z.string().optional().describe('Agent session ID for thread isolation (usually conversation ID).'),
        relationships: z.array(
            z.preprocess(
                preprocessRelationshipItem,
                z.unknown().superRefine(rejectRelationshipSourceOnlyKey).pipe(
                    z.object({
                        targetId: relaxedNumber(),
                        relationType: z.string().optional().default('references'),
                        description: z.string().max(2000).optional(),
                    }).strict()
                )
            )
        ).optional().describe('Optional array of `{ targetId, relationType, description? }` links to previous entries. Canonical types: "evolves_from", "references", "implements", "clarifies", "response_to", "blocked_by", "resolved", "caused"'),
    }).strict()
)

export const CreateEntryOutputSchema = z
    .object({
        success: z.boolean().optional(),
        id: z.number().optional(),
        entry: EntryOutputSchema.optional(),
        sharedWithTeam: z.boolean().optional(),
        author: z.string().optional(),
        warning: z.string().optional(),
        error: z.string().optional(),
        relationshipWarnings: z.array(z.string()).optional(),
        suggested_links: z
            .array(
                z.object({
                    targetId: z.number().describe('Existing entry id to link to'),
                    relationType: z.string().describe('Suggested canonical relationship type'),
                    reason: z
                        .enum(['same-session', 'shared-anchor', 'semantic'])
                        .describe('Why this target was suggested'),
                    preview: z.string().describe('Short fenced preview of the target entry'),
                })
            )
            .optional()
            .describe(
                'Present only when the entry was created without relationships: candidate link targets (same session, shared file anchors, semantic neighbors). Link with mj.relationships.linkEntries / link_entries to keep the entry out of the auto-prune orphan funnel.'
            ),
    })
    .extend(ErrorFieldsMixin.shape)
