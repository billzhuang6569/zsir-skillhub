import { t, useI18n } from '../lib/i18n.js'
import { userMessage } from '../lib/user-message.js'
import { useEffect, useState } from 'react'
import { pickAndUploadAvatar } from '../lib/tauri.js'
import { readAuthSpace, useStore } from '../store/index.js'
import { Icon } from './Icon.js'
import { useMediaUrl } from '../lib/media.js'
import './AvatarUploader.css'

export type AvatarUploaderProps = {
  avatarUrl?: string | null
  fallbackText: string
  label: string
  variant?: 'circle' | 'rounded'
  size?: 'small' | 'medium' | 'large'
  disabled?: boolean
  allowRemove?: boolean
  fallbackColor?: string
  className?: string
  onPersist: (url: string | null) => Promise<void>
  onError?: (message: string) => void
  onBusyChange?: (busy: boolean) => void
}

function messageOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.trim() || t("Avatar upload failed. Please try again.")
}

function fallbackInitial(value: string): string {
  return Array.from(value.trim())[0]?.toLocaleUpperCase() ?? 'U'
}

export default function AvatarUploader({
  avatarUrl,
  fallbackText,
  label,
  variant = 'rounded',
  size = 'medium',
  disabled = false,
  allowRemove = true,
  fallbackColor,
  className = '',
  onPersist,
  onError,
  onBusyChange,
}: AvatarUploaderProps) {
  useI18n()
  const [busy, setBusy] = useState(false)
  const [imageFailed, setImageFailed] = useState(false)
  const [status, setStatus] = useState('')
  const displayUrl = useMediaUrl(avatarUrl)

  useEffect(() => setImageFailed(false), [displayUrl])
  useEffect(() => { onBusyChange?.(busy) }, [busy, onBusyChange])

  const reportError = (error: unknown): void => {
    const message = messageOf(error)
    setStatus(message)
    onError?.(message)
  }

  const chooseAvatar = async (): Promise<void> => {
    if (busy || disabled) return
    setBusy(true)
    setStatus('')
    try {
      const space = readAuthSpace()
      const userId = useStore.getState().currentUser?.id
      if (!space || !userId) throw new Error(t("Sign in to upload an avatar"))
      const uploaded = await pickAndUploadAvatar(userId)
      if (!uploaded) return
      if (readAuthSpace() !== space) throw new Error(t("Account changed. Please upload again."))
      await onPersist(uploaded.url)
      setStatus(t("Avatar updated"))
    } catch (error: unknown) {
      reportError(error)
    } finally {
      setBusy(false)
    }
  }

  const removeAvatar = async (): Promise<void> => {
    if (busy || disabled || !avatarUrl) return
    setBusy(true)
    setStatus('')
    try {
      await onPersist(null)
      setStatus(t("Avatar removed"))
    } catch (error: unknown) {
      reportError(error)
    } finally {
      setBusy(false)
    }
  }

  const classes = [
    'avatar-uploader',
    `avatar-uploader-${variant}`,
    `avatar-uploader-${size}`,
    className,
  ].filter(Boolean).join(' ')

  return <span className={classes} aria-busy={busy}>
    <button
      type="button"
      className="avatar-uploader-picker"
      disabled={disabled || busy}
      aria-label={busy ? t("Uploading {label}", { label: label }) : t("Choose {label}", { label: label })}
      title={t("Choose {label}", { label: label })}
      style={fallbackColor ? { backgroundColor: fallbackColor, color: '#fff' } : undefined}
      onClick={() => void chooseAvatar()}
    >
      {displayUrl && !imageFailed
        ? <img src={displayUrl} alt="" decoding="async" referrerPolicy="no-referrer" onError={() => setImageFailed(true)} />
        : <span className="avatar-uploader-fallback" aria-hidden="true">{fallbackInitial(fallbackText)}</span>}
      <span className="avatar-uploader-action" aria-hidden="true">
        {busy ? <span className="avatar-uploader-spinner" /> : <Icon name="plus" size={12} />}
      </span>
    </button>
    {allowRemove && avatarUrl && <button
      type="button"
      className="avatar-uploader-remove"
      disabled={disabled || busy}
      aria-label={t("Remove {label}", { label: label })}
      title={t("Remove {label}", { label: label })}
      onClick={() => void removeAvatar()}
    ><Icon name="x" size={11} /></button>}
    <span className="avatar-uploader-status" aria-live="polite">{status}</span>
  </span>
}
