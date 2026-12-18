// 「我的 Skills」 list rows, cards, badges, unmanaged cards and the detail sheet shell
// aligned to the Tan Skillhub Design System (#261). Source-text checks in the style
// of the other desktop tests, plus the row issue matrix as real data.
import assert from 'node:assert/strict'
import { readFileSync } from './helpers/english-ui-source.ts'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { issueForSkill, issueTooltipParts, lastRunFailureTooltip, skillIssueTagClass } from '../src/lib/skill-library.ts'
import type { LastRunRecord } from '../src/lib/tauri.ts'
import { LEGACY_TOKEN_NAMES } from './legacy-token-names.ts'

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (path: string): string => readFileSync(resolve(desktopRoot, path), 'utf8')
const withoutComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '')
const rule = (css: string, selector: string): string => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = withoutComments(css).match(new RegExp(`(?:^|\\n|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`))
  assert.ok(match, `missing rule ${selector}`)
  return match[1] ?? ''
}

const OWNED = [
  'src/components/SkillLibraryList.css', 'src/components/SkillLibraryList.tsx',
  'src/components/SkillCard.css', 'src/components/SkillCard.tsx',
  'src/components/UnmanagedSkillCard.tsx',
  'src/components/LocalSkillPreviewPanel.css', 'src/components/LocalSkillPreviewPanel.tsx',
  'src/components/SkillBatchDialog.tsx', 'src/components/DeleteSkillDialog.tsx', 'src/components/UnmanageSkillDialog.tsx',
  'src/components/EditorialLabels.css', 'src/components/EditorialLabels.tsx',
  'src/components/SkillAvatarIcon.tsx',
  'src/components/SkillDetailSheet.css', 'src/components/SkillDetailSheet.tsx',
  'src/components/SkillControls.css',
]

const list = read('src/components/SkillLibraryList.tsx')
const listCss = read('src/components/SkillLibraryList.css')
const card = read('src/components/SkillCard.tsx')
const cardCss = read('src/components/SkillCard.css')
const unmanaged = read('src/components/UnmanagedSkillCard.tsx')
const sheet = read('src/components/SkillDetailSheet.tsx')
const sheetCss = read('src/components/SkillDetailSheet.css')
const controls = read('src/components/SkillControls.css')
const storeUi = read('src/components/store/StoreUI.tsx')
const storeCss = read('src/components/store/StoreUI.css')

test('owned files use only canonical tokens: no deprecated aliases, no --tsh- names', () => {
  const legacy = LEGACY_TOKEN_NAMES
  for (const name of ['accent', 'ink2', 'line2', 'surface2', 'sh3', 'r3', 'font', 'mono']) assert.ok(legacy.includes(name), name)
  for (const path of OWNED) {
    const source = read(path)
    for (const name of legacy) assert.doesNotMatch(source, new RegExp(`var\\(--${name}[,)]`), `${path} uses deprecated --${name}`)
    assert.doesNotMatch(source, /--tsh-/, `${path} uses a --tsh- store alias`)
    assert.doesNotMatch(source, /var\(--ink1\)/, path)
  }
})

test('StoreBadges and the store Tag / SkillAvatar ring render from global tokens without a token scope', () => {
  for (const selector of ['.tsh-tag', '.tsh-tag-brand', '.tsh-tag-warning', '.tsh-tag-success', '.tsh-tag-outline', '.tsh-avatar::after', '.tsh-avatar-md']) {
    const body = rule(storeCss, selector)
    assert.doesNotMatch(body, /--tsh-/, selector)
  }
  assert.match(rule(storeCss, '.tsh-tag-warning'), /background: var\(--color-warning-tint\); color: var\(--color-warning\);/)
  assert.match(rule(storeCss, '.tsh-avatar::after'), /box-shadow: inset 0 0 0 1px var\(--color-line\);/)
  // #263 deleted store-tokens.css and the .tsh-tokens scope.
  assert.match(storeUi, /<span className="tsh-badges" aria-label="Store badges">/)
  assert.doesNotMatch(storeUi, /tsh-tokens|store-tokens/)
})

test('row issue matrix: one icon, most urgent first, env as warning + key-round with the #255 key wording', () => {
  const base = { agents: {}, isOrphan: false, hasWorkingCopy: false, accountSyncRequired: false }
  const two = { needsValue: 2, needsChoice: 0 }
  const none = { needsValue: 0, needsChoice: 0 }
  const cases: Array<[string, ReturnType<typeof issueForSkill>]> = [
    ['orphan', issueForSkill({ ...base, isOrphan: true }, two, true, true, 'x')],
    ['broken', issueForSkill({ ...base, agents: { claude: 'broken', codex: 'on' } }, two, false, true, null)],
    ['env', issueForSkill(base, two, true, true, 'x')],
    ['choice', issueForSkill(base, { needsValue: 0, needsChoice: 1 }, false, true, null)],
    ['policy', issueForSkill(base, none, true, true, 'x')],
    ['version', issueForSkill({ ...base, hasWorkingCopy: true }, none, false, true, '版本冲突')],
    ['modified', issueForSkill({ ...base, hasWorkingCopy: true, accountSyncRequired: true }, none, false, true, null)],
    ['relink', issueForSkill({ ...base, accountSyncRequired: true }, none, false, true, null)],
    ['guest', issueForSkill({ ...base, accountSyncRequired: true }, none, false, false, null)],
  ]
  assert.deepEqual(Object.fromEntries(cases.map(([key, issue]) => [key, issue && [issue.label, issue.tone, issue.icon, skillIssueTagClass(issue)]])), {
    orphan: ['Details unavailable', 'danger', 'warn', 'skill-issue-icon skill-issue-icon-danger'],
    broken: ['Installation problem', 'danger', 'warn', 'skill-issue-icon skill-issue-icon-danger'],
    env: ['2 keys need a value', 'warning', 'key-round', 'skill-issue-icon skill-issue-icon-warning'],
    choice: ['Selection required', 'warning', 'list', 'skill-issue-icon skill-issue-icon-warning'],
    policy: ['Key check incomplete', 'warning', 'warn', 'skill-issue-icon skill-issue-icon-warning'],
    version: ['Version needs attention', 'warning', 'warn', 'skill-issue-icon skill-issue-icon-warning'],
    modified: ['Modified', 'info', 'hist', 'skill-issue-icon skill-issue-icon-info'],
    relink: ['Cloud link needs updating', 'info', 'refresh', 'skill-issue-icon skill-issue-icon-info'],
    guest: null,
  })
  // Both the missing-key pill and issue icon use the shared actionable popover.
  assert.match(list, /<IssuePopover skill=\{skill\} issue=\{keyIssue\}/)
  assert.match(list, /issue && issue.kind !== 'keys' && issueIcon && !\(issue\.kind === 'version' && !skill\.version\) && <IssuePopover skill=\{skill\} issue=\{issue\} className=\{skillIssueTagClass\(issue\)\}/)
  assert.doesNotMatch(list, /data-issue-action/)
  assert.match(rule(listCss, '.skill-issue-icon-danger'), /color: var\(--color-danger\);/)
  assert.match(rule(listCss, '.skill-issue-icon-warning'), /color: var\(--color-warning\);/)
  assert.match(rule(listCss, '.skill-issue-icon-info'), /color: var\(--color-iris\);/)
  // The card issue pill uses the same key wording and icon as the list.
  assert.match(card, /const issue = issueForSkill\(issueSkill, envKeys, envPolicyFailed/)
  assert.match(card, /<Icon name=\{issue\.icon\} size=\{13\} \/>\{issue\.label\}/)
  assert.match(rule(cardCss, '.card-issue.warning'), /background: var\(--color-warning-tint\); color: var\(--color-warning\);/)
})

test('SkillRow v2: 36px avatar with rotating team aura, inset obsidian selection, overlapping 21px agents, ochre key pill, and hover quick-actions', () => {
  assert.match(list, /<SkillRowAvatar skill=\{skill\} shared=\{teamShared\} downloading=\{Boolean\(transfer\)\} personal=\{context === 'personal'\} \/>/)
  const order = ['skill-main', 'skill-top', 'skill-sub', 'row-quick-acts', 'skill-row-right'].map((name) => list.indexOf(name))
  assert.ok(order.every((index, position) => index > 0 && (position === 0 || index > (order[position - 1] ?? 0))), `row order ${order}`)
  assert.match(list, /data-row-action="copy-slug"/)
  assert.match(list, /data-row-action="open-folder"/)
  assert.match(list, /data-row-action="pin"/)
  assert.doesNotMatch(list, /skill-library-category/)
  assert.doesNotMatch(list, /skill-library-problem/)
  const row = rule(listCss, '.skill-library-row')
  assert.match(row, /border: 1px solid var\(--color-line-whisper\);/)
  assert.match(row, /border-radius: var\(--radius-card\);/)
  assert.match(row, /display: flex;/)
  assert.match(rule(listCss, '.skill-top'), /flex-wrap: nowrap;/)
  assert.match(rule(listCss, '.skill-sub'), /white-space: nowrap;/)
  assert.match(listCss, /\.agent-stack-item\s*\{[^}]*margin-left: -6px;/s)
  assert.match(rule(listCss, '.skill-library-row.selected'), /border-color: var\(--color-obsidian\);[^]*box-shadow: inset 0 0 0 0\.75px var\(--color-obsidian\)/)
  assert.match(listCss, /@media \(prefers-reduced-motion: reduce\) \{[^}]*\.skill-library-row, \.row-quick-acts, \.row-quick-btn \{ transition: none; \}/s)
  assert.match(rule(listCss, '.skill-top-name'), /font-size: 13px;[^]*font-weight: 600;/)
  assert.match(rule(listCss, '.skill-library-row:focus-visible'), /outline: 2px solid var\(--color-iris\);/)
  assert.match(rule(listCss, '.skill-av.shared::after'), /conic-gradient\(from var\(--aura-angle\)/)
})

test('row badges: mono version chip, Pending/Edited chips, system iris tag, and overlapping Agent stack', () => {
  assert.match(list, /<VersionChip current=\{update\?\.current[^\n]*next=\{update\?\.next\}/)
  assert.match(list, /\{skill\.versionStatus === 'pending' && <span className="chip">Pending<\/span>\}/)
  assert.match(list, /\{skill\.hasWorkingCopy && <span className="mod-dot" title="Unpublished local edits" \/>\}/)
  assert.match(list, /\{skill\.isSystem && <span className="chip chip-iris">System<\/span>\}/)
  assert.match(list, /\{sourceLabel && <span className="chip chip-warn" title="Modified after sync">Edited<\/span>\}/)
  const topNameRule = rule(listCss, '.skill-top-name')
  assert.match(topNameRule, /min-width: 0;/)
  assert.match(topNameRule, /text-overflow: ellipsis;/)
  assert.match(topNameRule, /white-space: nowrap;/)
  assert.match(rule(listCss, '.agent-stack-item.broken'), /opacity: 0\.78;/)
  assert.match(list, /title=\{`\$\{agentDisplayName\(agentKey\)\}: \$\{status === 'on' \? 'Active' : status === 'broken' \? 'Needs repair' : 'Off'\}`\}/)
})

test('SkillCard: 48px ringed avatar, radius-lg, shadow-sm at rest, 2px hover lift with shadow-card', () => {
  assert.match(card, /function CategoryIcon\(\{ skill, personal, size = 48 \}/)
  assert.match(card, /className=\{`skill-cat-icon tsh-avatar tsh-avatar-\$\{radius\}`\}/)
  const body = rule(cardCss, '.skill-card')
  assert.match(body, /border: 1px solid var\(--color-line\);[^]*border-radius: var\(--radius-lg\);[^]*box-shadow: var\(--shadow-sm\);/)
  assert.match(body, /transition: box-shadow var\(--dur-ui\) var\(--ease-out\), transform var\(--dur-ui\) var\(--ease-out\);/)
  assert.match(rule(cardCss, '.skill-card:hover'), /box-shadow: var\(--shadow-card\); transform: translateY\(-2px\);/)
  assert.match(cardCss, /@media \(prefers-reduced-motion: reduce\) \{\n\s*\.skill-card \{ transition: none; \}\n\s*@media \(hover: hover\) and \(pointer: fine\) \{\s*\.skill-card:hover \{ transform: none; \}/)
  assert.match(rule(cardCss, '.card-slug'), /color: var\(--color-ink\);[^]*font-size: 13px; font-weight: 600;/)
  assert.match(rule(cardCss, '.card-desc'), /color: var\(--color-ink-secondary\);/)
  assert.doesNotMatch(card, /className="chip"/)
})

test('unmanaged cards share the dense row geometry and keep the lasso selection indicator room', () => {
  assert.match(unmanaged, /<AgentBrandIcon agent=/)
  assert.match(unmanaged, /unm-path-wrap/)
  const taxonomyCss = read('src/components/Taxonomy.css')
  assert.match(rule(taxonomyCss, '.unm-row'), /height: 40px;/)
  assert.match(taxonomyCss, /\.unmanaged-select-item\.unm-row \.local-selection-indicator \{[^}]*position: static/)
  assert.match(read('src/components/LocalSkillPreviewPanel.tsx'), /className="local-skill-preview"/)
})

test('local list typography matches clean row proportions and leaves room for longer version labels', () => {
  assert.match(rule(cardCss, '.local-library-name-row'), /flex-wrap: nowrap;/)
  assert.match(rule(cardCss, '.local-library-name-row .skill-library-version'), /flex: none;[^]*font-size: 10px;[^]*white-space: nowrap;/)
  assert.match(rule(cardCss, '.local-library-subtitle'), /font-size: 11px;[^]*font-weight: 650;[^]*line-height: 16px;/)
  assert.match(rule(cardCss, '.local-library-meta'), /font-size: 11px; line-height: 16px;/)
})

test('detail sheet shell v2: floating 20px inset inspector, aura hero, gliding tab pill', () => {
  assert.match(sheet, /<div className="insp-head"/)
  assert.match(sheet, /<SkillProblemButton skill=\{skill\} onRepair=\{\(brokenAgents\) => void openInstall\(brokenAgents\)\} \/>/)
  assert.match(sheet, /<div className="insp-hero">/)
  const tab = rule(sheetCss, '.sh-tab')
  assert.match(tab, /font: 550 11px\/1 var\(--font-sans\);/)
  assert.match(tab, /height: 25px;/)
  assert.match(rule(sheetCss, '.sh-tab-glider'), /transition: transform 200ms var\(--ease-out\);/)
  assert.doesNotMatch(rule(sheetCss, '.sh-tab-glider'), /transition:[^;]*\bwidth\b/)
  assert.match(rule(sheetCss, '.sh-panel'), /border-radius: 14px;/)
  assert.doesNotMatch(sheet, /env-source-panel/)
})

test('Skill dialogs follow the button spec: radius-lg card, brand primary, solid danger, 2px brand focus ring', () => {
  for (const path of ['src/components/SkillBatchDialog.tsx', 'src/components/DeleteSkillDialog.tsx', 'src/components/UnmanageSkillDialog.tsx']) {
    const source = read(path)
    assert.match(source, /className="modal-card skill-dialog/, path)
    assert.match(source, /import '\.\/SkillControls\.css'/, path)
  }
  assert.match(read('src/components/DeleteSkillDialog.tsx'), /<button className="btn btn-danger" onClick=\{\(\) => onConfirm\(decision\.kind\)\}/)
  assert.match(rule(controls, '.skill-dialog'), /border-radius: 22px;/)
  assert.match(controls, /\.skill-dialog \.btn:focus-visible,[^{]*\{ outline: 2px solid var\(--color-iris\); outline-offset: 2px; \}/)
})

const NOW = new Date(2026, 9, 14, 15, 0).getTime()
const failure = (overrides: Partial<LastRunRecord>): LastRunRecord => ({
  version: 1, skillId: 'demo', at: new Date(2026, 9, 14, 10, 42).getTime(), outcome: 'failed',
  reasonCode: 'missing_key', keys: ['REPLICATE_API_TOKEN'], exitCode: null, agent: 'claude', message: 'MISSING_KEY: …',
  ...overrides,
})

test('Last run failed (#292): right after Installation problem, danger + warn, key causes open Keys and others Overview', () => {
  const base = { agents: {}, isOrphan: false, hasWorkingCopy: false, accountSyncRequired: false }
  const two = { needsValue: 2, needsChoice: 0 }
  const missing = failure({})
  assert.equal(issueForSkill({ ...base, agents: { claude: 'broken' } }, two, false, true, null, missing)?.label, 'Installation problem')
  assert.equal(issueForSkill({ ...base, isOrphan: true }, two, false, true, null, missing)?.label, 'Details unavailable')
  const issue = issueForSkill(base, two, true, true, 'x', missing)
  assert.ok(issue)
  assert.deepEqual([issue.label, issue.tone, issue.icon, issue.target, skillIssueTagClass(issue)],
    ['Last run failed', 'danger', 'warn', 'env', 'skill-issue-icon skill-issue-icon-danger'])
  assert.deepEqual(issueTooltipParts(issue), { title: issue.title?.split('\n')[0], body: 'Missing keys: REPLICATE_API_TOKEN. The Skill stopped without them.' })
  assert.match(issue.title ?? '', /^Last run failed · .+ · Claude Code\nMissing keys: REPLICATE_API_TOKEN\. The Skill stopped without them\.$/)
  assert.equal(issueForSkill(base, two, false, true, null, failure({ reasonCode: 'needs_choice' }))?.target, 'env')
  assert.equal(issueForSkill(base, two, false, true, null, failure({ reasonCode: 'needs_consent' }))?.target, 'env')
  assert.equal(issueForSkill(base, two, false, true, null, failure({ reasonCode: 'exit_code', keys: [], exitCode: 2 }))?.target, 'overview')
  assert.equal(issueForSkill(base, two, false, true, null, failure({ outcome: 'ok' }))?.label, '2 keys need a value')
  assert.equal(issueForSkill(base, two, false, true, null, null)?.label, '2 keys need a value')
  assert.match(list, /context === 'personal' \? lastRun : null/)
  assert.match(list, /<IssuePopover skill=\{skill\} issue=\{issue\}/)
})

test('last-run tooltip variants name keys and codes only', () => {
  assert.equal(lastRunFailureTooltip(failure({}), 'Claude Code', NOW),
    'Last run failed · Today 10:42 · Claude Code\nMissing keys: REPLICATE_API_TOKEN. The Skill stopped without them.')
  assert.equal(lastRunFailureTooltip(failure({ reasonCode: 'needs_choice', keys: ['API_KEY'] }), undefined, NOW),
    'Last run failed · Today 10:42\nChoose a key: API_KEY')
  assert.equal(lastRunFailureTooltip(failure({ reasonCode: 'needs_consent', keys: ['K1', 'K2'] }), undefined, NOW),
    'Last run failed · Today 10:42\nWaiting for authorization for K1, K2')
  assert.equal(lastRunFailureTooltip(failure({ reasonCode: 'exit_code', keys: [], exitCode: 3 }), undefined, NOW),
    'Last run failed · Today 10:42\nProcess exited with code 3')
  assert.equal(lastRunFailureTooltip(failure({ reasonCode: 'spawn_failed', keys: [] }), undefined, NOW),
    'Last run failed · Today 10:42\nProcess did not start')
  assert.equal(lastRunFailureTooltip(failure({ reasonCode: 'other', keys: [], message: 'SkillHub session expired' }), undefined, NOW),
    'Last run failed · Today 10:42\nSkillHub session expired')
  const yesterday = new Date(2026, 9, 13, 9, 5).getTime()
  assert.match(lastRunFailureTooltip(failure({ at: yesterday }), undefined, NOW), /^Last run failed · Yesterday 09:05\n/)
  const earlier = new Date(2026, 9, 2, 18, 30).getTime()
  assert.match(lastRunFailureTooltip(failure({ at: earlier }), undefined, NOW), /^Last run failed · Oct 2 18:30\n/)
})
