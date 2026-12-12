import type { RememberedAccount } from './tauri.js'

/** Discard late results from a previous Space selection or a closed dialog. */
export async function loadRememberedAccountsForSpace(spaceId: string, read: (spaceId: string) => Promise<RememberedAccount[]>, current: () => boolean): Promise<RememberedAccount[] | null> {
  const accounts = await read(spaceId)
  return current() ? accounts.filter(account => account.spaceId === spaceId) : null
}
