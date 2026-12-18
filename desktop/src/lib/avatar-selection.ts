import type { ApiAvatarHistory, ApiAvatarSelection, AvatarHistoryItem } from './api.js'
import type { LibraryEntryList, LibraryEntrySummary } from './library-sync.js'
import type { LocalSkill } from '../store/index.js'

export type AvatarSelectionTarget =
  | { type: 'author'; skillId: string }
  | { type: 'libraryEntry'; entryId: string; authorSkillId?: string | null; entryRevision: number }

export function avatarReadTarget(target: AvatarSelectionTarget): ['author' | 'entry', string] {
  return target.type === 'author' ? ['author', target.skillId] : ['entry', target.entryId]
}

const entriesByList = new WeakMap<LibraryEntryList, Map<string, LibraryEntrySummary>>()
function currentEntry(skill: LocalSkill, userId: string, library: LibraryEntryList | null): LibraryEntrySummary | undefined {
  if (!skill.libraryEntryId || skill.libraryAccountId !== userId || library?.userId !== userId) return undefined
  let entries = entriesByList.get(library)
  if (!entries) {
    entries = new Map(library.entries.map(entry => [entry.entryId, entry]))
    entriesByList.set(library, entries)
  }
  return entries.get(skill.libraryEntryId)
}
function entryAuthor(entry: LibraryEntrySummary | undefined): string | null | undefined {
  if (!entry) return undefined
  if ('authorSkillId' in entry && (typeof entry.authorSkillId === 'string' || entry.authorSkillId === null)) return entry.authorSkillId
  return entry.serverSkillId ? undefined : null
}

export function isPersonalAvatarSource(skill: LocalSkill): boolean {
  return skill.acquisitionSource === 'local' && !skill.id.startsWith('market:')
    && !skill.isSystem && !skill.isOrphan && !skill.catalogOrigin && !skill.teamSharedFrom
}

export function canDraftLocalAvatar(skill: LocalSkill, userId: string): boolean {
  return Boolean(skill.localPath) && isPersonalAvatarSource(skill)
    && (!skill.libraryAccountId || skill.libraryAccountId === userId)
    && (!skill.addedByAccountId || skill.addedByAccountId === userId)
}

/** Exact current inventory bindings are the only source of entry targets. */
export function avatarSelectionTarget(skill: LocalSkill, userId: string, library: LibraryEntryList | null): AvatarSelectionTarget | null {
  if (!isPersonalAvatarSource(skill)) return null
  if (skill.libraryEntryId) {
    const entry = currentEntry(skill, userId, library)
    const author = entryAuthor(entry)
    if (!entry || entry.deleted || entry.sourceKind !== 'local'
      || author === undefined
      || (skill.serverId ?? null) !== (entry.serverSkillId ?? null)
      || !Number.isSafeInteger(entry.revision) || entry.revision < 1) return null
    return { type: 'libraryEntry', entryId: entry.entryId, authorSkillId: author ?? null, entryRevision: entry.revision }
  }
  return skill.serverId && skill.isOwn && skill.serverOwnerId === userId && skill.serverAccessValidatedForUserId === userId
    ? { type: 'author', skillId: skill.serverId } : null
}

export function avatarSelectionKey(target: AvatarSelectionTarget): string {
  if (target.type === 'author') return `author:${target.skillId}`
  return target.authorSkillId ? `author:${target.authorSkillId}` : `entry:${target.entryId}`
}

/** The index has an entry/author binding even when its local folder is still downloading. */
export function avatarDisplayKey(skill: LocalSkill, userId: string, library: LibraryEntryList | null = null): string | null {
  if (skill.isSystem || skill.isOrphan || skill.catalogOrigin || skill.acquisitionSource === 'marketplace') return null
  if (skill.libraryEntryId && skill.libraryAccountId === userId && skill.acquisitionSource === 'local' && !skill.teamSharedFrom) {
    const entry = currentEntry(skill, userId, library)
    if (entry?.deleted || (entry && entry.sourceKind !== 'local')) return null
    const author = entryAuthor(entry)
    if (author) return `author:${author}`
    if (author === null || !skill.serverId) return `entry:${skill.libraryEntryId}`
  }
  return skill.serverId && skill.serverAccessValidatedForUserId === userId ? `author:${skill.serverId}` : null
}

export function readAvatarSelection(value: unknown): ApiAvatarSelection | null {
  if (!value || typeof value !== 'object') return null
  const state = value as Partial<ApiAvatarSelection>
  if ((state.avatarUrl !== null && typeof state.avatarUrl !== 'string')
    || typeof state.avatarStatus !== 'string'
    || (state.avatarSource !== 'custom' && state.avatarSource !== 'generated')
    || typeof state.selectionRevision !== 'number' || !Number.isInteger(state.selectionRevision)
    || state.selectionRevision < 0 || state.selectionRevision > 2_147_483_647
    || typeof state.restorePending !== 'boolean') return null
  return state as ApiAvatarSelection
}

/** A delayed pending restore has the same revision as its eventual settled image. */
export function preferAvatarSelection(current: ApiAvatarSelection, incoming: ApiAvatarSelection): ApiAvatarSelection {
  if (incoming.selectionRevision < current.selectionRevision
    || (incoming.selectionRevision === current.selectionRevision && !current.restorePending && incoming.restorePending)) return current
  return incoming
}

function isHistoryItem(value: unknown): value is AvatarHistoryItem {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<AvatarHistoryItem>
  return typeof item.id === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(item.id)
    && (item.url === null || typeof item.url === 'string' && item.url.length > 0)
    && typeof item.current === 'boolean'
}

export function readAvatarHistoryResponse(value: unknown): ApiAvatarHistory | null {
  if (!value || typeof value !== 'object') return null
  const { selectionRevision, items } = value as Partial<ApiAvatarHistory>
  if (typeof selectionRevision !== 'number' || !Number.isInteger(selectionRevision)
    || selectionRevision < 0 || selectionRevision > 2_147_483_647
    || !Array.isArray(items) || !items.every(isHistoryItem)
    || items.some((item, index) => item.current !== (index === 0))
    || new Set(items.map(item => item.id)).size !== items.length) return null
  return { selectionRevision, items }
}
