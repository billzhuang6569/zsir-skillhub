import { useRef, useState, type RefObject } from 'react'
import { t, useI18n } from '../lib/i18n.js'
import { notifyEnvReadinessChanged } from '../lib/env-readiness.js'
import { shareUnifiedKey, unshareUnifiedKey, type UnifiedKey, type UnifiedKeyContext } from '../lib/tauri.js'
import { keyError } from '../lib/unified-keys.js'
import { useStore } from '../store/index.js'
import AnchoredPopover from './AnchoredPopover.js'
import { Icon } from './Icon.js'
import { TeamAvatar } from './TeamSwitcher.js'

type Props = {
  anchor: RefObject<HTMLButtonElement>
  item: UnifiedKey
  isCurrent: () => boolean
  saveContext: Pick<UnifiedKeyContext, 'space' | 'accountUserId'>
  onClose: () => void
  onRefresh: () => void
  onManagePeople: () => void
}

export default function KeyTeamShare({ anchor, item, isCurrent, saveContext, onClose, onRefresh, onManagePeople }: Props) {
  useI18n()
  const teams = useStore(state => state.teams)
  const [query, setQuery] = useState('')
  const [changes, setChanges] = useState(new Map<string, boolean>())
  const [applied, setApplied] = useState(new Map<string, string | null>())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const flight = useRef(false)
  const grants = new Map(item.grants.flatMap(grant => grant.team ? [[grant.team.id, grant.id] as const] : []))
  for (const [teamId, grantId] of applied) {
    if (grantId) grants.set(teamId, grantId)
    else grants.delete(teamId)
  }
  const names = new Map(teams.map(team => [team.id, team.name]))
  for (const grant of item.grants) {
    if (grant.team && !names.has(grant.team.id)) names.set(grant.team.id, grant.team.name)
  }
  const visible = [...names].filter(([, name]) => name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
    .sort(([a], [b]) => Number(grants.has(b)) - Number(grants.has(a)))
  const added = [...changes].filter(([id, desired]) => desired && !grants.has(id))
  const removed = [...changes].filter(([id, desired]) => !desired && grants.has(id))
  const remaining = grants.size + added.length - removed.length
  const close = (): void => { if (!flight.current) onClose() }
  const save = async (): Promise<void> => {
    if (flight.current || !isCurrent()) return
    flight.current = true
    setBusy(true)
    setError(null)
    let changed = false
    try {
      // Commit removals first. If one request fails, keep its edit and subsequent edits for retry.
      for (const [teamId, desired] of [...removed, ...added]) {
        if (!isCurrent()) throw new Error(t('Account or space switched. Return to the original space and retry.'))
        const { space, accountUserId } = saveContext
        let grantId: string | null = null
        if (desired) grantId = (await shareUnifiedKey(space, accountUserId, item.keyId, { teamId })).id
        else await unshareUnifiedKey(space, accountUserId, item.keyId, grants.get(teamId)!)
        changed = true
        setApplied(current => new Map(current).set(teamId, grantId))
        setChanges(current => { const next = new Map(current); next.delete(teamId); return next })
      }
      if (isCurrent()) { onClose(); anchor.current?.focus({ preventScroll: true }) }
    } catch (cause: unknown) {
      if (isCurrent()) setError(keyError(cause))
    } finally {
      if (changed && isCurrent()) { notifyEnvReadinessChanged(); onRefresh() }
      flight.current = false
      setBusy(false)
    }
  }
  const dirty = added.length + removed.length > 0
  return <AnchoredPopover anchor={anchor} align="end" className="key-share-popover" onClose={close}>
    <div role="dialog" aria-modal="false" aria-label={t('Share this value')} aria-busy={busy} onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); if (!busy) anchor.current?.focus({ preventScroll: true }) }
    }}>
      <div className="key-share-heading"><Icon name="share" size={14} /><strong>{t('Share with')}</strong><code title={item.envName}>{item.envName}</code></div>
      <label className="key-share-search"><Icon name="search" size={14} /><input type="search" autoFocus aria-label={t('Search teams')} placeholder={t('Search teams')} value={query} onChange={event => setQuery(event.target.value)} /></label>
      <div className="key-share-teams">
        {visible.map(([id, name]) => {
          const team = teams.find(team => team.id === id)
          return <label key={id}>
            {team ? <TeamAvatar team={team} /> : <Icon name="users" size={13} />}
            <span className="key-share-team-name" title={name}>{name}</span>
            <input type="checkbox" checked={changes.get(id) ?? grants.has(id)} disabled={busy || !team && !grants.has(id)} onChange={event => {
              const checked = event.currentTarget.checked
              setChanges(current => new Map(current).set(id, checked))
            }} />
          </label>
        })}
        {!visible.length && <p>{t('No matching teams')}</p>}
      </div>
      {error && <div className="banner banner-error" role="alert">{error}</div>}
      <footer>
        <span aria-live="polite">{dirty ? [added.length ? t('Add {count}', { count: added.length }) : '', removed.length ? t('Remove {count}', { count: removed.length }) : ''].filter(Boolean).join(' · ') : grants.size === 1 ? t('Shared with 1 team') : grants.size ? t('Shared with {count} teams', { count: grants.size }) : t('Only you can use this key by default.')}</span>
        <button type="button" className="btn btn-primary btn-sm" disabled={!dirty || busy} onClick={() => { void save() }}>{busy ? t('Saving…') : !remaining && removed.length ? t('Revoke all') : t('Save')}</button>
      </footer>
      <button type="button" className="link-button key-share-people" disabled={dirty || busy} onClick={onManagePeople}>{t('Manage direct shares')}</button>
    </div>
  </AnchoredPopover>
}
