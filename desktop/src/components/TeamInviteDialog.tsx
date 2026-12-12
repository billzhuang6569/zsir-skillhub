import { t, useI18n } from '../lib/i18n.js'
import type { ApiTeamInvite } from '../lib/api.js'
import { useMediaUrl } from '../lib/media.js'
import { Icon } from './Icon.js'
import FocusTrapDialog from './FocusTrapDialog.js'
import './TeamInviteDialog.css'

export function OtherServerInviteDialog({ server, busy, onCancel, onContinue }: {
  server: string; busy: boolean; onCancel: () => void; onContinue: () => void
}) {
  useI18n()
  return <FocusTrapDialog className="modal-layer" label={t("Join a team on another server")} onEscape={onCancel} escapeDisabled={busy}>
    <div className="modal-card compact">
      <div className="modal-head"><div><span className="eyebrow">{t("Team invitation")}</span><h2>{t("Join a team on another server")}</h2></div><button className="ico-btn" type="button" disabled={busy} onClick={onCancel} aria-label={t("Close team invitation")}><Icon name="x" size={16} /></button></div>
      <p className="modal-copy">{t("This invitation is from")} {server}{t(". To join, switch to this server and sign in. Your current space data will remain on this computer.")}</p>
      <div className="modal-actions">
        <button className="btn btn-ghost" type="button" disabled={busy} onClick={onCancel}>{t("Not now")}</button>
        <button className="btn btn-primary" type="button" disabled={busy} onClick={onContinue}>{busy ? t("Testing…") : t("Switch and continue")}</button>
      </div>
    </div>
  </FocusTrapDialog>
}

export default function TeamInviteDialog({
  invite,
  authenticated,
  busy,
  onCancel,
  onAccept,
}: {
  invite: ApiTeamInvite
  authenticated: boolean
  busy: boolean
  onCancel: () => void
  onAccept: () => void
}) {
  useI18n()
  const initial = Array.from(invite.team.name.trim() || 'T')[0] ?? 'T'
  const imageUrl = useMediaUrl(invite.team.avatarUrl)
  return <FocusTrapDialog className="modal-layer team-invite-prompt-layer" label={t("Team invitation")} onEscape={onCancel} escapeDisabled={busy}>
    <div className="modal-card compact team-invite-prompt">
      <div className="modal-head"><div><span className="eyebrow">{t("Team invitation")}</span><h2>{t("Join this team?")}</h2></div><button className="ico-btn" type="button" disabled={busy} onClick={onCancel} aria-label={t("Close team invitation")}><Icon name="x" size={16} /></button></div>
      <div className="team-invite-prompt-team">
        <span className="team-invite-prompt-avatar" style={{ background: invite.team.color }}>
          {imageUrl ? <img src={imageUrl} alt="" /> : initial}
        </span>
        <div><b>{invite.team.name}</b><span>{t("This invitation was verified by the server. Accepting it joins the team.")}</span></div>
      </div>
      <div className="team-invite-prompt-note"><Icon name="shield" size={14} /><span>{authenticated ? t("Once you join, you can view Skills shared by the team.") : t("Sign in to your current account to join.")}</span></div>
      <div className="modal-actions"><button className="btn btn-ghost" type="button" disabled={busy} onClick={onCancel}>{t("Not now")}</button><button className="btn btn-primary" type="button" disabled={busy} onClick={onAccept}>{busy ? t("Joining…") : authenticated ? t("Join team") : t("Sign in and join")}</button></div>
    </div>
  </FocusTrapDialog>
}
