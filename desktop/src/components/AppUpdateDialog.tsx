import { t, useI18n } from '../lib/i18n.js'
import { dismissAppUpdate, downloadAndInstallAppUpdate, restartAfterAppUpdate } from '../lib/app-updater.js'
import { useStore } from '../store/index.js'
import FocusTrapDialog from './FocusTrapDialog.js'
import MotionPresence from './MotionPresence.js'
import { Icon } from './Icon.js'
import './AppUpdateDialog.css'

function progressLabel(downloaded = 0, total?: number): string {
  const megabytes = (downloaded / 1024 / 1024).toFixed(1)
  if (!total) return t("Downloaded {megabytes} MB", { megabytes: megabytes })
  return t("Downloaded {megabytes} / {value2} MB", { megabytes: megabytes, value2: (total / 1024 / 1024).toFixed(1) })
}

export default function AppUpdateDialog() {
  useI18n()
  const update = useStore((state) => state.appUpdate)
  const installError = update.phase === 'error' && Boolean(update.version)
  const visible = ['available', 'downloading', 'ready'].includes(update.phase) || installError
  const busy = update.phase === 'downloading'
  const ready = update.phase === 'ready'
  const percent = update.totalBytes && update.downloadedBytes !== undefined
    ? Math.min(100, Math.round(update.downloadedBytes / update.totalBytes * 100))
    : null

  return <MotionPresence>{visible && <FocusTrapDialog className="modal-layer above-sheet" label={t("SkillHub app update")} onEscape={dismissAppUpdate} escapeDisabled={busy}>
    <div className="modal-card compact app-update-dialog">
      <div className="modal-head"><div><span className="eyebrow">{t("App update")}</span><h2>{ready ? t("Update ready") : t("Version v{value} available", { value: update.version ?? '' })}</h2></div>{!busy && <button type="button" className="ico-btn" onClick={dismissAppUpdate} aria-label={t("Update later")}><Icon name="x" size={16} /></button>}</div>
      <p className="modal-copy app-update-notes">{update.notes}</p>
      {busy && <div className="app-update-progress" role="status"><div><span style={percent === null ? undefined : { width: `${percent}%` }} /></div><small>{progressLabel(update.downloadedBytes, update.totalBytes)}</small></div>}
      {installError && <div className="banner banner-error full" role="alert"><Icon name="warn" size={14} />{update.error}</div>}
      {ready && <div className="banner banner-success full"><Icon name="check" size={14} />{t("Signature verified. Restart to use the new version.")}</div>}
      <div className="modal-actions">
        {!busy && <button type="button" className="btn btn-ghost" onClick={dismissAppUpdate}>{ready ? t("Restart later") : t("Update later")}</button>}
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void (ready ? restartAfterAppUpdate() : downloadAndInstallAppUpdate())}>{busy ? t("Downloading and verifying…") : ready ? t("Restart now") : installError ? t("Retry download") : t("Download update")}</button>
      </div>
    </div>
  </FocusTrapDialog>}</MotionPresence>
}
