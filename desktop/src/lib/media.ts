import { convertFileSrc } from '@tauri-apps/api/core'
import { useSyncExternalStore } from 'react'
import type { SpaceHandle } from './tauri.ts'

export type MediaContext = {
  spaceId: string
  serverBase: string
  previousOrigins?: readonly string[]
  allowedImageHosts: readonly string[]
  instanceSpace?: SpaceHandle
}

let context: MediaContext | null = null
const listeners = new Set<() => void>()
const storageKey = (spaceId: string): string => `skillhub-media:${spaceId}`
const sameContext = (a: MediaContext | null, b: MediaContext | null): boolean => a === b
  || (a !== null && b !== null && a.spaceId === b.spaceId && a.serverBase === b.serverBase
    && a.instanceSpace?.spaceId === b.instanceSpace?.spaceId && a.instanceSpace?.generation === b.instanceSpace?.generation
    && (a.previousOrigins ?? []).join('|') === (b.previousOrigins ?? []).join('|')
    && a.allowedImageHosts.join('|') === b.allowedImageHosts.join('|'))
export function setMediaContext(value: MediaContext | null): void {
  const unchanged = sameContext(context, value)
  if (!unchanged) context = value
  if (value) {
    try { localStorage.setItem(storageKey(value.spaceId), JSON.stringify(value)) } catch { /* Cache is optional. */ }
  }
  if (!unchanged) listeners.forEach(listener => listener())
}

/** Restore only this native space/base's last health policy so cached images work offline. */
export function restoreMediaContext(spaceId: string, serverBase: string, previousOrigins: readonly string[] = [], instanceSpace?: SpaceHandle): void {
  let hosts: string[] = []
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey(spaceId)) ?? 'null')
    if (saved && typeof saved === 'object' && 'serverBase' in saved && saved.serverBase === serverBase
      && 'allowedImageHosts' in saved && Array.isArray(saved.allowedImageHosts)) {
      hosts = saved.allowedImageHosts.filter((host): host is string => typeof host === 'string')
    }
  } catch { /* A missing or invalid policy permits only instance media. */ }
  setMediaContext({ spaceId, serverBase, previousOrigins, allowedImageHosts: hosts, instanceSpace })
}
function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
export function useMediaContext(): MediaContext | null {
  return useSyncExternalStore(subscribe, () => context, () => context)
}

const segment = (value: string): boolean => /^[a-zA-Z0-9._-]+$/.test(value) && value !== '.' && value !== '..'
const instanceKey = (value: string): boolean => /^([a-f0-9]{2})\/\1[a-f0-9]{62}\.(jpg|png|webp)$/.test(value)

export function relativeInstanceMediaKey(value: string): string | null {
  if (!value.startsWith('/media/') || /\s/u.test(value)) return null
  const key = value.slice('/media/'.length)
  return instanceKey(key) ? key : null
}

/** Server URLs become native protocol addresses; never pass an untrusted URL to an img. */
export function mediaUrl(value: string | null | undefined, scope: MediaContext | null = context, instanceMedia?: SpaceHandle | null): string | null {
  if (!value || !scope || !segment(scope.spaceId) || /[%?#\\\s]/u.test(value)) return null
  try {
    const instance = scope.instanceSpace
    const sameInstance = instanceMedia && instance?.spaceId === instanceMedia.spaceId && instance.generation === instanceMedia.generation
    if (value.startsWith('/media/')) {
      const key = relativeInstanceMediaKey(value)
      // This reference resolves only under the current native instance base, including its path prefix.
      return key && sameInstance ? convertFileSrc(`${scope.spaceId}/m/${key}`, 'skillhub-media') : null
    }
    const rawPath = value.split('://')[1]?.split('/').slice(1)
    if (!rawPath?.length || !rawPath.every(segment)) return null
    const url = new URL(value)
    if (url.username || url.password || !['http:', 'https:'].includes(url.protocol)) return null
    const key = [scope.serverBase, ...(scope.previousOrigins ?? [])].map(value => {
      const base = new URL(value)
      const prefix = `${base.pathname.replace(/\/+$/, '')}/media/`
      return url.origin === base.origin && url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : ''
    }).find(instanceKey)
    let reference: string
    if (key) {
      if (instance && instanceMedia && !sameInstance) return null
      // serverBase comes from Rust, including its complete loopback/TLS validation.
      reference = `m/${key}`
    } else {
      if (url.protocol !== 'https:' || url.port || !scope.allowedImageHosts.includes(url.hostname)) return null
      reference = `h/${url.hostname}${url.pathname}`
    }
    return convertFileSrc(`${scope.spaceId}/${reference}`, 'skillhub-media')
  } catch { return null }
}

export function useMediaUrl(value: string | null | undefined, croppedPreview?: string, instanceMedia?: SpaceHandle | null): string | null {
  const scope = useMediaContext()
  // Only the in-memory crop format may skip the remote media policy.
  if (croppedPreview && /^data:image\/(?:jpeg|png|webp);base64,[a-z0-9+/]+={0,2}$/i.test(croppedPreview)) return croppedPreview
  return mediaUrl(value, scope, instanceMedia)
}
