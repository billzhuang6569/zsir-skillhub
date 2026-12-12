import { t, useI18n } from '../lib/i18n.js'
import { useStore } from '../store/index.js'
import { organizerPendingCount } from '../lib/organizer-sync.js'
import { Icon } from './Icon.js'
import './SkillTags.css'

function syncedAtText(value: string | null): string {
  if (!value) return t("Not yet synced")
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? t("Not yet synced") : t("Last synced {value}", { value: date.toLocaleString('en-US', { hour12: false }) })
}

/**
 * 「标签与快捷访问」 sync state for the signed-in account (#326): last sync,
 * changes waiting for upload, the last error, and 立即同步.
 */
export default function OrganizerSyncStatus() {
  useI18n()
  const currentUser = useStore((state) => state.currentUser)
  const status = useStore((state) => state.organizerSync)
  const organizer = useStore((state) => state.organizer)
  const loaded = useStore((state) => Boolean(state.currentUser && state.organizerAccount === state.currentUser.id))
  const runOrganizerSync = useStore((state) => state.runOrganizerSync)
  if (!currentUser) return null
  const pending = loaded ? organizerPendingCount(organizer) : 0
  const enabled = status.capability === 'supported'
  const detail = status.capability === 'unsupported'
    ? t("This server does not support sync. Categories and shortcuts are saved only on this device.")
    : status.capability === 'unknown'
      ? status.probeFailed ? t("Cannot connect to the server. Retrying shortly.") : t("Connecting to server…")
    : status.running
      ? t("Syncing…")
      : status.error
        ? t("Sync failed: {error}", { error: status.error })
        : `${syncedAtText(organizer.sync.lastSyncedAt)}${pending > 0 ? t(" · {pending} pending upload", { pending: pending }) : ''}`
  return <div className="settings-row organizer-sync-group">
      <div className="settings-row-info">
        <b>{t("Categories and shortcuts sync")}</b>
        <span role="status" className={status.error ? 'organizer-sync-error' : undefined}>{detail}{status.error && pending > 0 ? t(" · {pending} pending upload", { pending: pending }) : ''}</span>
      </div>
      {enabled && <button type="button" className="btn btn-ghost btn-sm" disabled={status.running || !loaded} onClick={() => void runOrganizerSync()}><Icon name="refresh" size={13} />{t("Sync now")}</button>}
  </div>
}
