import { t, useI18n } from '../lib/i18n.js'
import { MotionSurface } from './MotionPresence.js'
import { userMessage } from '../lib/user-message.js'
import { memo, useState } from 'react'
import { useStore } from '../store/index.js'
import { openAgentSkillDir, openSkillDir, libraryJoinLocal } from '../lib/tauri.js'
import { LIBRARY_ENTRIES_CHANGED_EVENT } from '../lib/library-sync.js'
import AgentBrandIcon from './AgentBrandIcon.js'
import { Icon } from './Icon.js'
import { toast } from './Toast.js'
import { EMPTY_COPY } from '../lib/state-copy.js'
import { formatVersionBadge } from '../lib/versioning.js'
import './LocalSkillPreviewPanel.css'

function messageOf(error: unknown): string {
  return userMessage(error)
}

function LocalSkillPreviewPanel() {
  useI18n()
  const skill = useStore((state) => state.localSkillPreview)
  const requestLocalSkillImport = useStore((state) => state.requestLocalSkillImport)
  const [opening, setOpening] = useState(false)
  const [joining, setJoining] = useState(false)
  const [expandedDescriptions, setExpandedDescriptions] = useState<Set<string>>(new Set())

  if (!skill) return <MotionSurface><aside className="local-skill-preview empty" aria-label={t("Local skill preview")}>
    <div className="local-preview-empty-icon"><Icon name="doc" size={18} /></div>
    <h2>{EMPTY_COPY.localPreview.title}</h2>
    <p>{EMPTY_COPY.localPreview.hint}</p>
  </aside></MotionSurface>

  const openInFileManager = async (): Promise<void> => {
    const source = skill.sources[0]
    if (!source || opening) return
    setOpening(true)
    try {
      if (skill.managedSkillId) await openSkillDir(skill.managedSkillId)
      else await openAgentSkillDir(source.agentKey, source.entryName, source.group)
    } catch (error: unknown) {
      toast(t("Could not open folder: {value}", { value: messageOf(error) }), 'error')
    } finally {
      setOpening(false)
    }
  }

  return <MotionSurface><aside className="local-skill-preview" aria-label={t("{displayName} local preview", { displayName: skill.displayName })}>
    <header className="local-preview-head">
      <h2 title={skill.displayName}>{skill.displayName}</h2>
      <span className="chip">{t("Unmanaged")}</span>
    </header>

    <section className="local-preview-hero">
      <div className="kicker">
        <span className="mono">{formatVersionBadge(skill.version || t("Local"))}</span>
        <span>{t("· Unmanaged")}</span>
      </div>
      <h3 className="mono" title={skill.name}>{skill.name}</h3>
      <p className={`insp-hero-desc${!skill.description || skill.description.length <= 78 || expandedDescriptions.has(skill.id) ? ' expanded' : ''}`}>{skill.description || t("No description yet. Import into SkillHub to manage versions, keys, and agent installs.")}</p>
      {skill.description && skill.description.length > 78 && <button type="button" className="insp-more-btn" aria-expanded={expandedDescriptions.has(skill.id)} onClick={() => setExpandedDescriptions(previous => { const next = new Set(previous); if (next.has(skill.id)) next.delete(skill.id); else next.add(skill.id); return next })}>{expandedDescriptions.has(skill.id) ? t("Less") : t("More")} <Icon name={expandedDescriptions.has(skill.id) ? 'chevron-up' : 'chevron-down'} size={10} /></button>}
    </section>

    <section className="local-preview-sources">
      <h3>{t("Detected In")}</h3>
      {skill.sources.map((source) => <div key={`${source.agentKey}:${source.group ?? ''}/${source.entryName}`}>
        <AgentBrandIcon agent={{ key: source.agentKey, name: source.agentName }} size={22} />
        <span><b>{source.agentName}</b><small className="mono">{source.group ? `${source.group}/${source.entryName}` : source.entryName}</small></span>
      </div>)}
      <p className="local-preview-path mono" title={skill.localPath}>{skill.localPath}</p>
      {skill.sources.some((source) => source.group) && <p className="local-preview-note">{t("Located in a grouped folder. Importing copies files into SkillHub while leaving the original folder intact.")}</p>}
    </section>

    <div className="local-preview-actions">
      {skill.joinLocalId ? <button type="button" className="btn btn-obsidian full" disabled={joining} onClick={() => {
        setJoining(true)
        void libraryJoinLocal([skill.joinLocalId!]).then(report => {
          toast(report.problems.length ? t("Queued for sync; will retry shortly") : t("Added to Cloud Sync"))
          window.dispatchEvent(new Event(LIBRARY_ENTRIES_CHANGED_EVENT))
        }).catch((reason: unknown) => toast(messageOf(reason), 'error')).finally(() => setJoining(false))
      }}><Icon name="cloud" size={13} />{joining ? t("Adding…") : t("Add to Cloud Sync")}</button>
        : !skill.managedSkillId && <button type="button" className="btn btn-obsidian full" disabled={skill.alreadyManaged} onClick={() => requestLocalSkillImport(skill.id)}><Icon name="plus" size={13} />{skill.alreadyManaged ? t("Already Managed") : t("Import to SkillHub")}</button>}
      <button type="button" className="btn btn-white btn-sm full" disabled={opening} onClick={() => void openInFileManager()}><Icon name="folder" size={12} />{t("Open Folder")}</button>
    </div>
  </aside></MotionSurface>
}

export default memo(LocalSkillPreviewPanel)
