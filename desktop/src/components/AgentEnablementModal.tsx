import { t, useI18n } from '../lib/i18n.js'
import { useEffect, useState } from 'react'
import ConfirmModal from './ConfirmModal.js'
import { installSkill, preflightInstallSkill, type ImportSkillPreflight } from '../lib/tauri.js'
import { userMessage } from '../lib/user-message.js'
import { captureSessionScope, requireSessionSpace, sessionScopeMatches, sessionSpaceMatches } from '../lib/session-scope.js'

export default function AgentEnablementModal({ skillId, agent, onClose, onEnabled }: { skillId: string; agent: string; onClose: () => void; onEnabled: () => Promise<void> }) {
  useI18n()
  const [plan, setPlan] = useState<ImportSkillPreflight | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let disposed = false
    const scope = captureSessionScope()
    void requireSessionSpace(scope).then(space => preflightInstallSkill(skillId, [agent], space)).then(async value => {
      await requireSessionSpace(scope)
      if (!disposed && sessionScopeMatches(scope)) setPlan(value)
    }).catch(async reason => { if (!disposed && await sessionSpaceMatches(scope)) setError(userMessage(reason)) })
    return () => { disposed = true }
  }, [skillId, agent])
  const enable = async (): Promise<void> => {
    const scope = captureSessionScope()
    if (!plan || busy) return
    setBusy(true); setError(null)
    try {
      await installSkill(skillId, [agent], { replaceConflicts: true, planDigest: plan.planDigest }, await requireSessionSpace(scope))
      await requireSessionSpace(scope)
      if (!await sessionSpaceMatches(scope)) return
      await onEnabled()
      await requireSessionSpace(scope)
      onClose()
    } catch (reason: unknown) {
      if (!await sessionSpaceMatches(scope)) return
      setError(userMessage(reason)); setPlan(null)
      try {
        const value = await preflightInstallSkill(skillId, [agent], await requireSessionSpace(scope))
        await requireSessionSpace(scope)
        if (sessionScopeMatches(scope)) setPlan(value)
      } catch { /* Keep the explicit failure for this operation. */ }
    } finally { if (await sessionSpaceMatches(scope)) setBusy(false) }
  }
  return <ConfirmModal title={t("Enable Skill")} description={t("Back up the existing Agent skill, then enable this copy. The backup stays available in Trash.")} confirmLabel={t("Back Up & Enable")} busy={busy} confirmDisabled={!plan} onCancel={onClose} onConfirm={() => void enable()}>
    {error && <p role="alert">{error}</p>}
  </ConfirmModal>
}
