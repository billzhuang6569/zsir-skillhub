import { t, useI18n } from '../lib/i18n.js'
import { useEffect, useRef, useState } from 'react'
import { apiInstanceHealth, apiInstanceOverview, sameSpace, type ApiHealth } from '../lib/api.js'
import { fetchPublicReleaseHistory, publicReleaseHistoryStatus, type SpaceHandle } from '../lib/tauri.js'
import { evaluateServerUpdate, serverBlock, shouldAutoRefresh, upgradeTemplate, SERVER_UPDATE_AUTO_KEY, type PublicReleaseHistory, type UpdateStatus } from '../lib/server-update.js'
import { useStore } from '../store/index.js'
import DocHelp from './DocHelp.js'
import { Switch } from './Switch.js'
import { Icon } from './Icon.js'

const STATUS: Record<UpdateStatus, string> = { unchecked: 'Not checked', checking: 'Checking…', update_available: 'Server update available', up_to_date: 'Version is up to date', unavailable: 'Unable to check right now. Try again later or see the manual upgrade guide', unrecognized_version: 'Cannot compare with public stable releases. Check manually; downgrading is not recommended' }
const COMPATIBILITY = { supported: 'Upgrade path supported for standard releases', requires_intermediate: 'Intermediate upgrades required', unsupported: 'Current version is below the supported baseline', unknown: 'Insufficient upgrade path information. Check manually' }
const EMPTY: PublicReleaseHistory = { history: null, checkedAt: null, stale: false, retryAt: null }
function time(value: number | null): string { return value === null ? t("Not checked") : new Date(value).toLocaleString() }
function autoPreference(): boolean { try { return localStorage.getItem(SERVER_UPDATE_AUTO_KEY) !== 'false' } catch { return false } }

export default function ServerUpdatePanel({ space, onPermissionLost, focusOnMount = false, focusNonce = 0 }: { space: SpaceHandle; onPermissionLost: () => void; focusOnMount?: boolean; focusNonce?: number }) {
  useI18n()
  const userId = useStore(state => state.currentUser?.id)
  const [health, setHealth] = useState<{ value: ApiHealth; checkedAt: number } | null>(null)
  const [healthFresh, setHealthFresh] = useState(false)
  const [snapshot, setSnapshot] = useState(EMPTY)
  const [checking, setChecking] = useState(false)
  const [failed, setFailed] = useState(false)
  const [automatic, setAutomatic] = useState(autoPreference)
  const [expanded, setExpanded] = useState(false)
  const [guide, setGuide] = useState(false)
  const [copyMessage, setCopyMessage] = useState('')
  const [checkMessage, setCheckMessage] = useState('')
  const alive = useRef(false)
  const running = useRef(false)
  const section = useRef<HTMLElement>(null)
  const current = (): boolean => alive.current && sameSpace(space, useStore.getState().activeSpace) && useStore.getState().currentUser?.id === userId && useStore.getState().currentUser?.marketplaceRole === 'admin'
  const check = async (manual: boolean): Promise<void> => {
    if (running.current || !current()) return
    running.current = true; setChecking(true); setFailed(false); setHealthFresh(false); setGuide(false); setCheckMessage('')
    try {
      // Role caches never grant access. Revalidate before health and public-network work.
      await apiInstanceOverview(space)
      if (!current()) return
      const value = await apiInstanceHealth(space)
      if (!current()) return
      if (value.profile !== 'selfhost' || value.status !== 'ok' || typeof value.version !== 'string' || !value.instance?.id || !value.instance.publicKey) throw new Error(t("Instance information is incomplete"))
      const pinned = useStore.getState().serverInfo?.instance
      if (pinned && (value.instance.id !== pinned.id || value.instance.publicKey !== pinned.publicKey)) throw new Error(t("Instance identity has changed"))
      setHealth({ value, checkedAt: Date.now() }); setHealthFresh(true)
      let publicRecords = await publicReleaseHistoryStatus()
      if (!current()) return
      const previousCheck = publicRecords.checkedAt
      if (manual || shouldAutoRefresh(publicRecords.checkedAt, automatic)) publicRecords = await fetchPublicReleaseHistory()
      if (current()) {
        setSnapshot(publicRecords); setFailed(publicRecords.stale)
        if (manual && !publicRecords.stale && publicRecords.checkedAt !== null && publicRecords.checkedAt === previousCheck) setCheckMessage(t("Already checked at {value}. Using that result.", { value: time(publicRecords.checkedAt) }))
      }
    } catch (failure: unknown) {
      if (!current()) return
      setHealthFresh(false); setFailed(true)
      if ((failure as { status?: number })?.status === 403 || (failure as { status?: number })?.status === 401) onPermissionLost()
    } finally { running.current = false; if (current()) setChecking(false) }
  }
  useEffect(() => {
    alive.current = true
    if (!focusOnMount) void check(false)
    return () => { alive.current = false }
  }, [])
  useEffect(() => {
    if (focusOnMount) { section.current?.focus(); section.current?.scrollIntoView({ block: 'start' }) }
  }, [focusOnMount, focusNonce])
  const result = snapshot.history && health ? evaluateServerUpdate(snapshot.history, health.value.version!, health.value.buildId ?? null) : null
  const fresh = healthFresh && !snapshot.stale && !failed && !checking && snapshot.checkedAt !== null && Date.now() - snapshot.checkedAt <= 24 * 60 * 60 * 1000
  const status: UpdateStatus = checking ? 'checking' : failed ? 'unavailable' : !fresh || !result ? 'unchecked' : result.status
  const template = fresh && result?.directTemplateAllowed && result.target ? upgradeTemplate(result.target.version) : null
  return <section id="instance-server-update" ref={section} tabIndex={-1} aria-labelledby="server-update-title" className="server-update-section">
    <p className="settings-label" id="server-update-title">{t("Server updates")} <DocHelp topic="backup" variant="section" label={t("Manual upgrade guide")} /></p>
    <div className="settings-group instance-panel" aria-busy={checking}>
      <div className="settings-row"><b>{t("Current instance")}</b><code>{health?.value.instance?.id ?? t("Awaiting verification")}</code></div>
      <div className="settings-row"><b>{t("Current version")}</b><span><code>{health?.value.version ?? t("Not loaded")}</code>{health && !healthFresh && ' (stale)'}</span></div>
      <div className="settings-row"><b>{t("Instance checked")}</b><span>{time(health?.checkedAt ?? null)}</span></div>
      <div className="settings-row"><b>{t("Release records checked")}</b><span>{time(snapshot.checkedAt)}{snapshot.stale && ' (stale)'}</span></div>
      <p role="status" className="inline-status">{STATUS[status]}</p>
      {fresh && result?.currentWithdrawn && <p className="banner banner-warn"><Icon name="circle-alert" size={16} />{t("The current version has been withdrawn. Check for a supported replacement.")}</p>}
      {result?.target && <>
        <div className="settings-row"><b>{t("Latest public Server")}</b><span><code>{result.target.version}</code> · {result.target.releasedAt ?? t("Release date unavailable")}</span></div>
        {fresh && status === 'update_available' && <div className="settings-row"><b>{t("Upgrade path")}</b><span>{COMPATIBILITY[result.compatibility]}</span></div>}
        {fresh && result.pathAvailable && result.requiredIntermediateVersions.length > 0 && <div className="settings-row"><b>{t("Required intermediate versions")}</b><code>{result.requiredIntermediateVersions.join(' → ')} → {result.target.version}</code></div>}
        {fresh && result.status === 'update_available' && <>
          {!result.intervalNotesComplete && <p className="banner banner-warn"><Icon name="circle-alert" size={16} />{t("Release notes are incomplete. Check migrations and manual steps for each version.")}</p>}
          <div className="settings-row"><b>{t("Database migrations")}</b><span>{result.migrationRequired ? t("Migrations included") : result.intervalNotesComplete ? t("No migrations") : t("Not confirmed")}</span></div>
          <button type="button" className="btn btn-soft" aria-expanded={expanded} aria-controls="server-update-changes" onClick={() => setExpanded(!expanded)}>{expanded ? t("Hide changes") : t("View changes")}</button>
          {expanded && <div id="server-update-changes">{result.interval.map(release => <div key={release.version} className="server-update-release"><b><code>{release.version}</code> · {release.releasedAt ?? t("Date unavailable")}{serverBlock(release)?.withdrawn && ' (withdrawn)'}</b><ul>{(serverBlock(release)?.serverHighlights ?? [t("Server notes unavailable for this version")]).map((line, i) => <li key={i}>{line}</li>)}</ul></div>)}</div>}
        </>}
      </>}
      {fresh && result && <p className="connection-caption">{result.buildIdStatus === 'matched' ? t("The build digest matches the public standard release for this version.") : result.buildIdStatus === 'different' ? t("The build differs from the public standard release. Check local changes; line endings, custom code, or build conditions may cause differences.") : t("The current build source could not be verified.")} {t("Upgrade paths apply to standard releases only; custom builds and host environments have not been verified.")}</p>}
      <div className="settings-row"><div className="settings-row-info"><b id="server-update-auto-label">{t("Check automatically when opening this page")}</b><span>{t("Contacts the website only if release records are over 24 hours old or have never been checked. This exposes your public IP address.")}</span></div><Switch aria-labelledby="server-update-auto-label" checked={automatic} onChange={value => { try { localStorage.setItem(SERVER_UPDATE_AUTO_KEY, String(value)); setAutomatic(value) } catch { setCopyMessage(t("Could not save preference. Check local storage permissions.")) } }} /></div>
      <div className="instance-actions"><button type="button" className="btn btn-primary" disabled={checking} onClick={() => void check(true)}>{checking ? t("Checking…") : t("Check for updates")}</button><button type="button" className="btn btn-soft" aria-expanded={guide} aria-controls="server-upgrade-guide" onClick={() => setGuide(!guide)}>{t("View upgrade guide")}</button></div>
      {checkMessage && <p role="status">{checkMessage}</p>}
      {snapshot.retryAt !== null && (snapshot.stale || checking) && <p className="connection-caption">{t("Repeated checks are subject to cooldown and failure backoff. Next available check:")} {time(snapshot.retryAt)}</p>}
      {guide && <div id="server-upgrade-guide" className="server-update-guide">
        <p>{t("Run these commands in the original installation repository on the server. Check local changes, backup space, and the maintenance window first. The upgrade causes downtime and stops if backup fails. The app does not perform the upgrade.")}</p>
        {fresh && result?.manualSteps.length ? <><b>{t("Complete these manual steps first")}</b><ul>{result.manualSteps.map((step, i) => <li key={i}>{step}</li>)}</ul></> : null}
        {template ? <><pre><code>{template}</code></pre><button type="button" className="btn btn-soft" onClick={() => void navigator.clipboard.writeText(template).then(() => setCopyMessage(t("Upgrade commands copied")), () => setCopyMessage(t("Copy failed. Select the commands manually")))}>{t("Copy upgrade commands")}</button></> : <p>{t("Check the current instance and public release records first. Verify the support baseline, migrations, and manual steps for the target and each required intermediate version, then follow the public guide for each stage. A complete direct upgrade command is not available.")}</p>}
        <p>{t("The upgrade script does not pull Git source. Stop if any command fails. Do not run reset --hard or down -v, delete .env, or recreate the KEK. Store backups, recovery files, and passwords separately. After a migration, restore the full backup to a clean environment rather than only rolling back the image. After upgrading, recheck health and verify real workflows with the original account. Custom deployments require adaptation.")}</p>
        <DocHelp topic="backup" label={t("Open the backup, recovery, and upgrade guide")} />
      </div>}
      {copyMessage && <p role="status">{copyMessage}</p>}
    </div>
  </section>
}
