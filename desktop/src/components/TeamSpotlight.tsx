import { t, useI18n } from '../lib/i18n.js'
import { teamSpotlight } from '../lib/team-portal.js'
import { skillUpdateVersions } from '../lib/skill-update-visual.js'
import { skillListText } from '../lib/skill-title.js'
import { useStore, type LocalSkill } from '../store/index.js'
import { SkillAvatarIcon } from './SkillAvatarIcon.js'
import TeamSkillUpdateButton from './TeamSkillUpdateButton.js'
import VersionChip from './VersionChip.js'
import { Icon } from './Icon.js'
import Collapse from './Collapse.js'
import MotionList from './MotionList.js'

export default function TeamSpotlight({ skills, collapsed, onToggle, resetKey = '' }: { skills: LocalSkill[]; collapsed: boolean; onToggle: () => void; resetKey?: string }) {
  useI18n()
  const sheet = useStore(state => state.sheet)
  const preference = useStore(state => state.skillTitlePreference)
  const { top, recent } = teamSpotlight(skills)
  if (!skills.length) return null
  const groups = skills.length <= 2 ? [{ label: t("New & Updated"), rows: recent, ranked: false }] : [{ label: t("Top Used"), rows: top, ranked: true }, { label: t("New & Updated"), rows: recent, ranked: false }]
  return <div className="tp-spotlight">
    <div className="tp-spotlight-bar"><span><Icon name="sparkles" size={14} />{t("Team Spotlight")}</span><button className="btn btn-ghost btn-sm" type="button" aria-expanded={!collapsed} aria-controls="team-spotlight-content" onClick={onToggle}>{collapsed ? t("Show Spotlight") : t("Collapse Spotlight")}<Icon name="chevron-down" size={12} className={`motion-chevron${collapsed ? '' : ' expanded'}`} /></button></div>
    <Collapse collapsed={collapsed} id="team-spotlight-content">
    <div className={`tp-spotlight-grid${skills.length <= 2 ? ' compact' : ''}`}>
    {groups.map(group => <section className="tp-module" key={group.label} aria-label={group.label}>
      <div className="tp-mod-head"><span><Icon name={group.ranked ? 'trending-up' : 'sparkles'} size={14} /><b>{group.label}</b></span></div>
      <MotionList resetKey={`${resetKey}:${skills.map(skill => skill.id).join('|')}:${collapsed}`}>
      {group.rows.map((skill, index) => {
        const title = skillListText(skill, preference)
        const update = skillUpdateVersions(skill)
        const open = (): void => useStore.getState().openSkillSheet(skill.id)
        return <div className={`tp-spot-row${sheet?.kind === 'skill' && sheet.skillId === skill.id ? ' selected' : ''}`} data-skill-id={skill.id} role="button" tabIndex={0} key={skill.id} aria-label={t("Inspect Skill") + ': ' + title.primary} onClick={open} onKeyDown={event => { if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); open() } }}>
          {group.ranked && <span className={`tp-rank-num r${index + 1}`}>{index + 1}</span>}
          <SkillAvatarIcon avatarUrl={skill.avatarUrl} size={32} className="skill-av sm shared" hasUpdate={Boolean(update)} />
          <span className="tp-spot-main"><b className={preference === 'skill-name' ? 'mono' : ''}>{title.primary}</b><small>{group.ranked ? t("{count} installs", { count: skill.installCount || 0 }) : skill.sharedBy?.displayName || skill.authorName || title.secondary}</small></span>
          <span className="tp-spot-act">{update && skill.acquisitionSource === 'team' ? <TeamSkillUpdateButton skill={skill} compact /> : <VersionChip current={skill.latestVersion || skill.version} />}</span>
        </div>
      })}</MotionList>
    </section>)}
    </div></Collapse>
  </div>
}
