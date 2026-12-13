import MotionPresence from './MotionPresence.js'
import Collapse from './Collapse.js'
import { t, useI18n } from '../lib/i18n.js'
import { useCallback, useEffect, useRef, useState } from 'react'
import { localStorageOverview, clearStorageCache, operateStorageQuarantine, type StorageAccount, type StorageOverview } from '../lib/tauri.js'
import { useStore } from '../store/index.js'
import { formatBytes } from '../lib/env-backups.js'
import { isWorkspaceBusy, userMessage } from '../lib/user-message.js'
import ConfirmModal from './ConfirmModal.js'
import { Icon } from './Icon.js'
import './LocalStorage.css'

function storageMessage(error: unknown): string {
  if (isWorkspaceBusy(error)) return userMessage(error)
  const message = userMessage(error)
  return /[\u3400-\u9fff]/.test(message) ? t("Storage could not be verified. Your files were kept.") : message
}

export default function LocalStorage() {
  useI18n()
  const space = useStore(state => state.activeSpace)
  const signedIn = useStore(state => Boolean(state.currentUser))
  const [data, setData] = useState<StorageOverview | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [freeId, setFreeId] = useState<string | null>(null)
  const generation = useRef(0)
  const operation = useRef(false)
  const refresh = useCallback(async (): Promise<void> => {
    const request = ++generation.current
    setLoading(true); setError(null)
    try {
      const next = await localStorageOverview()
      if (request === generation.current) setData(next)
    } catch (e: unknown) { if (request === generation.current) setError(storageMessage(e)) }
    finally { if (request === generation.current) setLoading(false) }
  }, [])
  useEffect(() => {
    setData(null); setExpanded(null); setFreeId(null)
    void refresh()
    return () => { generation.current += 1 }
  }, [space?.spaceId, space?.generation, refresh])
  const run = async (action: () => Promise<unknown>): Promise<void> => {
    if (operation.current) return
    operation.current = true
    const request = generation.current
    setBusy(true); setError(null)
    try {
      await action()
      if (request === generation.current) { setFreeId(null); await refresh() }
    } catch (e: unknown) { if (request === generation.current) setError(storageMessage(e)) }
    finally { operation.current = false; setBusy(false) }
  }
  const clean = data?.verifiedCleanable ?? 0
  const quarantine = data?.quarantined ?? 0
  const sumBy = (status: StorageAccount['status']): number => (data?.accounts ?? []).filter(account => account.status === status).reduce((sum, account) => sum + account.bytes, 0)
  const buckets = [
    { key: 'current', label: t("Current account"), bytes: sumBy('in_use') },
    { key: 'clean', label: t("Verified cleanable"), bytes: clean },
    { key: 'protected', label: t("Protected · unsynced"), bytes: sumBy('protected') },
    { key: 'guest', label: t("Guest space"), bytes: sumBy('guest') },
    { key: 'quarantine', label: t("Quarantine"), bytes: quarantine },
  ].filter(bucket => bucket.bytes > 0)
  const freeable = clean + quarantine
  const freeDetail = [clean > 0 ? t("{value} verified cleanable", { value: formatBytes(clean) }) : '', quarantine > 0 ? t("{value} in quarantine · restorable 14d", { value: formatBytes(quarantine) }) : ''].filter(Boolean).join(' · ') || t("Only protected data on this device")
  return <section className="settings-group local-storage" aria-label={t("Local Storage")} aria-busy={loading || busy}>
    <div className="storage-head">
      <div className="storage-head-top">
        <div className="storage-total">
          <div className="storage-total-num"><b>{formatBytes(data?.total ?? 0)}</b><span>{t("on this device")}</span></div>
          <small>{data ? t("{length} local {value2} · ", { length: data.accounts.length, value2: data.accounts.length === 1 ? t("space") : t("spaces") }) : ''}{t("current account & unsynced work always protected")}</small>
        </div>
        <div className="storage-head-side">
          <div className="storage-free"><b>{freeable > 0 ? t("{value} can be freed", { value: formatBytes(freeable) }) : t("Nothing to free")}</b><span>{freeDetail}</span></div>
          <button type="button" className="ico-btn" disabled={loading || busy} onClick={() => void refresh()} aria-label={t("Refresh storage")} title={t("Refresh storage")}><Icon name="refresh" size={13} /></button>
        </div>
      </div>
      <div className="storage-meter" role="img" aria-label={t("Local storage usage by category")}>{buckets.map(bucket => <span key={bucket.key} className={`storage-seg-${bucket.key}`} style={{ flex: `${bucket.bytes} 1 0` }} />)}</div>
      <div className="storage-legend">{buckets.map(bucket => <span className="storage-legend-item" key={bucket.key}><i className={`storage-seg-${bucket.key}`} />{bucket.label}<span className="mono">{formatBytes(bucket.bytes)}</span></span>)}</div>
    </div>
    {loading && <div className="storage-state" role="status">{t("Verifying storage…")}</div>}
    {data && <div className="storage-table">
      <div className="storage-row storage-cols" aria-hidden="true"><span>{t("Owner")}</span><span>{t("Status")}</span><span className="storage-cell-r">{t("Size")}</span><span className="storage-cell-r">{t("Action")}</span></div>
      <StorageRows data={data} expanded={expanded} signedIn={signedIn} busy={loading || busy} onExpand={setExpanded} onClear={(id, digest) => void run(() => clearStorageCache(id, digest))} onRestore={id => void run(() => operateStorageQuarantine(id, false))} onFree={setFreeId} onImport={() => window.dispatchEvent(new Event('skillhub-open-guest-import'))} onSwitch={() => window.dispatchEvent(new Event('skillhub-open-space-switch'))} />
    </div>}
    {error && <div className="storage-error" role="alert">{error}</div>}
    {error && !data && <div className="storage-state"><button type="button" className="btn btn-white btn-sm" disabled={loading} onClick={() => void refresh()}>{t("Retry")}</button></div>}
    <div className="policy-note storage-policy"><Icon name="shield-check" size={13} /><span>{t("Requires online cloud-grant verification + full-directory audit (.env, ignored files, unpushed Git). Cleared caches enter a 14-day quarantine before permanent release; deployments & keys stay intact.")}</span></div>
    <MotionPresence>{freeId && <ConfirmModal title={t("Permanently free this cache?")} description={t("The quarantined local copy will be deleted. This cannot be undone.")} confirmLabel={t("Permanently Free")} destructive busy={busy} onCancel={() => { if (!busy) setFreeId(null) }} onConfirm={() => void run(() => operateStorageQuarantine(freeId, true))} />}</MotionPresence>
  </section>
}

function initials(label: string): string {
  const words = label.replace(/[^\p{L}\p{N}\s]/gu, ' ').trim().split(/\s+/).filter(Boolean)
  return ((words[0]?.[0] ?? '?') + (words.length > 1 ? words[words.length - 1][0] : words[0]?.[1] ?? '')).toUpperCase()
}

function Owner({ tone, name, sub, note, warn }: { tone: string; name: string; sub: string; note?: string; warn?: boolean }) {
  useI18n()
  return <div className="storage-owner">
    <span className={`storage-av storage-av-${tone}`} aria-hidden="true">{initials(name)}</span>
    <div className="storage-owner-meta"><b title={name}>{name}</b><span title={sub}>{note && <span className={`storage-note${warn ? ' warn' : ''}`}>{note}</span>}{note && ' · '}{sub}</span></div>
  </div>
}

export function StorageRows({ data, expanded, signedIn, busy, onExpand, onClear, onRestore, onFree, onImport, onSwitch }: { data: StorageOverview; expanded: string | null; signedIn: boolean; busy: boolean; onExpand: (id: string | null) => void; onClear: (id: string, digest: string) => void; onRestore: (id: string) => void; onFree: (id: string) => void; onImport: () => void; onSwitch: () => void }) {
  useI18n()
  return <>
    {data.accounts.map(account => {
      const breakdown = t("Sources {value} · Projections {value2} · Trash {value3} · Backups {value4}", { value: formatBytes(account.sizes.sources), value2: formatBytes(account.sizes.projections), value3: formatBytes(account.sizes.trash), value4: formatBytes(account.sizes.backups) })
      const verified = account.verifiedAt ? t("Verified {value}", { value: new Date(account.verifiedAt * 1000).toLocaleString('en-US') }) : null
      const tone = account.status === 'in_use' ? 'current' : account.status === 'cleanable' ? 'clean' : account.status === 'protected' ? 'protected' : 'guest'
      return <div key={account.id}>
        <div className="storage-row storage-account">
          <Owner tone={tone} name={account.label} sub={breakdown} note={account.status === 'protected' && account.reasons.length > 0 ? t("{length} protected {value2}", { length: account.reasons.length, value2: account.reasons.length === 1 ? t("reason") : t("reasons") }) : undefined} warn />
          <div className="storage-status">
            {account.status === 'in_use' && <span className="chip chip-ok"><Icon name="check-circle" size={10} /><span className="storage-chip-text">{t("In use")}</span></span>}
            {account.status === 'cleanable' && <span className="chip chip-iris"><Icon name="cloud" size={10} /><span className="storage-chip-text">{t("Verified synced cache")}</span></span>}
            {account.status === 'protected' && <span className="chip chip-warn"><Icon name="lock" size={10} /><span className="storage-chip-text">{t("Protected · Unsynced / Unverified")}</span></span>}
            {account.status === 'guest' && <span className="chip"><Icon name="laptop" size={10} /><span className="storage-chip-text">{t("Protected · Local guest workspace")}</span></span>}
            <small title={verified ?? undefined}>{account.status === 'in_use' ? t("Active account") : account.status === 'guest' ? t("No cloud backup · Never auto-cleared") : verified ?? (account.status === 'protected' ? t("Not verified") : t("Cloud grant verified"))}</small>
          </div>
          <div className="storage-cell-r"><span className="mono storage-size">{formatBytes(account.bytes)}</span></div>
          <div className="storage-acts">
            {account.status === 'in_use' && <span className="storage-acts-note"><Icon name="lock" size={11} />{t("Current · can't clear")}</span>}
            {account.status === 'cleanable' && account.digest && <button type="button" className="btn btn-ghost btn-sm" disabled={busy} title={t("Clear Cache")} onClick={() => onClear(account.id, account.digest!)}><Icon name="trash" size={11} />{t("Move to Quarantine")}</button>}
            {account.status === 'protected' && <button type="button" className="btn btn-white btn-sm" aria-expanded={expanded === account.id} aria-controls={`storage-reasons-${account.id}`} onClick={() => onExpand(expanded === account.id ? null : account.id)}><Icon name={expanded === account.id ? 'chevron-up' : 'chevron-down'} size={11} />{expanded === account.id ? t("Hide") : t("Why?")}</button>}
            {account.status === 'guest' && signedIn && <button type="button" className="btn btn-white btn-sm" disabled={busy} onClick={() => onImport()}><Icon name="download" size={11} />{t("Import…")}</button>}
          </div>
        </div>
        <Collapse collapsed={expanded !== account.id} id={`storage-reasons-${account.id}`}><div className="storage-why">
          <div className="storage-why-list"><div className="storage-why-kicker">{t("Why it's protected")}</div><ul>{account.reasons.map(reason => <li key={reason}><Icon name="shield-alert" size={11} /><span>{reason}</span></li>)}</ul></div>
          <button type="button" className="btn btn-obsidian btn-sm" disabled={busy} onClick={() => onSwitch()}><Icon name="log-in" size={11} />{t("Sign In & Sync to Unlock")}</button>
        </div></Collapse>
      </div>
    })}
    {data.quarantines.map(record => <div className="storage-row storage-account" key={record.id}>
      <Owner tone="quarantine" name="Quarantined cache" sub={t("Deployments preserved")} />
      <div className="storage-status"><span className="chip"><Icon name="history" size={10} /><span className="storage-chip-text">{t("Quarantined · 14d recovery")}</span></span><small>{t("Restore until")} {new Date(record.retainUntil * 1000).toLocaleDateString('en-US')}</small></div>
      <div className="storage-cell-r"><span className="mono storage-size muted">{formatBytes(record.bytes)}</span></div>
      <div className="storage-acts"><button type="button" className="btn btn-white btn-sm" disabled={busy} onClick={() => onRestore(record.id)}>{t("Restore")}</button><button type="button" className="btn btn-ghost btn-sm btn-quiet-danger" disabled={busy} aria-label={t("Permanently Free")} onClick={() => onFree(record.id)}>{t("Free")}</button></div>
    </div>)}
  </>
}
