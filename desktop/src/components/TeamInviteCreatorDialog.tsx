import { t, useI18n } from '../lib/i18n.js'
import { useEffect, useState } from 'react'
import { openUrl } from '@tauri-apps/plugin-opener'
import { apiCreateTeamInvite, type ApiTeamInvite } from '../lib/api.js'
import { isLoopbackInviteServer, teamInviteMessage, teamInviteWebLink } from '../lib/team-invite.js'
import { currentMediaSpace } from '../lib/tauri.js'
import { useStore } from '../store/index.js'
import { spaceProfile } from '../lib/space-capabilities.js'
import { SELF_HOST_DOCS } from '../lib/spaces.js'
import { teamErrorMessage } from '../lib/ui-helpers.js'
import FocusTrapDialog from './FocusTrapDialog.js'
import { Icon } from './Icon.js'
import { toast } from './Toast.js'
import './TeamInviteCreatorDialog.css'

type CopyKind = 'message' | 'link' | 'id'

export default function TeamInviteCreatorDialog({
  teamId,
  teamName,
  onClose,
}: {
  teamId: string
  teamName: string
  onClose: () => void
}) {
  useI18n()
  const [invite, setInvite] = useState<ApiTeamInvite | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const space = useStore(state => state.activeSpace)
  const [serverBase, setServerBase] = useState('')
  useEffect(() => {
    let cancelled = false
    void currentMediaSpace().then(context => { if (!cancelled) setServerBase(context.serverBase) }).catch(() => {})
    return () => { cancelled = true }
  }, [space])

  const createInvite = async (): Promise<void> => {
    setLoading(true)
    setError(null)
    try {
      setInvite(await apiCreateTeamInvite(teamId))
    } catch (reason: unknown) {
      setInvite(null)
      setError(teamErrorMessage(reason))
    } finally {
      setLoading(false)
    }
  }

  const copy = async (kind: CopyKind): Promise<void> => {
    const value = kind === 'id'
      ? teamId
      : kind === 'link' && invite
        ? invite.landingPageUrl ?? teamInviteWebLink(invite.token, serverBase || undefined)
        : invite
          ? teamInviteMessage({ teamName, teamId, token: invite.token, landingPageUrl: invite.landingPageUrl ?? teamInviteWebLink(invite.token, serverBase || undefined) })
          : null
    if (!value) return
    try {
      await navigator.clipboard.writeText(value)
      toast(kind === 'id' ? t("Team code copied") : kind === 'link' ? t("Invite link copied") : t("Invitation copied"))
    } catch (reason: unknown) {
      toast(t("Copy failed: {value}", { value: teamErrorMessage(reason) }), 'error')
    }
  }

  return <FocusTrapDialog
    className="modal-layer above-sheet"
    label={t("Invite team members")}
    onEscape={onClose}
    escapeDisabled={loading}
    closeOnBackdrop
  >
    <div className="modal-card compact team-invite-creator-dialog">
      <div className="modal-head">
        <div><span className="eyebrow">{t("Team invitation")}</span><h2>{t("Invite people to “")}{teamName}”</h2></div>
        <button className="ico-btn" type="button" disabled={loading} onClick={onClose} aria-label={t("Close invitation dialog")}><Icon name="x" size={16} /></button>
      </div>

      <section className="team-invite-code" aria-label={t("Team code")}>
        <div><span>{t("Team code")}</span><b className="mono">{teamId}</b></div>
        <button className="btn btn-ghost btn-sm" type="button" onClick={() => void copy('id')}><Icon name="copy" size={13} />{t("Copy")}</button>
      </section>

      {isLoopbackInviteServer(spaceProfile(space), serverBase) && <p className="modal-copy" role="status">
        {t("This instance runs on your computer and cannot be accessed by others. Deploy it to a server to invite members.")}
        <button className="link-button" type="button" onClick={() => void openUrl(SELF_HOST_DOCS).catch(() => toast(t("Could not open deployment docs"), 'error'))}>{t("View deployment docs ↗")}</button>
      </p>}

      {!invite ? <div className="team-invite-create-action">
        <p>{t("Create an authorized invite link so teammates can join directly.")}</p>
        <button className="btn btn-primary" type="button" disabled={loading} onClick={() => void createInvite()}>{loading ? <><span className="spin-icon" />{t("Creating…")}</> : <><Icon name="link" size={14} />{t("Create invite link")}</>}</button>
      </div> : <>
        <div className="team-invite-options">
          <button type="button" onClick={() => void copy('link')}><span className="team-invite-option-icon"><Icon name="link" size={15} /></span><span><b>{t("Copy invite link")}</b><small>{t("Teammates can open the link to join")}</small></span><Icon name="copy" size={13} /></button>
          <button type="button" onClick={() => void copy('message')}><span className="team-invite-option-icon"><Icon name="doc" size={15} /></span><span><b>{t("Copy full invitation")}</b><small>{t("Includes the team name, code, and invite link")}</small></span><Icon name="copy" size={13} /></button>
        </div>
        <div className="team-invite-expiry"><Icon name="clock" size={12} />{t("Invite link expires")} {new Date(invite.expiresAt).toLocaleString('zh-CN')}</div>
      </>}

      {error && <div className="banner banner-error"><Icon name="warn" size={14} /><div>{error}<button className="link-button" disabled={loading} onClick={() => void createInvite()}>{t("Retry")}</button></div></div>}
      <div className="modal-actions"><button className="btn btn-ghost" type="button" disabled={loading} onClick={onClose}>{t("Done")}</button></div>
    </div>
  </FocusTrapDialog>
}
