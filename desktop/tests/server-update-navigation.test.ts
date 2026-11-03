import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.includes('/desktop/src/') && specifier.startsWith('.') && specifier.endsWith('.js')) {
    const candidate = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL)
    if (existsSync(fileURLToPath(candidate))) return next(candidate.href, context)
  }
  return next(specifier, context)
} })
const { useStore } = await import('../src/store/index.ts')
hooks.deregister()
test('update navigation binds the stable instance, account and generation; members contact admin', () => {
  const space = { spaceId: 'selfhost-fixture', generation: 7 }
  useStore.setState({ activeSpace: space, spacePending: false, currentUser: { id: 'fixture-admin', marketplaceRole: 'admin' } as never,
    serverInfo: { status: 'ok', instance: { id: 'instance-a', publicKey: 'fixture' } }, pendingServerUpdateNavigation: null, view: 'keys' })
  const open = useStore.getState().openInstanceServerUpdate
  assert.equal(open('instance-b'), 'unavailable')
  assert.equal(useStore.getState().view, 'keys')
  assert.equal(open('instance-a'), 'opened')
  assert.equal(useStore.getState().view, 'settings')
  assert.deepEqual(useStore.getState().pendingServerUpdateNavigation, { instanceId: 'instance-a', space, userId: 'fixture-admin' })
  assert.deepEqual(useStore.getState().activeSpace, space)
  useStore.setState({ currentUser: { id: 'member', marketplaceRole: 'user' } as never, pendingServerUpdateNavigation: null })
  assert.equal(open('instance-a'), 'contact_admin')
  assert.equal(useStore.getState().pendingServerUpdateNavigation, null)
  for (const spaceId of ['official', 'local']) {
    useStore.setState({ activeSpace: { spaceId, generation: 0 } })
    assert.equal(open('instance-a'), 'unavailable')
  }
  useStore.getState().clearAuthSession()
  assert.equal(useStore.getState().pendingServerUpdateNavigation, null)
})
test('settings applies initial space reset before consuming update navigation', () => {
  const source = readFileSync(new URL('../src/pages/SettingsPage.tsx', import.meta.url), 'utf8')
  assert.ok(source.indexOf('useEffect(() => { setInstanceOpen(false) }') < source.indexOf('if (!serverUpdateNavigation) return'))
  assert.match(source, /state\.serverInfo\?\.instance\?\.id !== serverUpdateNavigation\.instanceId/)
  assert.match(source, /setServerUpdateNonce\(value => value \+ 1\)/)
  assert.match(source, /serverUpdateNonce=\{serverUpdateNonce\}/)
})
