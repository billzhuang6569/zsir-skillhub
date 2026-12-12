export type CloudSelection = { ids: string[]; anchor: string | null; focus: string | null }
export const emptyCloudSelection: CloudSelection = { ids: [], anchor: null, focus: null }

export function cloudSelectionId(skill: { id: string; libraryEntryId?: string | null }): string {
  return skill.libraryEntryId ? `library:${skill.libraryEntryId}` : skill.id
}

export function selectCloudRow(state: CloudSelection, visible: readonly string[], id: string,
  modifiers: { range?: boolean; additive?: boolean; context?: boolean } = {}): CloudSelection {
  if (!visible.includes(id)) return state
  if (modifiers.context) return { ids: state.ids.includes(id) ? state.ids : [id], anchor: state.ids.includes(id) ? state.anchor : id, focus: id }
  const anchor = state.anchor && visible.includes(state.anchor) ? state.anchor : id
  if (modifiers.range) {
    const [start, end] = [visible.indexOf(anchor), visible.indexOf(id)].sort((a, b) => a - b)
    const range = visible.slice(start, end + 1)
    return { ids: modifiers.additive ? [...new Set([...state.ids, ...range])] : range, anchor, focus: id }
  }
  return { ids: modifiers.additive ? state.ids.includes(id) ? state.ids.filter(key => key !== id) : [...state.ids, id] : [id], anchor: id, focus: id }
}

export function retainCloudSelection(state: CloudSelection, visible: readonly string[]): CloudSelection {
  const ids = state.ids.filter(id => visible.includes(id))
  const anchor = state.anchor && visible.includes(state.anchor) ? state.anchor : null
  const focus = state.focus && visible.includes(state.focus) ? state.focus : null
  return ids.length === state.ids.length && anchor === state.anchor && focus === state.focus ? state : { ids, anchor, focus }
}

export function focusCloudRow(state: CloudSelection, visible: readonly string[], id: string): CloudSelection {
  return visible.includes(id) ? { ...state, focus: id } : state
}

type AccountSkill = { catalogOrigin?: string; isSystem?: boolean; localPath: string; isOwn: boolean; hasWorkingCopy?: boolean; cloudDownload?: unknown; libraryAccountId?: string | null; libraryEntryId?: string | null; serverOwnerId?: string; acquisitionSource?: string }
export function cloudOperationReason(skill: AccountSkill, accountId: string | null, action: 'share' | 'delete', syncEnabled: boolean, online: boolean): string | null {
  if (skill.isSystem) return 'System components cannot be modified'
  if (!accountId || skill.libraryAccountId !== accountId || !skill.libraryEntryId) return 'Not linked to the current account'
  if (!syncEnabled) return 'Account sync is unavailable'
  if (!online) return 'Internet connection required'
  if (action === 'delete') return null
  if (!skill.localPath || skill.cloudDownload) return 'Download is not complete'
  if (skill.catalogOrigin || !skill.isOwn || (skill.serverOwnerId && skill.serverOwnerId !== accountId)) return 'The current account does not have author permissions'
  if (skill.hasWorkingCopy) return 'Resolve unsaved changes first'
  if ((skill.acquisitionSource === 'marketplace' || skill.acquisitionSource === 'team') && !skill.serverOwnerId) return 'The source is not authorized by the author'
  return null
}

export type BatchResult = { id: string; name: string; kind: 'done' | 'local-pending' | 'kept' | 'failed' | 'unconfirmed' | 'skipped' | 'ineligible' | 'stopped'; message: string }
export function isRetryableCloudBatchResult(result: Pick<BatchResult, 'kind'>): boolean {
  return result.kind === 'failed' || result.kind === 'kept'
}

export async function runCloudBatch<T>(items: readonly T[], sessionMatches: () => boolean,
  execute: (item: T) => Promise<BatchResult>, describe: (item: T) => { id: string; name: string },
  report: (result: BatchResult) => void): Promise<void> {
  for (const item of items) {
    let result: BatchResult
    if (!sessionMatches()) result = { ...describe(item), kind: 'stopped', message: 'Batch stopped before this operation started' }
    else {
      try { result = await execute(item) }
      catch {
        result = sessionMatches()
          ? { ...describe(item), kind: 'unconfirmed', message: 'Operation failed; verify the result before retrying' }
          : { ...describe(item), kind: 'stopped', message: 'Batch stopped; verify the result for the previous account' }
      }
    }
    report(result)
  }
}
