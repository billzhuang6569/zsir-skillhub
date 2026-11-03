import { useEffect, useRef, useState } from 'react'
import { clearRunHistory, listRunHistory, type RunHistoryRecord } from '../lib/tauri.js'
import { findRunAt } from '../lib/run-log.js'
import { toast } from './Toast.js'
import ConfirmModal from './ConfirmModal.js'
import { EmptyState, SkeletonBlock } from './StateViews.js'
import { LOADING_COPY } from '../lib/state-copy.js'
import './RunLogTab.css'

export default function RunLogTab({ skillId, accountUserId, focus, onFillKeys }: { skillId: string; accountUserId: string | null; focus?: number; onFillKeys: () => void }) {
  const [records, setRecords] = useState<RunHistoryRecord[] | null>(null)
  const [error, setError] = useState('')
  const [expanded, setExpanded] = useState<number | null>(null)
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const target = useRef<HTMLLIElement>(null)
  const section = useRef<HTMLElement>(null)
  const handledFocus = useRef<number | undefined>(undefined)
  useEffect(() => {
    let active = true
    void listRunHistory(skillId, accountUserId).then((items) => { if (active) setRecords(items) }).catch(() => { if (active) setError('运行记录暂时无法读取') })
    return () => { active = false }
  }, [skillId, accountUserId])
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
    try { await clearRunHistory(skillId, accountUserId); setRecords([]); setError(''); setConfirm(false); toast('已清除运行记录') }
    catch { setError('清除失败，请重试') }
    finally { setBusy(false) }
  }
  if (!records && !error) return <SkeletonBlock layout="text" compact label={LOADING_COPY.runLog} />
  return <section ref={section} className="run-log">
    {confirm && <ConfirmModal title="清除运行记录？" description="清除后无法查看这些运行记录。" confirmLabel="清除记录" destructive busy={busy} onCancel={() => setConfirm(false)} onConfirm={() => void clear()} />}
    {error && <div className="banner banner-error" role="alert">{error}</div>}
    {error && !records && <button className="btn btn-ghost btn-sm" onClick={() => setConfirm(true)}>清除记录</button>}
    {records && (records.length === 0 ? <><EmptyState copy={{ title: '暂无运行记录', hint: '运行 Skill 后可在这里查看记录。' }} /><button className="btn btn-ghost btn-sm" onClick={() => setConfirm(true)}>清除记录</button></> : <>
      <div className="run-log-summary"><span>最近 {records.length} 次 · 失败 {records.filter((item) => item.outcome === 'failed').length} 次 · 最近一次 {new Date(records[0].at).toLocaleString()}</span><button className="btn btn-ghost btn-sm" onClick={() => setConfirm(true)}>清除记录</button></div>
      <ol className="run-log-list">{records.map((item, index) => <li key={`${item.at}-${index}`} ref={item === focused ? target : undefined}>
        <div className="run-log-head"><strong className={`run-log-outcome${item.outcome === 'ok' ? '' : ' failed'}`}>{item.outcome === 'ok' ? '运行成功' : '运行失败'}</strong><span className="run-log-meta">{new Date(item.startedAt).toLocaleString()} · {item.agent ?? '未知 Agent'} · {item.durationMs} 毫秒</span></div>
        {item.outcome === 'failed' && <div className="run-log-reason">{item.message ?? (item.exitCode === null ? '运行未完成' : `程序退出码 ${item.exitCode}`)}{item.keys.length > 0 && <> · {item.keys.join('、')} <button className="btn btn-soft btn-sm" onClick={onFillKeys}>去填写</button></>}</div>}
        {item.stderrTail && <><button className="btn btn-soft btn-sm" aria-expanded={expanded === item.at} onClick={() => setExpanded(expanded === item.at ? null : item.at)}>{expanded === item.at ? '收起错误摘要' : '查看错误摘要'}</button>{expanded === item.at && <><pre className="run-log-stderr">{item.stderrTail}</pre><button className="btn btn-ghost btn-sm" onClick={() => void navigator.clipboard.writeText(item.stderrTail ?? '').then(() => toast('已复制错误摘要')).catch(() => toast('复制失败', 'error'))}>复制错误摘要</button></>}</>}
      </li>)}</ol>
    </>)}
  </section>
}
