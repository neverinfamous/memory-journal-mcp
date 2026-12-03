import { z } from 'zod'
import {
    ENTRY_TYPES,
    coerceIntString,
    relaxedNumber,
    DATE_FORMAT_MESSAGE,
    isValidCalendarDate,
    StrictProjectNumberSchema,
    StrictTagNameSchema,
    StrictWorkspaceIdSchema,
} from '../../schemas.js'
import { ErrorFieldsMixin } from '../../error-fields-mixin.js'
import { BACKUP_CONTROL_CHAR_RE } from '../../../../database/sqlite-adapter/backup-helpers.js'

/** team_export_entries — strict */
export const TeamExportEntriesSchema = z
    .object({
        format: z.enum(['json', 'markdown']).optional().default('json'),
        start_date: z.string().refine(isValidCalendarDate, DATE_FORMAT_MESSAGE).optional(),
        end_date: z.string().refine(isValidCalendarDate, DATE_FORMAT_MESSAGE).optional(),
        entry_type: z.enum(ENTRY_TYPES).optional(),
        tags: z.array(StrictTagNameSchema).max(100).optional(),
        limit: z.preprocess(coerceIntString, z.number().int().min(1).max(5000)).optional().default(100),
        project_number: z.preprocess(coerceIntString, StrictProjectNumberSchema).optional(),
        workspace_id: StrictWorkspaceIdSchema.optional(),
    })
    .strict()

/** team_export_entries — relaxed */
export const TeamExportEntriesSchemaMcp = z.object({
    format: z.string().optional().default('json').describe('Export format ("json" or "markdown")'),
    start_date: z.string().optional().describe('Start date filter (YYYY-MM-DD)'),
    end_date: z.string().optional().describe('End date filter (YYYY-MM-DD)'),
    entry_type: z.string().optional().describe('Filter by entry type'),
    tags: z.array(z.string()).optional().describe('Filter by tags'),
    limit: relaxedNumber().optional().default(100).describe('Maximum entries to export (1-5000)'),
    project_number: relaxedNumber().optional().describe('Numeric project ID to filter entries by.'),
    workspace_id: z
        .string()
        .optional()
        .describe(
            'Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'
        ),
})

/** team_backup — relaxed */
export const TeamBackupSchemaMcp = z.object({
    name: z.string().optional().describe('Optional custom backup filename stem'),
    project_number: relaxedNumber().optional().describe('Ignored (database-wide backup).'),
    workspace_id: z.string().optional().describe('Ignored (database-wide backup).'),
})

/** team_backup — strict */
export const TeamBackupSchema = z
    .object({
        name: z
            .string()
            .max(255)
            .refine((v) => !BACKUP_CONTROL_CHAR_RE.test(v), {
                message: 'Invalid or unsafe backup filename.',
            })
            .optional()
            .describe('Optional custom backup filename stem'),
        project_number: StrictProjectNumberSchema.optional(),
        workspace_id: StrictWorkspaceIdSchema.optional(),
    })
    .strict()

/** team_list_backups — strict */
export const TeamListBackupsSchema = z
    .object({
        project_number: StrictProjectNumberSchema.optional(),
        workspace_id: StrictWorkspaceIdSchema.optional(),
    })
    .strict()

/** team_list_backups — relaxed */
export const TeamListBackupsSchemaMcp = z.object({
    project_number: relaxedNumber()
        .optional()
        .describe('Ignored (database-wide backup listing).'),
    workspace_id: z
        .string()
        .optional()
        .describe('Ignored (database-wide backup listing).'),
})

export const TeamExportOutputSchema = z
    .object({
        success: z.boolean().optional(),
        format: z.string().optional(),
        data: z.string().optional(),
        count: z.number().optional(),
        truncated: z.boolean().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

export const TeamBackupOutputSchema = z
    .object({
        success: z.boolean().optional(),
        message: z.string().optional(),
        filename: z.string().optional(),
        path: z.string().optional(),
        sizeBytes: z.number().optional(),
        scopeNote: z.string().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

export const TeamBackupsListOutputSchema = z
    .object({
        success: z.boolean().optional(),
        backups: z
            .array(
                z.object({
                    filename: z.string(),
                    path: z.string(),
                    sizeBytes: z.number(),
                    createdAt: z.string(),
                })
            )
            .optional(),
        total: z.number().optional(),
        backupsDirectory: z.string().optional(),
        scopeNote: z.string().optional(),
        hint: z.string().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

