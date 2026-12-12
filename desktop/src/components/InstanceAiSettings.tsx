import MotionPresence from './MotionPresence.js'
import { t, useI18n } from '../lib/i18n.js'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  apiInstanceAi, apiInstanceAiStatus, apiInstanceAiModels, apiInstanceAiPolicy, apiInstanceAiTest, apiInstanceAiSave, apiInstanceAiDelete,
  apiGetMySkills, apiAnalysisPreview,
  type InstanceAiSettings as AiSettings, type AnalysisPreview,
} from '../lib/api.js'
import type { SpaceHandle } from '../lib/tauri.js'
import { AI_PROTOCOLS, aiForm, changeAiForm, aiDraft, canSaveAi, maskedAiKey, instanceError, analysisConfirmation, type AiForm } from '../lib/instance-settings.js'
import { useStore } from '../store/index.js'
import { SegmentedControl } from './SegmentedControl.js'
import ConfirmModal from './ConfirmModal.js'
import { toast } from './Toast.js'
import './InstanceSettings.css'
import { instanceAnalysisTask, startInstanceAnalysis, subscribeInstanceAnalysis } from '../lib/instance-analysis-batch.js'
import { readLocalInferencePreference, saveLocalInferencePreference, setLocalAutoAnalyze, type LocalInferencePreference } from '../lib/local-inference.js'
import LocalInferenceSettings from './LocalInferenceSettings.js'
import DocHelp from './DocHelp.js'

export default function InstanceAiSettings({ space, admin }: { space: SpaceHandle; admin: boolean }) {
  useI18n()
  const userId = useStore(state => state.currentUser?.id) ?? ''
  const [local, setLocal] = useState(() => readLocalInferencePreference(space, userId))
  const [settings, setSettings] = useState<AiSettings | null>(null)
  const [configured, setConfigured] = useState<boolean | null>(null)
  const [form, setForm] = useState<AiForm | null>(null)
  const [mode, setMode] = useState<'none' | 'api' | 'local'>(local.enabled ? 'local' : 'none')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [models, setModels] = useState<string[]>([])
  const [privateHosts, setPrivateHosts] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; latencyMs: number } | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [preview, setPreview] = useState<{ groups: string[][]; value: AnalysisPreview } | null>(null)
  const batch = useSyncExternalStore(subscribeInstanceAnalysis, () => instanceAnalysisTask(space), () => null)
  const mounted = useRef(true)
  const revision = useRef(0)
  const install = (value: AiSettings): void => {
    setSettings(value); setForm(aiForm(value)); setConfigured(value.source !== 'none')
    setMode(value.source === 'none' ? readLocalInferencePreference(space, userId).enabled ? 'local' : 'none' : 'api'); setTestResult(value.lastTest)
    setPrivateHosts(value.allowedPrivateHosts.length > 0)
    useStore.setState(state => ({ serverInfo: state.serverInfo?.features && state.serverInfo.features.ai !== (value.source !== 'none') ? { ...state.serverInfo,
      features: { ...state.serverInfo.features, ai: value.source !== 'none' } } : state.serverInfo }))
  }
  const fail = (failure: unknown): void => {
    if (!mounted.current) return
    setError(instanceError(failure))
    if ((failure as { code?: string })?.code === 'SSRF_BLOCKED') setPrivateHosts(true)
    if ((failure as { code?: string })?.code === 'ENV_OVERRIDE' && admin) {
      void apiInstanceAi(space).then(value => { if (mounted.current) install(value) }).catch(() => {})
    }
  }
  const load = async (): Promise<void> => {
    setError('')
    try {
      if (admin) { const value = await apiInstanceAi(space); if (mounted.current) install(value) }
      else { const value = await apiInstanceAiStatus(space); if (mounted.current) { setConfigured(value.configured); setMode(value.configured ? 'api' : readLocalInferencePreference(space, userId).enabled ? 'local' : 'none') } }
    } catch (failure: unknown) { fail(failure) }
  }
  useEffect(() => { mounted.current = true; void load(); return () => { mounted.current = false; revision.current += 1 } }, [])
  useEffect(() => {
    if (!form?.draftToken) return
    const timer = window.setTimeout(() => {
      setForm(previous => previous ? { ...previous, draftToken: null } : previous)
      setError(instanceError({ code: 'TEST_REQUIRED' }))
    }, 600_000)
    return () => window.clearTimeout(timer)
  }, [form?.draftToken])
  const change = (value: Partial<AiForm>): void => {
    revision.current += 1
    setForm(previous => previous ? changeAiForm(previous, value) : previous)
    setTestResult(null); setError('')
  }
  const saveLocal = (value: LocalInferencePreference): boolean => {
    try { saveLocalInferencePreference(space, userId, value); setLocal(value); return true }
    catch { setError(t("Could not save local preferences. Check your storage permissions.")); return false }
  }
  const run = async (action: () => Promise<void>): Promise<void> => {
    if (busy) return
    setBusy(true); setError('')
    try { await action() } catch (failure: unknown) { fail(failure) }
    finally { if (mounted.current) setBusy(false) }
  }
  const test = async (): Promise<void> => {
    if (!form) return
    const current = ++revision.current
    setForm({ ...form, draftToken: null }); setTestResult(null)
    await apiInstanceAiPolicy({ limits: form.limits, allowedPrivateHosts: form.allowedPrivateHosts }, space)
    if (!mounted.current || current !== revision.current) return
    const result = await apiInstanceAiTest(aiDraft(form), space)
    if (!mounted.current || current !== revision.current) return
    setForm(previous => previous ? { ...previous, draftToken: result.draftToken } : previous); setTestResult(result)
  }
  const save = async (): Promise<void> => {
    if (!form || !canSaveAi(form, false)) return
    const draftToken = form.draftToken!
    setForm({ ...form, draftToken: null })
    const value = await apiInstanceAiSave({ ...aiDraft(form), draftToken }, space)
    if (mounted.current) { install(value); toast(t("AI settings saved")) }
  }
  const prepare = async (): Promise<void> => {
    const skills = await apiGetMySkills(space)
    if (!mounted.current) return
    if (!skills.length) { toast(t("No Skills to reanalyze")); return }
    const groups: string[][] = []
    for (let index = 0; index < skills.length; index += 200) groups.push(skills.slice(index, index + 200).map(skill => skill.id))
    const value: AnalysisPreview = { total: 0, eligible: 0, coverable: 0, remaining: { instance: Infinity, user: Infinity } }
    for (const group of groups) {
      const result = await apiAnalysisPreview(group, space)
      if (!mounted.current) return
      value.total += result.total; value.eligible += result.eligible
      value.coverable += result.coverable
      value.remaining.instance = Math.min(value.remaining.instance, result.remaining.instance)
      value.remaining.user = Math.min(value.remaining.user, result.remaining.user)
    }
    value.coverable = Math.min(value.coverable, value.remaining.instance, value.remaining.user)
    setPreview({ groups, value })
  }

  return <>
    <div className="settings-row settings-row-stack instance-ai">
      <div className="settings-row-info"><b>{t("AI service")}</b><span>{t("AI analyzes Skills, generates summaries and tags, and writes prompts for avatars. You can still import, edit, and sync Skills without AI, but they will not be analyzed automatically.")}</span></div>
      {configured === null && <span className="inline-status checking">{t("Loading settings…")}</span>}
      {!admin && configured !== null && <span className={`inline-status ${configured ? 'online' : 'checking'}`}>{configured ? t("Configured") : t("Not configured")} {t("(configured by the instance administrator)")}</span>}
      {admin && settings?.source === 'env' && <>
        <p className="connection-caption">{t("Configured through server environment variables. Edit the server configuration to change it.")}</p>
        <div className="settings-row"><b>{t("Protocol")}</b><span>{AI_PROTOCOLS.find(item => item.value === settings.protocol)?.label}</span></div>
        <div className="settings-row"><b>{t("Base URL")}</b><span>{settings.baseUrl}</span></div>
        <div className="settings-row"><b>{t("Model")}</b><span>{settings.model}</span></div>
      </>}
      {configured !== null && <>
        <SegmentedControl className="instance-ai-modes" mode="radiogroup" aria-label={t("AI method")} value={mode} options={[
          { value: 'none', label: <><span className="instance-ai-dot" aria-hidden="true" /><span className="settings-row-info"><b>{t("No AI")}</b><span>{t("Skills show as unanalyzed and retain their SKILL.md information and your edits.")}</span></span><span className="chip">{t("Default")}</span></>, disabled: busy || (configured && (!admin || settings?.source === 'env')) },
          { value: 'api', label: <><span className="instance-ai-dot" aria-hidden="true" /><span className="settings-row-info"><b>{t("Connect an AI API")}</b><span>{t("Your server calls the AI service for all members.")}</span></span><span className="chip">{t("Administrator setup")}</span></>, disabled: busy || !admin || settings?.source === 'env' },
          { value: 'local', label: <><span className="instance-ai-dot" aria-hidden="true" /><span className="settings-row-info"><b>{t("Use a local Agent")}</b><span>{t("Analyze with Claude Code signed in on this computer.")}</span></span><span className="chip">{t("Only applies to you")}</span></>, disabled: busy || configured || !userId },
        ]} onChange={value => {
          if (value === 'local' && configured) return
          if (value === 'none' && configured) setDeleting(true)
          else if (value === 'api' || saveLocal({ ...local, enabled: value === 'local' })) { change({}); setMode(value) }
        }} />
        {configured && <p className="connection-caption">{t("An AI API is configured for this instance; analysis runs on the server.")}</p>}
        {mode === 'local' && <p className="connection-caption"><strong>{t("Using a local Agent consumes your Claude subscription quota and accesses the provider’s cloud.")}</strong><DocHelp topic="claude" variant="inline" label={t("About local Claude Code")} /></p>}
      </>}
      {/* Keep the runner outside configuration/loading fragments: only mode or identity owns its lifetime. */}
      {mode === 'local' && configured !== true && <LocalInferenceSettings key={`${space.spaceId}:${space.generation}:${userId}`} space={space} agent={local.agent} onAgent={agent => { saveLocal({ ...local, agent }) }} autoAnalyze={local.autoAnalyze} onAutoAnalyze={enabled => {
        try { setLocal(setLocalAutoAnalyze(space, userId, enabled)) }
        catch { setError(t("Could not save local preferences. Check your storage permissions.")) }
      }} />}
      {admin && settings && settings.source !== 'env' && form && <>
        {mode === 'api' && <fieldset className="instance-form" disabled={busy}>
          <span className="instance-field-label">{t("Protocol")}</span>
          <SegmentedControl mode="radiogroup" aria-label={t("Protocol")} options={AI_PROTOCOLS.map(item => ({ ...item, disabled: busy }))} value={form.protocol} onChange={protocol => change({ protocol })} />
          <label>{t("Base URL")}<input className="form-input" value={form.baseUrl} onChange={event => change({ baseUrl: event.target.value })} /></label>
          <p className="connection-caption">{t("Your server accesses this address.")}</p>
          <label>{t("API Key")}{form.replacingKey ? <input className="form-input" type="password" autoComplete="new-password" value={form.apiKey} onChange={event => change({ apiKey: event.target.value })} />
            : <span className="instance-actions"><span>{maskedAiKey(settings.keyLast4)}</span><button type="button" className="btn btn-ghost btn-sm" onClick={() => change({ replacingKey: true, apiKey: '' })}>{t("Replace")}</button></span>}</label>
          <p className="connection-caption">{t("Stored encrypted on your server. Only the last 4 characters are shown after saving.")}</p>
          <label htmlFor="instance-ai-model">{t("Model")}</label><div className="connection-address"><input id="instance-ai-model" className="form-input" list="instance-ai-models" value={form.model} onChange={event => change({ model: event.target.value })} />
            <button type="button" className="btn btn-ghost" onClick={() => void run(async () => {
              const { model: _model, ...draft } = aiDraft(form)
              const result = await apiInstanceAiModels(draft, space)
              if (mounted.current) setModels(result.models)
            })}>{t("Get models")}</button></div>
          <datalist id="instance-ai-models">{models.map(model => <option key={model} value={model} />)}</datalist>
          <p className="connection-caption">{t("If the provider does not offer a model list, enter one manually.")}</p>
          <div className="connection-fields-pair">{(['instanceDaily', 'perUserDaily'] as const).map(key => <label key={key}>{key === 'instanceDaily' ? t("Instance daily limit") : t("Daily limit per member")}<input className="form-input" type="number" min={0} max={100000} step={1} value={Number.isNaN(form.limits[key]) ? '' : form.limits[key]} onChange={event => change({ limits: { ...form.limits, [key]: event.target.valueAsNumber } })} /></label>)}</div>
          {(privateHosts || form.allowedPrivateHosts.length > 0) && <div className="instance-form"><b>{t("Private network allowlist")}</b><p className="connection-caption">{t("The server can only access private network addresses listed here.")}</p>
            {form.allowedPrivateHosts.map((host, index) => <div className="connection-address" key={index}><input className="form-input" aria-label={t("Allowed address {value}", { value: index + 1 })} value={host} onChange={event => change({ allowedPrivateHosts: form.allowedPrivateHosts.map((value, i) => i === index ? event.target.value : value) })} /><button type="button" className="btn btn-ghost" onClick={() => change({ allowedPrivateHosts: form.allowedPrivateHosts.filter((_, i) => i !== index) })}>{t("Delete")}</button></div>)}
            <button type="button" className="btn btn-ghost" disabled={form.allowedPrivateHosts.length >= 100} onClick={() => change({ allowedPrivateHosts: [...form.allowedPrivateHosts, ''] })}>{t("Add address")}</button></div>}
          <div className="instance-actions"><button type="button" className="btn btn-ghost" onClick={() => void run(test)}>{t("Test")}</button><button type="button" className="btn btn-primary" disabled={!canSaveAi(form, busy)} onClick={() => void run(save)}>{t("Save")}</button></div>
          <p className="connection-caption">{t("Testing sends a minimal request and may incur a small charge. Only a configuration that passes the test will replace the current one.")}</p>
          <p className="connection-caption">{t("Testing first saves the daily limits and private network allowlist, which take effect immediately.")}</p>
        </fieldset>}
        {testResult?.ok && <span role="status" className="inline-status online">{t("Last test succeeded ·")} {(testResult.latencyMs / 1000).toFixed(2)} {t("seconds")}</span>}
      </>}
      {busy && <span role="status" className="inline-status checking">{t("Working…")}</span>}
      {error && <div role="alert" className="inline-status offline">{error}</div>}
      {configured === null && error && <button className="btn btn-ghost" onClick={() => void load()}>{t("Retry")}</button>}
      {configured && <div className="instance-form"><button type="button" className="btn btn-ghost" disabled={busy || Boolean(batch?.running)} onClick={() => void run(prepare)}>{t("Reanalyze my Skills")}</button><p className="connection-caption">{t("Tags you edited manually will be preserved")}</p></div>}
      {batch && <span role="status" className={`inline-status ${batch.error ? 'offline' : batch.running ? 'checking' : 'online'}`}>{batch.error ?? t("{value}: queued {queued} · skipped {skipped} · succeeded {completed} · failed {failed}", { value: batch.running ? 'Analyzing' : t("Analysis complete"), queued: batch.queued, skipped: batch.skipped, completed: batch.completed, failed: batch.failed })}</span>}
    </div>
    <MotionPresence>{deleting && <ConfirmModal title={t("Remove AI configuration?")} description={t("This deletes the AI configuration and key stored on the server. Existing Skills remain, but newly imported Skills will not be analyzed automatically.")} confirmLabel={t("Delete configuration")} destructive busy={busy} onCancel={() => setDeleting(false)} onConfirm={() => void run(async () => { await apiInstanceAiDelete(space); if (!mounted.current) return; setDeleting(false); await load() })} />}</MotionPresence>
    <MotionPresence>{preview && <ConfirmModal title={t("Reanalyze my Skills")} description={analysisConfirmation(preview.value)} confirmLabel={t("Confirm and analyze")} busy={busy} onCancel={() => setPreview(null)} onConfirm={() => void run(async () => {
      const groups = preview.groups
      setPreview(null)
      void startInstanceAnalysis(groups, space, message => { toast(message) })
    })} />}</MotionPresence>
  </>
}
