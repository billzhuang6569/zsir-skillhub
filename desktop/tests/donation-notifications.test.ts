import assert from 'node:assert/strict'
import { readFileSync } from './helpers/english-ui-source.ts'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { DONATION_PAGE_URL } from '../src/lib/official-endpoints.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const notificationLib = readFileSync(resolve(root, 'src/lib/notification-center.ts'), 'utf8')
const notificationCenter = readFileSync(resolve(root, 'src/components/NotificationCenter.tsx'), 'utf8')
const app = readFileSync(resolve(root, 'src/App.tsx'), 'utf8')
const styles = readFileSync(resolve(root, 'src/components/Sidebar.css'), 'utf8')

test('invite joins show a named member and join requests have direct decisions', () => {
  assert.match(notificationLib, /team_member_joined: 'New team member'/)
  assert.match(notificationLib, /\$\{memberName\} joined \$\{teamName\} by invitation/)
  assert.match(notificationCenter, /apiApproveJoinRequest\(teamId, requestId, space\)/)
  assert.match(notificationCenter, /apiRejectJoinRequest\(teamId, requestId, space\)/)
  // Handling a request marks it read and refreshes the team list (#295).
  assert.match(notificationCenter, /apiMarkNotificationRead\(notification\.id, space\)\.catch\(\(\) => undefined\)[^]*apiGetTeams\(space\)/)
})

test('donation modal uses fixed HTTPS support origin, native Rust proxy, and browser fallback without login', () => {
  const url = new URL(DONATION_PAGE_URL)
  assert.equal(url.protocol, 'https:')
  assert.equal(url.search, '')
  assert.equal(url.hash, '')
  assert.equal(url.username, '')
  assert.equal(url.password, '')
  assert.ok(url.pathname.endsWith('/'))
  assert.match(app, /onDonate=\{openDonate\}/)
  assert.match(app, /const openDonate = useCallback\(\(\) => setDonateOpen\(true\), \[\]\)/)
  const donateModal = readFileSync(resolve(root, 'src/components/DonateModal.tsx'), 'utf8')
  assert.match(donateModal, /donationCreateOrder/)
  assert.match(donateModal, /donationGetOrder/)
  assert.match(donateModal, /openUrl\(url\)/)
  assert.match(donateModal, /DONATION_PAGE_URL/)
  assert.doesNotMatch(donateModal, /authStatus|promptForAuth|currentUser/)
  assert.match(styles, /prefers-reduced-motion: reduce/)
})
