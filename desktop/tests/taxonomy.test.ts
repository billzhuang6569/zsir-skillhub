import assert from 'node:assert/strict'
import test from 'node:test'
import { taxonomyName, taxonomyNameKey, validTaxonomyName, taxonomyLabel, displayClassification, taxonomyCacheKey, type SkillClassificationDto } from '../src/lib/taxonomy.ts'
import { matchesUnmanaged, ignoredUnmanagedKey, readIgnoredPaths } from '../src/lib/unmanaged.ts'
import { teamSkillCategories, matchesTeamPortal } from '../src/lib/team-portal.ts'
import type { LocalSkill } from '../src/store/index.ts'
import type { UnmanagedSkill } from '../src/lib/tauri.ts'

const classification: SkillClassificationDto = { scopeId: 'scope', ownerType: 'team', teamId: 'team', skillId: 'skill', category: { id: 'retired', name: 'Retired category', retired: true, presetKey: null }, tags: [{ id: 'tag', name: 'Delivery', presetKey: null }], categorySource: 'manual', tagsSource: 'manual', status: 'processing', appliedTaxonomyVersion: 1, targetTaxonomyVersion: 2, manualRevision: 3, resultRevision: 4, lastError: 'private provider diagnostic', updatedAt: '2026-12-12' }
test('names normalize NFC and whitespace, count code points and reject duplicate case keys', () => {
  assert.equal(taxonomyName('  Cafe\u0301  '), 'Café')
  assert.equal(taxonomyNameKey('CAFÉ'), taxonomyNameKey(' cafe\u0301 '))
  assert.equal(validTaxonomyName('😀'.repeat(32)), true)
  assert.equal(validTaxonomyName('😀'.repeat(33)), false)
  assert.equal(validTaxonomyName('   '), false)
  assert.equal(taxonomyName(' one\n two  '), 'one two')
  assert.equal(validTaxonomyName('one\u0000two'), false)
})
test('server preset keys translate without modifying definitions or user-renamed text', () => {
  const category = { name: '开发与工程', presetKey: '开发与工程' }
  assert.equal(taxonomyLabel(category, 'en'), 'Development & Engineering')
  assert.equal(taxonomyLabel(category, 'zh-CN'), '开发与工程')
  assert.equal(taxonomyLabel({ name: '代码审查', presetKey: '代码审查' }, 'en'), 'Code Review')
  assert.equal(taxonomyLabel({ ...category, name: 'My delivery' }, 'en'), 'My delivery')
  assert.equal(taxonomyLabel({ name: '开发与工程', presetKey: null }, 'en'), '开发与工程')
})
test('team buckets count exactly one actual category, retain retired assignments and show unclassified', () => {
  const skill = { name: 'skill', displayName: 'Skill', category: 'Author category', labels: ['Author label'], envDeps: [], teamClassification: classification } as unknown as LocalSkill
  assert.deepEqual(teamSkillCategories(skill, true), ['retired'])
  assert.equal(matchesTeamPortal(skill, 'Delivery', 'retired', false, true), true)
  assert.equal(matchesTeamPortal(skill, '', 'Author category', false, true), false)
  assert.deepEqual(teamSkillCategories({ ...skill, teamClassification: null }, true), ['__unclassified__'])
  assert.deepEqual(teamSkillCategories({ ...skill, teamClassification: { ...classification, category: { ...classification.category!, id: null } } }, true), ['legacy:Retired category'])
  assert.deepEqual(teamSkillCategories(skill, false), ['Author category', 'Author label'])
})
test('classification display cache whitelists fields and separates user entry from every team and Space', () => {
  const cached = displayClassification({ ...classification, providerToken: 'must not persist' } as SkillClassificationDto)
  assert.equal(cached.lastError, null)
  assert.equal('providerToken' in cached, false)
  const keys = [taxonomyCacheKey('space', 'user'), taxonomyCacheKey('space', 'user', 'team'), taxonomyCacheKey('space', 'user', 'other'), taxonomyCacheKey('space2', 'user'), taxonomyCacheKey('space', 'other')]
  assert.equal(new Set(keys).size, keys.length)
})
test('unmanaged search matches name, path and Agent while retaining generic and Agent intersections', () => {
  const skill = { name: 'report-skill', displayName: 'Report', localPath: '/Users/person/work/reports', sources: [{ agentKey: 'claude', agentName: 'Claude Code' }] } as UnmanagedSkill
  for (const query of ['report', '/work/reports', 'CLAUDE CODE', 'claude']) assert.equal(matchesUnmanaged(skill, query, ''), true)
  assert.equal(matchesUnmanaged(skill, 'reports', 'claude'), true)
  assert.equal(matchesUnmanaged(skill, 'reports', 'codex'), false)
  assert.equal(matchesUnmanaged({ ...skill, sources: [{ agentKey: 'agent-skills', agentName: 'Universal', entryName: 'report' }] }, '', 'generic'), true)
})
test('ignored paths persist as a bounded string whitelist and are isolated for account, guest and Space', () => {
  const keys = [ignoredUnmanagedKey('a', 'user'), ignoredUnmanagedKey('b', 'user'), ignoredUnmanagedKey('a', null), ignoredUnmanagedKey('a', 'other')]
  assert.equal(new Set(keys).size, keys.length)
  const storage = { getItem: (key: string) => key === keys[0] ? JSON.stringify(['/a/skill', '/a/skill', '/b/skill', 1, null, {}]) : null }
  assert.deepEqual(readIgnoredPaths(storage, keys[0]), ['/a/skill', '/b/skill'])
  assert.deepEqual(readIgnoredPaths(storage, keys[1]), [])
  assert.deepEqual(readIgnoredPaths({ getItem: () => '{invalid' }, keys[0]), [])
})
