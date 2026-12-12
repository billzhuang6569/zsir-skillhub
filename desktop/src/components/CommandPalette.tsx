import { t, useI18n, currentLanguage } from '../lib/i18n.js'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import FocusTrapDialog from './FocusTrapDialog.js'
import { Icon, type IconName } from './Icon.js'
import { useStore, type View } from '../store/index.js'
import { useSpaceCapabilities } from '../lib/use-space-capabilities.js'
import { useTheme } from '../lib/use-theme.js'
import './CommandPalette.css'

type PaletteItem = {
  id: string
  group: 'Navigate' | 'Skills' | 'Teams' | 'Keys' | 'Actions'
  title: string
  sub?: string
  icon: IconName
  shortcut?: string
  run: () => void
}

export default function CommandPalette({
  onClose,
  onOpenProfile,
  onOpenDonate,
  onOpenFeedback,
  onOpenSpace,
  onOpenShortcuts,
}: {
  onClose: () => void
  onOpenProfile: () => void
  onOpenDonate: () => void
  onOpenFeedback: () => void
  onOpenSpace: () => void
  onOpenShortcuts: () => void
}) {
  useI18n()
  const skills = useStore((s) => s.skills)
  const teams = useStore((s) => s.teams)
  const keys = useStore((s) => s.unifiedKeys.context?.keys ?? [])
  const setView = useStore((s) => s.setView)
  const closeSheet = useStore((s) => s.closeSheet)
  const openSkillSheet = useStore((s) => s.openSkillSheet)
  const setActiveTeam = useStore((s) => s.setActiveTeam)
  const setKeysPageIntent = useStore((s) => s.setKeysPageIntent)
  const toggleSidebar = useStore((s) => s.toggleSidebar)
  const capabilities = useSpaceCapabilities()
  const theme = useTheme()

  const [query, setQuery] = useState('')
  const [activeIdx, setActiveIdx] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([])
  const [glider, setGlider] = useState<{ top: number; height: number } | null>(null)

  const goView = (next: View): void => {
    closeSheet()
    setView(next)
    onClose()
  }

  const allItems = useMemo<PaletteItem[]>(() => {
    const items: PaletteItem[] = [
      { id: 'nav-skills', group: 'Navigate', title: t("My Skills"), sub: t("Manage local & cloud skills"), icon: 'layers', shortcut: '1', run: () => goView('skills') },
      { id: 'nav-agents', group: 'Navigate', title: t("My Agents"), sub: t("Deployment matrix"), icon: 'cpu', shortcut: '2', run: () => goView('agents') },
      ...(capabilities.teams ? [
        { id: 'nav-team-skills', group: 'Navigate' as const, title: t("Team Shared"), sub: t("Shared team skill catalog"), icon: 'users' as const, shortcut: '3', run: () => goView('team-skills') },
        { id: 'nav-teams', group: 'Navigate' as const, title: t("My Teams"), sub: t("Members, skills & activity"), icon: 'layout-grid' as const, shortcut: '4', run: () => goView('teams') },
      ] : []),
      { id: 'nav-store', group: 'Navigate', title: t("Store"), sub: t("Discover & install public skills"), icon: 'store', shortcut: '5', run: () => goView('marketplace') },
      { id: 'nav-keys', group: 'Navigate', title: t("Keys"), sub: t("Encrypted key vault & wiring"), icon: 'key-round', shortcut: '6', run: () => goView('keys') },
      { id: 'nav-notifications', group: 'Navigate', title: t("Notifications"), sub: t("Approvals, run alerts & consents"), icon: 'bell', shortcut: '7', run: () => goView('notifications') },
      { id: 'nav-settings', group: 'Navigate', title: t("Settings"), sub: t("Service, agents, appearance & trash"), icon: 'settings', shortcut: '8', run: () => goView('settings') },
      { id: 'act-sidebar', group: 'Actions', title: t("Toggle Left Sidebar"), sub: t("Collapse or expand rail"), icon: 'panel-left', shortcut: '⌘\\', run: () => { toggleSidebar(); onClose() } },
      { id: 'act-theme', group: 'Actions', title: t("Switch Theme (Pearl / Obsidian)"), sub: t("Current: {value}", { value: theme.resolved === 'dark' ? 'Obsidian' : 'Pearl' }), icon: theme.resolved === 'dark' ? 'sun' : 'moon', run: () => { theme.setPreference(theme.resolved === 'dark' ? 'light' : 'dark'); onClose() } },
      { id: 'act-profile', group: 'Actions', title: t("User Profile"), sub: t("Account identity, avatar & session"), icon: 'user', run: () => { onClose(); onOpenProfile() } },
      { id: 'act-donate', group: 'Actions', title: t("Buy me Tokens (Support)"), sub: t("Voluntary Alipay support modal"), icon: 'heart', run: () => { onClose(); onOpenDonate() } },
      { id: 'act-feedback', group: 'Actions', title: t("Join User Group"), sub: t("Community QR & diagnostics"), icon: 'message-square', run: () => { onClose(); onOpenFeedback() } },
      { id: 'act-space', group: 'Actions', title: t("Switch Space"), sub: t("Yitan Cloud · Local Only · Self-Hosted"), icon: 'cloud', run: () => { onClose(); onOpenSpace() } },
      { id: 'act-shortcuts', group: 'Actions', title: t("Keyboard Shortcuts"), sub: t("View all shortcuts"), icon: 'keyboard', shortcut: '?', run: () => { onClose(); onOpenShortcuts() } },
    ]

    for (const skill of skills.slice(0, 40)) {
      items.push({
        id: `skill-${skill.id}`,
        group: 'Skills',
        title: skill.name,
        sub: skill.displayName !== skill.name ? skill.displayName : skill.description?.slice(0, 60),
        icon: 'package',
        run: () => {
          setView('skills')
          openSkillSheet(skill.id, 'profile')
          onClose()
        },
      })
    }

    for (const team of teams) {
      items.push({
        id: `team-${team.id}`,
        group: 'Teams',
        title: team.name,
        sub: t("{memberCount} members · {sharedCount} skills", { memberCount: team.memberCount, sharedCount: team.sharedCount }),
        icon: 'users',
        run: () => {
          setActiveTeam(team.id)
          setView('teams')
          onClose()
        },
      })
    }

    const seenEnv = new Set<string>()
    for (const key of keys) {
      if (seenEnv.has(key.keyId)) continue
      seenEnv.add(key.keyId)
      items.push({
        id: `key-${key.keyId}`,
        group: 'Keys',
        title: key.envName,
        sub: key.isOwner ? (key.note || t("My key")) : t("From team"),
        icon: 'key-round',
        run: () => {
          setKeysPageIntent({ tab: 'personal', key: key.keyId })
          setView('keys')
          onClose()
        },
      })
    }

    return items
  }, [skills, teams, keys, capabilities.teams, theme.resolved, currentLanguage()])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return allItems.filter((item) => item.group === 'Navigate' || item.group === 'Actions').slice(0, 14)
    return allItems.filter((item) => `${item.title} ${item.sub ?? ''} ${item.group}`.toLowerCase().includes(q)).slice(0, 24)
  }, [allItems, query])

  useEffect(() => { setActiveIdx(0) }, [query])

  useLayoutEffect(() => {
    const el = itemRefs.current[activeIdx]
    if (!el || !listRef.current) { setGlider(null); return }
    setGlider({ top: el.offsetTop, height: el.offsetHeight })
    el.scrollIntoView({ block: 'nearest' })
  }, [activeIdx, filtered.length])

  const onKeyDown = (event: React.KeyboardEvent): void => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActiveIdx((idx) => (filtered.length ? (idx + 1) % filtered.length : 0))
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActiveIdx((idx) => (filtered.length ? (idx - 1 + filtered.length) % filtered.length : 0))
    } else if (event.key === 'Enter' && filtered[activeIdx]) {
      event.preventDefault()
      filtered[activeIdx].run()
    }
  }

  return (
    <FocusTrapDialog className="modal-layer cmdk-layer" label={t("Command Palette")} onEscape={onClose} closeOnBackdrop>
      <div className="modal-card cmdk-card pop-in" onKeyDown={onKeyDown}>
        <div className="cmdk-input-row">
          <Icon name="search" size={16} />
          <input
            autoFocus
            value={query}
            placeholder={t("Search skills, keys, teams, or actions…")}
            aria-label={t("Command palette search")}
            onChange={(event) => setQuery(event.target.value)}
          />
          {query && (
            <button type="button" className="ico-btn cmdk-clear" aria-label={t("Clear search")} onClick={() => setQuery('')}>
              <Icon name="x" size={13} />
            </button>
          )}
          <kbd className="cmdk-kbd">{t("Esc")}</kbd>
        </div>

        <div className="cmdk-list" ref={listRef} role="listbox" aria-label={t("Command results")}>
          {glider && filtered.length > 0 && (
            <div
              className="cmdk-glider"
              aria-hidden="true"
              style={{ height: `${glider.height}px`, transform: `translateY(${glider.top}px)` }}
            />
          )}
          {filtered.length === 0 ? (
            <div className="cmdk-empty">{t("No matching commands or assets")}</div>
          ) : (
            filtered.map((item, idx) => (
              <button
                key={item.id}
                ref={(el) => { itemRefs.current[idx] = el }}
                type="button"
                role="option"
                aria-selected={idx === activeIdx}
                className={`cmdk-item${idx === activeIdx ? ' active' : ''}`}
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={() => item.run()}
              >
                <span className="cmdk-item-ico"><Icon name={item.icon} size={15} /></span>
                <span className="cmdk-item-copy">
                  <b className={item.group === 'Keys' || item.group === 'Skills' ? 'mono' : undefined}>{item.title}</b>
                  {item.sub && <span>{item.sub}</span>}
                </span>
                <span className="cmdk-item-group">{item.shortcut ? <kbd className="cmdk-kbd">{item.shortcut}</kbd> : t(item.group)}</span>
              </button>
            ))
          )}
        </div>
      </div>
    </FocusTrapDialog>
  )
}
