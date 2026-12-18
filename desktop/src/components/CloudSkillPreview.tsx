import { t, useI18n } from '../lib/i18n.js'
import type { LocalSkill } from '../store/index.js'
import { SkillAvatarIcon } from './SkillAvatarIcon.js'
import { useSkillAvatarDisplay } from '../lib/skill-avatar-operations.js'
import { useSpaceCapabilities } from '../lib/use-space-capabilities.js'
import { isServerUnanalysed } from '../lib/instance-settings.js'

/** List metadata is usable immediately; local filesystem actions wait for verified landing. */
export default function CloudSkillPreview({ skill }: { skill: LocalSkill }) {
  const { avatarUrl, previewUrl, instanceMedia } = useSkillAvatarDisplay(skill, true)
  useI18n()
  const unanalysed = isServerUnanalysed(useSpaceCapabilities().profile, skill.serverAnalysisStatus)
  return <aside className="local-skill-preview" aria-label={t("{displayName} cloud preview", { displayName: skill.displayName })}>
    <header className="local-preview-head"><SkillAvatarIcon avatarUrl={avatarUrl} previewUrl={previewUrl} instanceMedia={instanceMedia} size={56} />
      <div><span className="eyebrow">{t("Cloud Skill")}</span><h2>{skill.displayName}</h2><span className="mono">{skill.name}</span></div>
    </header>
    <section className="local-preview-profile">{unanalysed && <span className="inline-status checking">{t("Not analyzed")}</span>}<p>{skill.description}</p>
      <p role="status">{skill.cloudDownload?.error ? `${skill.cloudDownload.error}. Retrying shortly` : skill.cloudDownload?.phase === 'ready' ? t("Downloaded. Reading local content") : t("Downloading. Available when complete")}</p>
    </section>
  </aside>
}
