import { t } from './i18n.ts'
import type { ApiError } from './api.ts'

export function isWorkspaceBusy(error: unknown): boolean {
  const values = typeof error === 'object' && error !== null
    ? ['message', 'code', 'kind', 'name'].map(key => key in error ? (error as Record<string, unknown>)[key] : undefined)
    : [error]
  return values.some(value => typeof value === 'string' && /WORKSPACE_BUSY|WorkspaceBusy|workspace is busy|deployments busy/i.test(value))
}

function asApiError(error: unknown): ApiError | null {
  return error instanceof Error && error.name === 'ApiError' && 'kind' in error ? error as ApiError : null
}

/** Whether text contains CJK characters (used to detect untranslated native/server strings). */
function hasCjk(text: string): boolean {
  return /[\u4e00-\u9fff]/.test(text)
}

/**
 * Status-aware wording first: the gateway's own rejections (GATEWAY_*),
 * plain status lines and transport failures each get one clear sentence.
 */
function apiErrorMessage(error: ApiError): string | null {
  if (error.kind === 'network') return t("Connection failed. Check your network and try again.")
  if (error.kind === 'timeout') return t("Request timed out. Try again.")
  if (error.kind === 'aborted') return t("Request canceled.")
  const status = error.status
  if (status === 409 && error.code === 'PACKAGE_NOT_PUBLISHABLE') {
    const path = error.path || t("unknown file")
    switch (error.reason) {
      case 'forbidden_file':
        return t("File \"{path}\" looks like a credential file. Rename or remove it before publishing.", { path: path })
      case 'sensitive_content':
        return t("File \"{path}\" appears to contain a secret or token. Replace it with a placeholder before publishing.", { path: path })
      case 'invalid_text':
        return t("File \"{path}\" is not valid UTF-8 text. Check its encoding and upload again.", { path: path })
      case 'limits':
      case 'review_limit':
        return t("Package exceeds the public size limit. Trim large assets and upload again.")
      case 'structure':
      case 'missing_skill_md':
        return t("Package structure is incomplete (missing SKILL.md or invalid archive).")
      default:
        return t("This version does not have a publishable package yet. Upload a new version first.")
    }
  }
  if (status === 429 && (error.code === 'GATEWAY_RATE_LIMITED' || !error.code)) {
    return error.retryAfterSeconds && error.retryAfterSeconds > 0 && error.retryAfterSeconds <= 600
      ? t("Too many requests. Try again in {retryAfterSeconds}s.", { retryAfterSeconds: error.retryAfterSeconds })
      : t("Too many requests. Try again shortly.")
  }
  if (status === 503 && (error.code === 'GATEWAY_BUSY' || !error.code)) return t("Service temporarily busy. Try again shortly.")
  if ((status === 502 || status === 504) && !error.code) return t("Unable to reach server. Try again shortly.")
  return null
}

/** Map known legacy native Chinese error strings to concise English so raw CJK never leaks to UI. */
function translateNativeMessage(text: string): string {
  if (!hasCjk(text)) return text
  if (text.includes('\u5176\u4ed6\u7a7a\u95f4\u6216\u8d26\u53f7')) return t("This skill belongs to another space or account. Create a local copy first.")
  if (text.includes('\u7a7a\u95f4\u6216\u8d26\u53f7\u5df2\u5207\u6362')) return t("Space or account switched; previous request discarded.")
  if (text.includes('\u767b\u5f55\u5df2\u5931\u6548') || text.includes('\u4f1a\u8bdd\u65e0\u6548')) return t("Session expired. Sign in again.")
  if (text.includes('\u7248\u672c\u5386\u53f2\u6709\u5206\u652f\u6b67\u4e49')) return t("Version history has a branch ambiguity. Check local history.")
  if (text.includes('\u7248\u672c\u8303\u56f4\u5df2\u7528\u5c3d')) return t("Version range exhausted (9.9.9).")
  if (text.includes('\u7248\u672c\u53f7\u5fc5\u987b')) return t("Invalid version number.")
  if (text.includes('\u5df2\u6709\u65b0\u5185\u5bb9') || text.includes('\u672a\u8986\u76d6')) return t("Target location already contains newer files; nothing was overwritten.")
  if (text.includes('\u4e0d\u53ef\u6062\u590d') || text.includes('\u6062\u590d\u5185\u5bb9\u4e0d\u5b58\u5728')) return t("This item was already restored or its backup is incomplete.")
  if (text.includes('\u65e0\u6cd5\u8fde\u63a5')) return t("Unable to connect to server. Try again shortly.")
  if (text.includes('\u6743\u9650')) return t("Permission denied. Check file or account permissions.")
  return text
}

/** Translate known transport/native failures into concise English. */
export function userMessage(error: unknown): string {
  if (isWorkspaceBusy(error)) return t("Workspace is finishing another operation. Please retry in a moment.")
  const apiError = asApiError(error)
  const translated = apiError ? apiErrorMessage(apiError) : null
  if (translated) return translated
  const text = (error instanceof Error ? error.message : typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string' ? error.message : String(error)).replace(/^(?:ENV_[A-Z_]+|SOURCE_[A-Z_]+|NEEDS_AUTHOR_OR_PERSONAL_COPY):\s*/, '')
  if (apiError?.code === 'AUTHOR_ASSET_NAME_CONFLICT' || text.startsWith('AUTHOR_ASSET_NAME_CONFLICT:')) {
    return t("Your account has a different asset with this Skill name. Share the existing asset from My Skills, or save this copy as a new Skill with a different name.")
  }
  if (/^(Load failed|Failed to fetch|NetworkError.*|Network request failed)$/i.test(text)) return t("Connection failed. Check your network and try again.")
  if (/^(Request timed out|TimeoutError.*)$/i.test(text)) return t("Request timed out. Try again.")
  if (/^(Forbidden|403 Forbidden|Skill access is no longer available)$/i.test(text)) return t("This account does not have access to this skill.")
  if (/^(Unauthorized|401 Unauthorized)$/i.test(text)) return t("Session expired. Sign in again.")
  if (/^.*Read-only file system \(os error 30\).*$/i.test(text)) return t("Location is read-only. Move the app to Applications and try again.")
  if (/^(Internal Server Error|500 Internal Server Error)$/i.test(text)) return t("Service temporarily unavailable. Try again shortly.")
  return translateNativeMessage(text)
}
