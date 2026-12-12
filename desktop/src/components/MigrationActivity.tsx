import MotionPresence, { MotionSurface } from './MotionPresence.js'
import { createPortal } from 'react-dom'
import { t, useI18n } from '../lib/i18n.js'
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { listen } from '@tauri-apps/api/event'
import { migrationCancel, migrationList, migrationReport, migrationRun, migrationSetChoices, type MigrationStatus } from '../lib/tauri.js'
import { acceptsMigrationProgress, migrationCounts, migrationReason, migrationResultReason, migrationState, migrationSummary, unfinishedMigration, type MigrationProgress } from '../lib/migration-ui.js'
import { useStore } from '../store/index.js'
import { LIBRARY_ENTRIES_CHANGED_EVENT } from '../lib/library-sync.js'
import { MigrationPrecheck } from './MigrationDialog.js'
import FocusTrapDialog from './FocusTrapDialog.js'
import './MigrationDialog.css'

type Activity = {
  records: MigrationStatus[]; error: string | null; busy: boolean
  refresh: () => Promise<void>; run: (status: MigrationStatus) => Promise<void>
  cancel: (status: MigrationStatus) => Promise<void>; showReport: (status: MigrationStatus) => void
}
const MigrationContext = createContext<Activity | null>(null)
export function useMigrationActivity(): Activity {
  const value = useContext(MigrationContext)
  if (!value) throw new Error(t("MigrationProvider missing"))
  return value
}
export function MigrationProvider({ children }: { children: ReactNode }) {
  useI18n()
  const space = useStore(state => state.activeSpace)
  const pending = useStore(state => state.spacePending)
  const userId = useStore(state => state.currentUser?.id)
  const [records, setRecords] = useState<MigrationStatus[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const actionBusy = useRef(false)
  const [report, setReport] = useState<MigrationStatus | null>(null)
  const [precheck, setPrecheck] = useState<MigrationStatus | null>(null)
  const [dismissed, setDismissed] = useState(false)
  const reported = useRef(new Set<string>())
  const identity = JSON.stringify([space, userId, pending])
  const identityRef = useRef(identity)
  identityRef.current = identity
  const refresh = useCallback(async (): Promise<void> => {
    if (!space || !userId || pending || space.spaceId === 'local') return
    try {
      const list = await migrationList()
      if (identityRef.current === identity) { setRecords(list); setError(null) }
    } catch { if (identityRef.current === identity) setError(t("Could not load migration history. Please try again")) }
  }, [identity, space, userId, pending])
  useEffect(() => {
    setRecords([]); setReport(null); setPrecheck(null); setDismissed(false); setError(null)
    let disposed = false
    let unlisten: (() => void) | undefined
    const receive = (event: MigrationProgress): void => {
      const current = useStore.getState()
      if (disposed || !acceptsMigrationProgress(event, current.activeSpace, current.currentUser?.id, current.spacePending)) return
      void refresh()
      if (['completed', 'cancelled'].includes(event.state) && !reported.current.has(event.localMigrationId)) {
        reported.current.add(event.localMigrationId)
        // Imported entries and their downloads land after the list was loaded.
        window.dispatchEvent(new Event(LIBRARY_ENTRIES_CHANGED_EVENT))
        void migrationReport(event.localMigrationId).then(value => {
          if (!disposed && identityRef.current === identity) setReport(value)
        }).catch(() => { if (!disposed) setError(t("Could not load the migration report. Try again in Sync & Migration")) })
      }
    }
    void listen<MigrationProgress>('migration-progress', event => receive(event.payload)).then(stop => {
      if (disposed) stop(); else unlisten = stop
    }).catch(() => { if (!disposed) setError(t("Progress notifications are unavailable. Refresh migration history")) })
    void refresh()
    const changed = (): void => { void refresh() }
    window.addEventListener('skillhub-migration-refresh', changed)
    // Also catches a native run that continued while the WebView reloaded.
    const timer = window.setInterval(changed, 2000)
    return () => { disposed = true; unlisten?.(); window.clearInterval(timer); window.removeEventListener('skillhub-migration-refresh', changed) }
  }, [identity, refresh])
  const action = async (work: () => Promise<void>): Promise<void> => {
    if (actionBusy.current) return
    actionBusy.current = true; setBusy(true); setError(null)
    try { await work(); await refresh() }
    catch { if (identityRef.current === identity) setError(t("Could not complete the action. Please try again; completed items will be kept")) }
    finally { actionBusy.current = false; setBusy(false) }
  }
  const run = async (status: MigrationStatus): Promise<void> => {
    if (status.state === 'awaitingChoice') { setPrecheck(status); return }
    await action(async () => { await migrationRun(status.localMigrationId); setDismissed(false) })
  }
  const cancel = async (status: MigrationStatus): Promise<void> => action(async () => {
    await migrationCancel(status.localMigrationId)
    const result = await migrationReport(status.localMigrationId)
    if (identityRef.current === identity && result.state === 'cancelled') setReport(result)
  })
  const activity: Activity = { records, error, busy, refresh, run, cancel, showReport: status => {
    void action(async () => {
      const result = await migrationReport(status.localMigrationId)
      if (identityRef.current === identity) setReport(result)
    })
  } }
  const current = records.find(item => item.state === 'running') ?? records.find(unfinishedMigration)
  return <MigrationContext.Provider value={activity}>
    {children}
    <MotionPresence>{!pending && current && !dismissed && createPortal(<MotionSurface><aside className="migration-notice" aria-label={t("Migration notification")}>
      <MigrationStatusRow status={current} />
      <button className="btn btn-ghost btn-sm" onClick={() => setDismissed(true)}>{t("Dismiss")}</button>
    </aside></MotionSurface>, document.body)}</MotionPresence>
    <MotionPresence>{report && <FocusTrapDialog className="modal-layer" label={t("Migration report")} onEscape={() => setReport(null)}>
      <div className="modal-card migration-dialog">
        <div className="modal-head"><h2>{t("Migration report")}</h2></div>
        <p className="inline-status">{migrationState(report.state)} · {migrationSummary(report)}{report.lastError && ` · ${migrationReason(report.lastError)}`}</p>
        <p className="connection-caption">{t("Pending changes")} {migrationCounts(report).pendingDelta}{t(": Changes made to the original account after the snapshot were not migrated")}</p>
        <div className="migration-scroll">
          {report.items.map(item => <div className="migration-report-item" key={item.id}>
            <b>{item.name}</b> · {migrationState(item.state)}
            {migrationResultReason(item) && <p className="connection-caption">{migrationResultReason(item)}</p>}
            {item.pendingDelta && <p className="connection-caption">{migrationReason('PENDING_DELTA')}</p>}
            {item.warnings.some(code => code === 'AVATAR_SKIPPED') && <p className="connection-caption">{t("Avatar skipped:")} {migrationReason('AVATAR_SKIPPED')} ({item.warnings.filter(code => code === 'AVATAR_SKIPPED').length})</p>}
            {item.avatars.filter(avatar => avatar.status === 'skipped').map(avatar => <p className="connection-caption" key={avatar.id}>{t("Avatar skipped:")} {migrationReason(avatar.code ?? 'AVATAR_STYLE_UNAVAILABLE')}</p>)}
          </div>)}
          <div className="migration-report-item"><b>{t("Personal keys")}</b>
            {!report.keys.length ? <p className="connection-caption">{t("Not selected for copying")}</p> : report.keys.map(key => <p className="connection-caption" key={key.name}>
              {key.name} · {!report.keysDone ? t("Incomplete") : report.keyResults.find(result => result.name === key.name)?.status === 'copied' ? t("Copied") : report.keyResults.find(result => result.name === key.name)?.status === 'skipped' ? t("Skipped (name already exists)") : t("Processed")}
              {key.conflict.action === 'rename' && t(" · New name: {name}", { name: key.conflict.name })}
            </p>)}
          </div>
        </div>
        <div className="modal-actions"><button className="btn btn-primary" onClick={() => setReport(null)}>{t("Close")}</button></div>
      </div>
    </FocusTrapDialog>}</MotionPresence>
    {precheck && <MigrationPrecheck status={precheck} switching={false} onCancel={() => setPrecheck(null)} onConfirm={async (items, keys) => {
      await migrationSetChoices(precheck.localMigrationId, { items, keys })
      await migrationRun(precheck.localMigrationId)
      setPrecheck(null); setDismissed(false); await refresh()
    }} />}
  </MigrationContext.Provider>
}

export function MigrationStatusRow({ status }: { status: MigrationStatus }) {
  useI18n()
  const { run, cancel, showReport, error, busy } = useMigrationActivity()
  const count = migrationCounts(status)
  const running = status.state === 'running'
  const next = status.items.find(item => item.state === 'submitting') ?? status.items.find(item => item.state === 'pending')
  return <div>
    <div className="settings-row-info"><b>{running ? t("Migrating Skills") : unfinishedMigration(status) ? t("Migration incomplete") : migrationState(status.state)}</b>
      <span role="status">{running ? `${count.done}/${status.items.length} · ${next?.name ?? t("Preparing data")}` : migrationSummary(status)}</span>
      {!running && status.lastError && <span>{migrationReason(status.lastError)}</span>}
    </div>
    {running && <progress className="migration-progress" max={Math.max(status.items.length, 1)} value={count.done} aria-label={t("Migration progress")} />}
    <div className="migration-actions">
      {!running && unfinishedMigration(status) && <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => void run(status)}>{t("Continue")}</button>}
      <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => showReport(status)}>{t("View report")}</button>
      {(running || unfinishedMigration(status)) && <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void cancel(status)}>{running ? t("Cancel") : t("Abandon")}</button>}
    </div>
    {error && <p className="inline-status" role="alert">{error}</p>}
  </div>
}

export default function MigrationSettings() {
  useI18n()
  const space = useStore(state => state.activeSpace)
  const userId = useStore(state => state.currentUser?.id)
  const pending = useStore(state => state.spacePending)
  const { records, error, refresh } = useMigrationActivity()
  const [choosing, setChoosing] = useState(false)
  const [source, setSource] = useState('official')
  const [address, setAddress] = useState('')
  const latest = records[0]
  const unfinished = records.filter(item => unfinishedMigration(item) && item.localMigrationId !== latest?.localMigrationId)
  return <>
    <div className="settings-row"><div className="settings-row-info">
      <b>{t("Migrate Skills from another server")}</b><span>{space?.spaceId === 'local' ? t("Connect to a server to migrate local Skills") : t("Copy Skills while keeping the original account’s data.")}</span>
    </div>{space?.spaceId !== 'local' && <button className="btn btn-ghost btn-sm" disabled={!userId || pending} onClick={() => setChoosing(true)}>{t("Choose source")}</button>}</div>
    {latest && <div className="settings-row"><MigrationStatusRow status={latest} /></div>}
    {unfinished.map(item => <div className="settings-row" key={item.localMigrationId}><MigrationStatusRow status={item} /></div>)}
    {!latest && error && <div className="settings-row"><span className="inline-status" role="alert">{error}</span><button className="btn btn-ghost btn-sm" onClick={() => void refresh()}>{t("Retry")}</button></div>}
    <MotionPresence>{choosing && <FocusTrapDialog className="modal-layer" label={t("Choose migration source")} onEscape={() => setChoosing(false)}>
      <div className="modal-card migration-dialog">
        <div className="modal-head"><h2>{t("Choose migration source")}</h2></div>
        <label><input type="radio" name="migration-source" checked={source === 'official'} onChange={() => setSource('official')} />{t("Official YiTan server")}</label>
        <label><input type="radio" name="migration-source" checked={source === 'selfhost'} onChange={() => setSource('selfhost')} />{t("Another self-hosted server")}</label>
        {source === 'selfhost' && <input className="form-input" aria-label={t("Source server address")} placeholder="http://127.0.0.1:3001" value={address} onChange={event => setAddress(event.target.value)} />}
        <label><input type="radio" name="migration-source" checked={source === 'local'} onChange={() => setSource('local')} />{t("Skills on this computer")}</label>
        <div className="modal-actions">
          <button className="btn btn-ghost" onClick={() => setChoosing(false)}>{t("Cancel")}</button>
          <button className="btn btn-primary" disabled={source === 'selfhost' && !address.trim()} onClick={() => {
            setChoosing(false)
            window.dispatchEvent(new CustomEvent('skillhub-connect-server', { detail: { target: source === 'selfhost' ? address.trim() : source, report: null, migrationSource: true } }))
          }}>{t("Continue")}</button>
        </div>
      </div>
    </FocusTrapDialog>}</MotionPresence>
  </>
}
