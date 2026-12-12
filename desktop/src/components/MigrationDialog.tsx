import { t, useI18n } from '../lib/i18n.js'
import { useEffect, useRef, useState } from 'react'
import { listen } from '@tauri-apps/api/event'
import { authState, migrationCancel, migrationKeyNames, migrationSetChoices, migrationSnapshotBegin,
  type MigrationItemChoice, type MigrationKeyChoice, type MigrationKeyName, type MigrationStatus, type SpaceHandle } from '../lib/tauri.js'
import type { SpaceCommitChoice } from '../lib/spaces.js'
import { copyName, defaultMigrationChoices, migrationCategory, migrationChoiceError, migrationCounts,
  migrationGroup, migrationKeyError, migrationKeys, migrationReason, migrationState, migrationCommitChoice, migrationSnapshotError, migrationAvatarSkipped, type MigrationProgress } from '../lib/migration-ui.js'
import FocusTrapDialog from './FocusTrapDialog.js'
import MotionPresence from './MotionPresence.js'
import './MigrationDialog.css'

export function MigrationPrecheck({ status, switching, onConfirm, onCancel, externalError }: {
  status: MigrationStatus; switching: boolean
  externalError?: string
  onConfirm: (items: MigrationItemChoice[], keys: MigrationKeyChoice[]) => Promise<void>
  onCancel: () => void
}) {
  useI18n()
  const [choices, setChoices] = useState(() => defaultMigrationChoices(status))
  const [copyKeys, setCopyKeys] = useState(false)
  const [names, setNames] = useState<MigrationKeyName[] | null>(null)
  const [keys, setKeys] = useState<MigrationKeyChoice[]>([])
  const [error, setError] = useState<string | null>(null)
  const [keyError, setKeyError] = useState(false)
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  const count = migrationCounts(status)
  useEffect(() => {
    if (!copyKeys) return
    let active = true
    setKeyError(false)
    void migrationKeyNames(status.localMigrationId).then(value => { if (active) setNames(value) })
      .catch(() => { if (active) setKeyError(true) })
    return () => { active = false }
  }, [copyKeys, status.localMigrationId])
  const selectedKeys = migrationKeys(copyKeys, keys)
  const invalid = choices.map(choice => migrationChoiceError(choice, status.items.find(item => item.id === choice.id)!)).find(Boolean)
    ?? migrationKeyError(selectedKeys)
  const setChoice = (choice: MigrationItemChoice): void => setChoices(current => current.map(item => item.id === choice.id ? choice : item))
  const setKey = (key: MigrationKeyChoice): void => setKeys(current => current.map(item => item.name === key.name ? key : item))
  const submit = async (): Promise<void> => {
    if (savingRef.current || invalid) return
    savingRef.current = true
    setSaving(true); setError(null)
    try { await onConfirm(choices, selectedKeys) }
    catch { setError(t("Could not save migration choices. Please try again")) }
    finally { savingRef.current = false; setSaving(false) }
  }
  return <FocusTrapDialog className="modal-layer migration-dialog-layer" label={t("Review migration")} onEscape={onCancel} escapeDisabled={saving}>
    <div className="modal-card migration-dialog">
      <div className="modal-head"><div><span className="eyebrow">{t("Account and data")}</span><h2>{t("Review migration")}</h2></div></div>
      <p className="inline-status" role="status">{t("Ready")} {count.ready} {t("· skipped")} {count.skipped} {t("· Conflicts")} {count.conflicts} {t("· Over quota")} {count.overQuota} {t("· Pending changes")} {count.pendingDelta}</p>
      <p className="connection-caption">{t("Destination limits: active Skills:")} {String(status.limits.skills ?? 'Unlimited')} {t("(total records including trash:")} {String(status.limits.skillRecords ?? 'Unlimited')}{t(") · Package storage:")} {typeof status.limits.packageStorageBytes === 'number' ? t("{value} MiB", { value: Math.round(status.limits.packageStorageBytes / 1024 / 1024) }) : t("Unlimited")} {t("· Avatars:")} {status.limits.avatarCount == null ? t("Unlimited") : t("Up to {value}", { value: String(status.limits.avatarCount) })}</p>
      <div className="migration-scroll">
        {[{ value: 'My Skill', label: t("My Skills") }, { value: 'Store install', label: t("Store installs") }, { value: 'Team share', label: t("Team shares") }].map(({ value: group, label }) => {
          const items = status.items.filter(item => migrationGroup(item) === group)
          if (!items.length) return null
          return <section key={group} aria-label={label}><p className="settings-label">{label}</p><div className="settings-group">
            {items.map(item => {
              const choice = choices.find(choice => choice.id === item.id)
              const conflict = item.precheck?.status === 'conflict' || item.state === 'awaitingChoice'
              return <div className="migration-item" key={item.id}>
                <div className="settings-row"><div className="settings-row-info"><b>{item.name}</b>
                  <span>{migrationCategory(item)} {t("· Avatars:")} {item.avatarCount}</span>
                  <span>{migrationState(item.state)}{(item.reason || item.precheck?.reason) && ` · ${migrationReason(item.reason || item.precheck?.reason || '')}`}</span>
                  {item.pendingDelta && <span>{migrationReason('PENDING_DELTA')}</span>}
                  {migrationAvatarSkipped(item) > 0 && <span>{t("Avatars skipped:")} {migrationAvatarSkipped(item)}</span>}
                </div></div>
                {conflict && choice && <fieldset className="migration-choices" disabled={saving}>
                  <legend className="connection-caption">{item.name} {t("options")}</legend>
                  <label><input type="radio" name={`choice-${item.id}`} checked={choice.action === 'skip'} onChange={() => setChoice({ id: item.id, action: 'skip' })} />{t("Skip")}</label>
                  {item.category !== 'reacquire' && <>
                    <label><input type="radio" name={`choice-${item.id}`} checked={choice.action === 'copy'} onChange={() => setChoice({ id: item.id, action: 'copy', targetName: copyName(item.name) })} />{t("Keep a copy")}</label>
                    {choice.action === 'copy' && <input className="form-input" aria-label={t("{name} destination name", { name: item.name })} value={choice.targetName ?? copyName(item.name)} onChange={event => setChoice({ id: item.id, action: 'copy', targetName: event.target.value })} />}
                    <label><input type="radio" name={`choice-${item.id}`} disabled={!item.precheck?.existingSkillId} checked={choice.action === 'map'} onChange={() => { if (item.precheck?.existingSkillId) setChoice({ id: item.id, action: 'map', mapToSkillId: item.precheck.existingSkillId }) }} />{t("Map to existing Skill")}</label>
                    <span className="connection-caption">{t("Treat as the same Skill without importing content")}</span>
                  </>}
                </fieldset>}
              </div>
            })}
          </div></section>
        })}
        {!status.items.length && <p className="connection-caption">{t("No Skills to migrate.")}</p>}
        <section className="migration-keys">
          <label><input type="checkbox" checked={copyKeys} disabled={saving} onChange={event => setCopyKeys(event.target.checked)} />{t("Also copy personal keys")}</label>
          <p className="connection-caption">{t("Keys are copied locally; the server cannot access their values. Reauthorization is required on first use.")}</p>
          {copyKeys && <>
            {keyError ? <p role="alert">{t("Could not load key names. Uncheck the option and try again.")}</p> : names === null ? <p role="status">{t("Loading key names…")}</p> : !names.length ? <p className="connection-caption">{t("The source space has no personal keys.")}</p> : names.map(key => {
              const selected = keys.find(item => item.name === key.name)
              return <div className="migration-key" key={key.name}>
                <label><input type="checkbox" disabled={saving} checked={!!selected} onChange={event => setKeys(current => event.target.checked ? [...current, { name: key.name, conflict: { action: 'skip' } }] : current.filter(item => item.name !== key.name))} />{key.name} <span className="connection-caption">{t("Authorized for")} {key.authorizedSkillCount} {key.authorizedSkillCount === 1 ? t("Skill") : t("Skills")}{key.conflict ? t(" · A key with this name already exists in the destination") : ''}</span></label>
                {selected && key.conflict && <div className="migration-key-actions">
                  <select className="form-input" disabled={saving} aria-label={t("{name} name conflict action", { name: key.name })} value={selected.conflict.action} onChange={event => {
                    const action = event.target.value
                    setKey({ name: key.name, conflict: action === 'rename' ? { action, name: `${key.name.slice(0, 98)}_2` } : { action: action === 'overwrite' ? 'overwrite' : 'skip' } })
                  }}><option value="skip">{t("Skip")}</option><option value="overwrite">{t("Overwrite")}</option><option value="rename">{t("Rename")}</option></select>
                  {selected.conflict.action === 'rename' && <input className="form-input" disabled={saving} aria-label={t("{name} new name", { name: key.name })} value={selected.conflict.name} onChange={event => setKey({ name: key.name, conflict: { action: 'rename', name: event.target.value } })} />}
                </div>}
              </div>
            })}
          </>}
        </section>
      </div>
      {(invalid || error || externalError) && <p className="inline-status" role="alert">{invalid || error || externalError}</p>}
      <div className="modal-actions">
        <button className="btn btn-ghost" disabled={saving} onClick={onCancel}>{switching ? t("Switch without migrating") : t("Cancel")}</button>
        <button className="btn btn-primary" disabled={saving || !!invalid || copyKeys && (names === null || keyError)} onClick={() => void submit()}>{saving ? t("Saving…") : t("Start migration")}</button>
      </div>
    </div>
  </FocusTrapDialog>
}

type Flow = { source: SpaceHandle; target: SpaceHandle; again: boolean; phase: 'ask' | 'snapshot' | 'precheck'; status?: MigrationStatus; error?: string }
export function useMigrationFlow() {
  const [flow, setFlow] = useState<Flow | null>(null)
  const flowRef = useRef<Flow | null>(null)
  const resolve = useRef<((choice: SpaceCommitChoice) => void) | null>(null)
  const migrationId = useRef<string | null>(null)
  const snapshotId = useRef<string | null>(null)
  const cancelled = useRef(false)
  const mounted = useRef(true)
  const stopListen = useRef<(() => void) | null>(null)
  const update = (next: Flow | null): void => { flowRef.current = next; if (mounted.current) setFlow(next) }
  const finish = (choice: SpaceCommitChoice): void => { update(null); resolve.current?.(choice); resolve.current = null }
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false; cancelled.current = true
      stopListen.current?.()
      if (snapshotId.current) void migrationCancel(snapshotId.current).catch(() => {})
      resolve.current?.('\u53d6\u6d88'); resolve.current = null
    }
  }, [])
  const snapshot = async (input: Flow): Promise<void> => {
    if (flowRef.current?.phase === 'snapshot') return
    cancelled.current = false; snapshotId.current = null
    update({ ...input, phase: 'snapshot', error: undefined })
    try {
      const pending = await authState()
      const target = input.again ? { spaceId: pending.spaceId, generation: pending.generation } : input.target
      const stop = await listen<MigrationProgress>('migration-progress', event => {
        if (event.payload.state !== 'snapshotting' || event.payload.space?.spaceId !== target.spaceId || event.payload.space.generation !== target.generation) return
        snapshotId.current = event.payload.localMigrationId
        if (cancelled.current) void migrationCancel(event.payload.localMigrationId).catch(() => {})
      })
      stopListen.current = stop
      if (!mounted.current) { stop(); return }
      const kind = (input.again ? input.target : input.source).spaceId === 'local' ? 'local' : input.again ? 'candidate' : 'pending'
      const status = await migrationSnapshotBegin(kind, { space: target })
      snapshotId.current = status.localMigrationId
      if (cancelled.current || !mounted.current) {
        await migrationCancel(status.localMigrationId)
        if (input.again) finish('\u53d6\u6d88'); else update({ ...input, phase: 'ask', error: 'Loading canceled. You can switch without migrating or cancel.' })
      } else update({ ...input, phase: 'precheck', status })
    } catch (error: unknown) {
      if (mounted.current) {
        if (input.again && cancelled.current) finish('\u53d6\u6d88')
        else update({ ...input, phase: 'ask', error: cancelled.current ? t("Loading canceled. You can switch without migrating or cancel.") : migrationSnapshotError(error) })
      }
    } finally { stopListen.current?.(); stopListen.current = null }
  }
  const begin = (source: SpaceHandle, target: SpaceHandle, again = false): Promise<SpaceCommitChoice> => {
    migrationId.current = null
    if (!again && (source.spaceId === target.spaceId || target.spaceId === 'local')) return Promise.resolve('\u53ea\u5207\u6362')
    const next: Flow = { source, target, again, phase: 'ask' }
    return new Promise(done => {
      resolve.current = done
      update(next)
      if (again) void snapshot(next)
    })
  }
  const dismissPrecheck = async (): Promise<void> => {
    if (!flow?.status) return
    try { await migrationCancel(flow.status.localMigrationId); finish(flow.again ? '\u53d6\u6d88' : '\u53ea\u5207\u6362') }
    catch { update({ ...flow, error: 'Could not cancel migration. Please try again' }) }
  }
  const dialog = flow?.phase === 'precheck' && flow.status
    ? <MigrationPrecheck key={flow.status.localMigrationId} status={flow.status} switching={!flow.again} externalError={flow.error} onCancel={() => void dismissPrecheck()} onConfirm={async (items, keys) => {
      await migrationSetChoices(flow.status!.localMigrationId, { items, keys })
      migrationId.current = flow.status!.localMigrationId
      snapshotId.current = null
      finish(migrationCommitChoice(flow.again))
    }} />
    : flow ? <FocusTrapDialog className="modal-layer migration-dialog-layer" label={t("Migrate Skills")} onEscape={() => { if (flow.phase !== 'snapshot') finish('\u53d6\u6d88') }} escapeDisabled={flow.phase === 'snapshot'}>
      <div className="modal-card migration-dialog">
        <div className="modal-head"><h2>{flow.phase === 'snapshot' ? t("Loading Skills from the previous account…") : t("Migrate Skills from the previous account to this account?")}</h2></div>
        <p className="modal-copy">{t("Data is copied and retained in the previous account. Accounts, teams, passwords, and team keys are not migrated.")}</p>
        {flow.error && <p className="inline-status" role="alert">{flow.error}</p>}
        <div className="modal-actions">
          {flow.phase === 'snapshot' ? <button className="btn btn-ghost" onClick={() => {
            cancelled.current = true
            if (snapshotId.current) void migrationCancel(snapshotId.current).catch(() => { update({ ...flow, error: 'Cancellation is pending until loading finishes.' }) })
            update({ ...flow, error: 'Canceling…' })
          }}>{t("Cancel")}</button> : <>
            <button className="btn btn-ghost" onClick={() => finish('\u53d6\u6d88')}>{t("Cancel")}</button>
            {!flow.again && <button className="btn btn-ghost" onClick={() => finish('\u53ea\u5207\u6362')}>{t("Switch only")}</button>}
            <button className="btn btn-primary" onClick={() => void snapshot(flow)}>{flow.again ? t("Retry") : t("Migrate and switch")}</button>
          </>}
        </div>
      </div>
    </FocusTrapDialog> : null
  return { begin, migrationId, dialog: <MotionPresence>{dialog}</MotionPresence> }
}
