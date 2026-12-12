import { useSyncExternalStore } from 'react'
import { en, zhCN, type MessageKey } from './i18n-dictionary.ts'
import { systemLanguage, type Language } from './language.ts'

type LanguageSource = { read: () => Language; subscribe: (listener: () => void) => () => void }
let source: LanguageSource = { read: systemLanguage, subscribe: () => () => undefined }

/** Bind the existing preference store, without pulling native app modules into copy helpers. */
export function configureI18n(next: LanguageSource): void { source = next }
const subscribe = (listener: () => void): (() => void) => source.subscribe(listener)
const snapshot = (): Language => source.read()

type Placeholder<S extends string> = S extends `${string}{${infer Name}}${infer Rest}` ? Name | Placeholder<Rest> : never
type Values<K extends MessageKey> = [Placeholder<K>] extends [never]
  ? [values?: never]
  : [values: Record<Placeholder<K>, string | number>]

export function translate<K extends MessageKey>(language: Language, key: K, ...[values]: Values<K>): string {
  const message: string = language === 'zh-CN' ? zhCN[key] : en[key]
  return message.replace(/\{([^{}]+)\}/g, (placeholder: string, name: string): string => {
    const value = (values as Record<string, string | number> | undefined)?.[name]
    return value === undefined ? placeholder : String(value)
  })
}

/** For event handlers and pure UI helpers; only dictionary keys are accepted. */
export function t<K extends MessageKey>(key: K, ...values: Values<K>): string {
  return translate(currentLanguage(), key, ...values)
}

export function currentLanguage(): Language {
  return source.read()
}

/** Subscribe at the component boundary so labels update without restarting. */
export function useI18n(): typeof t {
  useSyncExternalStore(subscribe, snapshot, snapshot)
  return t
}
