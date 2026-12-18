import { DEEP_LINK_SCHEME, OFFICIAL_ENDPOINTS } from './official-endpoints.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export type MarketplaceDeepLink = {
  listingId: string
  action: 'install' | 'discuss'
  intentId?: string
  intentKey?: string
  versionId?: string
}

export function parseMarketplaceDeepLink(raw: string): MarketplaceDeepLink | null {
  const value = raw.trim()
  if (value.length > 4096) return null
  // Validate the raw path before URL parsing can collapse dot segments.
  const prefix = `${DEEP_LINK_SCHEME}://marketplace/`
  if (!value.startsWith(prefix) || !UUID.test(value.slice(prefix.length).split('?')[0])) return null
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== `${DEEP_LINK_SCHEME}:` || url.hostname !== 'marketplace') return null
  if (url.username || url.password || url.port || url.hash || value.includes('#')) return null
  if (value.split('?')[0] !== `${DEEP_LINK_SCHEME}://marketplace${url.pathname}`) return null
  const listingId = url.pathname.slice(1)
  if (!UUID.test(listingId)) return null
  const action = url.searchParams.get('action')
  if (action !== 'install' && action !== 'discuss') return null
  const allowed = new Set(['action', 'intentId', 'intentKey', 'versionId'])
  const keys = [...url.searchParams.keys()]
  if (keys.some((key) => !allowed.has(key)) || new Set(keys).size !== keys.length) return null
  const intentId = url.searchParams.get('intentId') ?? undefined
  const intentKey = url.searchParams.get('intentKey') ?? undefined
  if (intentKey !== undefined && !/^[A-Za-z0-9._:-]{16,128}$/.test(intentKey)) return null
  const versionId = url.searchParams.get('versionId') ?? undefined
  if ((intentId !== undefined && !UUID.test(intentId)) || (versionId !== undefined && !UUID.test(versionId))) return null
  return {
    listingId,
    action,
    ...(intentId ? { intentId } : {}),
    ...(intentKey ? { intentKey } : {}),
    ...(versionId ? { versionId } : {}),
  }
}

/** Public identity is independent of the Skill name and published version. */
export function buildMarketplaceShareUrl(listingId: string): string {
  if (!UUID.test(listingId)) throw new Error('Invalid Skill ID')
  return `${OFFICIAL_ENDPOINTS.siteOrigin}/marketplace/skills/${listingId.toLowerCase()}`
}
