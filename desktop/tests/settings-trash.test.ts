import assert from 'node:assert/strict'
import { readFileSync } from './helpers/english-ui-source.ts'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const settings = readFileSync(resolve(desktopRoot, 'src/pages/SettingsPage.tsx'), 'utf8')
const styles = readFileSync(resolve(desktopRoot, 'src/pages/SettingsPage.css'), 'utf8')

test('Settings connects the native recycle-bin list, file manager, and restore commands', () => {
  assert.match(settings, /listTrashItems/)
  assert.match(settings, /openTrashItem\(item\.id\)/)
  assert.match(settings, /restoreTrashItem\(item\.id, space\)/)
  assert.match(settings, /item\.reason === 'marketplace_version_replacement'/)
  assert.match(settings, /await rollbackMarketplaceReplacement\(item\.id, space\)/)
  assert.match(settings, /await restoreTrashItem\(item\.id, space\)[^]*await refreshTrash\(\)/)
  assert.match(settings, /apiGetSkillTrash\(space\)/)
  assert.match(settings, /await apiRestoreSkill\(item\.serverId, space\)/)
  assert.match(settings, /apiRestoreSkill\(skill\.id, await requireSessionSpace\(scope\)\)/)
  assert.match(settings, /restored to \$\{target\}/)
  assert.match(settings, /Target location already contains newer files/)
  assert.match(settings, /const generation = \+\+trashGenerationRef\.current/)
  assert.match(settings, /await sessionSpaceMatches\(scope\) && generation === trashGenerationRef\.current/)
  assert.match(settings, /setAccountTrashItems\(\[\]\)/)
  assert.match(settings, /if \(accountRestoreError\) setTrashError\(accountRestoreError\)/)
  assert.match(settings, /item\.kind === 'managed_asset'[^]*&& item\.restorable[^]*&& item\.serverOwnerId === currentUser\?\.id/)
})

test('Settings distinguishes loading, error, empty, and populated recycle-bin states', () => {
  const loading = settings.indexOf('trashLoading ?')
  const error = settings.indexOf('trashError &&')
  const empty = settings.indexOf('trashItems.length === 0 && accountOnlyTrash.length === 0 && libraryTrash.length === 0 ?', loading)
  const list = settings.indexOf('className="trash-list"', empty)

  assert.ok(loading >= 0)
  assert.ok(error >= 0)
  assert.ok(empty > loading)
  assert.ok(list > empty)
  assert.match(settings, /role="status"/)
  assert.match(settings, /role="alert"/)
  assert.match(settings, /Trash is empty/)
  assert.match(settings, /Name conflict backup/)
  assert.match(settings, /Local skill backup/)
  assert.match(settings, /Store version backup/)
  assert.match(settings, /previous version kept in Trash/)
  assert.match(settings, /Store switch interrupted/)
  assert.match(settings, /Previous version switch was interrupted; both versions are kept and nothing will be overwritten without confirmation\./)
  assert.match(settings, /Interrupted · verify/)
})

test('recycle-bin rows expose identity, source, time, and accessible actions', () => {
  assert.match(settings, /item\.displayName \|\| item\.skillId/)
  assert.match(settings, /trashSourceLabel\(item\)/)
  assert.match(settings, /<time dateTime=\{createdAt\?\.toISOString\(\)\}>/)
  assert.match(settings, /aria-label="Refresh trash"/)
  assert.match(settings, /title=\{item\.location\}/)
  assert.match(settings, /onClick=\{\(\) => void openTrash\(item\)\}[^]*?\/>Reveal<\/button>/)
  assert.match(settings, /item\.restorable \? <button[^]*?onClick=\{\(\) => void restoreTrash\(item\)\}[^]*?\/>Restore<\/button> : <span className="trash-item-status">\{trashStatusLabel\(item\)\}/)
  assert.match(settings, /'Restoring…' : 'Restore'/)
  assert.match(settings, /disabled=\{restoringTrashId !== null\}/)
  assert.match(settings, /<span>Cloud<\/span>/)
  assert.match(settings, /Restores across all signed-in devices/)
})

test('recycle-bin styling uses the compact v2 grid and a bounded scrolling list', () => {
  assert.match(styles, /\.trash-item\s*\{[^}]*grid-template-columns:\s*32px minmax\(0, 1fr\) auto;/s)
  assert.match(styles, /\.trash-action\s*\{[^}]*height:\s*28px;/s)
  assert.match(styles, /\.trash-list\s*\{[^}]*max-height:\s*320px;[^}]*overflow-y:\s*auto;/s)
  assert.match(styles, /\.trash-item-name b\s*\{[^}]*text-overflow:\s*ellipsis;/s)
})
