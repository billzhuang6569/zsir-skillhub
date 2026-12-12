import MotionPresence from './MotionPresence.js'
import { useRef, useState } from 'react'
import { useStore } from '../store/index.js'
import { t, useI18n } from '../lib/i18n.js'
import { unreadNotificationCount } from '../lib/notification-center.js'
import NotificationCenter, { useNotificationEntries } from './NotificationCenter.js'
import AnchoredPopover from './AnchoredPopover.js'
import { Icon } from './Icon.js'

export default function NotificationPeek() {
  useI18n()
  const entries = useNotificationEntries()
  const unread = unreadNotificationCount(entries)
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const setView = useStore(state => state.setView)
  return <>
    <button ref={anchor} type="button" className="rail-toggle-btn notification-bell" aria-label={t("Notifications")} aria-expanded={open} onClick={() => setOpen(!open)}><Icon name="bell" size={14} />{unread > 0 && <span className="notification-unread-dot" aria-label={t("Unread")} />}</button>
    <MotionPresence>{open && <AnchoredPopover anchor={anchor} className="notification-peek" onClose={() => setOpen(false)}><div className="notification-peek-head"><b>{t("Notifications")}</b><button type="button" className="ico-btn sm" aria-label={t("Close")} onClick={() => setOpen(false)}><Icon name="x" size={12} /></button></div><NotificationCenter entries={entries.slice(0, 3)} onClose={() => setOpen(false)} /><button type="button" className="notification-view-all" onClick={() => { setView('notifications'); setOpen(false) }}>{t("View all")}<Icon name="arrow-right" size={12} /></button></AnchoredPopover>}</MotionPresence>
  </>
}
