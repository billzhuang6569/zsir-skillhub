import { useLayoutEffect, useRef } from 'react'
import { t, useI18n } from '../lib/i18n.js'
import type { UnmanagedSkill } from '../lib/tauri.js'
import AgentBrandIcon from './AgentBrandIcon.js'
import './Taxonomy.css'

type Props = { skill: UnmanagedSkill; alreadyManaged: boolean; previewed: boolean; onImport?: () => void }
export default function UnmanagedSkillCard({ skill, alreadyManaged, previewed, onImport }: Props) {
  useI18n()
  const path = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const node = path.current
    if (!node) return
    const measure = (): void => { const track = node.firstElementChild as HTMLElement | null; const travel = Math.max(0, (track?.scrollWidth ?? 0) - node.clientWidth); node.classList.toggle('is-overflow', travel > 0); node.style.setProperty('--unm-shift', `${-travel}px`); node.style.setProperty('--unm-dur', `${Math.max(4.8, travel / 45)}s`) }
    measure(); const observer = new ResizeObserver(measure); observer.observe(node)
    return () => observer.disconnect()
  }, [skill.localPath])
  const source = skill.sources[0]
  return <article className={`local-library-card unmanaged-compact${previewed ? ' previewed' : ''}`}>
    <AgentBrandIcon agent={{ key: source?.agentKey ?? 'agent-skills', name: source?.agentName ?? t('Local Agent') }} size={20} />
    <b className="unm-slug mono" title={skill.name}>{skill.name}</b>
    <span className="unm-path-wrap" ref={path} title={skill.localPath}><span className="unm-path-track mono">{skill.localPath}</span></span>
    <button type="button" className="unm-imp-btn" disabled={alreadyManaged && !skill.joinLocalId} onClick={event => { event.stopPropagation(); onImport?.() }}>{alreadyManaged && !skill.joinLocalId ? t('Managed') : t('Import')}</button>
  </article>
}
