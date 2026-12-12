import { t, useI18n } from '../lib/i18n.js'
import { userMessage } from '../lib/user-message.js'
import { useCallback, useEffect, useState } from 'react'
import { apiGetFeedback, apiUpdateFeedbackStatus, type ApiFeedback, type FeedbackStatus } from '../lib/api.js'
import { Icon } from './Icon.js'
import { toast } from './Toast.js'
import './FeedbackAdminPanel.css'

const TYPE_LABELS: Record<ApiFeedback['type'], string> = { get bug() { return t("Bug") }, get usage() { return t("Usage issue") }, get feature() { return t("Feature request") }, get other() { return t("Other") } }
const STATUS_LABELS: Record<FeedbackStatus, string> = { get pending() { return t("Pending") }, get reviewing() { return t("In progress") }, get resolved() { return t("Resolved") } }

function messageOf(error: unknown): string { return userMessage(error) }

export default function FeedbackAdminPanel() {
  useI18n()
  const [filter, setFilter] = useState<FeedbackStatus | 'all'>('all')
  const [items, setItems] = useState<ApiFeedback[]>([])
  const [loading, setLoading] = useState(true)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async (): Promise<void> => {
    setLoading(true)
    setError(null)
    try { setItems(await apiGetFeedback(filter === 'all' ? undefined : filter)) }
    catch (reason: unknown) { setError(messageOf(reason)) }
    finally { setLoading(false) }
  }, [filter])

  useEffect(() => { void load() }, [load])

  const changeStatus = async (item: ApiFeedback, status: FeedbackStatus): Promise<void> => {
    if (busyId || item.status === status) return
    setBusyId(item.id)
    try {
      const updated = await apiUpdateFeedbackStatus(item.id, status)
      setItems((current) => filter !== 'all' && status !== filter
        ? current.filter((entry) => entry.id !== item.id)
        : current.map((entry) => entry.id === item.id ? { ...entry, ...updated } : entry))
      toast(t("Feedback status updated"))
    } catch (reason: unknown) {
      toast(t("Could not update feedback: {value}", { value: messageOf(reason) }), 'error')
    } finally {
      setBusyId(null)
    }
  }

  return <section className="settings-group feedback-admin" aria-busy={loading}>
    <div className="feedback-admin-head">
      <div><b>{t("User feedback")}</b><span>{t("Latest 100 submissions, visible to admins only.")}</span></div>
      <div><select aria-label={t("Filter feedback by status")} value={filter} onChange={(event) => setFilter(event.target.value as FeedbackStatus | 'all')}><option value="all">{t("All statuses")}</option><option value="pending">{t("Pending")}</option><option value="reviewing">{t("In progress")}</option><option value="resolved">{t("Resolved")}</option></select><button type="button" className="ico-btn" disabled={loading} onClick={() => void load()} aria-label={t("Refresh feedback")}><Icon name="refresh" size={14} /></button></div>
    </div>
    {loading ? <div className="feedback-admin-loading"><span className="spin-icon" />{t("Loading feedback…")}</div>
      : error ? <div className="trash-error" role="alert"><span>{error}</span><button className="btn btn-ghost" onClick={() => void load()}>{t("Retry")}</button></div>
        : items.length === 0 ? <div className="feedback-admin-empty">{t("No feedback matches this filter.")}</div>
          : <div className="feedback-admin-list">{items.map((item) => <article key={item.id} className="feedback-admin-item">
            <div className="feedback-admin-meta"><span className={`feedback-type ${item.type}`}>{TYPE_LABELS[item.type]}</span><span>{item.user?.displayName ?? t("Guest")}</span><time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString('zh-CN')}</time></div>
            <p>{item.content}</p>
            <div className="feedback-admin-foot"><span>{item.contact ? t("Contact: {contact}", { contact: item.contact }) : item.user?.email ? t("Account: {email}", { email: item.user.email }) : t("No contact information")}</span><select aria-label={t("Update {value} feedback status", { value: TYPE_LABELS[item.type] })} disabled={busyId !== null} value={item.status} onChange={(event) => void changeStatus(item, event.target.value as FeedbackStatus)}>{Object.entries(STATUS_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></div>
          </article>)}</div>}
  </section>
}
