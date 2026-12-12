import MotionPresence from './MotionPresence.js'
import { t, useI18n } from '../lib/i18n.js'
import { useEffect, useState } from 'react'
import { useStore, type LocalSkill } from '../store/index.js'
import { catalogPublish, catalogSubmissionStatus, cancelCatalogLogin, type CatalogProfile, type CatalogSubmission } from '../lib/tauri.js'
import { currentOwnedServerSkillId } from '../lib/team-share-flow.js'
import { catalogListValues, catalogPending } from '../lib/catalog-login.js'
import { SOURCE_URL_MAX_LENGTH } from '../lib/source-url.js'
import { useCatalogSession } from './CatalogLogin.js'
import StoreSubmissionDialog from './StoreSubmissionDialog.js'
import { Icon } from './Icon.js'

export default function CatalogPublish({ skill, categories }: { skill: LocalSkill; categories: string[] }) {
  useI18n()
  const space = useStore(s => s.activeSpace)
  const account = useStore(s => s.currentUser?.id)
  const id = account ? currentOwnedServerSkillId(skill, account) : undefined
  const { session, login, busy: loggingIn, error: loginError } = useCatalogSession()
  const [submission, setSubmission] = useState<CatalogSubmission | null>(null)
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [retry, setRetry] = useState(0)
  const [operation, setOperation] = useState<string | null>(null)
  const [note, setNote] = useState('')
  const [labels, setLabels] = useState(skill.labels.join(', '))
  const [scenarios, setScenarios] = useState((skill.fitScenarios ?? []).join(', '))
  const [profile, setProfile] = useState<CatalogProfile>({ displayName: skill.displayName || skill.name, description: skill.description ?? '', category: categories.includes(skill.category ?? '') ? skill.category! : '\u5176\u4ed6', labels: skill.labels, triggerScenarios: skill.fitScenarios ?? [], ...(skill.sourceUrl ? { sourceUrl: skill.sourceUrl } : {}), compatibleAgents: skill.compatibleAgents, envDependencies: skill.envDeps.map(({ key, description, required }) => ({ key, description, required })) })
  useEffect(() => {
    let active = true
    setSubmission(null); setError(null); setChecking(false)
    if (!space || !id || !session.signedIn) return
    setChecking(true)
    void catalogSubmissionStatus(space, id).then(value => { if (active) setSubmission(value) }).catch((e: unknown) => { if (active) { setError(String(e)); window.dispatchEvent(new Event('skillhub-catalog-session')) } }).finally(() => { if (active) setChecking(false) })
    return () => { active = false }
  }, [space, id, session.user?.id, session.signedIn, retry])
  const prepare = async (): Promise<void> => {
    if (!session.signedIn && !await login()) return
    if (!space || !id) return
    setChecking(true); setError(null)
    try { const value = await catalogSubmissionStatus(space, id); setSubmission(value); if (!catalogPending(value?.status)) setOpen(true) }
    catch (e: unknown) { setError(String(e)); window.dispatchEvent(new Event('skillhub-catalog-session')) }
    finally { setChecking(false) }
  }
  const submit = async (): Promise<boolean> => {
    if (!space || !id || busy || !note.trim()) return false
    setBusy(true); setError(null)
    const operationId = operation ?? crypto.randomUUID()
    setOperation(operationId)
    try { setSubmission(await catalogPublish({ space, sourceSkillId: id, clientOperationId: operationId, profile: { ...profile, sourceUrl: profile.sourceUrl?.trim() || undefined, labels: catalogListValues(labels), triggerScenarios: catalogListValues(scenarios) }, note })); setOperation(null); return true }
    catch (e: unknown) { setError(String(e)); window.dispatchEvent(new Event('skillhub-catalog-session')); return false }
    finally { setBusy(false) }
  }
  const pending = catalogPending(submission?.status)
  const fieldsLocked = busy || Boolean(operation)
  return <><div className="marketplace-share-card"><div className="marketplace-share-copy"><b>{t("Publish to the official store")}</b><span>{pending ? t("Submitted for review") : submission ? t("Latest submission: {value}", { value: ({ approved: 'Approved', rejected: 'Rejected', withdrawn: 'Withdrawn' } as Record<string, string>)[submission.status] ?? submission.status }) : t("Submit the current release for publication after approval.")}</span>{submission?.reviewNote && <span>{submission.reviewNote}</span>}{!id && <span>{t("First save your Skill to the instance private library.")}</span>}</div><button type="button" className="btn btn-primary btn-sm" disabled={!id || pending || checking || busy || loggingIn} onClick={() => void prepare()}>{loggingIn ? t("Waiting for sign-in…") : checking ? t("Loading…") : !session.signedIn ? t("Sign in to publish") : pending ? t("Awaiting review") : t("Submit for review")}</button>{loggingIn && <button type="button" className="btn btn-ghost btn-sm" onClick={() => void cancelCatalogLogin()}>{t("Cancel sign-in")}</button>}</div>
    {(error || loginError) && <div className="banner banner-error" role="alert"><Icon name="warn" size={14} />{error ?? loginError}<button type="button" className="btn btn-ghost btn-sm" onClick={() => setRetry(v => v + 1)}>{t("Refresh status")}</button></div>}
    <MotionPresence>{open && <StoreSubmissionDialog skill={skill} versions={[{ id: 'current', version: skill.version }]} selectedVersionId="current" onVersionChange={() => undefined} note={note} onNoteChange={setNote} noteLocked={Boolean(operation)} busy={busy} error={error} disabled={!profile.displayName.trim()} onSubmit={submit} onClose={() => setOpen(false)}>
      {operation && <p className="modal-copy">{t("The last submission was not confirmed. Retry sends the same content; editing creates a new submission.")}</p>}
        <div className="form-stack marketplace-submit-form">
          <label>{t("Display name")}<input autoFocus maxLength={80} value={profile.displayName} readOnly={fieldsLocked} onChange={e => setProfile(p => ({ ...p, displayName: e.target.value }))} /></label>
          <label>{t("Description")}<textarea rows={3} maxLength={500} value={profile.description} readOnly={fieldsLocked} onChange={e => setProfile(p => ({ ...p, description: e.target.value }))} /></label>
          <label>{t("Category")}<select value={profile.category} disabled={fieldsLocked} onChange={e => setProfile(p => ({ ...p, category: e.target.value }))}>{categories.map(category => <option key={category}>{category}</option>)}</select></label>
          <label>{t("Labels (separate with commas, up to 8)")}<input value={labels} readOnly={fieldsLocked} onChange={e => setLabels(e.target.value)} /></label>
          <label>{t("Source (optional)")}<input type="url" inputMode="url" spellCheck={false} maxLength={SOURCE_URL_MAX_LENGTH} placeholder="https://github.com/owner/repo" value={profile.sourceUrl ?? ''} readOnly={fieldsLocked} onChange={e => setProfile(p => ({ ...p, sourceUrl: e.target.value }))} /><span className="profile-source-hint">{t("Original Skill URL; HTTP or HTTPS only. Clear to remove.")}</span></label>
          <label>{t("Use cases (separate with commas, up to 8)")}<input value={scenarios} readOnly={fieldsLocked} onChange={e => setScenarios(e.target.value)} /></label>
        </div>
        {operation && <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => { setOperation(null); setError(null) }}>{t("Edit and resubmit")}</button>}
    </StoreSubmissionDialog>}</MotionPresence>
  </>
}
