import { apiSyncMarketplacePresence, sameSpace } from './api.js'
import { currentSpace, getLocalSkills } from './tauri.js'
import { marketplaceManagedListingIds, marketplacePresenceBatches } from './marketplace-presence-state.js'
import { useStore } from '../store/index.js'
import { captureSessionScope, sessionScopeMatches, requireSessionSpace, type SessionScope } from './session-scope.js'

const DEVICE_STORAGE_KEY = 'yitan-skillhub.marketplace-device.v1'

export function marketplaceDeviceId(): string {
  let deviceId = window.localStorage.getItem(DEVICE_STORAGE_KEY)
  if (!deviceId) {
    deviceId = crypto.randomUUID()
    window.localStorage.setItem(DEVICE_STORAGE_KEY, deviceId)
  }
  return deviceId
}

let syncTail: Promise<unknown> = Promise.resolve()
export function syncMarketplaceManagedPresence(scope: SessionScope = captureSessionScope()): Promise<string[]> {
  const request = syncTail.catch(() => undefined).then(async (): Promise<string[]> => {
    const space = await requireSessionSpace(scope)
    if (space.spaceId !== 'official' || !sessionScopeMatches(scope)) return []
    const activeListingIds = marketplaceManagedListingIds(await getLocalSkills(space))
    if (!sessionScopeMatches(scope) || !sameSpace(space, await currentSpace())) return []
    const delta = useStore.getState().serverInfo?.capabilities?.includes('marketplace.presence-delta.v1') ?? false
    const batches = marketplacePresenceBatches(activeListingIds, delta)
    const deviceId = marketplaceDeviceId()
    let reported: string[] = []
    for (const batch of batches) {
      if (!sessionScopeMatches(scope)) return []
      const result = await apiSyncMarketplacePresence(deviceId, batch, { space, ...(activeListingIds.length > 500 ? { mode: 'delta' as const } : {}) })
      reported = result.activeListingIds
    }
    // Delta replies contain the complete device set (not just this page),
    // so remove stale IDs explicitly without a second local ledger.
    const desired = new Set(activeListingIds)
    const removed = reported.filter(id => !desired.has(id))
    if (delta && activeListingIds.length > 500) {
      for (let start = 0; start < removed.length; start += 500) {
        if (!sessionScopeMatches(scope)) return []
        reported = (await apiSyncMarketplacePresence(deviceId, [], { space, mode: 'delta', removedListingIds: removed.slice(start, start + 500) })).activeListingIds
      }
    }
    return reported
  })
  syncTail = request
  return request
}
