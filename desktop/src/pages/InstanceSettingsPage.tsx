import MotionPresence from '../components/MotionPresence.js'
import { t, useI18n } from '../lib/i18n.js'
import { useEffect, useRef, useState } from 'react'
import DocHelp from '../components/DocHelp.js'
import { apiInstanceOverview, apiInstanceMembers, apiInstanceRole, apiInstanceRegistration, apiInstanceInvite,
  type InstanceOverview, type InstanceMember, type InstanceRegistration, type InstanceDirectory } from '../lib/api.js'
import type { SpaceHandle } from '../lib/tauri.js'
import { instanceError, lastAdministrator, instanceIsLoopback } from '../lib/instance-settings.js'
import { useStore } from '../store/index.js'
import { SegmentedControl } from '../components/SegmentedControl.js'
import ConfirmModal from '../components/ConfirmModal.js'
import { PageHeading } from '../components/PageHeading.js'
import { Icon } from '../components/Icon.js'
import { toast } from '../components/Toast.js'
import '../components/InstanceSettings.css'
import ServerUpdatePanel from '../components/ServerUpdatePanel.js'
import { sameSpace } from '../lib/api.js'

function storageSize(value: InstanceDirectory): string {
  return t("{value}{value2} MB{value3}", { value: value.complete ? '' : t("At least "), value2: (value.bytes / 1024 / 1024).toFixed(2), value3: value.complete ? '' : t(" (calculation incomplete)") })
}
export default function InstanceSettingsPage({ space, onBack, focusServerUpdate = false, serverUpdateNonce = 0 }: { space: SpaceHandle; onBack: () => void; focusServerUpdate?: boolean; serverUpdateNonce?: number }) {
  useI18n()
  const user = useStore(state => state.currentUser)
  const [overview, setOverview] = useState<InstanceOverview | null>(null)
  const [members, setMembers] = useState<InstanceMember[]>([])
  const [registration, setRegistration] = useState<InstanceRegistration | null>(null)
  const [inviteCode, setInviteCode] = useState<string | null>(null)
  const [changingInvite, setChangingInvite] = useState(false)
  const [target, setTarget] = useState<InstanceMember | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const mounted = useRef(true)
  const current = (): boolean => mounted.current && sameSpace(space, useStore.getState().activeSpace) && useStore.getState().currentUser?.id === user?.id
  const clearManagement = (): void => { setOverview(null); setMembers([]); setRegistration(null); setInviteCode(null); setTarget(null); setChangingInvite(false) }
  const load = async (): Promise<void> => {
    setError(''); setBusy(true)
    try {
      const value = await apiInstanceOverview(space)
      const all: InstanceMember[] = []
      let total = Infinity
      while (all.length < total) {
        if (!current()) return
        const page = await apiInstanceMembers(all.length, space)
        all.push(...page.members); total = page.total
        if (!page.members.length) break
      }
      if (current()) { setOverview(value); setMembers(all); setRegistration(value.registration) }
    } catch (failure: unknown) { if (current()) { clearManagement(); setError(instanceError(failure)) } }
    finally { if (current()) setBusy(false) }
  }
  useEffect(() => { mounted.current = true; void load(); return () => { mounted.current = false } }, [])
  const run = async (action: () => Promise<void>): Promise<void> => {
    if (busy) return
    setBusy(true); setError('')
    try { await action() } catch (failure: unknown) { if (current()) { if ((failure as { status?: number })?.status === 403) clearManagement(); setError(instanceError(failure)) } }
    finally { if (current()) setBusy(false) }
  }
  const setMode = async (mode: InstanceRegistration['mode']): Promise<void> => {
    const value = await apiInstanceRegistration(mode, space)
    if (current()) { setRegistration(value); setInviteCode(null) }
  }
  return <>
    <PageHeading title={t("Instance management")} beforeTitle={<a className="instance-back-link" href="#settings" onClick={event => { event.preventDefault(); onBack() }}><Icon name="left" size={16} />{t("Back to settings")}</a>} />
    <div className="page-body settings-page instance-page">
      <p className="connection-caption">{t("Only instance administrators can view this page. View storage and certificate status here; make changes in the server configuration.")}</p>
      {error && <p role="alert" className="inline-status offline">{error}</p>}
      {busy && <p role="status" className="inline-status checking">{t("Processing…")}</p>}
      {!overview && !busy && <button className="btn btn-ghost" onClick={() => void load()}>{t("Reload")}</button>}
      {!overview && <DocHelp topic="backup" label={t("View manual upgrade guide")} />}
      {overview && <>
        {space.spaceId.startsWith('selfhost-') && user?.marketplaceRole === 'admin' && <ServerUpdatePanel space={space} focusOnMount={focusServerUpdate} focusNonce={serverUpdateNonce} onPermissionLost={() => { clearManagement(); setError(t("Management access has expired. Check your account and permissions.")) }} />}
        <p className="settings-label">{t("Members")}</p>
        <section className="settings-group">
          <div className="instance-table-scroll"><table className="instance-table"><thead><tr><th scope="col">{t("Member")}</th><th scope="col">{t("Role")}</th><th scope="col">{t("Joined")}</th><th scope="col">{t("Actions")}</th></tr></thead><tbody>
            {members.map(member => <tr key={member.id}><td><b>{member.displayName}</b>{member.id === user?.id && <span className="chip">{t("You")}</span>}<span className="connection-caption">{member.email}</span></td>
              <td><span className={`chip${member.role === 'admin' ? ' chip-accent' : ''}`}>{member.role === 'admin' ? t("Admin") : t("Member")}</span></td>
              <td>{new Date(member.createdAt).toLocaleDateString('en-US')}</td><td><button type="button" className="btn btn-ghost btn-sm" disabled={busy || lastAdministrator(member, members)} onClick={() => setTarget(member)}>{member.role === 'admin' ? t("Make member") : t("Make admin")}</button>
                {lastAdministrator(member, members) && <span className="connection-caption">{t("At least one admin must remain")}</span>}</td></tr>)}
          </tbody></table></div>
          <p className="connection-caption">{t("If a member forgets their password, run")} <code className="mono">{t("npm run admin -- reset-password --email member-email")}</code> {t("on the server. The new password is shown only once.")}</p>
        </section>
        <p className="settings-label">{t("Registration and invites")}</p>
        {registration && <section className="settings-group instance-panel">
          <div className="settings-row-info"><b>{t("Registration method")}</b><span>{t("With invite-only registration, only people with an invite code can sign up.")}</span></div>
          <SegmentedControl mode="radiogroup" aria-label={t("Registration method")} value={registration.mode} options={[
            { value: 'invite' as const, label: t("Invite code") }, { value: 'closed' as const, label: t("Registration closed") },
            ...(registration.mode === 'open' ? [{ value: 'open' as const, label: t("Open registration") }] : []),
          ].map(option => ({ ...option, disabled: busy || registration.source === 'env' }))} onChange={mode => void run(() => setMode(mode))} />
          {registration.source === 'env' && <p className="connection-caption">{t("Configured by server environment variables. Edit the server configuration to change it.")}</p>}
          <div className="instance-actions"><b>{t("Current invite code")}</b><code>{inviteCode ?? registration.inviteCodeMask ?? t("Not set")}</code>
            {inviteCode && <button type="button" className="btn btn-ghost" onClick={() => void run(async () => { await navigator.clipboard.writeText(inviteCode); if (current()) toast(t("Invite code copied")) })}>{t("Copy")}</button>}
            {registration.source !== 'env' && <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setChangingInvite(true)}>{t("Replace")}</button>}</div>
          {inviteCode && <p className="connection-caption">{t("The new invite code is shown only once. Copy it now. The old code is no longer valid.")}</p>}
        </section>}
        <p className="settings-label">{t("Addresses and certificates")}</p>
        <section className="settings-group">{[overview.addresses.primary, ...overview.addresses.additional].map((address, index) => {
          const loopback = instanceIsLoopback(address.baseUrl)
          return <div key={address.baseUrl}><div className="settings-row"><b>{index ? t("Additional address") : t("Public address")}</b><code>{address.baseUrl}</code></div>
            <div className="settings-row"><b>{t("Deployment")}</b><span>{loopback ? t("This computer. Others cannot access it; deploy to a server to invite members.") : t("Server")}</span></div>
            <div className="settings-row"><b>{t("Certificate")}</b><span>{loopback ? t("A local address does not need a certificate") : address.https ? !address.certificate || address.certificate === 'reverse_proxy' ? t("Provided by reverse proxy") : address.certificate : t("HTTPS not enabled")}</span></div></div>
        })}</section>
        <p className="settings-label">{t("Storage")} <DocHelp topic="storage" variant="section" label={t("Storage guide")} /> <DocHelp topic="backup" label={t("Backup and restore")} /></p><section className="settings-group">
          <div className="settings-row"><b>{t("Storage provider")}</b><span>{overview.storage.provider === 'builtin' ? t("Local directory") : overview.storage.provider}</span></div>
          <div className="settings-row"><b>{t("Used space")}</b><span>{t("Media")} {storageSize(overview.storage.media)} {t("· Skill cards")} {storageSize(overview.storage.cards)}</span></div>
        </section>
        <p className="settings-label">{t("Today’s usage")}</p><section className="settings-group"><div className="settings-row"><b>{t("AI analysis")}</b><span>{overview.aiUsage.used} / {overview.aiUsage.limit} {t("requests")}</span></div><p className="connection-caption">{t("Counted by UTC date, including reservations for batches in progress.")}</p></section>
        <p className="settings-label">{t("Version")}</p><section className="settings-group">
          <div className="settings-row"><b>{t("Server version")}</b><span>{overview.version.server}</span></div>
          <div className="settings-row"><div className="settings-row-info"><b>{t("Minimum app version")}</b><span>{t("Apps below this version will be prompted to upgrade when connecting")}</span></div><span>{overview.minClientVersion ?? t("Not set")}</span></div>
        </section>
      </>}
    </div>
    <MotionPresence>{changingInvite && <ConfirmModal title={t("Replace the invite code?")} description={t("The old code will stop working immediately, including codes already shared.")} confirmLabel={t("Replace")} busy={busy} onCancel={() => setChangingInvite(false)} onConfirm={() => void run(async () => {
      setInviteCode(null)
      const { inviteCode: generated, ...value } = await apiInstanceInvite(space)
      if (current()) { setRegistration(value); setInviteCode(generated); setChangingInvite(false) }
    })} />}</MotionPresence>
    <MotionPresence>{target && <ConfirmModal title={target.role === 'admin' ? t("Make member?") : t("Make admin?")} description={t("Change the instance role for {displayName} ({email})? {value3}", { displayName: target.displayName, email: target.email, value3: target.id === user?.id ? 'You will lose access to instance management if demoted.' : 'Admins can change instance configuration and member roles.' })} confirmLabel={t("Confirm")} busy={busy} onCancel={() => setTarget(null)} onConfirm={() => void run(async () => {
      const value = await apiInstanceRole(target.id, target.role === 'admin' ? 'member' : 'admin', space)
      if (!current()) return
      setMembers(previous => previous.map(member => member.id === value.id ? value : member)); setTarget(null)
      if (value.id === user?.id && value.role !== 'admin') {
        useStore.getState().updateCurrentUser({ ...user, marketplaceRole: 'user' }); onBack()
      }
    })} />}</MotionPresence>
  </>
}
