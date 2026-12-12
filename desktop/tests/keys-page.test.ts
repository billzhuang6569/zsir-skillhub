/** #294: 钥匙页卡片、逐个 Skill 启用 / 停用、共享弹窗多团队、关联变量名。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from './helpers/english-ui-source.ts'
import {
  KEYS_PAGE_COPY,
  SHARE_DIALOG_COPY,
  joinKeyNames,
  keyNames,
  keyUsageSummary,
  personalKeyCardView,
  shareButtonLabel,
  shareCandidates,
  shareDialogBody,
  shareFailureLines,
  TEAM_KEYS_UNAVAILABLE,
  isTeamKeysUnavailable,
  shareResultMessage,
  shareTeamLine,
  shareTeamState,
  skillInitials,
  teamMembersLine,
  teamSkillCountForKey,
  validateAliasName,
  vaultSkillChips,
  vaultSkillEnabled,
} from '../src/lib/keys.ts'
import type { TeamKey, VaultKey } from '../src/lib/tauri.ts'

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')

const vaultKey = (overrides: Partial<VaultKey> = {}): VaultKey => ({
  key: 'FAL_KEY',
  aliases: ['FAL_API_KEY'],
  createdAt: 1,
  updatedAt: 2,
  usedBySkills: [
    { id: 'imagegen', name: 'zsir-imagegen', declaredDescription: 'fal.ai API Key', declaredKey: 'FAL_KEY', requiresConsent: false, enabled: true },
    { id: 'seedance', name: 'seedance-prompt', declaredDescription: null, declaredKey: 'FAL_API_KEY', requiresConsent: true, enabled: true },
    { id: 'baoyu', name: 'baoyu-infographic', declaredDescription: null, declaredKey: 'FAL_KEY', requiresConsent: true, enabled: false },
  ],
  allowedSkills: ['seedance'],
  blockedSkills: [],
  autoAllow: false,
  overrideSkills: [],
  lastUsedAt: null,
  ...overrides,
})

const teamKey = (overrides: Partial<TeamKey> = {}): TeamKey => ({
  key: 'FAL_KEY',
  aliases: [],
  holder: { id: 'me', displayName: '小庄Sir' },
  revision: 1,
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
  canManage: true,
  inScopeSkills: [],
  exclusions: [],
  lastUsedAt: null,
  ...overrides,
})

test('the card summary counts Skills, enabled ones and Skills with their own value', () => {
  assert.equal(keyUsageSummary(4, 3), '4 Skills use this key, 3 enabled')
  assert.equal(keyUsageSummary(2, 1, 1), '2 Skills use this key, 1 enabled · 1 Skills use a different value')
  const view = personalKeyCardView(vaultKey({ overrideSkills: ['baoyu'], lastUsedAt: Date.parse('2026-10-13T10:00:00Z') }), false, Date.parse('2026-10-13T12:00:00Z'))
  assert.equal(view.summary, '3 Skills use this key, 2 enabled · 1 Skills use a different value')
  assert.equal(view.purpose, 'fal.ai API Key')
  assert.equal(view.lastUsed, '2 hr ago')
  assert.deepEqual(view.aliases, ['FAL_API_KEY'])
  assert.equal(personalKeyCardView(vaultKey({ usedBySkills: [] })).purpose, KEYS_PAGE_COPY.noPurpose)
  assert.equal(personalKeyCardView(vaultKey({ usedBySkills: [] })).summary, '0 Skills use this key, 0 enabled')
})

test('Skill chips: alias Skills read Injected as X, overrides Uses a different value, one chip per Skill', () => {
  const chips = vaultSkillChips(vaultKey({
    overrideSkills: ['baoyu'],
    usedBySkills: [
      ...vaultKey().usedBySkills,
      { id: 'seedance', name: 'seedance-prompt', declaredDescription: null, declaredKey: 'FAL_KEY', requiresConsent: true, enabled: true },
    ],
  }))
  assert.deepEqual(chips.map((chip) => [chip.id, chip.sub, chip.enabled, chip.override]), [
    ['imagegen', 'fal.ai API Key', true, false],
    ['seedance', 'Injected as FAL_API_KEY', true, false],
    ['baoyu', 'Uses a different value', false, true],
  ])
})

test('the native enabled flag wins; an older listing falls back to the same rule', () => {
  const key = vaultKey({ allowedSkills: ['allowed'], blockedSkills: ['blocked'] })
  const legacy = (id: string, requiresConsent?: boolean) => ({ id, name: id, declaredDescription: null, declaredKey: 'FAL_KEY', requiresConsent })
  assert.equal(vaultSkillEnabled(key, { ...legacy('blocked', false), enabled: true }), true)
  assert.equal(vaultSkillEnabled(key, legacy('blocked', false)), false)
  assert.equal(vaultSkillEnabled(key, legacy('own', false)), true)
  assert.equal(vaultSkillEnabled(key, legacy('allowed', true)), true)
  assert.equal(vaultSkillEnabled(key, legacy('store', true)), false)
  assert.equal(vaultSkillEnabled(key, legacy('store', true), true), true)
  assert.equal(vaultSkillEnabled({ ...key, autoAllow: true }, legacy('store', true)), true)
})

test('alias names are upper-case variable names, never the main name or a duplicate', () => {
  assert.equal(validateAliasName('FAL_API_KEY', 'FAL_KEY', []), null)
  assert.equal(validateAliasName('', 'FAL_KEY', []), 'Enter a variable name')
  assert.match(validateAliasName('fal_api_key', 'FAL_KEY', []) ?? '', /Start with an uppercase letter/)
  assert.match(validateAliasName('1FAL', 'FAL_KEY', []) ?? '', /Start with an uppercase letter/)
  assert.match(validateAliasName(`A${'B'.repeat(100)}`, 'FAL_KEY', []) ?? '', /Start with an uppercase letter/)
  assert.equal(validateAliasName('FAL_KEY', 'FAL_KEY', []), 'FAL_KEY is the primary name of this key')
  assert.equal(validateAliasName('FAL_API_KEY', 'FAL_KEY', ['FAL_API_KEY']), 'FAL_API_KEY is already linked')
})

test('share dialog copy lists the key and its aliases and counts team Skills by any of the names', () => {
  assert.deepEqual(keyNames(vaultKey()), ['FAL_KEY', 'FAL_API_KEY'])
  assert.equal(joinKeyNames(['FAL_KEY']), 'FAL_KEY')
  assert.equal(joinKeyNames(['FAL_KEY', 'FAL_API_KEY']), 'FAL_KEY or FAL_API_KEY')
  assert.equal(joinKeyNames(['A', 'B', 'C']), 'A, B or C')
  assert.deepEqual(shareDialogBody(['FAL_KEY', 'FAL_API_KEY']), [
    'Keys are stored encrypted in SkillHub.',
    'When team members run a Skill that uses FAL_KEY (or an alias), the key is provided automatically. Its value is hidden in the interface but readable by the Skill.',
    'Share only with people you trust.',
  ])
  assert.equal(shareDialogBody(['FAL_KEY'])[1], 'When team members run a Skill that uses FAL_KEY, the key is provided automatically. Its value is hidden in the interface but readable by the Skill.')
  const skills = [
    { envDependencies: [{ key: 'FAL_KEY' }] },
    { envDependencies: [{ key: 'FAL_API_KEY' }, { key: 'OTHER' }] },
    { envDependencies: [{ key: 'OPENAI_API_KEY' }] },
    { envDependencies: null },
    {},
  ]
  assert.equal(teamSkillCountForKey(skills, ['FAL_KEY', 'FAL_API_KEY']), 2)
  assert.equal(teamSkillCountForKey(skills, ['FAL_KEY']), 1)
  assert.equal(shareTeamLine(6, 3), '6 members · 3 team Skills use this key')
  assert.equal(shareTeamLine(12, null), '12 members')
  assert.equal(teamMembersLine(6), '6 members · Any team member can share a key')
  assert.equal(shareButtonLabel(0), 'Share with 0 teams')
  assert.equal(shareButtonLabel(2), 'Share with 2 teams')
  assert.equal(SHARE_DIALOG_COPY.footer, 'After sharing, you can disable individual Skills and view usage under Keys · Team. Members lose access as soon as they leave the team.')
  assert.equal(SHARE_DIALOG_COPY.mine, 'Shared · You are the holder')
})

test('a team row is selectable, yours (停止共享) or someone else\'s key', () => {
  assert.deepEqual(shareTeamState(null, 'FAL_KEY', 'me'), { kind: 'available' })
  assert.deepEqual(shareTeamState([teamKey({ key: 'OTHER' })], 'FAL_KEY', 'me'), { kind: 'available' })
  assert.deepEqual(shareTeamState([teamKey()], 'FAL_KEY', 'me'), { kind: 'mine' })
  assert.deepEqual(shareTeamState([teamKey({ holder: { id: 'u2', displayName: '王小明' }, canManage: false })], 'FAL_KEY', 'me'), { kind: 'other', holder: '王小明', canManage: false })
  assert.deepEqual(shareTeamState([teamKey({ holder: { id: 'u2', displayName: '王小明' } })], 'FAL_KEY', null), { kind: 'other', holder: '王小明', canManage: true })
})

test('Share with team from a Skill picks the vault keys it declares, by main name or alias', () => {
  const vault = [vaultKey(), vaultKey({ key: 'OPENAI_API_KEY', aliases: [] }), vaultKey({ key: 'HF_TOKEN', aliases: [] })]
  assert.deepEqual(shareCandidates(vault, ['FAL_API_KEY']), ['FAL_KEY'])
  assert.deepEqual(shareCandidates(vault, ['FAL_KEY', 'OPENAI_API_KEY']), ['FAL_KEY', 'OPENAI_API_KEY'])
  assert.deepEqual(shareCandidates(vault, ['NOTHING']), [])
  assert.equal(shareResultMessage('FAL_KEY', ['内容组', '研发组'], []), 'FAL_KEY shared with 内容组, 研发组')
  assert.equal(shareResultMessage('FAL_KEY', ['内容组'], [{ team: '研发组', error: 'FAL_API_KEY is already linked to another key' }]), 'FAL_KEY shared with 内容组; 研发组: FAL_API_KEY is already linked to another key')
  assert.equal(skillInitials('zsir-imagegen'), 'ZI')
  assert.equal(skillInitials('seedance'), 'SE')
  assert.equal(skillInitials('一探内容组'), '一探')
  assert.equal(skillInitials('  '), '?')
})

test('unified Skill tags navigate and owner actions are object scoped', () => {
  const page = read('src/pages/KeysPage.tsx')
  const unified = read('src/components/UnifiedKeys.tsx')
  assert.doesNotMatch(page, /setVaultKeySkillAccess|personalKeyMenuIds/)
  assert.match(unified, /onClick=\{\(\) => openKeySkill\(ref\)\}/)
  assert.match(unified, /item\.isOwner &&/)
  assert.match(unified, /Update value/)
  assert.match(unified, /Share with…/)
  assert.match(unified, /Delete this value/)
  assert.doesNotMatch(unified, /aria-pressed/)

})

test('team tab: picker, putMine, holder chip, exclusion toggles and lazy usage for holder/owner', () => {
  const team = read('src/components/TeamKeyList.tsx')
  assert.match(team, /teams\.length <= 3\n\s+\? <SegmentedControl mode="radiogroup"/)
  assert.match(team, /label=\{KEYS_PAGE_COPY\.putMine\}/)
  assert.match(team, /<UserChip name=\{view\.holder\} me=\{view\.holderId === accountUserId\} \/> added this key · \{view\.revision\} · Last used \{view\.lastUsed\}/)
  assert.match(team, /readOnly=\{!view\.canManage\}/)
  assert.match(team, /setTeamKeyExclusion\(teamId, key\.key, chip\.id, chip\.enabled, current\.userId\)/)
  assert.match(team, /const loadUsageFor = expandedKey\?\.canManage \? expandedKey\.key : null/)
  assert.match(team, /\{view\.canManage && <KeySkillSection title=\{KEYS_PAGE_COPY\.usageTitle\} hint=\{KEYS_PAGE_COPY\.usageHint\}>/)
  assert.match(team, /if \(!currentUser\) return [^\n]*KEYS_PAGE_COPY\.teamSignedOut/)
  assert.equal(KEYS_PAGE_COPY.teamSignedOut, 'Sign in to view team keys')
  assert.equal(KEYS_PAGE_COPY.usageTitle, 'Usage in the last 30 days')
  assert.equal(KEYS_PAGE_COPY.usageHint, 'Only the key holder and team owner can see this')
})

test('team replace explains itself, takes the value from personal only on an explicit click, and revoke says what members see (#320)', () => {
  const team = read('src/components/TeamKeyList.tsx')
  assert.equal(KEYS_PAGE_COPY.teamReplace, 'Replace value')
  assert.equal(KEYS_PAGE_COPY.teamReplaceHint, 'Update your shared key with the same name. A key is created only on first share; select a value if there are several. Retries will not create duplicates.')
  assert.equal(KEYS_PAGE_COPY.teamReplaceFromMine, 'Replace with my personal key')
  assert.match(KEYS_PAGE_COPY.teamRevokeHint, /^Team members will lose access to this key/)
  // The row button only opens the panel; nothing is written until the explicit secondary action.
  assert.match(team, /aria-label=\{`\$\{KEYS_PAGE_COPY\.teamReplace\}: \$\{key\.key\}`\} aria-expanded=\{replaceOpen\} aria-controls=\{replaceOpen \? replacePanelId : undefined\} disabled=\{busy\} onClick=\{\(\) => setReplacing\(replaceOpen \? null : key\.key\)\}>\{KEYS_PAGE_COPY\.teamReplace\}<\/button>/)
  assert.match(team, /<div className="key-req-panel" id=\{replacePanelId\} role="group" aria-label=\{`\$\{KEYS_PAGE_COPY\.teamReplace\}: \$\{key\.key\}`\}>\n\s+<p className="key-req-hint">\{KEYS_PAGE_COPY\.teamReplaceHint\}<\/p>/)
  assert.match(team, /replaceable \? KEYS_PAGE_COPY\.teamReplaceSource : KEYS_PAGE_COPY\.teamReplaceNeedsMine/)
  assert.match(team, /\{replaceable && <button type="button" className="btn btn-soft btn-sm"[^\n]*putTeamKey\(teamId, key\.key, current\.userId\)[^\n]*\{KEYS_PAGE_COPY\.teamReplaceFromMine\}<\/button>\}/)
  assert.match(team, /aria-label=\{`\$\{KEYS_PAGE_COPY\.revoke\}: \$\{key\.key\}`\} title=\{KEYS_PAGE_COPY\.teamRevokeHint\}/)
  assert.match(team, /<ConfirmModal eyebrow="Team keys" title=\{`Revoke \$\{revoking\} from the team\?`\} description=\{KEYS_PAGE_COPY\.teamRevokeHint\}/)
  assert.doesNotMatch(team, /KEYS_PAGE_COPY\.replace\}|更换团队钥匙/)
})

test('the share dialog traps focus, lists teams as checkboxes and shares one team at a time', () => {
  const dialog = read('src/components/ShareKeyDialog.tsx')
  assert.match(dialog, /<FocusTrapDialog className="modal-layer above-sheet" label=\{`Share \$\{keyName\} with teams`\}/)
  assert.match(dialog, /<h2>Share <code className="key-card-name">\{keyName\}<\/code> with teams<\/h2>/)
  assert.match(dialog, /<fieldset className="share-key-teams"/)
  assert.match(dialog, /<input type="checkbox" checked=\{checked\}/)
  assert.match(dialog, /for \(const team of teams\.filter\(\(candidate\) => selected\.has\(candidate\.id\)\)\) \{\n\s+try \{\n\s+await putTeamKey\(team\.id, keyName, accountUserId, shareVariant\)/)
  assert.match(dialog, /disabled=\{busy \|\| selected\.size === 0\}/)
  assert.match(dialog, /await deleteTeamKey\(target\.id, keyName, accountUserId\)/)
  assert.match(dialog, /apiGetTeamSkills\(teamId\)\.then\(\(skills\) => teamSkillCountForKey\(skills, wanted\)\)/)
  // From a Skill: one key → dialog, several → chooser, none → the Team tab.
  assert.match(dialog, /if \(keys\.length === 0\) fallbackRef\.current\(\)\n\s+else if \(keys\.length === 1\) setChosen\(keys\[0\] \?\? null\)/)
})

test('alias editor edits the list locally and writes it once; native errors show inline', () => {
  const editor = read('src/components/KeyAliasEditor.tsx')
  assert.match(editor, /const problem = validateAliasName\(name, keyName, names\)/)
  assert.match(editor, /await setVaultKeyAliases\(keyName, names, accountUserId, variant\)/)
  assert.match(editor, /aria-label=\{`Remove \$\{name\}`\}/)
  assert.match(editor, /role="alert" id="key-alias-error"/)
})

test('set_vault_key_skill_access is a typed wrapper sending names and ids only, registered natively', () => {
  const tauri = read('src/lib/tauri.ts')
  assert.match(tauri, /invoke\('set_vault_key_skill_access', \{ space: await currentSpace\(\), key, skillId, enabled, variant, accountUserId \}\)/)
  assert.match(tauri, /blockedSkills\?: string\[\]/)
  assert.match(tauri, /requiresConsent\?: boolean/)
  assert.match(read('src-tauri/src/lib.rs'), /commands::set_vault_key_skill_access,/)
  const vault = read('src-tauri/crates/skillhub-core/src/key_vault.rs')
  assert.match(vault, /pub blocked_skills: Vec<String>,/)
  // #306: blocks key on the served identity (`NAME` or `NAME__V<n>`).
  assert.match(vault, /if meta\.blocks\(skill_id, &identity\) \{\n\s+return None;/)
})

test('a Server without team keys shows one plain notice, not Not Found', () => {
  const rust = read('src-tauri/crates/skillhub-core/src/team_keys.rs')
  const rustConst = rust.match(/pub const TEAM_KEYS_UNAVAILABLE: &str =\s*"([^"]+)"/)?.[1]
  assert.ok(rustConst, 'TEAM_KEYS_UNAVAILABLE constant exists in team_keys.rs')
  assert.equal(isTeamKeysUnavailable(rustConst), true)
  assert.equal(isTeamKeysUnavailable(TEAM_KEYS_UNAVAILABLE), true)
  assert.equal(isTeamKeysUnavailable('Team key not found'), false)
  assert.deepEqual(shareFailureLines([
    { team: '产品组', error: TEAM_KEYS_UNAVAILABLE },
    { team: '设计组', error: rustConst },
    { team: '运营组', error: '网络超时' },
  ]), [TEAM_KEYS_UNAVAILABLE, '运营组: 网络超时'])
  const team = read('src/components/TeamKeyList.tsx')
  assert.match(team, /isTeamKeysUnavailable\(state\.error\)\s*\? <p className="share-key-note keys-team-unavailable" role="status">/)
  assert.match(read('src/components/ShareKeyDialog.tsx'), /setErrors\(shareFailureLines\(failed\)\)/)
})
