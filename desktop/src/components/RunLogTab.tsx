import MotionPresence from './MotionPresence.js'
import { t, useI18n } from '../lib/i18n.js'
import { useEffect, useRef, useState } from 'react'
import { clearRunHistory, listRunHistory, type RunHistoryRecord } from '../lib/tauri.js'
import { findRunAt } from '../lib/run-log.js'
import { toast } from './Toast.js'
import ConfirmModal from './ConfirmModal.js'
import { EmptyState, SkeletonBlock } from './StateViews.js'
import { LOADING_COPY } from '../lib/state-copy.js'
import './RunLogTab.css'

export default function RunLogTab({ skillId, accountUserId, focus, onFillKeys }: { skillId: string; accountUserId: string | null; focus?: number; onFillKeys: () => void }) {
  useI18n()
  const [records, setRecords] = useState<RunHistoryRecord[] | null>(null)
  const [error, setError] = useState('')
  const [expanded, setExpanded] = useState<number | null>(null)
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [reload, setReload] = useState(0)
  const target = useRef<HTMLLIElement>(null)
  const section = useRef<HTMLElement>(null)
  const handledFocus = useRef<number | undefined>(undefined)
  useEffect(() => {
    let active = true
    setRecords(null); setError('')
    void listRunHistory(skillId, accountUserId).then((items) => { if (active) setRecords(items) }).catch(() => { if (active) setError(t("Could not load run history")) })
    return () => { active = false }
  }, [skillId, accountUserId, reload])
  const focused = findRunAt(records ?? [], focus)
  useEffect(() => {
    if (focus === undefined) { handledFocus.current = undefined; return }
    if (!records || handledFocus.current === focus) return
    handledFocus.current = focus
    if (focused) { setExpanded(focused.at); target.current?.scrollIntoView({ block: 'nearest' }) }
    else section.current?.scrollIntoView({ block: 'start' })
  }, [focused, focus, records])
  const clear = async (): Promise<void> => {
    setBusy(true)
    try { await clearRunHistory(skillId, accountUserId); setRecords([]); setError(''); setConfirm(false); toast(t("Run history cleared")) }
    catch { setError(t("Could not clear run history. Try again.")) }
    finally { setBusy(false) }
  }
  if (!records && !error) return <SkeletonBlock layout="text" compact label={LOADING_COPY.runLog} />
  return <section ref={section} className="run-log">
    <MotionPresence>{confirm && <ConfirmModal title={t("Clear run history?")} description={t("Removed run logs cannot be recovered.")} confirmLabel={t("Clear")} destructive busy={busy} onCancel={() => setConfirm(false)} onConfirm={() => void clear()} />}</MotionPresence>
    {error && <div className="banner banner-error" role="alert">{error}</div>}
    {error && <button type="button" className="btn btn-ghost btn-sm" onClick={() => setReload(value => value + 1)}>{t("Retry")}</button>}
    {error && !records && <button className="btn btn-ghost btn-sm" onClick={() => setConfirm(true)}>{t("Clear")}</button>}
    {records && (records.length === 0 ? <EmptyState copy={{ title: t("No runs yet"), hint: t("Skill executions will appear here.") }} /> : <>
      <div className="run-log-summary"><span>{records.length} {t("runs ·")} {records.filter((item) => item.outcome === 'failed').length} {t("failed · Latest")} {new Date(records[0].at).toLocaleString()}</span><button className="btn btn-ghost btn-sm" onClick={() => setConfirm(true)}>{t("Clear")}</button></div>
      <ol className="run-log-list">{records.map((item, index) => <li key={`${item.at}-${index}`} ref={item === focused ? target : undefined}>
        <div className="run-log-head"><strong className={`run-log-outcome${item.outcome === 'ok' ? '' : ' failed'}`}>{item.outcome === 'ok' ? t("Succeeded") : t("Failed")}</strong><span className="run-log-meta">{new Date(item.startedAt).toLocaleString()} · {item.agent ?? t("Unknown agent")} · {item.durationMs} {t("ms")}</span></div>
        {item.outcome === 'failed' && <div className="run-log-reason">{item.message ?? (item.exitCode === null ? t("Run did not finish") : t("Exit code {exitCode}", { exitCode: item.exitCode }))}{item.keys.length > 0 && <> · {item.keys.join(', ')} <button className="btn btn-soft btn-sm" onClick={onFillKeys}>{t("Configure")}</button></>}</div>}
        {item.stderrTail && <><button className="btn btn-soft btn-sm" aria-expanded={expanded === item.at} onClick={() => setExpanded(expanded === item.at ? null : item.at)}>{expanded === item.at ? t("Hide stderr") : t("View stderr")}</button>{expanded === item.at && <><pre className="run-log-stderr">{item.stderrTail}</pre><button className="btn btn-ghost btn-sm" onClick={() => void navigator.clipboard.writeText(item.stderrTail ?? '').then(() => toast(t("Error log copied"))).catch(() => toast(t("Copy failed"), 'error'))}>{t("Copy log")}</button></>}</>}
      </li>)}</ol>
    </>)}
  </section>
}
