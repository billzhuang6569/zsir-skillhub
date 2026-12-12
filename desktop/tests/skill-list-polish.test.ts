import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'
import { createElement, type ReactElement } from 'react'
import { unmanagedLocalSkills, isGenericLocalSkill } from '../src/lib/skill-library.ts'

const read = (path: string): string => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')
const page = read('pages/SkillsPage.tsx')

test('local inventory excludes managed identities and projections before counting', () => {
  const free = { name: 'same-name', localPath: '/agent/independent' }
  assert.deepEqual(unmanagedLocalSkills([free, { name: 'same-name', localPath: '/managed/skill' }, { localPath: '/bound', managedSkillId: 'id' }], new Set(['/managed/skill'])), [free])
  assert.equal(isGenericLocalSkill({ sources: [{ agentKey: 'agent-skills' }] }), true)
  assert.equal(isGenericLocalSkill({ sources: [] }), true)
  assert.equal(isGenericLocalSkill({ sources: [{ agentKey: 'codex' }] }), false)
  assert.match(page, /count: unmanagedSkills.length/)
  assert.match(page, /managedOutsideAccount/)
})

test('kept local recovery entries survive managed filtering and remain counted', () => {
  const kept = { localPath: '/managed/kept', managedSkillId: 'kept', joinLocalId: 'local-id' }
  const ordinary = { localPath: '/managed/ordinary', managedSkillId: 'ordinary' }
  const otherAccount = { localPath: '/managed/other', managedSkillId: 'other', joinLocalId: undefined }
  const projection = { localPath: '/managed/ordinary' }
  const visible = unmanagedLocalSkills([kept, ordinary, otherAccount, projection], new Set([kept.localPath, ordinary.localPath, otherAccount.localPath]))
  assert.deepEqual(visible, [kept])
  assert.equal(visible.length, 1)
  assert.equal(isGenericLocalSkill({ ...kept, sources: [{ agentKey: 'skillhub' }] }), true)
  assert.match(page, /sources: \[\{ agentKey: 'skillhub', agentName: 'SkillHub', entryName: skill.id \}\]/)
  assert.match(page, /status.userId === expectedUserId/)
  assert.match(page, /keptLocalState\?\.userId === currentUser\?\.id/)
  assert.match(page, /!skill.libraryAccountId \? keptLocal.find/)
  assert.match(page, /localSkillPreview.joinLocalId === selected.joinLocalId/)
  assert.match(read('components/LocalSkillPreviewPanel.tsx'), /libraryJoinLocal\(\[skill.joinLocalId!/)
})

test('local icon filters toggle by detected Agent key and offer generic only when needed', () => {
  assert.match(page, /setLocalAgentFilter\(\(current\) => current === agent\.key \? '' : agent\.key\)/)
  assert.match(page, /hasGenericSkills &&/)
  assert.match(page, /setLocalAgentFilter\(\(current\) => current === 'generic' \? '' : 'generic'\)/)
  assert.match(read('lib/unmanaged.ts'), /skill\.sources\.some\(source => source\.agentKey === agent\)/)
})

test('closed skill workspaces reclaim the detail column; lists share name behavior', () => {
  const app = read('App.tsx')
  assert.match(app, /skillWorkspaceAvailable \|\| localSkillWorkspace \? ' skill-browser-open'/)
  assert.match(app, /workspaceSkillSheet \? ' inspector-open'/)
  assert.doesNotMatch(app, /skill-detail-placeholder/)
  assert.match(read('components/SkillLibraryList.tsx'), /skillListText\(skill, skillTitlePreference\)/)
  assert.match(read('components/UnmanagedSkillCard.tsx'), /className="unm-slug mono" title=\{skill\.name\}/)
  assert.doesNotMatch(read('components/SkillLibraryList.tsx'), /inline-status checking.*未分析/)
  assert.match(read('components/SkillListName.css'), /prefers-reduced-motion: no-preference/)
  assert.match(read('components/SkillListName.css'), /data-overflow="true"\]:hover/)
  assert.match(read('components/SkillCard.css'), /local-library-name-row \{[^}]*flex-wrap: nowrap/)
})
