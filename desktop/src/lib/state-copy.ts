import { t } from './i18n.ts'
/**
 * Canonical empty / error / loading microcopy (Design System v2 · English-first, zero slop).
 *
 * - Empty: concise state title + one crisp next-step hint.
 * - Error: "<Subject> failed to load" + cause, always paired with Retry.
 * - Loading: layout-matching skeleton with screen-reader label, never spinners.
 */

export type StateCopy = { readonly title: string; readonly hint: string }

export const RETRY_LABEL = 'Retry'
export const CLEAR_FILTERS_LABEL = 'Reset Filters'
export const LOAD_FAILED_TITLE = 'Failed to load'

/** "<Subject> failed to load: <reason>". Empty subject falls back to "Failed to load". */
export function loadFailedMessage(subject: string, reason?: string | null): string {
  const head = subject.trim() ? t("{value} failed to load", { value: subject.trim() }) : LOAD_FAILED_TITLE
  const detail = reason?.trim()
  return detail ? `${head}: ${detail}` : head
}

export const EMPTY_COPY = {
  // My Skills
  skillsLibrary: { get title() { return t("No skills yet") }, get hint() { return t("Import a folder or .zip with SKILL.md to manage, sync, and share.") } },
  skillsNoMatch: { get title() { return t("No matching skills") }, get hint() { return t("Try another query or reset filters.") } },
  skillsAgentScope: { get title() { return t("No skills enabled for these agents") }, get hint() { return t("Enable a skill for a selected agent or clear the agent filter.") } },
  skillsTeamScope: { get title() { return t("No team-shared skills") }, get hint() { return t("Share a skill to a team from its inspector.") } },
  localNoMatch: { get title() { return t("No matching local skills") }, get hint() { return t("Try another query or switch agent filter.") } },
  localNone: { get title() { return t("No unmanaged local skills") }, get hint() { return t("New skills placed in detected agent folders appear here.") } },
  localPreview: { get title() { return t("Select a local skill") }, get hint() { return t("Inspect unmanaged agent skills before importing.") } },

  // Teams
  teamSignedOut: { get title() { return t("Sign in for team skills") }, get hint() { return t("Sign in to access shared team skills and permissions.") } },
  teamNone: { get title() { return t("No teams yet") }, get hint() { return t("Create or join a team to share skills and keys.") } },
  teamSharedUnavailable: { get title() { return t("Team skills unavailable") }, get hint() { return t("Local skills remain intact. Check your connection and retry.") } },
  teamSharedNone: { get title() { return t("No shared skills in this team") }, get hint() { return t("Skills shared by team members appear here.") } },
  teamsOwnedNone: { get title() { return t("No owned teams") }, get hint() { return t("Create a team to share skills and manage members.") } },
  teamsJoinedNone: { get title() { return t("No joined teams") }, get hint() { return t("Join via an invite link or team ID.") } },
  teamDetailSkillsNone: { get title() { return t("No shared skills") }, get hint() { return t("Share a skill to this team from My Skills.") } },
  teamDetailNotificationsNone: { get title() { return t("No team activity") }, get hint() { return t("Membership requests and updates appear here.") } },

  // Store
  storeNoResults: { get title() { return t("No matching skills") }, get hint() { return t("Try another keyword or reset filters.") } },
  storeTopicNone: { get title() { return t("No skills in this topic") }, get hint() { return t("Explore other curated topics in Discover.") } },
  storeMineNone: { get title() { return t("No store submissions") }, get hint() { return t("Submit a skill for review from My Skills.") } },
  storeReviewNone: { get title() { return t("Review queue is clear") }, get hint() { return t("New author submissions appear here automatically.") } },

  // Skill Inspector
  sheetVersionsNone: { get title() { return t("No saved versions") }, get hint() { return t("Edit files and save a snapshot to track history.") } },
  sheetVersionsNoneReadOnly: { get title() { return t("No saved versions") }, get hint() { return t("Author-published versions appear here.") } },
  sheetDiffNone: { get title() { return t("No changes detected") }, get hint() { return t("Modify skill files before saving a new version.") } },
  sheetShareNoTeams: { get title() { return t("No teams available") }, get hint() { return t("Create or join a team first.") } },
  sheetDiscussionNone: { get title() { return t("No comments yet") }, get hint() { return t("Start a discussion below.") } },
  sheetTreeEmpty: { get title() { return t("Empty folder") }, get hint() { return t("Files added to this skill folder appear here.") } },
  sheetTreeRemote: { get title() { return t("Not downloaded locally") }, get hint() { return t("Install locally to browse the file tree.") } },
  installNoAgents: { get title() { return t("No supported agents detected") }, get hint() { return t("Install a supported agent and refresh detection.") } },

  // Notifications
  notificationsNone: { get title() { return t("All caught up") }, get hint() { return t("Team invites, reviews, key prompts, and run alerts appear here.") } },

  // Keys
  keysNone: { get title() { return t("No keys yet") }, get hint() { return t("Add an encrypted key directly and wire it to any skill.") } },
} as const satisfies Record<string, StateCopy>

/** Screen-reader labels for layout-matching skeletons. */
export const LOADING_COPY = {
  get skills() { return t("Loading skills…") },
  get teams() { return t("Loading teams…") },
  get teamShared() { return t("Loading team spaces…") },
  get teamSharedSkills() { return t("Loading team shared skills…") },
  get teamDetail() { return t("Loading team workspace…") },
  get storeMine() { return t("Loading your submissions…") },
  get storeReview() { return t("Loading review queue…") },
  get storeReviewDetail() { return t("Loading package snapshot…") },
  get topicArticle() { return t("Loading topic…") },
  get sheetSource() { return t("Loading SKILL.md…") },
  get sheetFile() { return t("Loading file…") },
  get sheetVersions() { return t("Loading version history…") },
  get runLog() { return t("Loading run logs…") },
  get sheetDiff() { return t("Loading version diff…") },
  get sheetTree() { return t("Loading file tree…") },
  get sheetDiscussion() { return t("Loading discussion…") },
  get installAgents() { return t("Detecting installed agents…") },
  get keys() { return t("Loading key vault…") },
} as const
