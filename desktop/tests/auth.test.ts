import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { configureI18n } from '../src/lib/i18n.ts'
import {
  AUTH_TOKEN_STORAGE_KEY,
  importLegacyAuth,
  hadLegacySession,
  authErrorMessage,
  normalizeEmail,
  userInitials,
  validateLoginFields,
  validateRegisterFields,
} from '../src/lib/auth.ts'

function memoryStorage() {
  const values = new Map<string, string>()
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) },
    values,
  }
}

for (const accepted of [true, false]) {
  test(`legacy import ${accepted ? 'success' : '401'} deletes the key`, async () => {
    const storage = memoryStorage()
    storage.setItem(AUTH_TOKEN_STORAGE_KEY, 'legacy.jwt')
    let received = ''
    await importLegacyAuth(async token => { received = token; return accepted }, storage)
    assert.equal(hadLegacySession(), true, 'even a rejected legacy session is existing installation evidence')
    assert.equal(received, 'legacy.jwt')
    assert.equal(storage.getItem(AUTH_TOKEN_STORAGE_KEY), null)
  })
}
test('legacy import network failure keeps the key for retry', async () => {
  const storage = memoryStorage()
  storage.setItem(AUTH_TOKEN_STORAGE_KEY, 'legacy.jwt')
  await assert.rejects(importLegacyAuth(async () => { throw new Error('offline') }, storage), /offline/)
  assert.equal(storage.getItem(AUTH_TOKEN_STORAGE_KEY), 'legacy.jwt')
})

test('login validation normalizes email and blocks invalid credentials locally', () => {
  assert.equal(normalizeEmail('  USER@Example.COM '), 'user@example.com')
  assert.deepEqual(validateLoginFields({ email: 'broken', password: 'short' }), {
    email: 'Enter a valid email address',
    password: 'Password must be at least 6 characters',
  })
  assert.deepEqual(validateLoginFields({ email: 'user@example.com', password: '12345' }), { password: 'Password must be at least 6 characters' })
  assert.deepEqual(validateLoginFields({ email: 'user@example.com', password: '123456' }), {})
})

test('registration requires a real display name and server-compatible password lengths', () => {
  assert.deepEqual(validateRegisterFields({ email: 'user@example.com', password: '123456', displayName: '  ' }), {
    displayName: 'Enter a display name',
  })
  assert.equal(validateRegisterFields({
    email: 'user@example.com',
    password: 'a'.repeat(129),
    displayName: 'Bill',
  }).password, 'Password must be at most 128 characters')
  assert.deepEqual(validateRegisterFields({
    email: 'user@example.com',
    password: '123456',
    displayName: 'Bill',
  }), {})
})

test('authentication failures are translated without claiming email verification', () => {
  assert.equal(authErrorMessage(new Error('Invalid email or password')), 'Incorrect email or password')
  assert.equal(
    authErrorMessage(new Error('Legacy login is limited to approved account migration')),
    'Migration is not yet available for this account. Try again later.',
  )
  assert.equal(
    authErrorMessage(new Error('Local registration is disabled')),
    'Create a new account in the Yitan account portal',
  )
})

test('portal sign-in distinguishes cancellation, failure and email recovery in both languages', () => {
  for (const language of ['en', 'zh-CN'] as const) {
    configureI18n({ read: () => language, subscribe: () => () => {} })
    assert.match(authErrorMessage('一探账号登录已取消'), language === 'en' ? /canceled/ : /已取消/)
    assert.match(authErrorMessage('请先在一探账号门户验证邮箱'), language === 'en' ? /Verify your email.*this device/ : /验证邮箱.*这台设备/)
    assert.match(authErrorMessage('此邮箱已有 SkillHub 账号，请先用原账号登录后完成一次绑定'), language === 'en' ? /Migrate legacy account/ : /迁移旧版账号/)
    assert.match(authErrorMessage('一探账号授权未完成，请重新登录'), language === 'en' ? /Authorization failed/ : /授权未完成/)
    assert.match(authErrorMessage('等待登录已超时。如需验证邮箱或重置密码，请先完成，再回到这台设备重新登录。'), language === 'en' ? /password reset.*this device/ : /重置密码.*这台设备/)
  }
  configureI18n({ read: () => 'en', subscribe: () => () => {} })
})

test('account avatars have stable initials without relying on demo identity', () => {
  assert.equal(userInitials({ displayName: '庄 Sir', email: 'bill@example.com' }), '庄S')
  assert.equal(userInitials({ displayName: '', email: 'bill@example.com' }), 'B')
})

test('login and account settings no longer expose device registration or an Agent launcher', () => {
  const authDialog = readFileSync('src/components/AuthDialog.tsx', 'utf8')
  const accountSettings = readFileSync('src/components/AccountSettings.tsx', 'utf8')
  const app = readFileSync('src/App.tsx', 'utf8')
  const settings = readFileSync('src/pages/SettingsPage.tsx', 'utf8')
  const tauriClient = readFileSync('src/lib/tauri.ts', 'utf8')
  const packageJson = readFileSync('package.json', 'utf8')
  const portalView = authDialog.slice(
    authDialog.indexOf("view === 'portal'"),
    authDialog.indexOf('<form className="auth-oidc-form auth-oidc-legacy"'),
  )

  assert.doesNotMatch(authDialog, /registerCredentialDevice|本机授权/)
  assert.doesNotMatch(authDialog, /内测邀请码|受邀账号|inviteCode/)
  // v2.3 openAuthDialog: eyebrow + title + one banner + Continue in Browser + legacy link only.
  assert.match(authDialog, /Yitan OIDC/)
  assert.match(authDialog, /Sign in to SkillHub/)
  assert.match(portalView, /email or Google, create an account, or reset your password/)
  assert.match(portalView, /3 minutes.*another device.*sign in here again/)
  assert.match(authDialog, /Continue in Browser/)
  assert.doesNotMatch(authDialog, /Forgot password|Use your YiTan account|not saved in the WebView/)
  assert.match(authDialog, /startYitanPortalAuth\('login'\)/)
  assert.doesNotMatch(authDialog, /openYitanAccountPortal/)
  assert.doesNotMatch(portalView, /apiLogin|apiRegister|type="password"/)
  assert.match(authDialog, /Migrate legacy account →/)
  assert.match(authDialog, /const legacySession = await apiLogin/)
  assert.doesNotMatch(authDialog, /apiRegister/)
  assert.doesNotMatch(authDialog, /当前版本暂不支持邮件找回/)
  // Instance invitation management is separate from the removed legacy official registration.
  assert.doesNotMatch(readFileSync('src/lib/api.ts', 'utf8'), /\bwoe\b/)
  assert.match(authDialog, /closeOnBackdrop/)
  assert.doesNotMatch(accountSettings, /CredentialDevice|本机凭据授权|授权此 Mac/)
  assert.doesNotMatch(app, /AgentTerminalHost|openAgentSessionGate/)
  assert.doesNotMatch(tauriClient, /launchAgentWithLocalEnv|CredentialDevice|AgentSession/)
  assert.doesNotMatch(packageJson, /@xterm/)
  assert.doesNotMatch(settings, /settings-label">环境变量|启动 Agent/)
})

test('every successful login closes the lightweight dialog before resuming an optional intent', () => {
  const app = readFileSync('src/App.tsx', 'utf8')
  assert.match(app, /authStatus !== 'authenticated' \|\| !currentUser \|\| !authPrompt/)
  const dismiss = app.indexOf('dismissAuthPrompt()', app.indexOf("authStatus !== 'authenticated'"))
  const optionalIntent = app.indexOf('if (!intent) return', dismiss)
  assert.ok(dismiss >= 0)
  assert.ok(optionalIntent > dismiss)
})
