import { t, useI18n } from '../lib/i18n.js'
import MotionPresence from './MotionPresence.js'
import { useEffect, useState } from 'react'
import { useStore, type LocalSkill } from '../store/index.js'
import FocusTrapDialog from './FocusTrapDialog.js'
import { Icon } from './Icon.js'
import { KeyRequirementList, useSkillKeyPolicy } from './SkillKeys.js'
import { canManageSkillAsset } from '../lib/ui-helpers.js'
import {
  KEY_GUIDE_EVENT,
  keyGuideSummary,
  keyRowStatus,
  keyViewerRole,
  rememberKeyGuideShown,
  type KeyGuideRequest,
} from '../lib/skill-keys.js'

/**
 * First-install guide (#255): after a Marketplace or team install that
 * declares keys, one dialog lists every key with its state. All ready →
 * 「已就绪」 and one click to close; keys that need a value are filled inline.
 * It opens once per Skill (remembered locally) and can be reached again from
 * the list badge and the Skill's 「需要的Key」 section.
 */
export default function KeyInstallGuide() {
  useI18n()
  const [skillId, setSkillId] = useState<string | null>(null)
  const skill = useStore((state) => skillId ? state.skills.find((item) => item.id === skillId) ?? null : null)
  const accountUserId = useStore((state) => state.currentUser?.id ?? null)

  useEffect(() => {
    const open = (event: Event): void => {
      const detail = (event as CustomEvent<KeyGuideRequest | undefined>).detail
      if (!detail?.skillId) return
      if (!useStore.getState().skills.find(item => item.id === detail.skillId)?.envDeps.some(dependency => !dependency.pending)) return
      rememberKeyGuideShown(detail.skillId)
      setSkillId(detail.skillId)
    }
    window.addEventListener(KEY_GUIDE_EVENT, open)
    return () => window.removeEventListener(KEY_GUIDE_EVENT, open)
  }, [])

  // Another account never inherits an open guide.
  useEffect(() => { setSkillId(null) }, [accountUserId])

  const declaredSkill = skill?.localPath ? { ...skill, envDeps: skill.envDeps.filter(dependency => !dependency.pending) } : null
  return <MotionPresence>{declaredSkill && declaredSkill.envDeps.length > 0 && <KeyInstallGuideDialog skill={declaredSkill} onClose={() => setSkillId(null)} />}</MotionPresence>
}

function KeyInstallGuideDialog({ skill, onClose }: { skill: LocalSkill; onClose: () => void }) {
  useI18n()
  const [page, setPage] = useState(0)
  const [busy, setBusy] = useState(false)
  const currentUser = useStore((state) => state.currentUser)
  const replaceSkill = useStore((state) => state.replaceSkill)
  const policy = useSkillKeyPolicy(skill)
  const role = keyViewerRole({ canManage: canManageSkillAsset(skill), signedIn: Boolean(currentUser), teamSkill: skill.acquisitionSource === 'team' || Boolean(skill.teamSharedFrom) })
  const statuses = skill.envDeps.map((dependency) => keyRowStatus(
    policy.rows.find((row) => row.key === dependency.key),
    policy.loading && policy.rows.length === 0,
    Boolean(policy.error),
  ))
  const summary = keyGuideSummary(statuses)
  const title = t("Keys required by {displayName}", { displayName: skill.displayName })

  return <FocusTrapDialog className="modal-layer above-sheet" label={title} onEscape={onClose} escapeDisabled={busy}>
    <div className="modal-card key-guide-card">
      <div className="modal-head">
        <div><span className="eyebrow">{t("Installation complete")}</span><h2>{title}</h2></div>
        <button type="button" className="ico-btn" disabled={busy} onClick={onClose} aria-label={t("Close key setup")}><Icon name="x" size={16} /></button>
      </div>
      <p className={`key-guide-summary${summary.allReady ? ' ready' : ''}`} role="status">
        {summary.allReady && <Icon name="check" size={14} />}
        {policy.loading && policy.rows.length === 0 ? t("Checking keys…") : policy.error ? t("Could not load key status") : summary.title}
        {policy.error && <button type="button" className="link-button" onClick={policy.reload}>{t("Retry")}</button>}
      </p>
      <KeyRequirementList skill={{ ...skill, envDeps: skill.envDeps.slice(page * 2, page * 2 + 2) }} role={role} policy={policy} replaceSkill={(updated) => replaceSkill(skill.id, updated)} variant="guide" onBusyChange={setBusy} />
      {skill.envDeps.length > 2 && <div className="unified-actions"><button type="button" className="btn btn-soft" disabled={busy || page === 0} onClick={() => setPage(page - 1)}>{t("Previous")}</button><span>{t("Page")} {page + 1} / {Math.ceil(skill.envDeps.length / 2)}</span><button type="button" className="btn btn-soft" disabled={busy || (page + 1) * 2 >= skill.envDeps.length} onClick={() => setPage(page + 1)}>{t("Next")}</button></div>}
      <div className="modal-actions">
        {summary.allReady
          ? <button type="button" className="btn btn-primary" autoFocus disabled={busy} onClick={onClose}>{t("Done")}</button>
          : <button type="button" className="btn btn-ghost" autoFocus disabled={busy} onClick={onClose}>{t("Not now")}</button>}
      </div>
    </div>
  </FocusTrapDialog>
}
