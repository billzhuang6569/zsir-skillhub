import MotionPresence from './MotionPresence.js'
import { useEffect, useRef, useState } from 'react'
import type { Team, LocalSkill } from '../store/index.js'
import { useMediaUrl } from '../lib/media.js'
import { t, useI18n } from '../lib/i18n.js'
import { teamSkillHasUpdate } from '../lib/skill-library.js'
import AnchoredPopover from './AnchoredPopover.js'
import { Icon } from './Icon.js'

export function TeamAvatar({ team }: { team: Team }) {
  const url = useMediaUrl(team.avatarUrl)
  const [failed, setFailed] = useState<string | null>(null)
  return <span className="team-shared-team-mark" aria-hidden="true">
    {url && url !== failed ? <img src={url} alt="" onError={() => setFailed(url)} /> : <Icon name="users" size={13} />}
  </span>
}

function readPins(key: string): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) || '[]')
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []
  } catch { return [] }
}

export default function TeamSwitcher({ teams, activeTeam, teamSkills, identity, onChoose, onManage }: {
  teams: Team[]; activeTeam: Team; teamSkills: Record<string, LocalSkill[]>; identity: string
  onChoose: (teamId: string) => void; onManage: () => void
}) {
  useI18n()
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const storageKey = `skillhub.team-pins:${identity}`
  const [saved, setSaved] = useState(() => ({ key: storageKey, pins: readPins(storageKey) }))
  const pins = saved.key === storageKey ? saved.pins : readPins(storageKey)
  useEffect(() => { setOpen(false); setQuery('') }, [identity])
  const togglePin = (id: string): void => {
    const next = pins.includes(id) ? pins.filter(value => value !== id) : [...pins, id]
    setSaved({ key: storageKey, pins: next })
    try { localStorage.setItem(storageKey, JSON.stringify(next)) } catch { /* Private browsing keeps session pins. */ }
  }
  const count = (team: Team): number => teamSkills[team.id]?.length ?? team.sharedCount
  const updates = (team: Team): number => (teamSkills[team.id] ?? []).filter(teamSkillHasUpdate).length
  const matches = teams.filter(team => team.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
  const groups = [
    { label: t("Pinned"), items: matches.filter(team => pins.includes(team.id)) },
    { label: t("All Teams"), items: matches.filter(team => !pins.includes(team.id)) },
  ]
  const content = <><TeamAvatar team={activeTeam} /><span className="team-switcher-name">{activeTeam.name}</span><span className="team-switcher-count">{count(activeTeam)}</span></>
  if (teams.length === 1) return <span className="team-shared-selector-trigger is-solo">{content}</span>
  return <>
    <button ref={anchor} type="button" className="team-shared-selector-trigger" aria-label={t("Switch team")} aria-haspopup="menu" aria-expanded={open} onClick={() => { setOpen(value => !value); setQuery('') }}>
      {content}{teams.some(team => team.id !== activeTeam.id && updates(team) > 0) && <span className="team-switcher-dot" aria-label={t("Updates in other teams")} />}<Icon name="chevron-down" size={13} />
    </button>
    <MotionPresence>{open && <AnchoredPopover anchor={anchor} className="team-picker-pop" onClose={() => setOpen(false)}>
      <div role="menu" aria-label={t("Switch team")} onKeyDown={event => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setOpen(false); anchor.current?.focus(); return }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
        if (event.target instanceof HTMLInputElement && !['ArrowDown', 'ArrowUp'].includes(event.key)) return
        const choices = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('.tp-pick-select'))
        if (!choices.length) return
        event.preventDefault()
        const index = choices.indexOf(document.activeElement as HTMLButtonElement)
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? choices.length - 1 : index < 0 ? (event.key === 'ArrowDown' ? 0 : choices.length - 1) : (index + (event.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length
        choices[next]?.focus()
      }}>
        <label className="tp-pick-search"><Icon name="search" size={14} /><input autoFocus aria-label={t("Search teams")} placeholder={t("Search teams")} value={query} onChange={event => setQuery(event.target.value)} />{query && <button type="button" className="ico-btn sm" aria-label={t("Clear search")} onClick={() => setQuery('')}><Icon name="x" size={12} /></button>}</label>
        <div className="tp-pick-body">
          {groups.map(group => group.items.length > 0 && <div key={group.label} role="group" aria-label={group.label}>
            <div className="tp-pick-group">{group.label}<span>{group.items.length}</span></div>
            {group.items.map(team => <div className={`tp-pick-row${team.id === activeTeam.id ? ' is-active' : ''}`} key={team.id}>
              <button className="tp-pick-select" type="button" role="menuitemradio" aria-checked={team.id === activeTeam.id} onClick={() => { setOpen(false); onChoose(team.id) }}>
                <TeamAvatar team={team} /><span className="tp-pick-meta"><b>{team.name}</b><small>{t("{count} skills", { count: count(team) })} · {team.role === 'owner' ? t("Owner") : t("Member")}</small></span>
              </button>
              <div className="tp-pick-right">
                <span className="tp-pick-upd-slot">{updates(team) > 0 && <span className="chip chip-iris" aria-label={t("{count} updates", { count: updates(team) })}>↑ {updates(team)}</span>}</span>
                <button className={`tp-pick-pin${pins.includes(team.id) ? ' pinned' : ''}`} type="button" aria-pressed={pins.includes(team.id)} aria-label={t("Pin team {name}", { name: team.name })} onClick={() => togglePin(team.id)}><Icon name="star" size={13} /></button>
                <span className="tp-pick-check-slot">{team.id === activeTeam.id && <span className="tp-pick-check"><Icon name="check" size={11} /></span>}</span>
              </div>
            </div>)}
          </div>)}
          {matches.length === 0 && <p className="tp-pick-empty">{t("No matching teams")}</p>}
        </div>
        <div className="tp-pick-foot"><span>{t("{count} teams", { count: teams.length })}</span><button type="button" className="btn btn-ghost btn-sm" onClick={() => { setOpen(false); onManage() }}>{t("Manage Teams")}<Icon name="external-link" size={12} /></button></div>
      </div>
    </AnchoredPopover>}</MotionPresence>
  </>
}
