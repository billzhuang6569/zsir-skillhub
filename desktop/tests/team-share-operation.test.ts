import test from 'node:test'
import assert from 'node:assert/strict'
import type { LocalSkill } from '../src/store/index.ts'
import type { LibraryEntryList } from '../src/lib/library-sync.ts'
import type { OperationIntent, OperationJob, OperationShareState } from '../src/lib/operation-runner.ts'
import { canShareSkill, confirmedShare, createShareSubmission, operationDisplayState, orphanedSharePreparations, resumeSharePreparation, retryableOperation, shareBatch, shareVersionChoice, submitShare, supportsPinnedShare, type ShareSubmission } from '../src/lib/team-share-operation.ts'
import { operationNotificationEntries } from '../src/lib/notification-center.ts'

const userId = 'owner'
const known: OperationShareState = { shared: false, versionId: null, version: null, shareRevision: 4, membershipId: 'member' }
const entry = {
  entryId: 'entry', name: 'demo', displayName: 'Demo', revision: 8, deleted: false, localSkillId: 'local',
  sourceKind: 'local' as const, authorSkillId: 'skill', serverSkillId: 'skill',
}
const inventory = (patch = {}): LibraryEntryList => ({ userId, entries: [{ ...entry, ...patch }] })
const oldVersion = { version: '1.0.0', date: '', receiptId: 'old-receipt', formalVersionId: 'formal-old', formalLabel: '3.0.0', gitHash: 'old', isCurrent: true }
const saved = (patch: Partial<LocalSkill> = {}): LocalSkill => ({
  id: 'local', name: 'demo', displayName: 'Demo', isOwn: true, acquisitionSource: 'local',
  localPath: '/fixture/demo', libraryAccountId: userId, libraryEntryId: 'entry', serverOwnerId: userId, serverId: 'skill',
  version: '1.0.0', versionStatus: 'confirmed', versionReceiptId: 'old-receipt', formalVersionId: 'formal-old', formalLabel: '3.0.0',
  versions: [oldVersion], ...patch,
} as LocalSkill)
const job = (id: string, intent: OperationIntent, patch: Partial<OperationJob> = {}): OperationJob => ({
  clientOperationId: id, intent, phase: 'pending', receipt: null, attempts: 0, nextAttemptAtMs: 0,
  createdAtMs: 1, sequence: 1, firstDispatchAtMs: null, dispatchRevision: null, retryable: false, ...patch,
})

test('official and self-hosted exact sharing both require pin and receipt capabilities', () => {
  for (const profile of ['official', 'selfhost']) {
    const pin = 'teams.skill-share-pinned.v1'
    const receipts = 'operations.receipts.v1'
    assert.equal(supportsPinnedShare([pin, receipts]), true, profile)
    assert.equal(supportsPinnedShare([receipts]), false, profile)
    assert.equal(supportsPinnedShare([pin]), false, profile)
  }
  assert.equal(supportsPinnedShare(), false)
})

test('formal alias is displayed only when the exact confirmed saved receipt binds it', () => {
  const version = shareVersionChoice(saved(), userId, inventory())
  assert.equal(version?.versionId, 'formal-old')
  assert.equal(version?.label, '3.0.0')
  const direct = createShareSubmission(version!, 'team', 'member', known, () => 'share')
  assert.deepEqual(direct?.intent.source, { type: 'formal', skillId: 'skill', versionId: 'formal-old' })
  assert.equal(direct?.prepare, undefined)
  assert.equal(createShareSubmission(version!, 'team', 'rejoined', known), null)
  assert.equal(createShareSubmission(version!, 'team', 'member', { ...known, shared: true }), null)
})

test('a newer saved revision never inherits a stale formal ID or its label', () => {
  const choice = shareVersionChoice(saved({
    version: '1.1.0', versionStatus: 'pending',
    // Top-level fields are still from a prior read; the saved row is newer.
    versions: [{ ...oldVersion, isCurrent: false }, { version: '1.1.0', date: '', gitHash: 'new', isCurrent: true }],
  }), userId, inventory())
  assert.equal(choice?.label, '1.1.0')
  assert.equal(choice?.versionId, undefined)
  assert.deepEqual(choice && 'payload' in choice && choice.payload, { type: 'savedVersion', expectedGitHash: 'new', expectedReceiptId: undefined })
  assert.equal(shareVersionChoice(saved({ version: '1.1.0' }), userId, inventory()), null)
})

test('team and marketplace entry binding requires the explicit author ID under the current account', () => {
  for (const sourceKind of ['team', 'marketplace'] as const) {
    const derived = saved({ acquisitionSource: sourceKind, isOwn: false })
    assert.equal(canShareSkill(derived, userId, inventory({ sourceKind })), true)
    assert.equal(shareVersionChoice(derived, userId, inventory({ sourceKind }))?.versionId, 'formal-old')
    assert.equal(canShareSkill(derived, userId, inventory({ sourceKind, authorSkillId: null })), false)
    assert.equal(canShareSkill(derived, userId, inventory({ sourceKind, authorSkillId: 'another-asset' })), false)
    assert.equal(canShareSkill(derived, 'other', inventory({ sourceKind })), false)
  }
  assert.equal(canShareSkill(saved({ catalogOrigin: 'https://example.invalid' }), userId, inventory()), false)
})

test('100 unrelated pending jobs do not gate direct pinned enqueue', async () => {
  const requests: OperationIntent[] = []
  const version = shareVersionChoice(saved(), userId, inventory())!
  const submission = createShareSubmission(version, 'team', 'member', known)!
  const otherJobs = Array.from({ length: 100 }, (_, i) => job(String(i), {
    type: 'prepareVersion', localSkillId: String(i), target: { type: 'createLibraryEntry' }, versionLabel: '1.0.0',
  }))
  await submitShare(submission, [], () => true, async share => { requests.push(share.intent) }, async () => otherJobs)
  assert.deepEqual(requests, [submission.intent])
})

test('20 confirmed rows preserve per-item IDs through lost replies and retry only refused enqueue', async () => {
  const durable = new Map<string, OperationJob>()
  const writes: string[] = []
  const attempts: string[] = []
  const submissions = Array.from({ length: 20 }, (_, i) => {
    const version = { label: '1.0.0', localSkillId: `local-${i}`, skillId: `skill-${i}`, versionId: `version-${i}` }
    return createShareSubmission(version, 'team', 'member', known, () => `op-${i}`)!
  })
  const enqueue = async ({ id, intent }: ShareSubmission): Promise<void> => {
    attempts.push(id)
    if (id === 'op-4' && attempts.filter(item => item === id).length === 1) throw new Error('Queue busy')
    durable.set(id, job(id, intent))
    writes.push(id)
    if (id === 'op-7') throw new Error('Interrupted after durable enqueue')
  }
  const failed = []
  for (const item of submissions) {
    try { await submitShare(item, [], () => true, enqueue, async () => [...durable.values()]) }
    catch { failed.push(item) }
  }
  assert.deepEqual(failed.map(item => item.id), ['op-4'])
  await submitShare(failed[0], [], () => true, enqueue, async () => [...durable.values()])
  assert.equal(writes.length, 20)
  assert.equal(durable.size, 20)
  assert.equal(attempts.length, 21)
})

test('prepared sharing admits all destinations with one exact dependency and one IPC', async () => {
  const choice = shareVersionChoice(saved({
    version: '1.1.0', versions: [{ version: '1.1.0', date: '', receiptId: 'new-receipt', gitHash: 'new', isCurrent: true }],
  }), userId, inventory())!
  const ids = ['prepare', 'share']
  const submission = createShareSubmission(choice, 'team', 'member', known, () => ids.shift()!)!
  const share = job(submission.id, submission.intent)
  const prepare = job(submission.prepare!.id, submission.prepare!.intent)
  assert.equal(operationDisplayState(share, prepare, true), 'waiting')
  assert.equal(operationDisplayState(share, prepare, false), 'offline')
  assert.equal(retryableOperation(share, { ...prepare, phase: 'needsAttention', retryable: true })?.clientOperationId, 'prepare')
  assert.equal(share.intent.type === 'shareVersion' && share.intent.expectedShareRevision, 4)
  assert.deepEqual(submission.prepare?.payload, { type: 'savedVersion', expectedReceiptId: 'new-receipt', expectedGitHash: 'new' })
  const second = createShareSubmission(choice, 'another-team', 'other-member', { ...known, membershipId: 'other-member', shareRevision: 6 })!
  const [primary, additional] = shareBatch([submission, second])!
  assert.equal(additional[0].intent.source.type === 'prepared' && additional[0].intent.source.operationId, 'prepare')
  assert.equal(additional[0].intent.expectedShareRevision, 6)
  let calls = 0
  await submitShare(primary, additional, () => true, async (request, rest) => {
    calls++
    assert.equal(request.prepare?.id, 'prepare')
    assert.equal(rest.length, 1)
    throw new Error('Interrupted')
  }, async () => [share, job(second.id, additional[0].intent)])
  assert.equal(calls, 1)
  await assert.rejects(submitShare(primary, additional, () => true, async () => { throw new Error('Interrupted') },
    async () => [share]), /Interrupted/)
  await assert.rejects(submitShare(primary, additional, () => false, async () => { assert.fail('must not enqueue after switching accounts') },
    async () => []), /Account changed/)
})

test('completed orphan can continue only after the exact saved version and destination are confirmed', () => {
  const choice = shareVersionChoice(saved(), userId, inventory())!
  const prepare = job('orphan', { type: 'prepareVersion', localSkillId: 'local', versionLabel: choice.label, target: {
    type: 'libraryEntry', entryId: 'entry', expectedRevision: 7, expectedAuthorSkillId: null,
    sharePreparation: { teamId: 'team', membershipId: 'member', previousSkillId: 'previous' },
  } }, { phase: 'complete', receipt: { clientOperationId: 'orphan', result: { skillId: 'skill', versionId: 'formal-old' } } })
  assert.deepEqual(orphanedSharePreparations(saved(), [prepare]), [prepare])
  assert.equal(resumeSharePreparation(prepare, choice, 'wrong-team', 'member', known, known), null)
  assert.equal(resumeSharePreparation(prepare, { ...choice, versionId: 'new' }, 'team', 'member', known, known), null)
  assert.equal(resumeSharePreparation(prepare, choice, 'team', 'member', known), null)
  const resumed = resumeSharePreparation(prepare, choice, 'team', 'member', known, { ...known, shareRevision: 9 }, () => 'resume')!
  assert.deepEqual(resumed.intent.source, { type: 'prepared', operationId: 'orphan', expectedSkillId: 'skill',
    previousShare: { skillId: 'previous', expectedShareRevision: 9 } })
  assert.equal(resumed.prepare, undefined)
  assert.deepEqual(orphanedSharePreparations(saved(), [prepare, job(resumed.id, resumed.intent)]), [])
})

test('notifications require live proof alongside the historical receipt, and include avatar drafts', () => {
  const submission = createShareSubmission(shareVersionChoice(saved(), userId, inventory())!, 'team', 'member', known)!
  const queued = job(submission.id, submission.intent)
  const current = { ...known, shared: true, versionId: 'formal-old', version: '3.0.0', shareRevision: 5 }
  const complete = { ...queued, phase: 'complete' as const, receipt: { clientOperationId: queued.clientOperationId, result: {
    resultRef: { versionId: 'formal-old', revision: 5 }, current,
  } } }
  assert.deepEqual(confirmedShare(complete), current)
  const revoked = { ...complete, receipt: { ...complete.receipt, result: { ...complete.receipt.result, current: { ...known, shareRevision: 6 } } } }
  assert.equal(confirmedShare(revoked), null)
  const avatar = job('avatar', { type: 'setAvatar', target: { type: 'author', skillId: 'skill' }, expectedRevision: null },
    { phase: 'needsAttention', attentionReason: 'selectionRevisionRequired' })
  const entries = operationNotificationEntries([revoked, avatar], true, () => ({ skill: 'demo', localSkillId: 'local' }))
  assert.equal(entries[0].description[0], 'The team sharing status has changed.')
  assert.equal(entries[1].operation?.retryId, undefined)
  assert.equal(entries[1].operation?.reviewSkillId, 'local')
})
