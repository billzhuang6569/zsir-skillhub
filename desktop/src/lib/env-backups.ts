import { t } from './i18n.ts'
// 设置 · 钥匙相关的两行（#289 board 10）：「以后不再询问」开关与「钥匙备份文件」。
// 纯函数与文案，便于 node:test 覆盖；界面在 SettingsPage。
import type { EnvBackupSummary } from './tauri.js'

export const SETTINGS_KEY_COPY = {
  get autoAllowTitle() { return t("Automatically allow my keys") },
  get autoAllowDescription() { return t("Allow Skills to use keys you own without asking. Shared keys still require permission; only declared variables are injected.") },
  get autoAllowSignedOut() { return t("Sign in to change this setting.") },
  get backupDescription() { return t("Key files generated when importing Skills and their backups. You can delete them.") },
  get backupEmpty() { return t("No backup files") },
  get backupDelete() { return t("Delete") },
  backupDeleted: (removed: number): string => t("Deleted {removed} key backup files", { removed: removed }),
  get backupConfirmDescription() { return t("Keys in your vault are unaffected. This cannot be undone.") },
} as const

/** 「1.2 KB」: binary units, one decimal under 10. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  const rounded = unit === 0 || value >= 10 ? Math.round(value) : Math.round(value * 10) / 10
  return `${rounded} ${units[unit]}`
}

/** 「钥匙备份文件 · 3 份 · 12 KB」, or the bare title while nothing is known. */
export function envBackupTitle(summary: Pick<EnvBackupSummary, 'count' | 'bytes'> | null): string {
  if (!summary || summary.count === 0) return t("Key backup files")
  return t("Key backup files · {count} · {value2}", { count: summary.count, value2: formatBytes(summary.bytes) })
}

export function envBackupConfirmTitle(count: number): string {
  return t("Delete {count} key backup files?", { count: count })
}

/** 「在访达中显示」 on macOS, 「在文件管理器中显示」 on Windows, 「打开文件夹」 elsewhere. */
export function revealFolderLabel(userAgent: string = typeof navigator === 'undefined' ? '' : navigator.userAgent): string {
  if (/Windows/i.test(userAgent)) return t("Show in File Explorer")
  if (/Mac/i.test(userAgent)) return t("Show in Finder")
  return t("Open folder")
}
