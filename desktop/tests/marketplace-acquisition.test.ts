import assert from 'node:assert/strict'
import test from 'node:test'
import { acquireMarketplaceSkill } from '../src/lib/marketplace-acquisition.ts'
import { buildMarketplaceShareUrl } from '../src/lib/marketplace-deep-link.ts'
import type { LocalSkill } from '../src/store/index.ts'
import { readFileSync } from './helpers/english-ui-source.ts'
import ts from 'typescript'

const id = '22222222-2222-4222-8222-222222222222'
const skill = {
  id, serverId: id, serverOwnerId: 'author', name: 'my-skill', displayName: 'Skill',
  version: '1.0.0', labels: [], compatibleAgents: [], envDeps: [], installCount: 0,
  marketplaceStatus: 'approved', marketplacePackageSha256: 'a'.repeat(64),
} as LocalSkill

for (const handoff of ['legacy', 'intentId', 'intentKey'] as const) test(`successful ${handoff} import preserves tracking identity despite failed usage reporting and home refresh`, async () => {
  const source = readFileSync(new URL('../src/pages/MarketplacePage.tsx', import.meta.url), 'utf8')
  const start = source.indexOf('  const joinMySkills = async')
  const handler = source.slice(start, source.indexOf('\n\n  /**', start))
  const statuses: string[] = []
  const createCalls: Array<{ listingId: string; key: string }> = []
  const messages: string[] = []
  let synced = 0, guided = 0, reported = 0
  const imported = { ...skill, localPath: '/managed/skill' }
  const state = { currentUser: { id: 'A' }, skills: [] as LocalSkill[], setSkills: (skills: LocalSkill[]) => { state.skills = skills },
    activeMarketplaceIntent: null as { listingId: string; action: string } | null,
    setActiveMarketplaceIntent: (intent: { listingId: string; action: string } | null): void => { state.activeMarketplaceIntent = intent },
  }
  const globals = {
    catalogOfflineAt: () => null, marketplaceAction: () => ({ update: false }), acquisitionBusy: { current: false },
    captureSessionScope: () => ({ space: { spaceId: 'official', generation: 1 } }), sessionScopeMatches: () => true, requireSessionSpace: async () => ({ spaceId: 'official', generation: 1 }), setUpdateTarget: () => {}, setOpeningSkillId: () => {}, setAcquisitionRevision: () => {},
    currentSpace: async () => ({ spaceId: 'official', generation: 1 }), useStore: { getState: () => state },
    apiGetMarketplaceSkill: async () => skill, mergeMarketplaceSkill: (value: LocalSkill) => value,
    apiCreateMarketplaceInstallIntent: async (listingId: string, key: string) => { createCalls.push({ listingId, key }); return { id: 'receipt' } },
    acquireMarketplaceSkill: async () => imported, getLocalSkills: async () => [], apiDownloadMarketplacePackage: () => {}, importSkillPackage: () => {},
    syncMarketplaceManagedPresence: async () => { reported++; throw new Error('statistics offline') },
    mode: 'home', loadHome: async () => { throw new Error('home offline') },
    apiFinishMarketplaceInstallIntent: async (intentId: string, status: string, listingId: string) => { assert.equal(intentId, 'receipt'); assert.equal(listingId, id); statuses.push(status) },
    requestLibrarySync: () => { synced++ }, offerKeyInstallGuide: () => { guided++ },
    toast: (message: string) => { messages.push(message) }, messageOf: String,
  }
  const compiled = ts.transpileModule(`${handler}\nreturn joinMySkills`, { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText
  const join = new Function(...Object.keys(globals), compiled)(...Object.values(globals)) as (skill: LocalSkill) => Promise<boolean>
  const input = { ...skill, ...(handoff === 'intentId' ? { marketplaceInstallIntentId: 'receipt' } : handoff === 'intentKey' ? { marketplaceInstallIntentKey: 'web:committed-lost-response' } : {}) }
  assert.equal(await join(input), true)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(statuses, ['completed'])
  assert.deepEqual(state.skills, [imported])
  assert.equal(synced, 1)
  assert.equal(guided, 1)
  assert.equal(reported, 1)
  assert.deepEqual(messages, ['Added to My Skills'])
  assert.equal(createCalls.length, handoff === 'intentId' ? 0 : 1)
  if (handoff === 'intentKey') assert.deepEqual(createCalls[0], { listingId: id, key: 'web:committed-lost-response' })
  if (handoff === 'legacy') assert.match(createCalls[0].key, /^app:/)
})

for (const boundary of ['locals', 'download'] as const) test(`account switch during ${boundary} prevents package import`, async () => {
  let current = true, imports = 0, downloads = 0
  await assert.rejects(acquireMarketplaceSkill(skill, {
    isCurrent: () => current,
    localSkills: async () => { if (boundary === 'locals') current = false; return [] },
    download: async () => { downloads++; current = false; return { base64: 'cGtn', sha256: 'a'.repeat(64), version: '1.0.0' } },
    importPackage: async () => { imports++; return skill },
  }), /Session changed/)
  assert.equal(imports, 0)
  assert.equal(downloads, boundary === 'download' ? 1 : 0)
})

test('joining imports the approved package without enabling any Agent', async () => {
  let imported = false
  const result = await acquireMarketplaceSkill(skill, {
    localSkills: async () => [],
    download: async () => ({ base64: 'cGtn', sha256: 'a'.repeat(64), version: '1.0.0' }),
    importPackage: async input => {
      imported = true
      assert.equal(input.acquisitionSource, 'marketplace')
      assert.equal(input.replaceExistingMarketplace, false)
      assert.equal(input.isOwn, false)
      assert.deepEqual(input.teamIds, [])
      assert.equal('agents' in input, false)
      return { ...skill, localPath: '/managed', agents: {} }
    },
  })
  assert.equal(imported, true)
  assert.deepEqual(result.agents, {})
})

test('joining an existing Skill preserves its working copy and Agent state', async () => {
  const existing = { ...skill, localPath: '/managed', hasWorkingCopy: true, agents: { codex: 'on' as const } }
  const result = await acquireMarketplaceSkill(skill, {
    localSkills: async () => [existing],
    download: async () => { throw new Error('must not download') },
    importPackage: async () => { throw new Error('must not replace') },
  })
  assert.equal(result, existing)
})

test('official store update preserves an existing team acquisition and account binding', async () => {
  const existing = { ...skill, version: '0.1.0', localPath: '/managed', acquisitionSource: 'team' as const, isOwn: false, teamSharedFrom: 'team', sharedTo: { team: { version: '0.1.0', envShared: false } } }
  await acquireMarketplaceSkill(skill, {
    spaceId: 'official', currentUserId: 'member',
    localSkills: async () => [existing],
    download: async () => ({ base64: 'cGtn', sha256: 'a'.repeat(64), version: '1.0.0' }),
    importPackage: async input => {
      assert.equal(input.acquisitionSource, 'team')
      assert.equal(input.acquiredByUserId, 'member')
      assert.equal(input.catalogOrigin, undefined)
      assert.equal(input.replaceExistingMarketplace, true)
      return existing
    },
  }, true)
})

for (const mismatch of ['checksum', 'version']) {
  test(`joining refuses an unapproved ${mismatch} before import`, async () => {
    await assert.rejects(acquireMarketplaceSkill(skill, {
      localSkills: async () => [],
      download: async () => ({ base64: 'cGtn', sha256: mismatch === 'checksum' ? 'b'.repeat(64) : 'a'.repeat(64), version: mismatch === 'version' ? '2.0.0' : '1.0.0' }),
      importPackage: async () => { assert.fail('must not import') },
    }), /The Store version has changed/)
  })
}

test('share URL uses only the immutable identity, rejecting path injection', () => {
  assert.equal(buildMarketplaceShareUrl(id), `https://sk.woe.show/marketplace/skills/${id}`)
  assert.throws(() => buildMarketplaceShareUrl('../admin'))
})
