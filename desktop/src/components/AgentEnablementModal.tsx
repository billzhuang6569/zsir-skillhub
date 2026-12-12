import { t, useI18n } from '../lib/i18n.js'
import { useEffect, useState } from 'react'
import ConfirmModal from './ConfirmModal.js'
import { installSkill, preflightInstallSkill, type ImportSkillPreflight } from '../lib/tauri.js'
import { userMessage } from '../lib/user-message.js'

export default function AgentEnablementModal({ skillId, agent, onClose, onEnabled }: { skillId: string; agent: string; onClose: () => void; onEnabled: () => Promise<void> }) {
  useI18n()
  const [plan, setPlan] = useState<ImportSkillPreflight | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let disposed = false
    void preflightInstallSkill(skillId, [agent]).then(value => { if (!disposed) setPlan(value) }).catch(reason => { if (!disposed) setError(userMessage(reason)) })
    return () => { disposed = true }
  }, [skillId, agent])
  const enable = async (): Promise<void> => {
    if (!plan || busy) return
    setBusy(true); setError(null)
    try { await installSkill(skillId, [agent], { replaceConflicts: true, planDigest: plan.planDigest }); await onEnabled(); onClose() }
    catch (reason: unknown) { setError(userMessage(reason)); setPlan(null); void preflightInstallSkill(skillId, [agent]).then(setPlan).catch(() => {}) }
    finally { setBusy(false) }
  }
  return <ConfirmModal title={t("Enable Skill")} description={t("Back up the existing Agent skill, then enable this copy. The backup stays available in Trash.")} confirmLabel={t("Back Up & Enable")} busy={busy} confirmDisabled={!plan} onCancel={onClose} onConfirm={() => void enable()}>
    {error && <p role="alert">{error}</p>}
  </ConfirmModal>
}
