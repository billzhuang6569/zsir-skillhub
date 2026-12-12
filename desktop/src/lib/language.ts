export type Language = 'en' | 'zh-CN'

export const LANGUAGE_PREFERENCE_KEY = 'yitan-skillhub.language-preference.v1'

/** The WebView's preferred OS locale; unknown locales use English. */
export function systemLanguage(locale: string | undefined = globalThis.navigator?.language): Language {
  return locale?.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en'
}

export function parseLanguage(value: unknown, locale?: string): Language {
  return value === 'en' || value === 'zh-CN' ? value : systemLanguage(locale)
}
