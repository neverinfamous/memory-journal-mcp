/**
 * [INVARIANT] `MIGRATIONS` must stay strictly ascending by `version` with shipped entries immutable; `migration-manager.ts` derives `LATEST_MIGRATION_VERSION` from `MIGRATIONS.at(-1)?.version`.
 */
import { Migration001Init } from './001-init.js'
import { Migration002AddSignificanceAndContext } from './002-add-significance-and-context.js'
import { Migration003AddDeletedAndArchived } from './003-add-deleted-and-archived.js'
import { Migration004AddGithubAndWorkflowIntegration } from './004-add-github-and-workflow-integration.js'
import { Migration005AddEntryRevisions } from './005-add-entry-revisions.js'
import { Migration006AddAnalyticsSnapshots } from './006-add-analytics-snapshots.js'
import { Migration007AddTeamAuthor } from './007-add-team-author.js'
import { Migration008AddTeamMembers } from './008-add-team-members.js'
import { Migration009AddEntryVersion } from './009-add-entry-version.js'
import { Migration010AddAuthorAliases } from './010-add-author-aliases.js'
import { Migration011AddWorkspaceId } from './011-add-workspace-id.js'
import { Migration012AddTrustAndAnchors } from './012-add-trust-and-anchors.js'
import { Migration013AddSessionId } from './013-add-session-id.js'
import { Migration014AddAliasWorkspace } from './014-add-alias-workspace.js'
import { Migration015AliasWorkspaceUnique } from './015-alias-workspace-unique.js'
import { Migration016FtsSoftDeleteTriggers } from './016-fts-soft-delete-triggers.js'
import { Migration017AddPerformanceIndexes } from './017-add-performance-indexes.js'
import { Migration018AddProjectAndPruneDuplicateIndexes } from './018-add-project-and-prune-duplicate-indexes.js'
import { Migration019NormalizeLegacyCommitEntries } from './019-normalize-legacy-commit-entries.js'
import { Migration020AddTeamOriginPersonalId } from './020-add-team-origin-personal-id.js'
import { Migration021AddEntityLookupAndPruneAliasIndex } from './021-add-entity-lookup-and-prune-alias-index.js'
import { Migration022AddAutoContextIndex } from './022-add-autocontext-index.js'
import { Migration023AddProjectRecentIndex } from './023-add-project-recent-index.js'
import { Migration024PruneLegacyJournalIndexes } from './024-prune-legacy-journal-indexes.js'
import { Migration025PruneWorkspaceSingleIndex } from './025-prune-workspace-single-index.js'
import { Migration026OptimizeRelationshipsCreatedAtIndex } from './026-optimize-relationships-created-at-index.js'
import { Migration027OptimizeTimestampIndexes } from './027-optimize-timestamp-indexes.js'
import { Migration028AddBriefingSignalIndexes } from './028-add-briefing-signal-indexes.js'
import { Migration029AddFtsTrigramAndSearchIndexes } from './029-add-fts-trigram-and-search-indexes.js'
import { Migration030OptimizeFtsTrigramDetailNone } from './030-optimize-fts-trigram-detail-none.js'
import { Migration031AddWsDeletedAndAutocontextIndexes } from './031-add-ws-deleted-and-autocontext-indexes.js'
import { Migration032AddValidationRecentIndex } from './032-add-validation-recent-index.js'
import { Migration033AddUnscopedWorkflowAndSignificantIndexes } from './033-add-unscoped-workflow-and-significant-indexes.js'
import { Migration034AddAnchorReviewedAt } from './034-add-anchor-reviewed-at.js'
import { Migration035CanonicalizeRelationshipsAndCoveringIndexes } from './035-canonicalize-relationships-and-covering-indexes.js'
import { Migration036AddAuditRuns } from './036-add-audit-runs.js'
import { Migration037AddAuditRunsEntryIdIndex } from './037-add-audit-runs-entry-id-index.js'
import { Migration038AddAuditRunsModel } from './038-add-audit-runs-model.js'
import { Migration039AddEntryFeedback } from './039-add-entry-feedback.js'
import { Migration040NonPartialAuditRunsEntryIdIndex } from './040-non-partial-audit-runs-entry-id-index.js'
import { Migration041AddEntryAnchorsPendingIndex } from './041-add-entry-anchors-pending-index.js'
import type { Migration } from './migration.js'

export const MIGRATIONS: Migration[] = [
    Migration001Init,
    Migration002AddSignificanceAndContext,
    Migration003AddDeletedAndArchived,
    Migration004AddGithubAndWorkflowIntegration,
    Migration005AddEntryRevisions,
    Migration006AddAnalyticsSnapshots,
    Migration007AddTeamAuthor,
    Migration008AddTeamMembers,
    Migration009AddEntryVersion,
    Migration010AddAuthorAliases,
    Migration011AddWorkspaceId,
    Migration012AddTrustAndAnchors,
    Migration013AddSessionId,
    Migration014AddAliasWorkspace,
    Migration015AliasWorkspaceUnique,
    Migration016FtsSoftDeleteTriggers,
    Migration017AddPerformanceIndexes,
    Migration018AddProjectAndPruneDuplicateIndexes,
    Migration019NormalizeLegacyCommitEntries,
    Migration020AddTeamOriginPersonalId,
    Migration021AddEntityLookupAndPruneAliasIndex,
    Migration022AddAutoContextIndex,
    Migration023AddProjectRecentIndex,
    Migration024PruneLegacyJournalIndexes,
    Migration025PruneWorkspaceSingleIndex,
    Migration026OptimizeRelationshipsCreatedAtIndex,
    Migration027OptimizeTimestampIndexes,
    Migration028AddBriefingSignalIndexes,
    Migration029AddFtsTrigramAndSearchIndexes,
    Migration030OptimizeFtsTrigramDetailNone,
    Migration031AddWsDeletedAndAutocontextIndexes,
    Migration032AddValidationRecentIndex,
    Migration033AddUnscopedWorkflowAndSignificantIndexes,
    Migration034AddAnchorReviewedAt,
    Migration035CanonicalizeRelationshipsAndCoveringIndexes,
    Migration036AddAuditRuns,
    Migration037AddAuditRunsEntryIdIndex,
    Migration038AddAuditRunsModel,
    Migration039AddEntryFeedback,
    Migration040NonPartialAuditRunsEntryIdIndex,
    Migration041AddEntryAnchorsPendingIndex,
]
