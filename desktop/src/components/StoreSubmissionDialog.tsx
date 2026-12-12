import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useStore, type LocalSkill } from '../store/index.js'
import { getSkillEnvSourcePolicy, listVaultKeys, putTeamKey } from '../lib/tauri.js'
import { linkedStoreKeys, type LinkedStoreKey } from '../lib/store-key-sharing.js'
import { t, useI18n } from '../lib/i18n.js'
import { userMessage } from '../lib/user-message.js'
import FocusTrapDialog from './FocusTrapDialog.js'
import AnchoredPopover from './AnchoredPopover.js'
import MotionPresence from './MotionPresence.js'
import { SkillAvatarIcon } from './SkillAvatarIcon.js'
import { Switch } from './Switch.js'
import { Icon } from './Icon.js'
import { toast } from './Toast.js'
import './StoreSubmissionDialog.css'

export type StoreRelease = { id: string; version: string; createdAt?: string; changelog?: string | null }
type Props = {
  skill: LocalSkill; versions: StoreRelease[]; selectedVersionId: string; onVersionChange: (id: string) => void
  note: string; onNoteChange: (value: string) => void; busy: boolean; error: string | null
  onSubmit: () => Promise<boolean>; onClose: () => void; children?: ReactNode; disabled?: boolean; noteLocked?: boolean
}

export default function StoreSubmissionDialog({ skill, versions, selectedVersionId, onVersionChange, note, onNoteChange, busy, error, onSubmit, onClose, children, disabled, noteLocked }: Props) {
  useI18n()
  const teams = useStore(s => s.teams)
  const userId = useStore(s => s.currentUser?.id)
  const space = useStore(s => s.activeSpace)
  const [keys, setKeys] = useState<LinkedStoreKey[]>([])
  const [share, setShare] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const [teamId, setTeamId] = useState(teams[0]?.id ?? '')
  const [menu, setMenu] = useState(false)
  const [sharing, setSharing] = useState(false)
  const submitting = useRef(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const locked = busy || sharing
  const version = versions.find(item => item.id === selectedVersionId)
  const hasKeys = keys.length > 0 && teams.length > 0
  const targetTeam = teams.find(team => team.id === teamId)
  const identityCurrent = (): boolean => {
    const current = useStore.getState()
    return Boolean(userId && space && current.currentUser?.id === userId && current.activeSpace?.spaceId === space.spaceId && current.activeSpace?.generation === space.generation)
  }
  useEffect(() => {
    let active = true
    setKeys([]); setShare(false); setSelected([])
    if (userId && space && teams.length) void Promise.all([getSkillEnvSourcePolicy(skill.marketplaceLocalId ?? skill.id, userId), listVaultKeys(userId)]).then(([rows, vault]) => {
      if (!active || !identityCurrent()) return
      const linked = linkedStoreKeys(rows, vault)
      setKeys(linked); setSelected(linked.map(key => key.id))
    }).catch(() => { /* Unverified bindings never offer sharing. */ })
    return () => { active = false }
  }, [skill.id, userId, space?.spaceId, space?.generation, teams.length])
  const submit = async (): Promise<void> => {
    if (submitting.current || locked || !identityCurrent()) return
    submitting.current = true; setSharing(true)
    try {
      if (!await onSubmit()) return
      const failures: string[] = []
      if (share && hasKeys && targetTeam) {
        for (const key of keys.filter(item => selected.includes(item.id))) {
          try {
            if (!identityCurrent() || !useStore.getState().teams.some(team => team.id === targetTeam.id)) throw new Error(t('Account or team changed.'))
            await putTeamKey(targetTeam.id, key.key, userId!, key.variant)
          } catch (reason: unknown) { failures.push(`${key.env}: ${userMessage(reason)}`) }
        }
      }
      if (failures.length) toast(t('Store submission succeeded. Some keys could not be shared: {details}', { details: failures.join('; ') }), 'warn')
      onClose()
    } finally { submitting.current = false; setSharing(false) }
  }
  const pickVersion = (id: string): void => { onVersionChange(id); setMenu(false); trigger.current?.focus() }
  return <FocusTrapDialog className="modal-layer above-sheet store-submit-layer" label={t('Submit to Store')} onEscape={() => { if (menu) { setMenu(false); trigger.current?.focus() } else if (!locked) onClose() }} escapeDisabled={locked}>
    <div className="modal-card submit-store-modal">
      <div className="modal-head"><div><span className="eyebrow">{t('Skill Store')}</span><h2>{t('Submit to Store')}</h2></div><button type="button" className="ico-btn sm" aria-label={t('Close')} disabled={locked} onClick={onClose}><Icon name="x" size={13} /></button></div>
      <div className="ss-preview-card"><span className="ss-preview-av"><SkillAvatarIcon avatarUrl={skill.avatarUrl} size={40} /></span><div className="ss-preview-main"><div className="ss-preview-top"><b>{skill.displayName || skill.name}</b><span className="chip mono">v{version?.version ?? skill.version}</span></div><div className="ss-preview-sub"><span className="mono">{skill.name}</span>{skill.envDeps.length > 0 && <span className="ss-key-pill"><Icon name="key-round" size={10} /><span className="mono">{skill.envDeps.map(key => key.key).join(', ')}</span></span>}</div></div><div className="ss-preview-right"><span className="chip">{t('Review required')}</span></div></div>
      <div className="ss-field"><div className="ss-field-head"><label id="ss-version-label">{t('Release Version')}</label><span className="ss-field-meta">{t('Immutable snapshot of selected version')}</span></div>
        <button ref={trigger} type="button" className="ss-ver-trigger" aria-labelledby="ss-version-label" aria-haspopup="listbox" aria-expanded={menu} disabled={locked} onClick={() => setMenu(!menu)} onKeyDown={event => { if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setMenu(true) } }}><span className="ss-ver-trigger-l"><b className="mono">v{version?.version ?? skill.version}</b>{version?.id === versions[0]?.id && <span className="chip">{t('Latest')}</span>}<span className="ss-ver-note">{version?.changelog}</span></span><span className="ss-ver-trigger-r"><span className="mono">{version?.createdAt ? new Date(version.createdAt).toLocaleDateString() : ''}</span><Icon name="chevron-down" size={14} /></span></button>
        <MotionPresence>{menu && <AnchoredPopover anchor={trigger} className="ss-ver-menu open" onClose={() => setMenu(false)}><div role="listbox" aria-labelledby="ss-version-label" onKeyDown={event => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') { event.preventDefault(); const options = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]')], index = options.indexOf(document.activeElement as HTMLButtonElement), next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length; options[next]?.focus() }
        }}>{versions.map((item, index) => <button type="button" key={item.id} role="option" aria-selected={item.id === selectedVersionId} autoFocus={item.id === selectedVersionId} className={`ss-ver-opt${item.id === selectedVersionId ? ' selected' : ''}`} onClick={() => pickVersion(item.id)}><span className="ss-ver-opt-l"><b className="mono">v{item.version}</b>{index === 0 && <span className="chip">{t('Latest')}</span>}<span className="ss-ver-note">{item.changelog}</span></span><span className="ss-ver-opt-r"><span>{item.createdAt ? new Date(item.createdAt).toLocaleDateString() : ''}</span><span className="ss-ver-opt-chk">{item.id === selectedVersionId && <Icon name="check" size={13} />}</span></span></button>)}</div></AnchoredPopover>}</MotionPresence>
      </div>
      {children}
      <div className="ss-field"><div className="ss-field-head"><label htmlFor="ss-note">{t('Review Notes')}</label><span className="ss-field-meta">{note.length}/300</span></div><textarea id="ss-note" className="ss-textarea" rows={4} maxLength={300} disabled={locked} readOnly={noteLocked} value={note} onChange={event => onNoteChange(event.target.value)} placeholder={t('Describe what this skill does, when to use it, and how to test it')} /></div>
      {hasKeys && <div className="ss-keys-box"><div className="ss-keys-head"><div className="ss-keys-head-l"><span className="ss-keys-ico"><Icon name="key-round" size={14} /></span><div className="ss-keys-head-copy"><b>{t('Also share linked keys with a team')}</b><span>{t('Only shared with the selected team, never published to Store.')}</span></div></div><Switch checked={share} disabled={locked} onChange={setShare} aria-label={t('Also share linked keys with a team')} /></div>
        {share && <div className="ss-keys-list">{keys.map(key => <label key={key.id} className={`ss-key-row${selected.includes(key.id) ? ' is-on' : ''}`}><span className="ss-key-row-l"><input type="checkbox" checked={selected.includes(key.id)} disabled={locked} onChange={event => setSelected(value => event.target.checked ? [...value, key.id] : value.filter(id => id !== key.id))} /><span className="ss-key-row-name mono">{key.env}{key.label ? ` · ${key.label}` : ''}</span></span><span className="ss-key-row-meta">{t('Personal vault · Ready')}</span></label>)}<div className="ss-keys-team-row"><span>{t('Target team')}</span><div className="ss-keys-team-pills">{teams.map(team => <button type="button" key={team.id} className={`ss-team-pill${team.id === teamId ? ' active' : ''}`} aria-pressed={team.id === teamId} disabled={locked} onClick={() => setTeamId(team.id)}>{team.name}</button>)}</div></div></div>}
      </div>}
      {error && <div className="banner banner-error" role="alert">{error}</div>}
      <div className="modal-actions"><button type="button" className="btn btn-ghost" disabled={locked} onClick={onClose}>{t('Cancel')}</button><button type="button" className="btn btn-obsidian ss-submit-btn" disabled={locked || disabled || !selectedVersionId || !note.trim() || (share && hasKeys && (!selected.length || !targetTeam))} onClick={() => void submit()}>{locked ? t('Submitting…') : t('Submit for Review')}<Icon name="arrow-up-right" size={13} /></button></div>
    </div>
  </FocusTrapDialog>
}
