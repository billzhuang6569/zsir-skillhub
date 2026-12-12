import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { Children, isValidElement, type ReactNode, type ReactElement } from 'react'
import { translate } from '../src/lib/i18n.ts'
import type { MessageKey } from '../src/lib/i18n-dictionary.ts'

type Harness = { values: unknown[]; cursor: number; state: Record<string, unknown>; calls: string[]; profile: string; language: 'en' | 'zh-CN'; effects: Array<() => unknown>; syncKind?: string; finishedAt?: string }
let h: Harness
const global = globalThis as typeof globalThis & { accountHarness: Harness; accountTranslate: (key: MessageKey, values?: never) => string }
global.accountTranslate = (key, values) => translate(h.language, key, values)
const targets = /\/(UserProfileModal|Sidebar)\.tsx$/
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL && targets.test(context.parentURL)) {
      if (specifier === 'react/jsx-runtime') return next(specifier, context)
      return { url: `account-fixture:${specifier}`, shortCircuit: true }
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    const source = (code: string) => ({ format: 'module' as const, shortCircuit: true, source: code })
    if (url === 'account-fixture:react') return source(`
      export function useState(initial){const h=globalThis.accountHarness,i=h.cursor++;if(!(i in h.values))h.values[i]=typeof initial==='function'?initial():initial;return[h.values[i],v=>{h.values[i]=typeof v==='function'?v(h.values[i]):v}]}
      export const useEffect=fn=>globalThis.accountHarness.effects.push(fn);export const useLayoutEffect=()=>{};export const useRef=v=>({current:v});export const memo=v=>v;export const useSyncExternalStore=()=>1200;
    `)
    if (url === 'account-fixture:zustand/react/shallow') return source('export const useShallow=v=>v')
    if (url.endsWith('/i18n.js')) return source('export const t=(...args)=>globalThis.accountTranslate(...args);export const useI18n=()=>{}')
    if (url.endsWith('/store/index.js')) return source('export const useStore=f=>f(globalThis.accountHarness.state);useStore.getState=()=>globalThis.accountHarness.state')
    if (url.endsWith('/api.js')) return source(`export class ApiError extends Error{};export async function apiLogoutAll(){globalThis.accountHarness.calls.push('logout-all')};export async function apiUpdateProfile(){globalThis.accountHarness.calls.push('save');return {user:globalThis.accountHarness.state.currentUser}}`)
    if (url.endsWith('/tauri.js')) return source(`export async function currentSpace(){return {spaceId:'official'}};export async function clearNativeAuthSession(){globalThis.accountHarness.calls.push('signout');return null};export async function authState(){return {}};export async function librarySyncStatus(){return {userId:'account-1',lastRun:{report:{},finishedAt:globalThis.accountHarness.finishedAt}}};export async function openYitanAccountPortal(){globalThis.accountHarness.calls.push('portal')}`)
    if (url.endsWith('/auth.js')) return source('export const userInitials=()=>"BZ"')
    if (url.endsWith('/media.js')) return source('export const useMediaUrl=()=>null')
    if (url.endsWith('/use-space-capabilities.js')) return source('export const useSpaceCapabilities=()=>({profile:globalThis.accountHarness.profile,teams:true})')
    if (url.endsWith('/team-shared-cache.js')) return source('export const browserCacheStorage=()=>null;export const clearTeamSharedCache=()=>{}')
    if (url.endsWith('/library-sync.js')) return source('export const librarySyncIndicator=()=>({kind:globalThis.accountHarness.syncKind??"synced"})')
    if (url.endsWith('/Icon.js')) return source('export const Icon=()=>null')
    if (url.endsWith('/Toast.js')) return source('export const toast=()=>{}')
    if (url.endsWith('/UserProfileModal.js')) return source('export const readProfileAccent=()=>"black"')
    if (url.endsWith('/sidebar-width.js')) return source('export const clampSidebarWidth=v=>v;export const sidebarBounds=()=>({})')
    if (url.endsWith('/NotificationCenter.js')) return source('export const useRunFailurePolling=()=>{}')
    if (url.endsWith('/notification-center.js')) return source('export const notificationBadgeText=()=>null')
    if (url.startsWith('account-fixture:')) return source('export default function Fixture(){return null}')
    if (targets.test(url)) return source(ts.transpileModule(readFileSync(fileURLToPath(url), 'utf8'), { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext } }).outputText)
    return next(url, context)
  },
})
const { default: AccountModal } = await import('../src/components/UserProfileModal.tsx')
const { default: Sidebar } = await import('../src/components/Sidebar.tsx')
hook.deregister()

function setup(signedIn: boolean, language: 'en' | 'zh-CN' = 'en'): void {
  h = { values: [], cursor: 0, calls: [], effects: [], language, profile: 'official', state: {
    currentUser: signedIn ? { id: 'account-1', displayName: 'Bill Zhuang', email: 'bill@example.test' } : null,
    skills: [1, 2], teams: [1], unifiedKeys: { context: { keys: [1, 2, 3] } }, librarySync: {},
    view: 'skills', authStatus: signedIn ? 'authenticated' : 'guest', sidebarWidth: 240,
    promptForAuth: () => h.calls.push('login'), closeSheet: () => h.calls.push('close-sheet'),
    setView: (view: string) => h.calls.push(view), setSkillTab: (tab: string) => h.calls.push(tab),
    clearAuthSession: () => h.calls.push('clear'), updateCurrentUser: () => {},
  } }
  global.accountHarness = h
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), { setInterval: () => 0, clearInterval: () => {} }) })
}
function render(): ReactNode { h.cursor = 0; return AccountModal({ onClose: () => h.calls.push('close') }) }
function elements(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  return Children.toArray(node).flatMap(child => isValidElement<Record<string, unknown>>(child) ? [child, ...elements(child.props.children as ReactNode)] : [])
}
function text(node: ReactNode): string { return Children.toArray(node).map(child => isValidElement<Record<string, unknown>>(child) ? text(child.props.children as ReactNode) : String(child)).join('') }
async function click(tree: ReactNode, label: string): Promise<void> {
  const button = elements(tree).find(e => e.type === 'button' && text(e.props.children as ReactNode) === label)
  assert.ok(button, label)
  await (button.props.onClick as () => unknown)()
  await new Promise(resolve => setImmediate(resolve))
}

for (const language of ['en', 'zh-CN'] as const) test(`guest and signed-in labels and primary actions (${language})`, async () => {
  setup(false, language)
  let tree = render()
  const tr = (key: MessageKey) => translate(language, key)
  assert.ok(text(tree).includes(tr('Not signed in')))
  assert.ok(text(tree).includes(tr('Local only · Not synced')))
  assert.equal(text(tree).split(tr('Sign in to unlock')).length - 1, 2)
  // The current Space row can name Yitan Cloud; the guest hero has no cloud tag.
  const hero = elements(tree).find(e => e.props.className === 'profile-hero')!
  assert.ok(!text(hero).includes(tr('Yitan Cloud')))
  await click(tree, tr('Sign in')); assert.ok(h.calls.includes('login'))
  await click(tree, tr('Browse Local Skills')); assert.deepEqual(h.calls.slice(-4), ['close-sheet', 'skills', 'local', 'close'])
  setup(true, language); tree = render()
  assert.ok(text(tree).includes('Bill Zhuang')); assert.ok(text(tree).includes('bill@example.test'))
  assert.ok(text(tree).includes(tr('Synced'))); assert.ok(!text(tree).includes(tr('Sign in to unlock')))
  await click(tree, tr('Account Center')); assert.ok(h.calls.includes('portal'))
  await click(tree, tr('Close')); assert.ok(h.calls.includes('close'))
  await click(tree, tr('Sign Out')); assert.ok(h.calls.includes('signout')); assert.ok(!h.calls.includes('logout-all'))
})

test('Space expander toggles inline and edit / all-device actions remain available', async () => {
  setup(true)
  await click(render(), 'Switch')
  assert.equal(elements(render()).find(e => e.props['aria-controls'] === 'profile-space-drawer')?.props['aria-expanded'], true)
  assert.ok(elements(render()).some(e => e.props.inline === true && typeof e.props.onClose === 'function'))
  await click(render(), 'Switch')
  assert.equal(elements(render()).find(e => e.props['aria-controls'] === 'profile-space-drawer')?.props['aria-expanded'], false)
  await click(render(), 'Edit Profile')
  const input = elements(render()).find(e => e.type === 'input')!
  ;(input.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: 'Updated Name' } })
  await click(render(), 'Save'); assert.ok(h.calls.includes('save'))
  await click(render(), 'Sign Out All Devices'); assert.ok(h.calls.includes('logout-all'))
})

test('sidebar account is one native button that opens the account modal without a Space button', async () => {
  for (const signedIn of [false, true]) {
    setup(signedIn)
    h.cursor = 0
    const tree = Sidebar({ onProfile: () => h.calls.push('profile'), onFeedback: () => {}, onDonate: () => {}, onOpenCmdk: () => {} })
    const card = elements(tree).find(e => String(e.props.className).startsWith('account-card'))!
    assert.equal(card.type, 'button')
    assert.ok(!text(card).includes('Switch Space'))
    assert.ok(text(card).includes(signedIn ? 'Yitan Cloud · Synced' : 'Not signed in · Local only'))
    ;(card.props.onClick as () => void)(); assert.ok(h.calls.includes('profile'))
  }
})

test('local sign-in connects official Space and selfhost account center opens real settings', async () => {
  setup(false); h.profile = 'local'
  let target: unknown
  window.addEventListener('skillhub-connect-server', event => { target = (event as CustomEvent).detail.target })
  await click(render(), 'Sign in'); assert.equal(target, 'official')
  setup(true); h.profile = 'selfhost'
  await click(render(), 'Account Center'); assert.ok(h.calls.includes('settings'))
})

test('sync badge uses the real completion time and does not report pending/offline as synced', async () => {
  setup(true)
  h.finishedAt = new Date(Date.now() - 120_000).toISOString()
  render()
  for (const effect of h.effects.splice(0)) effect()
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(text(render()).includes('Synced · 2m ago'))
  h.syncKind = 'offline'; assert.ok(text(render()).includes('Offline')); assert.ok(!text(render()).includes('Synced ·'))
  h.syncKind = 'pending'; assert.ok(text(render()).includes('Pending sync')); assert.ok(!text(render()).includes('Synced ·'))
})
