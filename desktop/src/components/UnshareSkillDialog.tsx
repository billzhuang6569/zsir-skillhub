import { t, useI18n } from '../lib/i18n.js'
import { useState } from 'react'
import { useStore, type LocalSkill, type Team } from '../store/index.js'
import { apiUnshareSkill, ApiError, sameSpace } from '../lib/api.js'
import { userMessage } from '../lib/user-message.js'
import ConfirmModal from './ConfirmModal.js'
import { toast } from './Toast.js'

export default function UnshareSkillDialog({ skill, team, onClose }: { skill: LocalSkill; team: Team; onClose: () => void }) {
  useI18n()
  const [busy, setBusy] = useState(false)
  const confirm = async (): Promise<void> => {
    const { activeSpace, currentUser } = useStore.getState()
    if (!navigator.onLine) { toast(t("You are offline. Connect to unshare."), 'error'); return }
    if (!activeSpace || !currentUser || !skill.serverId || busy) return
    setBusy(true)
    const current = (): boolean => sameSpace(activeSpace, useStore.getState().activeSpace)
      && currentUser.id === useStore.getState().currentUser?.id
    try {
      await apiUnshareSkill(skill.serverId, team.id, activeSpace)
      if (!current()) return
      const state = useStore.getState()
      state.setSkills(state.skills.map(item => {
        if (item.serverId !== skill.serverId) return item
        const sharedTo = { ...item.sharedTo }
        delete sharedTo[team.id]
        return { ...item, sharedTo }
      }))
      state.setTeamSkills(team.id, (state.teamSkills[team.id] ?? []).filter(item => item.serverId !== skill.serverId), null)
      if (state.sheet?.kind === 'skill' && state.sheet.skillId === skill.id) state.closeSheet()
      window.dispatchEvent(new CustomEvent('skillhub:refresh-team-shares', { detail: { unsharedTeamId: team.id, unsharedSkillId: skill.serverId } }))
      toast(t("Unshared from “{name}”", { name: team.name }))
      onClose()
    } catch (error: unknown) {
      if (!current()) return
      toast(error instanceof ApiError && error.status === 403 ? t("Cannot unshare: author identity or team permissions have changed")
        : error instanceof ApiError && error.status === 404 ? t("This Skill has already been unshared or deleted") : userMessage(error), 'error')
      window.dispatchEvent(new Event('skillhub:refresh-team-shares'))
      onClose()
    } finally {
      setBusy(false)
    }
  }
  return <ConfirmModal title={t("Unshare “{name}” from “{name2}”?", { name: skill.name, name2: team.name })}
    description={t("Team members can no longer install or receive updates. Existing copies remain, but the Skill will no longer use team keys at runtime. Your own Skill is unaffected and can be shared again.")}
    confirmLabel={t("Unshare")} destructive busy={busy} onCancel={onClose} onConfirm={() => void confirm()} />
}
