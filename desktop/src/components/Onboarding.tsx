import { t, useI18n } from '../lib/i18n.js'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { readPreference, writePreference, useStore } from '../store/index.js'
import { completionKey, GUIDE_PROGRESS_KEY, GUIDE_STEPS, nextGuideStep, onboardingKind, restoreGuideProgress, type GuideStep } from '../lib/onboarding.js'
import { onboardingEvidence, getUnmanagedAgentSkills, localInferenceProbe, localInferenceCancel, type UnmanagedSkill } from '../lib/tauri.js'
import { localInferenceError } from '../lib/local-inference.js'
import { refreshAgentCapabilities } from '../lib/agent-detection.js'
import { hadLegacySession } from '../lib/auth.js'
import { useSpaceCapabilities } from '../lib/use-space-capabilities.js'
import ConnectServerDialog from './ConnectServerDialog.js'
import FocusTrapDialog from './FocusTrapDialog.js'
import MotionPresence from './MotionPresence.js'
import DocHelp from './DocHelp.js'
import FeatureTour from './FeatureTour.js'
import './Onboarding.css'

const TITLES: Record<GuideStep, string> = { get mode() { return t("Choose how to use SkillHub") }, get agents() { return t("Discover local agents") }, get ai() { return t("AI & avatars") }, get tour() { return t("Explore SkillHub") }, get done() { return t("Ready to go") } }

export default function Onboarding() {
  useI18n()
  const space = useStore(state => state.activeSpace)
  const pending = useStore(state => state.spacePending)
  const auth = useStore(state => state.authStatus)
  const user = useStore(state => state.currentUser)
  const agents = useStore(state => state.agentCapabilities)
  const caps = useSpaceCapabilities()
  const [step, setStep] = useState<GuideStep | null>(null)
  const [upgrade, setUpgrade] = useState(false)
  const [connection, setConnection] = useState<string | null>(null)
  const [selfhost, setSelfhost] = useState(false)
  const [noServer, setNoServer] = useState(false)
  const [paused, setPaused] = useState(false)
  const [unmanaged, setUnmanaged] = useState<UnmanagedSkill[] | null>(null)
  const [scanError, setScanError] = useState(false)
  const [probeMessage, setProbeMessage] = useState<string | null>(null)
  const [probing, setProbing] = useState(false)
  const probeId = useRef<string | null>(null)
  const initialized = useRef(false)
  const admin = caps.profile === 'selfhost' && user?.marketplaceRole === 'admin'
  const probeClaude = async (): Promise<void> => {
    if (!space || !admin || probeId.current) return
    const id = crypto.randomUUID()
    const owner = user?.id
    const current = (): boolean => {
      const state = useStore.getState()
      return probeId.current === id && state.activeSpace?.spaceId === space.spaceId
        && state.activeSpace.generation === space.generation && state.currentUser?.id === owner
        && state.currentUser?.marketplaceRole === 'admin'
    }
    probeId.current = id
    setProbing(true)
    setProbeMessage(null)
    try {
      const result = await localInferenceProbe(space, id)
      if (!current()) return
      const claude = result.probes.find(probe => probe.agent === 'claude')
      setProbeMessage(claude?.available ? t("Claude Code is available. Enable local analysis in AI settings.") : localInferenceError(claude?.reason ?? 'NOT_INSTALLED'))
    } catch { if (current()) setProbeMessage(t("Check failed. Please try again.")) }
    finally { if (probeId.current === id) { probeId.current = null; setProbing(false) } }
  }
  useLayoutEffect(() => {
    setProbeMessage(null)
    setProbing(false)
    return () => {
      const id = probeId.current
      probeId.current = null
      if (id && space) void localInferenceCancel(space, id).catch(() => {})
    }
  }, [space?.spaceId, space?.generation, user?.id, admin, step, paused])
  const persist = (next: GuideStep | null, spaceId = space?.spaceId): void => {
    writePreference(GUIDE_PROGRESS_KEY, next ? JSON.stringify({ step: next, spaceId }) : '')
    setStep(next)
  }
  const advance = (): void => {
    if (!step || !space) return
    if (step !== 'ai' || admin) writePreference(completionKey(step, space.spaceId), '1')
    if (step === 'done') writePreference(completionKey('completed', space.spaceId), '1')
    persist(nextGuideStep(step, admin))
  }
  useEffect(() => {
    const replay = (): void => {
      setUpgrade(false); setPaused(false); setSelfhost(false); setNoServer(false)
      persist('mode', useStore.getState().activeSpace?.spaceId)
    }
    window.addEventListener('skillhub-show-onboarding', replay)
    return () => window.removeEventListener('skillhub-show-onboarding', replay)
  }, [])
  useEffect(() => {
    if (!space || pending || auth === 'restoring' || initialized.current) return
    let active = true
    void onboardingEvidence().then(evidence => {
      if (!active || initialized.current) return
      initialized.current = true
      const progress = restoreGuideProgress(readPreference(GUIDE_PROGRESS_KEY), space.spaceId, admin)
      if (progress) { setStep(progress); return }
      const kind = onboardingKind({ ...evidence, hasSession: evidence.hasSession || hadLegacySession() || Boolean(user),
        completed: readPreference(completionKey('completed', space.spaceId)) === '1', introSeen: readPreference(completionKey('intro', space.spaceId)) === '1' })
      if (kind === 'welcome') persist('mode')
      if (kind === 'upgrade') setUpgrade(true)
    }).catch(() => { /* Unreadable evidence must never classify an existing installation as new. */ })
    return () => { active = false }
  }, [space, pending, auth, user])
  useEffect(() => {
    if (!space || pending || auth === 'restoring' || step !== 'ai') return
    const normalized = restoreGuideProgress(readPreference(GUIDE_PROGRESS_KEY), space.spaceId, admin)
    if (normalized !== 'ai') persist('tour')
  }, [space, pending, auth, admin, step])
  useEffect(() => {
    if (step !== 'agents') return
    let active = true
    void refreshAgentCapabilities()
    void getUnmanagedAgentSkills().then(value => { if (active) setUnmanaged(value.filter(skill => skill.name !== 'yitan-skillhub-manager')) })
      .catch(() => { if (active) setScanError(true) })
    return () => { active = false }
  }, [step])
  const renderDialog = () => {
  if (!space) return null
  if (upgrade) return <FocusTrapDialog className="modal-layer" label={t("Open source & self-hosting")} onEscape={() => {
    writePreference(completionKey('intro', space.spaceId), '1'); setUpgrade(false)
  }}><div className="modal-card onboarding-card"><div className="modal-head"><h2>{t("Open source & self-hosting")}</h2></div>
    <p className="modal-copy">{t("SkillHub now supports local-only, Yitan Official, and self-hosted modes. Your data, sign-in and current space stay the same. Learn more or switch in settings anytime.")}</p>
    <div className="modal-actions"><DocHelp topic="local" label={t("Learn about self-hosting")} className="btn btn-ghost" /><button autoFocus className="btn btn-primary" onClick={() => {
      writePreference(completionKey('intro', space.spaceId), '1'); setUpgrade(false)
    }}>{t("Got it")}</button></div></div></FocusTrapDialog>
  if (!step) return null
  if (connection !== null) return <ConnectServerDialog target={connection} onClose={() => setConnection(null)} onConnected={destination => {
    // ConnectServerDialog reloads after committing; save the destination step first.
    writePreference(completionKey('mode', destination.spaceId), '1')
    persist('agents', destination.spaceId); setConnection(null)
  }} />
  if (paused) return <div className="onboarding-resume" role="status"><button className="btn btn-primary" onClick={() => setPaused(false)}>{t("Resume setup")}</button></div>
  if (step === 'tour') return <FeatureTour onDone={advance} />
  return <FocusTrapDialog className="modal-layer" label={TITLES[step]} onEscape={advance}>
    <div className="modal-card onboarding-card">
      <div className="modal-head"><div><span className="eyebrow">{t("Getting started ·")} {GUIDE_STEPS.indexOf(step) + 1} / 5</span><h2>{TITLES[step]}</h2></div></div>
      <div className="onboarding-body">
        {step === 'mode' && <>
          <div className="settings-group">
            {([
              ['official', t("Yitan Official"), t("Sign in to sync and share with your team. The service and backups are managed by Yitan.")],
              ['local', t("Local only"), t("Import, version and install locally, with personal keys. No server required.")],
              ['selfhost', 'Self-hosted', t("Use your own accounts and storage; maintain your own server, AI and backups.")],
            ] as const).map(([mode, title, description]) => <div className="settings-row" key={mode}><div className="settings-row-info"><b>{title} {mode === 'official' && <span className="chip chip-accent">{t("Recommended")}</span>} {mode === caps.profile && <span className="chip">{t("Current")}</span>}</b><span>{description}</span></div>
              <button className="btn btn-ghost btn-sm" disabled={mode === caps.profile} onClick={() => {
                if (mode === 'selfhost') { setSelfhost(true); return }
                setConnection(mode)
              }}>{mode === caps.profile ? t("Current") : t("Select")}</button></div>)}
          </div>
          <p className="connection-caption">{t("If you skip this, Yitan Official remains selected. You can browse the official store in any mode.")}</p><DocHelp topic="modes" label={t("Compare modes")} />
          {selfhost && <div className="settings-group"><div className="settings-row"><b>{t("Already have a server?")}</b><button className="btn btn-primary btn-sm" onClick={() => setConnection('')}>{t("Yes, connect")}</button><button className="btn btn-ghost btn-sm" onClick={() => setNoServer(true)}>{t("Not yet")}</button></div>
            {noServer && <div className="settings-row"><div className="settings-row-info"><b>{t("You can deploy one on this computer")}</b><span>{t("A local deployment still needs a database and backups. You can also manage local Skills first.")}</span></div><DocHelp topic="local" label={t("Local deployment docs")} /><button className="btn btn-ghost btn-sm" onClick={() => caps.profile === 'local' ? advance() : setConnection('local')}>{t("Choose local only")}</button></div>}</div>}
        </>}
        {step === 'agents' && <>
          <div className="settings-group">{agents.filter(agent => agent.detected).map(agent => <div className="settings-row" key={agent.key}><div className="settings-row-info"><b>{agent.name}</b><span>{agent.dir}</span></div><span className="chip">{unmanaged ? t("{length} unmanaged Skills", { length: unmanaged.filter(skill => skill.sources.some(source => source.agentKey === agent.key)).length }) : scanError ? t("Could not read directory") : t("Loading…")}</span></div>)}</div>
          {!agents.some(agent => agent.detected) && <p className="connection-caption">{t("No installed agents found. Check again in settings after installing one.")}</p>}
          <button className="btn btn-ghost" onClick={() => { useStore.getState().setView('skills'); useStore.getState().setSkillTab('local'); setPaused(true) }}>{t("Import existing Skills")}</button>
          <p className="connection-caption">{t("Select existing Skills under Local, then click Add to SkillHub.")}</p>
        </>}
        {step === 'ai' && admin && <>
          <p className="connection-caption">{t("Skip configuration for now. Existing content and manual imports still work; the instance admin configures AI and fal.ai.")}</p>
          {agents.some(agent => agent.detected && agent.key === 'claude') && <><p className="connection-caption">{t("Claude Code detected. The availability check verifies its version, sign-in and isolation, and makes a minimal request that uses a small amount of your subscription quota.")}</p><button className="btn btn-ghost" disabled={probing} onClick={() => void probeClaude()}>{probing ? t("Checking…") : t("Check availability")}</button></>}
          {probeMessage && <p className="inline-status" role="status">{probeMessage}</p>}
          <button className="btn btn-ghost" onClick={() => { useStore.getState().setView('settings'); setPaused(true) }}>{t("Open AI & avatar settings")}</button><DocHelp topic="claude" label={t("About local Claude Code")} className="connection-link" />
        </>}
        {step === 'done' && <><p className="connection-caption">{t("Import your first Skill or find one in the store. You can change all settings later.")}</p>
          <button className="btn btn-ghost" onClick={() => { useStore.getState().setView('skills'); useStore.getState().setSkillTab('local'); advance() }}>{t("Import existing Skills")}</button>
          <button className="btn btn-ghost" onClick={() => { useStore.getState().setView('marketplace'); advance() }}>{t("Browse the store")}</button><DocHelp topic="start" label={t("Read the docs")} className="connection-link" /></>}
      </div>
      <div className="modal-actions"><button className="btn btn-ghost" onClick={advance}>{step === 'ai' ? t("Not now") : t("Skip")}</button><button className="btn btn-primary" onClick={advance}>{step === 'done' ? t("Get started") : t("Next")}</button></div>
    </div>
  </FocusTrapDialog>
  }
  return <MotionPresence key={space?.spaceId ?? 'none'}>{renderDialog()}</MotionPresence>
}
