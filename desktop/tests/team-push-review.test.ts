import { readFileSync } from './helpers/english-ui-source.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { isValidElement, type ReactElement } from 'react'
import ts from 'typescript'
import { buildReviewTree, diffRowsWithHunkSeparators } from '../src/lib/file-diff-review.ts'
import { matchesPushContent, teamPushError, teamPushPlan, teamVersionLimitReached } from '../src/lib/team-push-plan.ts'
import { skillVersionOrdinal } from '../src/lib/versioning.ts'
import type { SkillPackageDiffLine, SkillPackageFileDiff } from '../src/lib/tauri.ts'

test('review tree includes all local files and deleted paths with directory status', () => {
  const tree = [
    { path: 'SKILL.md', name: 'SKILL.md', kind: 'file' as const, depth: 0 },
    { path: 'references', name: 'references', kind: 'directory' as const, depth: 0 },
    { path: 'references/guide.md', name: 'guide.md', kind: 'file' as const, depth: 1 },
    { path: 'scripts', name: 'scripts', kind: 'directory' as const, depth: 0 },
    { path: 'scripts/run.sh', name: 'run.sh', kind: 'file' as const, depth: 1 },
  ]
  const diffs: SkillPackageFileDiff[] = [
    { path: 'SKILL.md', status: 'modified', binary: false, tooLarge: false, lines: [] },
    { path: 'references/guide.md', status: 'deleted', binary: false, tooLarge: false, lines: [] },
    { path: 'scripts/new.sh', status: 'added', binary: false, tooLarge: false, lines: [] },
  ]
  const result = buildReviewTree(tree, diffs)
  assert.equal(result.find(entry => entry.path === 'SKILL.md')?.status, 'modified')
  assert.equal(result.find(entry => entry.path === 'references/guide.md')?.status, 'deleted')
  assert.equal(result.find(entry => entry.path === 'scripts/new.sh')?.status, 'added')
  assert.equal(result.find(entry => entry.path === 'references')?.status, 'deleted')
  assert.equal(result.find(entry => entry.path === 'scripts')?.status, 'added')
  assert.equal(result.find(entry => entry.path === 'scripts/run.sh')?.status, undefined)
})

test('diff hunks insert non-clickable gap rows for unchanged lines only', () => {
  const lines: SkillPackageDiffLine[] = [
    { kind: 'ctx', oldLine: 3, newLine: 4, content: 'before deletion' },
    { kind: 'del', oldLine: 4, newLine: null, content: 'removed' },
    { kind: 'ctx', oldLine: 5, newLine: 5, content: 'after deletion' },
    { kind: 'ctx', oldLine: 10, newLine: 10, content: 'next hunk' },
  ]
  assert.deepEqual(diffRowsWithHunkSeparators(lines), [
    { type: 'line', line: lines[0] },
    { type: 'line', line: lines[1] },
    { type: 'line', line: lines[2] },
    { type: 'gap', skipped: 4 },
    { type: 'line', line: lines[3] },
  ])
})

test('team push review uses the per-file Rust command and shares the existing push action', () => {
  const rust = readFileSync(new URL('../src-tauri/crates/skillhub-core/src/source_edits.rs', import.meta.url), 'utf8')
  const registered = readFileSync(new URL('../src-tauri/src/lib.rs', import.meta.url), 'utf8')
  const bridge = readFileSync(new URL('../src/lib/tauri.ts', import.meta.url), 'utf8')
  const component = readFileSync(new URL('../src/components/TeamSkillPushButton.tsx', import.meta.url), 'utf8')
  assert.match(component, /envDependencies: \(await inspectSkillMarkdown\(skillMd\)\)\.envDeclaration\.entries/)
  assert.doesNotMatch(component, /envDependencies: skill\.envDeps/)
  assert.match(rust, /pub async fn get_skill_package_file_diffs[\s\S]*?collect_package_file_diffs/)
  assert.match(rust, /old_line: line\.old_lineno\(\)/)
  assert.match(rust, /new_line: line\.new_lineno\(\)/)
  assert.match(registered, /commands::source_edits::get_skill_package_file_diffs/)
  assert.match(bridge, /invoke\('get_skill_package_file_diffs'/)
  assert.match(component, /onConfirm=\{\(\) => void push\(\)\}/)
  assert.match(component, /onSubmit=\{\(\) => void push\(\)\}/)
  assert.match(component, /setReviewOpen\(true\)/)
  assert.match(component, /covered=\{reviewOpen\}/)
  assert.doesNotMatch(component, /<details>|<summary>/)
})

for (const allTeams of [false, true]) test(`${allTeams ? 'push-all' : 'individual push'} previews an edited Skill with the same saved and shared label`, async () => {
  const source = readFileSync(new URL('../src/components/TeamSkillPushButton.tsx', import.meta.url), 'utf8')
  const compiled = ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS } }).outputText
  const require = createRequire(import.meta.url)
  const states: unknown[] = []
  const refs: Array<{ current: unknown }> = []
  let cursor = 0
  let refCursor = 0
  let preload: (() => void) | undefined
  const space = { spaceId: 'test', generation: 1 }
  const skill = { id: 'sample', serverId: 'remote', localPath: '/sample', version: '0.1.3', hasWorkingCopy: true }
  const info = { version: '0.1.3', versionId: 'old', recipientCount: 3, packageSha256: 'old', contentIdentity: { contentHash: 'old', executablePaths: [] } }
  const pack = { sha256: 'new', contentHash: 'new', executablePaths: [] }
  const files = Array.from({ length: 50 }, (_, i) => ({ path: `file-${i}.md`, status: 'deleted', tooLarge: i === 0, binary: false, lines: [] }))
  const pushed: Array<{ team: string; version: string; expected: string }> = []
  const notices: string[] = []
  let published = 0
  const mocks: Record<string, unknown> = {
    react: {
      useEffect: (effect: () => void) => { preload = effect },
      useRef: (current: unknown) => {
        const slot = refCursor++
        return refs[slot] ?? (refs[slot] = { current })
      },
      useState: (initial: unknown) => {
        const i = cursor++
        if (!(i in states)) states[i] = initial
        return [states[i], (value: unknown) => { states[i] = value }]
      },
    },
    '../store/index.js': { useStore: { getState: () => ({ activeSpace: space, currentUser: { id: 'author' }, skills: [], setSkills: () => {} }) } },
    '../lib/api.js': {
      apiTeamPushInfo: async (_skillId: string, teamId: string) => teamId === 'identical'
        ? { ...info, packageSha256: pack.sha256 } : info,
      apiGetSkillVersionLimits: async () => ({ versions: [] }),
      apiDownloadSkillPackage: async () => ({ ...info, base64: '', sha256: 'old' }),
      apiCreateSkillVersion: async () => { published++; return { id: 'new-version' } },
      apiPushTeamVersion: async (_skillId: string, team: string, version: string, expected: string) => { pushed.push({ team, version, expected }) },
      sameSpace: () => true,
    },
    '../lib/tauri.js': {
      createSkillPackage: async () => pack, getSkillTree: async () => [], getLocalSkills: async () => [skill],
      getSkillVersionState: async () => ({ highWater: 13, pending: false }),
      getSkillPackageFileDiffs: async () => files,
      getSkillPackageDiff: async () => { throw new Error('git_diff_print callback returned -7') },
      readSkillMd: async () => '# Edited',
      inspectSkillMarkdown: async () => ({ envDeclaration: { entries: [] } }),
      recordSkillFormalVersion: async () => {},
    },
    '../lib/team-push-plan.js': { matchesPushContent, teamPushError, teamPushPlan, teamVersionLimitReached },
    '../lib/versioning.js': { skillVersionOrdinal },
    './ConfirmModal.js': { default: () => null }, './FileDiffReview.js': { default: () => null },
    './MotionPresence.js': { default: 'motion-presence' },
    './VersionChange.js': { default: () => null }, './InfoRows.js': { default: () => null },
    './Icon.js': { Icon: () => null },
    './TeamSkillPushButton.css': {}, './Toast.js': { toast: (message: string) => notices.push(message) },
  }
  type Element = ReactElement<Record<string, unknown>>
  const exports: { default?: (props: { skill: typeof skill; team: { id: string; name: string }; additionalTeams?: { id: string; name: string }[]; allTeams: boolean; compact: boolean }) => Element } = {}
  new Function('require', 'exports', 'window', compiled)((id: string) => id in mocks ? mocks[id] : require(id), exports, { dispatchEvent: () => {} })
  function render(): Element {
    cursor = 0
    refCursor = 0
    return exports.default!({ skill, team: { id: 'team', name: 'Team' }, allTeams, compact: true,
      additionalTeams: allTeams ? [{ id: 'other', name: 'Other' }, { id: 'identical', name: 'Identical' }] : undefined })
  }
  render()
  preload!()
  await new Promise(resolve => setImmediate(resolve))
  const [, trigger] = render().props.children as [Element, Element]
  assert.equal(trigger.props.disabled, false)
  ;(trigger.props.onClick as () => void)()
  await new Promise(resolve => setImmediate(resolve))
  const [, , presence] = render().props.children as [Element, Element, Element]
  const dialog = presence.props.children as Element
  assert.equal(dialog.props.confirmDisabled, false)
  const children = (dialog.props.children as Element).props.children as Element[]
  assert.equal(children[0].props.next, '0.1.4')
  const sets = children.filter(child => child && Array.isArray(child.props.rows)).map(child => child.props.rows as unknown[])
  assert.deepEqual(sets.at(-1)?.[0], { label: 'Changed files', value: '50 files' })
  if (allTeams) assert.deepEqual(sets[0], [
    { label: 'Team', value: '0.1.3 → 0.1.4' },
    { label: 'Other', value: '0.1.3 → 0.1.4' },
  ])
  ;(dialog.props.onConfirm as () => void)()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(published, 1)
  assert.deepEqual(pushed, (allTeams ? ['team', 'other'] : ['team']).map(team => ({ team, version: 'new-version', expected: 'old' })))
  assert.deepEqual(notices, [allTeams ? 'Updated' : 'Published and pushed to the current team'])
})

test('push preparation republishes older matching content and honors optional server quotas', async () => {
  const source = readFileSync(new URL('../src/components/TeamSkillPushButton.tsx', import.meta.url), 'utf8')
  const start = source.indexOf('  const prepare = async')
  const code = ts.transpileModule(`${source.slice(start, source.indexOf('\n  const push = async', start))}\nreturn prepare`, { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText
  for (const [limit, count, matchingNewer, expectedFull] of [[undefined, 30, false, false], [10, 10, false, true], [30, 30, false, true], [50, 30, false, false], [10, 10, true, false]] as const) {
    const skill = { id: 'local', serverId: 'remote', version: '0.1.0' }
    const pack = { sha256: 'same', base64: '', contentHash: 'files', executablePaths: [] }
    const old = { id: 'old', version: '0.1.0', packageSha256: pack.sha256, skillId: 'remote', createdAt: '' }
    const versions = Array.from({ length: count }, (_, index) => ({ ...old, id: `v${index}`, version: `0.${Math.floor(index / 10)}.${index % 10}`, packageSha256: `other${index}` }))
    versions[0] = { ...old, version: matchingNewer ? '0.3.1' : '0.1.0' }
    let version: string | null = null, full = false
    const published = { current: null as string | null }
    const globals = {
      useStore: { getState: () => ({ activeSpace: { spaceId: 'official', generation: 1 } }) }, skill, team: { id: 'team' }, busy: false, additionalTeams: [], allTeams: false,
      request: { current: null }, published, receiptId: { current: undefined }, session: { current: null }, sessionKey: () => 'A',
      setVersion: (value: string | null) => { version = value }, setFull: (value: boolean) => { full = value },
      setFileDiffs: () => {}, setTree: () => {}, setOpen: () => {}, setReviewOpen: () => {}, setBusy: () => {}, setError: () => {}, setPack: () => {}, setInfo: () => {}, setNote: () => {},
      setDestinations: () => {}, setCompleted: () => {},
      apiGetSkillVersionLimits: async () => ({ versions, maxFormalVersions: limit }), getSkillVersionState: async () => ({ highWater: 30, pending: false }),
      createSkillPackage: async () => pack, apiTeamPushInfo: async () => ({ versionId: 'team-current', version: '0.3.0' }),
      getLocalSkills: async () => [skill], apiDownloadSkillPackage: async () => ({ version: '0.3.0', versionId: 'team-current' }),
      getSkillPackageFileDiffs: async () => [{ path: 'SKILL.md' }], getSkillTree: async () => [],
      teamPushPlan, teamPushError, teamVersionLimitReached, skillVersionOrdinal,
      inspectDestination: async (_skill: unknown, team: unknown) => ({
        team, info: { versionId: 'team-current', version: '0.3.0' }, identical: false,
      }),
    }
    await (new Function(...Object.keys(globals), code)(...Object.values(globals)) as () => Promise<void>)()
    assert.equal(full, expectedFull, `limit=${limit}, count=${count}, reused=${matchingNewer}`)
    assert.equal(version, '0.3.1')
    assert.equal(published.current, matchingNewer ? 'old' : null)
  }
})

test('replacement rows do not create false hunk gaps and gaps may start with a deletion', () => {
  const lines: SkillPackageDiffLine[] = [
    { kind: 'ctx', oldLine: 1, newLine: 1, content: 'keep' },
    { kind: 'del', oldLine: 2, newLine: null, content: 'old' },
    { kind: 'add', oldLine: null, newLine: 2, content: 'new' },
    { kind: 'ctx', oldLine: 3, newLine: 3, content: 'keep' },
    { kind: 'del', oldLine: 10, newLine: null, content: 'next hunk' },
  ]
  const rows = diffRowsWithHunkSeparators(lines)
  assert.deepEqual(rows.filter(row => row.type === 'gap'), [{ type: 'gap', skipped: 6 }])
})

test('review tree preserves unchanged files and summarizes mixed directory changes', () => {
  const result = buildReviewTree([{ path: 'keep.md', name: 'keep.md', kind: 'file', depth: 0 }], [
    { path: 'nested/add.md', status: 'added', binary: false, tooLarge: false, lines: [] },
    { path: 'nested/delete.md', status: 'deleted', binary: false, tooLarge: false, lines: [] },
  ])
  assert.equal(result.find(entry => entry.path === 'nested')?.status, 'modified')
  assert.equal(result.find(entry => entry.path === 'keep.md')?.status, undefined)
  assert.equal(result.filter(entry => entry.status).length, 3)
})

test('snapshot and repair share file review, fields and submission without changing history review', () => {
  const source = readFileSync(new URL('../src/components/SkillDetailSheet.tsx', import.meta.url), 'utf8')
  const bridge = readFileSync(new URL('../src/lib/tauri.ts', import.meta.url), 'utf8')
  const registered = readFileSync(new URL('../src-tauri/src/lib.rs', import.meta.url), 'utf8')
  assert.match(bridge, /invoke\('get_skill_working_file_diffs'/)
  assert.match(registered, /commands::source_edits::get_skill_working_file_diffs/)
  assert.match(source, /const openSnapshot[\s\S]*getSkillWorkingFileDiffs\(managedSkillId\)/)
  assert.match(source, /const openRemoteRepair[\s\S]*getSkillWorkingFileDiffs\(managedSkillId\)/)
  assert.match(source, /form=\{snapshotForm\(false\)\} notices=\{snapshotNotices\} busy=\{busy\}/)
  assert.match(source, /onSubmit=\{\(\) => void saveSnapshot\(\)\}/)
  assert.match(source, /snapshotSubmitDisabled[\s\S]*snapshotDiff === null/)
  assert.match(source, /const openHistoryDiff[\s\S]*getSkillDiff\(managedSkillId, fromHash, toHash\)/)
  assert.match(source, /form=\{snapshotForm\(false\)\}/)
  assert.match(source, /\{snapshotForm\(true\)\}/)
})

test('shared review selects the first change, filters files, explains omitted content and delegates actions', () => {
  type Element = ReactElement<Record<string, unknown>>
  const source = readFileSync(new URL('../src/components/FileDiffReview.tsx', import.meta.url), 'utf8')
  const compiled = ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS } }).outputText
  const require = createRequire(import.meta.url)
  const states: unknown[] = []
  let cursor = 0
  const mocks: Record<string, unknown> = {
    react: {
      useEffect: () => undefined,
      useMemo: (fn: () => unknown) => fn(),
      useState: (initial: unknown) => {
        const index = cursor++
        if (!(index in states)) states[index] = initial
        return [states[index], (value: unknown) => { states[index] = value }]
      },
    },
    '../store/index.js': { useStore: (select: (state: { sidebarWidth: number }) => unknown) => select({ sidebarWidth: 200 }) },
    '../lib/file-diff-review.js': { buildReviewTree, diffRowsWithHunkSeparators },
    './FocusTrapDialog.js': { default: () => null },
    './Icon.js': { Icon: () => null },
    './FileDiffReview.css': {},
  }
  const exports: { default?: (props: Record<string, unknown>) => Element } = {}
  new Function('require', 'exports', compiled)((id: string) => id in mocks ? mocks[id] : require(id), exports)
  const Review = exports.default!
  let submitted = 0
  let returned = 0
  const props = {
    title: '审阅', eyebrow: '测试', busy: false, submitDisabled: false, submitLabel: '提交',
    files: [
      { path: 'large.md', status: 'added', binary: false, tooLarge: true, lines: [] },
      { path: 'deleted.md', status: 'deleted', binary: false, tooLarge: false, lines: [{ kind: 'del', oldLine: 1, newLine: null, content: 'removed' }] },
      { path: 'image.dat', status: 'added', binary: true, tooLarge: false, lines: [] },
      { path: 'mode.sh', status: 'modified', binary: false, tooLarge: false, lines: [] },
    ],
    tree: [
      { path: 'aaa-unchanged.md', name: 'aaa-unchanged.md', kind: 'file', depth: 0 },
      { path: 'keep.md', name: 'keep.md', kind: 'file', depth: 0 },
    ],
    onBack: () => { returned++ }, onCancel: () => undefined, onSubmit: () => { submitted++ },
  }
  function nodes(value: unknown): Element[] {
    if (Array.isArray(value)) return value.flatMap(nodes)
    if (!isValidElement<Record<string, unknown>>(value)) return []
    return [value, ...nodes(value.props.children)]
  }
  function render(): Element[] { cursor = 0; return nodes(Review(props)) }
  let rendered = render()
  assert.equal(rendered.find(node => node.type === 'select')?.props.value, 'deleted.md')
  assert.ok(rendered.some(node => node.props.className === 'team-review-line del'))
  ;(rendered.find(node => node.props.children === '提交')!.props.onClick as () => void)()
  assert.equal(submitted, 1)
  ;(rendered[0].props.onEscape as () => void)()
  assert.equal(returned, 1)
  ;(rendered.find(node => node.props.type === 'checkbox')!.props.onChange as (event: unknown) => void)({ target: { checked: true } })
  rendered = render()
  assert.ok(!rendered.some(node => node.type === 'option' && node.props.value === 'keep.md'))
  ;(rendered.find(node => node.type === 'select')!.props.onChange as (event: unknown) => void)({ target: { value: 'large.md' } })
  assert.ok(render().some(node => typeof node.props.children === 'string' && node.props.children.includes('review limit exceeded')))
  states[1] = 'image.dat'
  assert.ok(render().some(node => node.props.children === 'Line-by-line diff is unavailable for binary files.'))
  states[1] = 'mode.sh'
  rendered = render()
  assert.ok(rendered.some(node => node.props.className === 'compact-empty' && node.props.children === 'No line-by-line changes to show (empty file or permissions only).'))
  assert.ok(!rendered.some(node => node.type === 'pre'))
  props.busy = true
  rendered = render()
  assert.equal(rendered[0].props.escapeDisabled, true)
  assert.ok(rendered.filter(node => node.type === 'button' && ['Back to confirmation', 'Processing…', 'Cancel'].includes(String(node.props['aria-label'] ?? node.props.children))).every(node => node.props.disabled))
})

test('snapshot review keeps errors by actions, version summary and optional tree fallback', () => {
  const source = readFileSync(new URL('../src/components/SkillDetailSheet.tsx', import.meta.url), 'utf8')
  const compact = source.slice(source.indexOf('{snapshotOpen && <FocusTrapDialog'), source.indexOf('{snapshotOpen && snapshotReviewOpen'))
  assert.match(compact, /\{snapshotForm\(true\)\}\s*\{snapshotNotices\}\s*<div className="modal-actions"/)
  assert.match(source, /summary=\{<><VersionChange current=\{skill.version \|\| '—'\} next=\{version \|\| '—'\} \/><InfoRows/)
  assert.equal(source.match(/getSkillTree\(managedSkillId\)\.catch\(\(\): SkillTreeEntry\[\] => \[\]\)/g)?.length, 2)
  assert.match(source, /snapshotSubmitDisabled = diffLoading \|\| snapshotDiff === null/)
  assert.match(source, /Click "Review Diff" to compare current files/)
})

test('covered confirmations are hidden from accessibility while the review owns focus', () => {
  const confirm = readFileSync(new URL('../src/components/ConfirmModal.tsx', import.meta.url), 'utf8')
  const detail = readFileSync(new URL('../src/components/SkillDetailSheet.tsx', import.meta.url), 'utf8')
  const focus = readFileSync(new URL('../src/components/FocusTrapDialog.tsx', import.meta.url), 'utf8')
  assert.match(confirm, /ariaHidden=\{covered\}/)
  assert.match(detail, /ariaHidden=\{snapshotReviewOpen\}/)
  assert.match(focus, /aria-hidden=\{ariaHidden\}/)
  assert.match(focus, /element.getAttribute\('aria-hidden'\) === 'true'/)
})
