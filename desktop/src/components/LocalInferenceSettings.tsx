import { t, useI18n } from '../lib/i18n.js'
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { sameSpace } from '../lib/api.js'
import { localInferenceCancel, localInferenceProbe, localInferenceRun, type LocalInferenceAgent, type LocalInferenceProbe, type LocalInferenceProfile, type SpaceHandle } from '../lib/tauri.js'
import { canTestLocalInference, localInferenceError, localInferenceStatus, localWorkerCounts, localWorkerSnapshot, localWorkerText, subscribeLocalWorker } from '../lib/local-inference.js'
import { useStore } from '../store/index.js'

export default function LocalInferenceSettings({ space, agent, onAgent, autoAnalyze = true, onAutoAnalyze = () => {} }: { space: SpaceHandle; agent: LocalInferenceAgent; onAgent: (agent: LocalInferenceAgent) => void; autoAnalyze?: boolean; onAutoAnalyze?: (enabled: boolean) => void }) {
  useI18n()
  const userId = useStore(state => state.currentUser?.id) ?? ''
  const worker = useSyncExternalStore(subscribeLocalWorker, () => localWorkerSnapshot(space, userId), () => null)
  const canResume = !autoAnalyze || (worker?.state === 'paused' && worker.pausedReason === 'INTERRUPTED')
  const [probes, setProbes] = useState<LocalInferenceProbe[]>([])
  const [busy, setBusy] = useState<'probe' | 'test' | null>(null)
  const [error, setError] = useState('')
  const [result, setResult] = useState<{ result: LocalInferenceProfile; elapsedMs: number } | null>(null)
  const active = useRef<string | null>(null)
  const mounted = useRef(true)
  const owner = useRef(useStore.getState().currentUser?.id)
  const current = (id: string): boolean => mounted.current && active.current === id
    && sameSpace(useStore.getState().activeSpace, space) && useStore.getState().currentUser?.id === owner.current
  // Establish ownership before the first click, including StrictMode's mount
  // replay. A passive mount cleanup must not cancel an already-started probe.
  useLayoutEffect(() => {
    mounted.current = true
    owner.current = userId
    setBusy(null); setProbes([]); setResult(null); setError('')
    return () => {
      mounted.current = false
      const id = active.current
      active.current = null
      if (id) void localInferenceCancel(space, id).catch(() => {})
    }
  }, [space.spaceId, space.generation, userId])
  const run = async (kind: 'probe' | 'test'): Promise<void> => {
    if (active.current || (kind === 'test' && !canTestLocalInference(probes, agent, Boolean(busy)))) return
    const id = crypto.randomUUID()
    active.current = id; setBusy(kind); setError(''); setResult(null)
    try {
      if (kind === 'probe') {
        setProbes([])
        const response = await localInferenceProbe(space, id)
        if (!current(id) || !sameSpace(response.space, space)) return
        setProbes(response.probes)
        const usable = response.probes.find(probe => probe.available)
        if (usable && !response.probes.some(probe => probe.agent === agent && probe.available)) onAgent(usable.agent)
      } else {
        const response = await localInferenceRun(space, id, agent)
        if (current(id) && sameSpace(response.space, space)) setResult(response)
      }
    } catch (failure: unknown) { if (current(id)) setError(localInferenceError(failure)) }
    finally { if (mounted.current && active.current === id) { active.current = null; setBusy(null) } }
  }
  return <div className="instance-form" aria-label={t("Local Agent detection")}>
    <div className="settings-row">
      <div className="settings-row-info"><b>{t("Automatic analysis")}</b><span role="status">{localWorkerText(worker, autoAnalyze)}</span><span>{localWorkerCounts(worker)}</span></div>
      <button type="button" className="btn btn-ghost" onClick={() => onAutoAnalyze(canResume)}>{canResume ? t("Resume") : t("Pause automatic analysis")}</button>
    </div>
    <p className="connection-caption">{t("Automatic analysis uses your Claude subscription and sends a redacted SKILL.md to Anthropic. It runs only while the app is open.")}</p>
    <p className="connection-caption">{t("The instance generates avatars with fal.ai and pays the cost; this device only writes prompts. Prompt writing also uses your Claude subscription and sends redacted names, descriptions, scenarios, and styles to Anthropic.")}</p>
    <p className="connection-caption">{t("Detection runs a minimal analysis request. The test uses a sample Skill and does not read your Skill files. The CLI uses your subscription’s default model.")}</p>
    {(['claude', 'codex'] as const).map(key => {
      const probe = probes.find(item => item.agent === key)
      return <div className="settings-row" key={key}>
        <div className="settings-row-info"><b>{key === 'claude' ? t("Claude Code") : 'Codex'}{probe?.version ? ` · ${probe.version}` : ''}</b>
          <span>{probe ? probe.available ? t("Version, sign-in, minimal request, and isolation checks passed.") : localInferenceError(probe.reason) : t("Waiting for detection")}</span>
        </div>
        <span className={`inline-status ${probe?.available ? 'online' : 'checking'}`}>{probe ? localInferenceStatus(probe) : busy === 'probe' ? t("Checking…") : t("Not checked")}</span>
      </div>
    })}
    {probes.some(probe => probe.available) && <label>{t("CLI to use")}<select className="form-input" value={agent} disabled={Boolean(busy)} onChange={event => onAgent(event.target.value as LocalInferenceAgent)}>
      {probes.filter(probe => probe.available).map(probe => <option key={probe.agent} value={probe.agent}>{probe.agent === 'claude' ? t("Claude Code") : 'Codex'}</option>)}
    </select></label>}
    <div className="instance-actions">
      <button type="button" className="btn btn-ghost" disabled={Boolean(busy)} onClick={() => void run('probe')}>{busy === 'probe' ? t("Checking…") : t("Check again")}</button>
      <button type="button" className="btn btn-ghost" disabled={!canTestLocalInference(probes, agent, Boolean(busy))} onClick={() => void run('test')}>{busy === 'test' ? t("Testing…") : t("Test")}</button>
      {busy && <button type="button" className="btn btn-ghost" onClick={() => { if (active.current) void localInferenceCancel(space, active.current).catch(failure => { if (mounted.current) setError(localInferenceError(failure)) }) }}>{t("Cancel")}</button>}
    </div>
    {error && <p role="alert" className="inline-status offline">{error}</p>}
    {result && <div role="status"><b>{t("Test successful ·")} {(result.elapsedMs / 1000).toFixed(2)} {t("seconds ·")} {result.result.displayName}</b><p>{result.result.description}</p><p className="connection-caption">{result.result.category} · {result.result.labels.join(', ')}</p></div>}
  </div>
}
