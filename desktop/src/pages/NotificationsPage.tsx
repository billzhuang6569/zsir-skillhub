import { t, useI18n } from '../lib/i18n.js'
import { memo, useState } from 'react'
import { BlankDragSpacer } from '../components/WindowDragRegion.js'
import { PageHeading } from '../components/PageHeading.js'
import NotificationCenter, { NotificationHeadActions, useNotificationEntries } from '../components/NotificationCenter.js'
import type { NotificationFilter } from '../lib/notification-center.js'
import './NotificationsPage.css'

/**
 * 7th primary navigation view (v2.3 renderNotificationsPage): page head with the
 * All / Action / Team / Store filter and "Mark all read", then the notification rows.
 */
function NotificationsPage() {
  useI18n()
  const entries = useNotificationEntries()
  const [filter, setFilter] = useState<NotificationFilter>('all')
  return (
    <div className="v2-page">
      <PageHeading title={t("Notifications")}
        actions={<>
          <BlankDragSpacer />
          <NotificationHeadActions entries={entries} filter={filter} onFilterChange={setFilter} />
        </>}
      />
      <NotificationCenter entries={entries} filter={filter} onClose={() => undefined} />
    </div>
  )
}

export default memo(NotificationsPage)
