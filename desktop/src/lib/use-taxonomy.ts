import { useEffect } from 'react'
import { create } from 'zustand'
import { useStore } from '../store/index.js'
import { apiGetTaxonomy, apiGetClassifications, apiPatchTaxonomy, apiManageTeam, ApiError } from './api.js'
import { browserCacheStorage } from './team-shared-cache.ts'
import { LIBRARY_ENTRIES_CHANGED_EVENT } from './library-sync.ts'
import { categoryOrderKey } from './category-order.ts'
import { SCOPED_TAXONOMY, classificationPending, displayClassification, displayTaxonomy, isTaxonomy, isClassification, taxonomyCacheKey, type TaxonomyDefinitionDto, type SkillClassificationDto, type TaxonomyPatchOperation } from './taxonomy.ts'

type Snapshot = { taxonomy: TaxonomyDefinitionDto | null; items: Record<string, SkillClassificationDto>; canEdit: boolean; error: boolean }
const EMPTY: Snapshot = { taxonomy: null, items: {}, canEdit: false, error: false }
const state = create<{ records: Record<string, Snapshot> }>(() => ({ records: {} }))
const inflight = new Map<string, Promise<void>>()
const initialState = useStore.getState()
let identity = JSON.stringify([initialState.activeSpace?.spaceId, initialState.activeSpace?.generation, initialState.currentUser?.id])
useStore.subscribe((s, previous) => {
  if (previous.currentUser && previous.activeSpace) {
    const removed = !s.currentUser ? previous.teams : previous.teams.filter(team => s.teamsLoaded && !s.teams.some(next => next.id === team.id))
    for (const team of removed) {
      try { browserCacheStorage()?.removeItem(taxonomyCacheKey(previous.activeSpace.spaceId, previous.currentUser.id, team.id)) } catch { /* optional cache */ }
      const removedKey = `${JSON.stringify([previous.activeSpace.spaceId, previous.activeSpace.generation, previous.currentUser.id])}:${team.id}`
      state.setState(cache => ({ records: Object.fromEntries(Object.entries(cache.records).filter(([key]) => key !== removedKey)) }))
    }
  }
  const next = JSON.stringify([s.activeSpace?.spaceId, s.activeSpace?.generation, s.currentUser?.id])
  if (next === identity) return
  identity = next
  state.setState({ records: {} })
})
function publish(key: string, next: Snapshot): void {
  state.setState(s => {
    const old = s.records[key]
    const items = Object.fromEntries(Object.entries(next.items).map(([id, item]) => {
      const prior = old?.items[id]
      return [id, prior && (prior.manualRevision > item.manualRevision || prior.manualRevision === item.manualRevision && prior.resultRevision > item.resultRevision) ? prior : item]
    }))
    return { records: { ...s.records, [key]: { ...next, items, taxonomy: old?.taxonomy && next.taxonomy && old.taxonomy.catalogRevision > next.taxonomy.catalogRevision ? old.taxonomy : next.taxonomy } } }
  })
}
function current(key: string): boolean {
  const s = useStore.getState()
  if (!s.currentUser || !s.activeSpace) return false
  const prefix = JSON.stringify([s.activeSpace.spaceId, s.activeSpace.generation, s.currentUser.id]) + ':'
  if (!key.startsWith(prefix)) return false
  const scope = key.slice(prefix.length)
  return scope === 'personal' || s.teams.some(team => team.id === scope)
}
function persist(key: string, teamId?: string): void {
  if (!current(key)) return
  const s = useStore.getState(), snapshot = state.getState().records[key]
  if (!s.activeSpace || !s.currentUser || !snapshot) return
  // Only categories, tags and public classification display fields, never identity/profile data.
  try { browserCacheStorage()?.setItem(taxonomyCacheKey(s.activeSpace.spaceId, s.currentUser.id, teamId), JSON.stringify({ taxonomy: snapshot.taxonomy ? displayTaxonomy(snapshot.taxonomy) : null, items: Object.fromEntries(Object.entries(snapshot.items).map(([id, item]) => [id, displayClassification(item)])) })) } catch { /* optional cache */ }
}
export function useTaxonomy(teamId?: string, enabled = true) {
  const space = useStore(s => s.activeSpace)
  const userId = useStore(s => s.currentUser?.id)
  const supported = useStore(s => enabled && Boolean(s.currentUser && s.activeSpace && !s.spacePending && (!teamId || s.teams.some(team => team.id === teamId)) && s.serverInfo?.capabilities?.includes(SCOPED_TAXONOMY)))
  const key = `${JSON.stringify([space?.spaceId, space?.generation, userId])}:${teamId ?? 'personal'}`
  const snapshot = state(s => supported ? s.records[key] ?? EMPTY : EMPTY)
  const refresh = (): Promise<void> => {
    if (!supported || !current(key)) return Promise.resolve()
    const running = inflight.get(key)
    if (running) return running
    const task = (async (): Promise<void> => {
      try {
        const result = await apiGetTaxonomy(teamId, space ?? undefined)
        const items: Record<string, SkillClassificationDto> = teamId ? state.getState().records[key]?.items ?? {} : {}
        if (!teamId) {
          let cursor: string | undefined
          const visited = new Set<string>()
          do {
            const page = await apiGetClassifications(cursor, space ?? undefined)
            if (!current(key)) return
            for (const item of page.items) if (item.ownerType === 'user' && item.entryId && item.scopeId === result.taxonomy.scopeId) items[item.entryId] = displayClassification(item)
            cursor = page.nextCursor ?? undefined
            if (cursor && visited.has(cursor)) throw new Error('Invalid classification cursor')
            if (cursor) visited.add(cursor)
          } while (cursor)
        }
        if (!current(key)) return
        publish(key, { taxonomy: result.taxonomy, items, canEdit: teamId ? result.canEdit === true : true, error: false })
        persist(key, teamId)
      } catch (error: unknown) {
        if (!current(key)) return
        if (error instanceof ApiError && [403, 404].includes(error.status ?? 0)) {
          try { if (space && userId) browserCacheStorage()?.removeItem(taxonomyCacheKey(space.spaceId, userId, teamId)) } catch { /* cache optional */ }
          publish(key, { ...EMPTY, error: true })
        } else publish(key, { ...(state.getState().records[key] ?? EMPTY), error: true })
      }
    })().finally(() => inflight.delete(key))
    inflight.set(key, task)
    return task
  }
  useEffect(() => {
    if (!supported || !space || !userId) return
    // Discard all other generations, including completed in-flight snapshots.
    state.setState(s => ({ records: Object.fromEntries(Object.entries(s.records).filter(([id]) => current(id))) }))
    if (!state.getState().records[key]) {
      try {
        const cached: unknown = JSON.parse(browserCacheStorage()?.getItem(taxonomyCacheKey(space.spaceId, userId, teamId)) ?? 'null')
        if (cached && typeof cached === 'object' && 'taxonomy' in cached && 'items' in cached) {
          const value = cached as { taxonomy: unknown; items: unknown }
          if (isTaxonomy(value.taxonomy) && value.taxonomy.ownerType === (teamId ? 'team' : 'user') && value.taxonomy.ownerId === (teamId ?? userId) && value.items && typeof value.items === 'object') {
            const definition = value.taxonomy
            const items = Object.fromEntries(Object.entries(value.items).filter(([id, item]) => isClassification(item) && item.scopeId === definition.scopeId && item.ownerType === definition.ownerType && (teamId ? item.teamId === teamId && item.skillId === id : item.entryId === id)).map(([id, item]) => [id, displayClassification(item as SkillClassificationDto)]))
            publish(key, { taxonomy: displayTaxonomy(definition), items, canEdit: false, error: false })
          }
        }
      } catch { /* corrupt cache is ignored */ }
    }
    let stopped = false, attempts = 0, timer: ReturnType<typeof setTimeout> | undefined
    const run = async (): Promise<void> => {
      if (stopped || document.hidden) return
      await refresh()
      if (stopped) return
      const latest = state.getState().records[key]
      if ((latest?.error || Object.values(latest?.items ?? {}).some(classificationPending)) && attempts < 8) timer = setTimeout(() => { attempts++; void run() }, Math.min(30000, 2000 * 2 ** attempts))
    }
    const resume = (): void => { clearTimeout(timer); if (!document.hidden) { attempts = 0; void run() } }
    void run()
    document.addEventListener('visibilitychange', resume)
    window.addEventListener('online', resume)
    window.addEventListener(LIBRARY_ENTRIES_CHANGED_EVENT, resume)
    return () => { stopped = true; clearTimeout(timer); document.removeEventListener('visibilitychange', resume); window.removeEventListener('online', resume); window.removeEventListener(LIBRARY_ENTRIES_CHANGED_EVENT, resume) }
  }, [key, supported])
  const accept = (taxonomy: TaxonomyDefinitionDto): void => { if (current(key)) { publish(key, { ...(state.getState().records[key] ?? EMPTY), taxonomy, canEdit: true, error: false }); persist(key, teamId) } }
  const setClassification = (id: string, item: SkillClassificationDto): void => {
    if (!current(key) || (teamId ? item.ownerType !== 'team' || item.teamId !== teamId || item.skillId !== id : item.ownerType !== 'user' || item.entryId !== id)) return
    const old = state.getState().records[key] ?? EMPTY
    if (old.taxonomy && item.scopeId !== old.taxonomy.scopeId) return
    publish(key, { ...old, items: { ...old.items, [id]: displayClassification(item) } }); persist(key, teamId)
    if (teamId) useStore.setState(s => {
      const rows = s.teamSkills[teamId]
      return rows ? { teamSkills: { ...s.teamSkills, [teamId]: rows.map(skill => skill.serverId === id ? { ...skill, teamClassification: displayClassification(item) } : skill) } } : {}
    })
  }
  const patch = async (operations: TaxonomyPatchOperation[], mutationId: string = crypto.randomUUID(), baseCatalogRevision?: number): Promise<TaxonomyDefinitionDto> => {
    const taxonomy = state.getState().records[key]?.taxonomy
    if (!supported || !taxonomy || !current(key) || !state.getState().records[key]?.canEdit) throw new Error('Taxonomy unavailable')
    try {
      const body = { baseCatalogRevision: baseCatalogRevision ?? taxonomy.catalogRevision, mutationId, operations }
      const result = teamId
        ? await apiManageTeam(teamId, { taxonomy: body }, space ?? undefined)
        : await apiPatchTaxonomy(body, space ?? undefined)
      if (!current(key)) throw new Error('Account changed')
      accept(result.taxonomy); void refresh(); return result.taxonomy
    } catch (error: unknown) {
      if (error instanceof ApiError && error.code === 'TAXONOMY_CONFLICT' && error.payload && typeof error.payload === 'object' && 'taxonomy' in error.payload) accept(error.payload.taxonomy as TaxonomyDefinitionDto)
      throw error
    }
  }
  return { ...snapshot, supported, key, orderKey: categoryOrderKey(space?.spaceId ?? 'local', userId ?? 'guest', teamId ?? 'personal'), space: space ?? undefined, refresh, patch, accept, setClassification }
}
