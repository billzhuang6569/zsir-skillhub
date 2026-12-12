import { t } from './i18n.ts'
import type { AvatarStyle, AvatarStyleApply, AvatarStylePreview, AvatarStyleResult, AvatarStyleSelection, InstanceSource } from './api.js'

export type FalForm = { apiKey: string; draftToken: string | null; expiresAt: number }
export const falForm = (apiKey = ''): FalForm => ({ apiKey, draftToken: null, expiresAt: 0 })
export function canSaveFal(form: FalForm, source: InstanceSource, busy: boolean, now = Date.now()): boolean {
  return source !== 'env' && !busy && Boolean(form.draftToken) && now < form.expiresAt
}
export function falError(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : null
  switch (code) {
    case 'FAL_KEY_INVALID': return t("Key is invalid or revoked")
    case 'FAL_UNREACHABLE': return t("Cannot connect to fal.ai. Check the server network")
    case 'TEST_REQUIRED': return t("Configuration changed or the test expired. Test again before saving.")
    case 'ENV_OVERRIDE': return t("Configured by a server environment variable. Edit the server configuration to change it.")
    default: return t("Operation failed. Check your connection and try again.")
  }
}
export function styleGallery(styles: AvatarStyle[], currentId: string, expanded: boolean, columns = 6): { visible: AvatarStyle[]; total: number; canExpand: boolean } {
  const published = styles.filter(style => style.status === 'published')
  const visible = expanded ? published : published.slice(0, columns)
  const currentIndex = published.findIndex(style => style.styleId === currentId)
  if (!expanded && currentIndex >= columns) visible[columns - 1] = published[currentIndex]
  return { visible, total: published.length, canExpand: published.length > columns }
}
export function canManageAvatarStyle(selection: AvatarStyleSelection | null, selfhost: boolean, admin: boolean): boolean {
  return Boolean(selection?.canManage && (!selfhost || admin))
}
export function styleUnavailable(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'status' in error && error.status === 404)
}
export function styleConfirmation(preview: AvatarStylePreview): { label: string; value: string }[] {
  return [
    { label: t("Reusable"), value: `${preview.reusable}` },
    { label: t("To generate"), value: `${preview.needsGeneration}` },
    { label: t("Estimated cost"), value: preview.needsGeneration === 0 ? t("No generation needed; no cost")
      : preview.estimatedCostUsd === null ? t("Subject to actual fal.ai charges") : t("About ${value}; subject to actual fal.ai charges", { value: preview.estimatedCostUsd.toFixed(2) }) },
    { label: t("Custom avatars skipped"), value: `${preview.customSkipped}` },
    { label: t("Remaining today"), value: `${preview.quota.remaining}/${preview.quota.limit}` },
    ...(preview.inFlight ? [{ label: t("In progress"), value: `${preview.inFlight}` }] : []),
  ]
}
export function styleApplyInput(styleId: string, mode: AvatarStyleApply['mode'], includeCustom: boolean): AvatarStyleApply {
  return { styleId, mode, includeCustom: mode === 'applyExisting' && includeCustom }
}
export function styleResultMessage(result: AvatarStyleResult): string {
  return t("Style changed: {reused} reused, {queued} queued, {skippedCustom} custom avatars skipped, {deferredByQuota} deferred due to quota, {cancelledUnsubmitted} unsubmitted tasks canceled", { reused: result.reused, queued: result.queued, skippedCustom: result.skippedCustom, deferredByQuota: result.deferredByQuota, cancelledUnsubmitted: result.cancelledUnsubmitted })
}
