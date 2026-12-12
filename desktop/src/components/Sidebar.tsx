import { t, useI18n } from '../lib/i18n.js'
import { useShallow } from 'zustand/react/shallow'
import { memo, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import { useSpaceCapabilities } from '../lib/use-space-capabilities.js'
import WindowControls from './WindowControls.js'
import { useMediaUrl } from '../lib/media.js'
import { useStore, type View } from '../store/index.js'
import { Icon, type IconName } from './Icon.js'
import { userInitials } from '../lib/auth.js'
import SidebarResizer from './SidebarResizer.js'
import SidebarQuickAccess from './SidebarQuickAccess.js'
import { clampSidebarWidth, sidebarBounds } from '../lib/sidebar-width.js'
import { useRunFailurePolling } from './NotificationCenter.js'
import { notificationBadgeText } from '../lib/notification-center.js'
import NotificationPeek from './NotificationPeek.js'
import { readProfileAccent } from './UserProfileModal.js'
import brandLogoV2 from '../assets/brand-logo-v2.png'
import './Sidebar.css'

type NavItem = { view: View; icon: IconName; label: string }

const NAV_ITEMS: NavItem[] = [
  { view: 'skills',        icon: 'home',        get label() { return t("My Skills") } },
  { view: 'agents',        icon: 'cpu',         get label() { return t("My Agents") } },
  { view: 'team-skills',   icon: 'users',       get label() { return t("Team Shared") } },
  { view: 'teams',         icon: 'layout-grid', get label() { return t("My Teams") } },
  { view: 'marketplace',   icon: 'store',       get label() { return t("Store") } },
  { view: 'keys',          icon: 'key-round',   get label() { return t("Keys") } },
  { view: 'settings',      icon: 'settings',    get label() { return t("Settings") } },
]

function subscribeWindowWidth(onChange: () => void): () => void {
  window.addEventListener('resize', onChange)
  return () => window.removeEventListener('resize', onChange)
}

function windowWidth(): number {
  return window.innerWidth
}

function Sidebar({
  onFeedback,
  onDonate,
  onProfile,
  onOpenCmdk,
}: {
  onFeedback: () => void
  onDonate: () => void
  onProfile: () => void
  onOpenCmdk: () => void
}) {
  useI18n()
  const {
    view, setView, closeSheet,
    currentUser, authStatus, promptForAuth,
    sidebarWidth, setSidebarWidth,
    sidebarCollapsed, toggleSidebar,
  } = useStore(useShallow(state => ({ view: state.view, setView: state.setView, closeSheet: state.closeSheet, currentUser: state.currentUser, authStatus: state.authStatus, promptForAuth: state.promptForAuth, sidebarWidth: state.sidebarWidth, setSidebarWidth: state.setSidebarWidth, sidebarCollapsed: state.sidebarCollapsed, toggleSidebar: state.toggleSidebar })))
  const capabilities = useSpaceCapabilities()
  const imageUrl = useMediaUrl(currentUser?.avatarUrl)
  const sidebarRef = useRef<HTMLElement>(null)
  const navBtnRefs = useRef<Record<string, HTMLButtonElement | null>>({})
  const [gliderTop, setGliderTop] = useState<number | null>(null)
  const [avatarFailed, setAvatarFailed] = useState(false)
  const [accentBg, setAccentBg] = useState(readProfileAccent)

  const currentWindowWidth = useSyncExternalStore(subscribeWindowWidth, windowWidth, () => Number.NaN)
  const renderedWidth = clampSidebarWidth(sidebarWidth, currentWindowWidth)
  const bounds = sidebarBounds(currentWindowWidth)

  useRunFailurePolling()
  const deploymentIssues = useStore(state => state.deployments?.rows.filter(row => ['missing_link', 'unmanaged_conflict', 'projection_broken', 'disabled_residual'].includes(row.state)).length ?? 0)

  useEffect(() => setAvatarFailed(false), [imageUrl])
  useEffect(() => {
    const syncAccent = (): void => setAccentBg(readProfileAccent())
    window.addEventListener('skillhub-profile-accent-changed', syncAccent)
    return () => window.removeEventListener('skillhub-profile-accent-changed', syncAccent)
  }, [])

  const visibleNavItems = NAV_ITEMS.filter(
    (item) => capabilities.teams || (item.view !== 'teams' && item.view !== 'team-skills'),
  )

  useLayoutEffect(() => {
    const activeEl = navBtnRefs.current[view]
    if (!activeEl) { setGliderTop(null); return }
    setGliderTop(activeEl.offsetTop)
  }, [view, visibleNavItems.length, sidebarCollapsed])

  const navigate = (item: NavItem): void => {
    if ((item.view === 'team-skills' || item.view === 'teams') && authStatus !== 'authenticated') {
      promptForAuth({
        reason: item.view === 'team-skills' ? t("Sign in to view team-shared skills") : t("Sign in to manage your teams"),
        intent: { kind: 'view', view: item.view },
      })
      return
    }
    closeSheet()
    if (item.view === 'keys') useStore.getState().setKeysPageIntent({ tab: 'personal' })
    setView(item.view)
    if (item.view === 'team-skills') window.dispatchEvent(new CustomEvent('skillhub:refresh-team-shares', { detail: { reason: 'navigation' } }))
    if (item.view === 'marketplace') window.dispatchEvent(new Event('skillhub:refresh-marketplace'))
  }

  const isLocal = capabilities.profile === 'local'
  const isSelfhost = capabilities.profile === 'selfhost'
  const accountName = isLocal
    ? t("Not Signed In")
    : currentUser?.displayName ?? (authStatus === 'restoring' ? t("Restoring session…") : t("Not Signed In"))
  const accountSub = isLocal
    ? t("Not signed in · Local only")
    : isSelfhost
      ? (currentUser ? t("Self-Hosted · Synced") : t("Not signed in · Local only"))
      : (currentUser ? t("Yitan Cloud · Synced") : t("Not signed in · Local only"))

  return (
    <aside
      className={`sidebar${sidebarCollapsed ? ' collapsed' : ''}`}
      ref={sidebarRef}
      aria-hidden={sidebarCollapsed || undefined}
      style={{ '--sidebar-width': `${renderedWidth}px` } as CSSProperties}
    >
      <div className="sidebar-top-bar">
        <WindowControls />
        <NotificationPeek />
        <button
          type="button"
          className="rail-toggle-btn"
          aria-label={t("Hide Sidebar")}
          title={t("Hide Sidebar (⌘\\ or [)")}
          onClick={() => toggleSidebar(true)}
        >
          <Icon name="panel-left" size={14} />
        </button>
      </div>

      <div className="sidebar-brand" data-tauri-drag-region>
        <img src={brandLogoV2} alt="" aria-hidden="true" draggable={false} className="sidebar-brand-logo" />
        <b>{t("SkillHub")}</b>
      </div>

      <button type="button" className="sidebar-cmdk-pill" onClick={onOpenCmdk} aria-label={t("Open Command Palette")}>
        <Icon name="search" size={13} />
        <span>{t("Quick Jump…")}</span>
        <kbd className="cmdk-kbd">{t("⌘K")}</kbd>
      </button>

      <nav className="sidebar-nav" aria-label={t("Primary navigation")}>
        {gliderTop !== null && (
          <span
            className="sidebar-nav-glider"
            aria-hidden="true"
            style={{ transform: `translateY(${gliderTop}px)` }}
          />
        )}
        {visibleNavItems.map((item) => {
          const active = view === item.view
          const badge = item.view === 'agents' && deploymentIssues > 0 ? notificationBadgeText(deploymentIssues) : null
          return (
            <button
              key={item.view}
              ref={(el) => { navBtnRefs.current[item.view] = el }}
              data-tour={item.view}
              className={`sidebar-nav-btn${active ? ' active' : ''}`}
              aria-current={active ? 'page' : undefined}
              onClick={() => navigate(item)}
            >
              <Icon name={item.icon} size={15} />
              <span className="sidebar-nav-label">{item.label}</span>
              {badge !== null && (
                <span className="sidebar-nav-badge" aria-label={t("{deploymentIssues} deployment issues", { deploymentIssues: deploymentIssues })}>{badge}</span>
              )}
            </button>
          )
        })}
      </nav>

      <SidebarQuickAccess />

      <div className="sidebar-footer">
        <div className="sidebar-micro-actions">
          <button type="button" className="rail-micro-btn" onClick={onFeedback}>
            <Icon name="message-square" size={12} />
            <span>{t("Feedback")}</span>
          </button>
          <button type="button" className="rail-micro-btn" onClick={onDonate}>
            <Icon name="heart" size={12} />
            <span>{t("Tokens")}</span>
          </button>
        </div>

        <button type="button" className={`account-card${!currentUser || isLocal ? ' is-guest' : ''}`} onClick={onProfile} aria-label={t("Open User Profile")}>
          <span
            className="account-top"
            title={t("User Profile")}
          >
            <span className="account-av" style={{ background: isLocal ? 'var(--color-ink-secondary)' : accentBg }} aria-hidden="true">
              {isLocal
                ? <Icon name="laptop" size={14} />
                : imageUrl && !avatarFailed
                  ? <img src={imageUrl} alt="" onError={() => setAvatarFailed(true)} />
                  : currentUser ? userInitials(currentUser) : t("G")}
              <span className={`account-sync-dot${isLocal ? ' offline' : isSelfhost ? ' selfhost' : currentUser ? ' ok' : ' offline'}`} />
            </span>
            <span className="account-meta">
              <b>{accountName}</b>
              <span>{accountSub}</span>
            </span>
            <span className="account-top-chev" aria-hidden="true">
              <Icon name="chevron-right" size={13} />
            </span>
          </span>
        </button>
      </div>

      {!sidebarCollapsed && (
        <SidebarResizer targetRef={sidebarRef} width={renderedWidth} bounds={bounds} onCommit={setSidebarWidth} />
      )}
    </aside>
  )
}

export default memo(Sidebar)
