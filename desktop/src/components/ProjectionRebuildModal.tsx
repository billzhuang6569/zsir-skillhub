import { t, useI18n } from '../lib/i18n.js'
import { useState } from 'react'
import ConfirmModal from './ConfirmModal.js'
import { forceRebuildSkillProjection } from '../lib/tauri.js'
import { userMessage } from '../lib/user-message.js'
import { toast } from './Toast.js'

export default function ProjectionRebuildModal({ skillId, onClose, onRebuilt }: { skillId: string; onClose: () => void; onRebuilt: () => Promise<void> }) {
  useI18n()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const rebuild = async (): Promise<void> => {
    setBusy(true); setError(null)
    try { await forceRebuildSkillProjection(skillId); await onRebuilt(); toast(t("Installation repaired")); onClose() }
    catch (reason: unknown) { const message = userMessage(reason); setError(message); toast(message, 'error') }
    finally { setBusy(false) }
  }
  return <ConfirmModal title={t("Force Rebuild Projection")} description={t("Back up the current projection, then rebuild it from the saved skill. Unsaved Agent edits stay in the backup.")} confirmLabel={t("Back Up & Rebuild")} busy={busy} onCancel={onClose} onConfirm={() => void rebuild()}>
    {error && <p role="alert">{error}</p>}
  </ConfirmModal>
}
