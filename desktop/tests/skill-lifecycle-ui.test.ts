import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { disableAgentLabel, disabledToastMessage, sharedProjectionAgents, sharedProjectionNote } from '../src/lib/skill-lifecycle-ui.ts'
import { userMessage } from '../src/lib/user-message.ts'
import { moveLocalSkillToRecycle } from '../src/lib/team-share-flow.ts'
import type { AgentInfo } from '../src/lib/tauri.ts'

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const source = (path: string): string => readFileSync(resolve(desktopRoot, path), 'utf8')

const agents = [
  { key: 'codex', name: 'ChatGPT', dir: '/shared' },
  { key: 'doubao', name: '豆包工作', dir: '/shared' },
  { key: 'claude', name: 'Claude Code', dir: '/claude' },
] as AgentInfo[]

test('shared Agent directory is disclosed on the button, the toast and inline before any click', () => {
  assert.deepEqual(sharedProjectionAgents('codex', agents), ['ChatGPT', '豆包工作'])
  assert.deepEqual(sharedProjectionAgents('claude', agents), [])
  assert.deepEqual(sharedProjectionAgents('unknown', agents), [])
  assert.match(disableAgentLabel('ChatGPT', ['ChatGPT', '豆包工作']), /ChatGPT is installed\. Click to disable \(ChatGPT, 豆包工作 share a folder and will all be disabled\)/)
  assert.equal(disableAgentLabel('Claude Code', []), 'Claude Code is installed. Click to disable')
  assert.match(disabledToastMessage('ChatGPT', ['ChatGPT', '豆包工作']), /Disabled for ChatGPT, 豆包工作 \(shared folder\)\. Still in SkillHub\./)
  assert.equal(disabledToastMessage('Claude Code', []), 'Disabled for Claude Code. Still in SkillHub.')
  assert.equal(sharedProjectionNote(['claude'], agents), null)
  assert.match(sharedProjectionNote(['codex', 'doubao', 'claude'], agents) ?? '', /^ChatGPT, 豆包工作 share a folder\. Disabling one disables the others\.$/)
})

test('single-Agent disable runs directly, stays busy through the read-back and offers undo', () => {
  const sheet = source('src/components/SkillDetailSheet.tsx')
  const card = source('src/components/SkillCard.tsx')
  // No confirm modal for one Agent any more, in the sheet or on the card.
  for (const component of [sheet, card]) {
    assert.doesNotMatch(component, /removeAgent|setRemoveAgent|removalDescription|从 \$\{[^}]+\} 移除？/)
  }
  // Sheet: installed → disable directly via Switch; broken → repair; busy covers the state read-back; undo re-enables.
  assert.match(sheet, /onChange=\{\(\) => void toggleAgent\(agent, checked\)\}/)
  assert.match(sheet, /onClick=\{\(\) => onRepairAgent\(agent\)\}/)
  assert.match(sheet, /await \(enabled \? disableSkill\(managedSkillId, agent, scope\) : enableSkill\(managedSkillId, agent, scope\)\)\s*\n\s*if \(!sessionScopeMatches\(scope\)\) return\s*\n\s*if \(!enabled\) refreshTeamSkillKeys[^\n]*\n\s*await onRefresh\(\)/)
  assert.match(sheet, /onRefresh: \(\) => Promise<void>/)
  assert.match(sheet, /onRefresh=\{\(\) => refreshLocal\(\)\}/)
  assert.match(sheet, /enabled \? async \(\) => \{ await enableSkill\(managedSkillId, agent, scope\); if \(sessionScopeMatches\(scope\)\) await onRefresh\(\) \} : undefined/)
  assert.match(sheet, /if \(busyAgent \|\| skill\.isSystem\) return/)
  assert.match(sheet, /disabled=\{!skill\.localPath \|\| busyAgent !== null \|\| skill\.isSystem\}/)
  // Card: direct disable, state read back from the real list before busy clears, undo present.
  assert.match(card, /onClick=\{\(event\) => \{ event\.stopPropagation\(\); void toggleAgent\(agent\) \}\}/)
  // The state is read back before busy clears: by the single-Skill command once #147 lands, by the list until then.
  assert.match(card, /await \(status === 'on' \? disableSkill\(managedSkillId, agent\.key, scope\) : enableSkill\(managedSkillId, agent\.key, scope\)\)\s*\n(?:\s*\/\/[^\n]*\n)*\s*const refreshed = await getLocalSkill\(managedSkillId, scope\)/)
  assert.match(card, /toast\(status === 'on' \? disabledToastMessage\(agent\.name, sharedProjectionAgents\(agent\.key, installedAgents\)\)[\s\S]*?'default', status === 'on' \? async \(\) => \{ await requireSessionSpace\(scope\); await enableSkill\(managedSkillId, agent\.key, scope\)/)
  // The whole-Skill actions keep their confirmations.
  assert.match(sheet, /confirmation === 'uninstall' && <ConfirmModal/)
  assert.match(sheet, /confirmation === 'delete' && <DeleteSkillDialog/)
  assert.match(sheet, /unmanageOpen && <UnmanageSkillDialog|<UnmanageSkillDialog/)
})

test('local recycle rejects remote-only records and never mutates cloud', async () => {
  let cloud = 0
  let local = 0
  await assert.rejects(moveLocalSkillToRecycle({ skill: {}, deleteLocal: async () => { local++ }, deleteRemote: async () => { cloud++ } }), /not on this device/)
  await assert.rejects(moveLocalSkillToRecycle({ skill: { localPath: '/fixture' }, deleteLocal: async () => { throw new Error('disk failure') }, deleteRemote: async () => { cloud++ } }), /disk failure/)
  assert.equal(cloud, 0)
  assert.equal(local, 0)
})
test('messages keep actionable errors and distinguish access from network failures', () => {
  assert.match(userMessage(new Error('Forbidden')), /account.*access/i)
  assert.match(userMessage('Load failed'), /network/i)
  assert.equal(userMessage('文件已变化，请重新确认'), '文件已变化，请重新确认')
})
