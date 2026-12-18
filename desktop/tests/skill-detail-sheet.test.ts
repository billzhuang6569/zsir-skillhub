import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFileSync } from './helpers/english-ui-source.ts'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { replaceSkillAcrossSources } from '../src/lib/skills.ts'
import {
  currentOwnedServerSkillId,
  ensureCurrentAccountServerSkill,
  finishTeamShareJob,
  moveLocalSkillToRecycle,
  shareSkillWithServerSync,
  startTeamShareJob,
} from '../src/lib/team-share-flow.ts'
import type { LocalSkill } from '../src/store/index.ts'

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const component = readFileSync(resolve(desktopRoot, 'src/components/SkillDetailSheet.tsx'), 'utf8')
const skillCard = readFileSync(resolve(desktopRoot, 'src/components/SkillCard.tsx'), 'utf8')
const app = readFileSync(resolve(desktopRoot, 'src/App.tsx'), 'utf8')
const agentDetection = readFileSync(resolve(desktopRoot, 'src/lib/agent-detection.ts'), 'utf8')
const styles = readFileSync(resolve(desktopRoot, 'src/components/SkillDetailSheet.css'), 'utf8')
const focusTrap = readFileSync(resolve(desktopRoot, 'src/components/FocusTrapDialog.tsx'), 'utf8')
const keysComponent = readFileSync(resolve(desktopRoot, 'src/components/SkillKeys.tsx'), 'utf8')

test('env card focus leaves scrolling to the card and sheet scrolling respects reduced motion', () => {
  const source = ts.createSourceFile('sheet.tsx', component, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let effect: ts.Expression | undefined
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.getText(source) === 'useEffect' && node.arguments[0]?.getText(source).includes("if (focus.startsWith('run:')) return")) effect = node.arguments[0]
    ts.forEachChild(node, visit)
  }
  visit(source)
  assert.ok(effect)
  const output = ts.transpileModule(`export const effect = ${effect.getText(source)}`, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  for (const [focus, reduced] of [['env:API_KEY', false], ['env:API_KEY', true], ['env', false], ['env', true]] as const) {
    const scrolls: Array<{ behavior: string }> = []
    const body = { scrollTop: 0, getBoundingClientRect: () => ({ top: 0 }), querySelector: () => ({ getBoundingClientRect: () => ({ top: 100 }) }), scrollTo: (options: { behavior: string }) => scrolls.push(options) }
    const window = { matchMedia: () => ({ matches: reduced }), requestAnimationFrame: (callback: () => void) => { callback(); return 1 }, cancelAnimationFrame: () => undefined }
    const loaded: { effect?: () => void } = {}
    new Function('exports', 'focus', 'tab', 'setSheetTab', 'bodyRef', 'window', 'containedScrollTop', output)(loaded, focus, 'environment', () => undefined, { current: body }, window, () => 100)
    loaded.effect!()
    assert.equal(scrolls.length, focus.startsWith('env:') ? 0 : 1)
    if (scrolls.length) assert.equal(scrolls[0].behavior, reduced ? 'auto' : 'smooth')
  }
})

test('Skill detail uses the approved v2 product tabs with gliding indicator', () => {
  const profile = component.indexOf("{ key: 'profile', label: 'Overview', icon: 'info' }")
  const details = component.indexOf("{ key: 'details', label: 'Files', icon: 'doc' }")
  const environment = component.indexOf("{ key: 'environment', label: 'Keys', icon: 'key-round' }")
  const versions = component.indexOf("{ key: 'versions', label: 'Versions', icon: 'hist' }")
  const logs = component.indexOf("{ key: 'logs', label: 'Runs', icon: 'activity' }")
  assert.match(component, /<span>\{item\.label\}<\/span>/)
  assert.match(component, /className="sh-tab-glider"/)
  assert.match(component, /item\.key === 'environment' && keyAttention > 0 && <span className="sh-tab-count"/)
  assert.match(component, /const keyAttention = skill && !skill\.isSystem \? envDepsNeedingAttention\(skill\.envDeps\.filter\(dependency => !dependency\.pending\)\) : 0/)

  assert.ok(profile >= 0)
  assert.ok(details > profile)
  assert.ok(environment > details)
  assert.ok(versions > environment)
  assert.ok(logs > versions)
  assert.doesNotMatch(component, /label: 'Profile'/)
})

test('managed Skill actions close naturally and remote skills offer direct install', () => {
  assert.match(component, /const \[manageMenuOpen, setManageMenuOpen\] = useState\(false\)/)
  assert.match(component, /const manageBtnRef = useRef<HTMLButtonElement>\(null\)/)
  assert.match(component, /const managePanelRef = useRef<HTMLDivElement>\(null\)/)
  assert.match(component, /document\.addEventListener\('pointerdown', closeManageMenuOutside\)/)
  assert.match(component, /!manageBtnRef\.current\?\.contains\(target\) && !managePanelRef\.current\?\.contains\(target\)/)
  assert.match(component, /createPortal\(/)
  assert.doesNotMatch(component, />安装到工具</)
  assert.match(component, /: !skill\.localPath \? \(\s*<button type="button" className="btn btn-obsidian full" onClick=\{\(\) => void openInstall\(\)\}>/)
  assert.match(component, /skill\.marketplaceReplacementLocalId \? 'Update to Store Version' : 'Install to Device'/)
  assert.doesNotMatch(component, /'下载并安装'/)
})

test('adding one configuration dependency closes without immediately opening another dialog', () => {
  const start = component.indexOf('const addDependency = async')
  const end = component.indexOf('const removeDependency = async', start)
  const flow = component.slice(start, end)
  assert.match(flow, /setAdding\(false\)/)
  assert.doesNotMatch(flow, /openConfigure\(normalized\)/)
})

test('version history explains the user flow without duplicate or technical actions', () => {
  assert.match(component, /versionTaskBlocks\(versionTask\) \? 'Creating…' : skill.versionStatus/)
  assert.match(component, /const busy = dialogBusy \|\| versionTaskBlocks\(versionTask\)/)
  assert.doesNotMatch(component, /onCreatingChange|setVersionCreating|setCreating/)
  const save = component.slice(component.indexOf('const saveSnapshot ='), component.indexOf('const restore ='))
  assert.match(save, /await versionCreateTasks.start\(/)
  assert.match(save, /finally \{ if \(await sessionSpaceMatches\(scope\)\) setBusy\(false\) \}/)
  const restore = component.slice(component.indexOf('const restore ='), component.indexOf('const openSnapshot ='))
  assert.doesNotMatch(restore, /setCreating/)
  assert.match(component, /Track snapshots whenever this skill changes/)
  assert.match(component, /Local edits detected/)
  assert.match(component, /changed file/)
  assert.match(component, /'Review & Save'/)
  assert.match(component, /'Inspect Pending'/)
  assert.doesNotMatch(component, />创建新版本</)
  assert.doesNotMatch(component, /查看 Diff 并创建版本|当前 Hash/)
  assert.match(component, />Review Diff</)
  assert.match(component, />Backfill</)
  assert.match(component, /Backfilling will not overwrite files\./)
  assert.doesNotMatch(styles, /\.working-copy-banner b,\.working-copy-banner span/)
})

test('header and body sit cleanly in the floating inspector while modals escape via portal', () => {
  assert.match(styles, /\.sh-head\s*\{[^}]*display: flex;[^}]*flex-direction: column;/s)
  assert.match(styles, /\.sh-body\s*\{[^}]*flex: 1;[^}]*overflow-y: auto;/s)
  assert.match(focusTrap, /createPortal\(<MotionSurface>\{dialog\}<\/MotionSurface>, document\.body\)/)
})

test('key rows show KEY, purpose, obtain link, one status badge and one primary action; author tools fold away', () => {
  const row = keysComponent.indexOf('return <li className="key-req-row"')
  const end = keysComponent.indexOf('</li>', row)
  const markup = keysComponent.slice(row, end)
  const name = markup.indexOf('<code className="key-req-name"')
  const badge = markup.indexOf('<KeyStatusBadge status={status} />')
  const purpose = markup.indexOf('{purpose && <p className="key-req-purpose">')
  const action = markup.indexOf('className="key-req-action"')
  assert.ok(name >= 0 && badge > name && purpose > badge && action > purpose)
  assert.match(markup, /elements\.runtimeTag && <span className="key-req-tag">\{KEY_COPY\.runtimeRequest\}/)
  assert.match(markup, /openUrl\(elements\.obtainUrl!\)/)
  for (const label of ['>Enter value<', '>Choose<', '>Allow<']) assert.ok(markup.includes(label), label)
  // No per-row delete, provenance guess, team popover or copy-from-Skill button.
  assert.doesNotMatch(markup, /删除|来自 |includes\('手动'\)|TeamValueMenu|使用「/)
  assert.doesNotMatch(component, /includes\('手动'\) \? '手动添加' : '自动检测'/)
  // Add manually / Re-scan / Write to SKILL.md / Remove sit in the canManage-only declarations section (#289).
  const tools = component.indexOf('{section.authorTools && <section className="key-author-tools">')
  assert.ok(tools > 0)
  const toolsEnd = component.indexOf('</section>}', tools)
  const body = component.slice(tools, toolsEnd)
  for (const label of ['Add manually', 'Re-scan', 'Remove', 'KEY_COPY.writeBack', 'KEY_COPY.declarationsTitle', '<DetectedKeyRow']) assert.ok(body.includes(label), label)
  assert.ok(component.indexOf('Re-scan') > tools, 'members never see Re-scan')
  assert.doesNotMatch(component, /TODO\(#251\)|>作者工具</)
})

test('the per-key 「提供给团队」 popover is removed and replaced by 「共享给团队」 to the 钥匙 page', () => {
  assert.equal(existsSync(resolve(desktopRoot, 'src/components/TeamValueMenu.tsx')), false)
  assert.equal(existsSync(resolve(desktopRoot, 'src/lib/skill-env-sharing.ts')), false)
  assert.doesNotMatch(component, /TeamValueMenu|providePersonalEnvToTeam|提供给团队/)
  // #289: a real secondary button; #294 opens the share dialog for this Skill's personal key and
  // falls back to the 团队 tab of the 钥匙 page when the vault has none.
  assert.match(component, /setKeysPageIntent\(\{ tab: 'personal' \}\); setView\('keys'\)/)
  assert.match(component, /<KeysExplainer \/>\n\s+<section className="key-section-head" id="skill-detail-env">/)
  assert.match(component, /<p>\{KEY_COPY\.sectionSubtitle\}<\/p>/)
})

test('team keys are shared on the 「钥匙」 page, not per variable or at share time (#254)', () => {
  assert.doesNotMatch(component, /TeamValueMenu/)
  assert.doesNotMatch(component, /shareOffer|勾选后，团队成员也能使用对应的个人值|重试未完成项/)
  assert.doesNotMatch(component, /apiGetCredentialMetadata|apiPutCredentialBinding|providePersonalEnvToTeam/)
  assert.doesNotMatch(styles, /\.team-value-|\.share-env-choices/)
})

test('Profile presents compact v2 kv details without engineering status rows', () => {
  assert.match(component, /<span className="kv-row-l"><Icon name=\{teamName \? 'users' : 'user'\} size=\{12\} \/>Origin<\/span>/)
  assert.match(component, /<span className="kv-row-l"><Icon name="key-round" size=\{12\} \/>Keys<\/span>/)
  assert.match(component, /<span className="kv-row-l"><Icon name="tag" size=\{12\} \/>Collections<\/span>/)
  assert.match(component, /<span className="kv-row-l"><Icon name="git-branch" size=\{12\} \/>Source<\/span>/)
  assert.doesNotMatch(component, /<dt>触发场景<\/dt>|<dt>适用场景<\/dt>|<dt>不适用<\/dt>|<dt>云端状态<\/dt>/)
})

test('account reconnection notice keeps its action separate from the message', () => {
  assert.match(component, /<div className="banner banner-warn">[\s\S]*?Relink to sync with your account[\s\S]*?\{canRelink && <button type="button" className="btn btn-white btn-sm"/)
})

test('Skill detail no longer launches an Agent or embeds a terminal', () => {
  assert.doesNotMatch(component, /AgentTerminal/)
  assert.doesNotMatch(component, /launchAgentWithLocalEnv/)
  assert.doesNotMatch(component, /consumeTeamCredentialsAndLaunch/)
  assert.doesNotMatch(component, /启动 Agent/)
  assert.match(component, /<h3>\{KEYS_SECTION_TITLE\}<\/h3>/)
  assert.doesNotMatch(component, /变量只注入该子进程，不会由 CLI 输出/)
  assert.doesNotMatch(component, /skillhub run \{managedSkillId\} -- env/)
})

test('Details tab renders a safe tree beside the full SKILL.md', () => {
  assert.match(component, /getSkillTree\(managedSkillId\)/)
  assert.match(component, /className="details-workspace"/)
  assert.match(component, /className="skill-tree-list"/)
  assert.match(component, /className="skill-document-source"/)
  assert.match(component, /const copyText = viewingSkillMd \? source :/)
  assert.match(component, /navigator\.clipboard\.writeText\(copyText\)/)
  assert.match(component, /openSkillDir\(managedSkillId\)/)
  assert.match(styles, /\.details-workspace\s*\{[^}]*display: flex;\s*flex-direction: column;/s)
})

test('key rows write through the resolved policy: fill to the vault or 仅此 Skill, choose a source, consent', () => {
  assert.match(keysComponent, /getSkillEnvSourcePolicy\(managedSkillId, accountUserId \?\? null, capabilities.teamKeys\)/)
  assert.match(keysComponent, /setSkillEnvSource\(managedSkillId, row\.key, choice\.source, currentUser\?\.id \?\? null\)/)
  assert.match(keysComponent, /setSkillEnv\(managedSkillId, keyName, value, accountUserId, scope\)/)
  assert.match(keysComponent, /<input type="password" autoFocus autoComplete="off"/)
  assert.match(keysComponent, /\{labeling \? KEY_COPY\.saveAsVariantHint : KEY_COPY\.fillHint\}/)
  assert.match(keysComponent, /role="radiogroup"/)
  assert.match(keysComponent, /openKeyConsent\(\{ skillId: managedKeySkillId\(skill\)/)
  // A saved value is cleared from the input right away and never shown again.
  assert.match(keysComponent, /await setSkillEnv\([^)]*\)\n\s+await requireSessionSpace\(session\)\n\s+setValue\(''\)/)
  // Double clicks never send a second write.
  assert.match(keysComponent, /if \(!value \|\| inFlight\.current\) return/)
  assert.match(keysComponent, /if \(inFlight\.current\) return/)
  for (const old of ['用户自建', '已选来源失效', '重新选择来源', '已有个人值']) assert.doesNotMatch(component + keysComponent, new RegExp(old))
})
test('team sharing shares the Skill only; the old per-key share window is gone', () => {
  assert.doesNotMatch(component, /shareOffer|availablePersonalKeys|provideSelectedTeamValues|重试未完成项|勾选后，团队成员也能使用/)
  const sharing = readFileSync(new URL('../src/components/TeamShareDialog.tsx', import.meta.url), 'utf8')
  assert.match(sharing, /Keys stay private\./)
  assert.doesNotMatch(sharing, /grantKeyAccess|shareTeamKey|envValues|toast\(/)
})
test('a remote-only team Skill asks for installation before reading local key state', () => {
  assert.match(component, /if \(!skill\.localPath\) return <div className="key-empty" id="skill-detail-env">/)
  assert.match(component, /Install locally to configure required keys/)
  assert.match(keysComponent, /if \(authStatus === 'restoring' \|\| !skill\.localPath\) return/)
})
test('remote package installation preserves its complete team and catalog identity', () => {
  assert.match(component, /resolveSkillFromSources\(skillId, view === 'team-skills' \? teamSkills \?\? \[\] : skills, marketplaceSkills\)/)
  assert.match(component, /const marketplaceInstall = isMarketplaceCatalogSource\(skill\)[\s\S]*?marketplaceInstall\s*\? await apiDownloadMarketplacePackage\(skill\.serverId, installSpace\)\s*: await apiDownloadSkillPackage\(skill\.serverId, installSpace, skill\.teamSharedFrom\)/)
  assert.match(component, /packageData\.sha256\.toLowerCase\(\) !== skill\.marketplacePackageSha256\.toLowerCase\(\)/)
  assert.match(component, /const downloadedSkill = \{ \.\.\.skill, installCount: skill\.installCount \+ 1 \}/)
  assert.match(component, /teamIds: Object\.keys\(skill\.sharedTo\)/)
  assert.match(component, /installCount: downloadedSkill\.installCount, createdAt: skill\.createdAt, updatedAt: skill\.updatedAt/)
  assert.match(component, /triggerScenarios: skill\.fitScenarios \?\? \[\], compatibleAgents: skill\.compatibleAgents/)
  assert.match(component, /envDependencies: skill\.envDeps\.map/)
  assert.match(component, /currentAsset = hydrateDownloadedSkill\(downloadedSkill, imported\)/)
})

test('key attention excludes suggestions and declaration snapshots refresh with content', () => {
  assert.match(component, /envDepsNeedingAttention\(skill\.envDeps\.filter\(dependency => !dependency\.pending\)\)/)
  const environment = component.slice(component.indexOf('function EnvironmentTab('), component.indexOf('function marketplaceStatusLabel('))
  assert.match(environment, /\[canReadDeclarations, startDeclarationRead, skill\.workingCopyHash, skill\.version, currentContentHash, currentUser\?\.id\]/)
  assert.match(environment, /\}, \[managedSkillId\]\)/)
  assert.doesNotMatch(environment, /\[canReadDeclarations, startDeclarationRead, skill\.envDeps/)
  assert.match(environment, /!canManage && requirementSkill\.envDeps\.length === 0 && !skill\.isSystem && <button[^]*?setCopyRequest\(\{ snapshot \}\)/)
  assert.match(environment, /: await saveSkillAsPersonal\(managedSkillId\)/)
  assert.match(environment, /copyRequest\.key && <InfoRows/)
  const sourceEdits = readFileSync(new URL('../src-tauri/src/source_edits.rs', import.meta.url), 'utf8')
  const copy = sourceEdits.slice(sourceEdits.indexOf('pub async fn save_skill_as_personal('), sourceEdits.indexOf('pub async fn discard_skill_source_changes('))
  assert.doesNotMatch(copy, /changed_files|package_cached/)
})

test('Marketplace replacement re-confirms the newly downloaded package without entering a retry loop', () => {
  assert.match(component, /replacementRecoveryId\s*&& plan\.sources\.length > 0\s*&& \(!installPreflight \|\| !sameAgentPreflightState\(installPreflight, plan\)\)/s)
  const reconfirmStart = component.indexOf('if (replacementRecoveryId\n        && plan.sources.length > 0')
  const nextBranch = component.indexOf('if (!replacementRecoveryId && plan.sources.length > 0', reconfirmStart)
  assert.ok(reconfirmStart >= 0)
  assert.ok(nextBranch > reconfirmStart)
  const reconfirm = component.slice(reconfirmStart, nextBranch)
  assert.match(reconfirm, /rollbackMarketplaceReplacement\(replacementRecoveryId, await requireSessionSpace\(scope\)\)/)
  assert.match(reconfirm, /replacementRecoveryId = undefined/)
  assert.match(reconfirm, /restoreMarketplaceStateAfterRollback\(scope\)/)
  assert.match(reconfirm, /setInstallPreflight\(plan\)/)
  assert.match(reconfirm, /setInstallStep\('confirm'\)/)
  assert.match(reconfirm, /return/)
  assert.doesNotMatch(reconfirm, /setInstallPreflight\(null\)/)
  assert.doesNotMatch(component, /Agent 中的同名 Skill 在确认后发生变化/)
})

test('public Marketplace details never fall through to private source, comment, or version APIs', () => {
  assert.match(component, /isPublicMarketplaceSource\(skill\) && skill\.marketplaceSkillMd !== undefined/)
  assert.match(component, /if \(skill\.marketplaceSkillMd !== undefined\) return skill\.marketplaceSkillMd/)
  assert.match(keysComponent, /const space = currentUser \? readAuthSpace\(\) : null/)
  assert.match(keysComponent, /const accountUserId = currentUser\?\.id/)
  assert.match(component, /if \(isPublicMarketplaceSource\(skill\)\) return <MarketplaceDiscussTab skill=\{skill\}/)
  assert.match(component, /apiGetMarketplaceComments\(serverId, visibility/)
  assert.match(component, /apiPostMarketplaceComment/)
  assert.match(component, /if \(!remoteServerId\)/)
  assert.match(component, /Choose who can see this comment/)
})

test('read-only source and version requests require a current-account binding before calling Server', () => {
  assert.match(component, /const readableServerId = currentUser[^]*currentAccountServerId\(skill, currentUser\.id\)/)
  assert.match(component, /apiGetSkillSource\(readableServerId, undefined, skill.teamSharedFrom\)/)
  assert.match(component, /const remoteServerId = currentUser && !publicMarketplaceSource[^]*currentAccountServerId\(skill, currentUser\.id\)/)
  assert.match(component, /apiGetSkillVersions\(remoteServerId, skill.teamSharedFrom, space\)/)
  assert.doesNotMatch(component, /apiGetSkillVersions\(skill\.serverId\)/)
})

test('a detached downloaded Skill can be copied and linked to the current account', () => {
  assert.match(component, /const canRelink = capabilities.uploads && Boolean\(skill\.localPath && skill\.accountSyncRequired\)/)
  assert.match(component, /canRelink && <button[^>]*disabled=\{syncBusy\}[^>]*onClick=\{onRequestSync\}>/)
  assert.match(component, /Relink to sync with your account/)
  assert.match(component, /setConfirmation\(null\); void syncToServer\(\)/)
})

test('Team sharing can prepare an author asset after explicit account library approval', () => {
  const sharing = readFileSync(new URL('../src/components/TeamShareDialog.tsx', import.meta.url), 'utf8')
  assert.match(sharing, /version.target.type === 'createLibraryEntry' && !allowEntryCreation/)
  assert.match(sharing, /Add selected local Skills to my account library/)
  assert.match(sharing, /createShareSubmission\(version, team.id, membershipId, baseline\?\.state\)/)
  assert.doesNotMatch(sharing, /apiShareSkillToTeam|librarySyncRun/)
})

test('My Skills does not mount comments, and Team sharing tracks background work per Skill', () => {
  assert.match(component, /showDiscussion=\{view !== 'skills'\}/)
  assert.match(component, /showDiscussion && \(\s*<DiscussTab skill=\{skill\}/)
  const action = readFileSync(new URL('../src/components/TeamShareAction.tsx', import.meta.url), 'utf8')
  assert.match(action, /useOperationJobs\(\)/)
  assert.match(action, /isShareJobForSkill\(job, skill, preparationFor\(job, jobs\)\)/)
  assert.match(action, /retryOperation\(space, retryable.clientOperationId\)/)
})

test('background Team sharing keeps independent jobs and ignores stale completion', () => {
  const first = startTeamShareJob({}, 'skill-1', { id: 'job-1', teamId: 'team-1', action: 'share' })
  const both = startTeamShareJob(first, 'skill-2', { id: 'job-2', teamId: 'team-1', action: 'share' })
  assert.deepEqual(Object.keys(both).sort(), ['skill-1', 'skill-2'])

  const staleCompletion = finishTeamShareJob(both, 'skill-1', 'stale-job')
  assert.equal(staleCompletion, both)
  const firstFinished = finishTeamShareJob(both, 'skill-1', 'job-1')
  assert.equal(firstFinished['skill-1'], undefined)
  assert.equal(firstFinished['skill-2']?.id, 'job-2')
})

test('Team sharing binds the current account, preserves async order, and updates the local share state', async () => {
  const calls: string[] = []
  const stale = { serverId: 'old-skill', serverOwnerId: 'old-user' }
  const rebound = { serverId: 'new-skill', serverOwnerId: 'new-user' }
  const shareable = await shareSkillWithServerSync({
    skill: stale,
    currentUserId: 'new-user',
    teamId: 'team-1',
    sync: async () => { calls.push('sync'); return rebound },
    share: async (serverId, teamId) => { calls.push(`share:${serverId}:${teamId}`) },
  })
  assert.equal(shareable, rebound)
  assert.deepEqual(calls, ['sync', 'share:new-skill:team-1'])
  assert.equal(currentOwnedServerSkillId({ ...rebound, accountSyncRequired: true }, 'new-user'), undefined)

  const local = {
    id: 'local-skill',
    localPath: '/tmp/local-skill',
    acquisitionSource: 'local',
    isOwn: true,
    sharedTo: {},
  } as LocalSkill
  const updated = {
    ...local,
    teamSharedFrom: 'team-1',
    sharedTo: { 'team-1': { version: 'v0.1.0', envShared: false } },
  }
  const replacement = replaceSkillAcrossSources([local], [], local.id, updated)
  assert.deepEqual(replacement.skills[0]?.sharedTo, updated.sharedTo)
  assert.equal(replacement.skills[0]?.teamSharedFrom, 'team-1')
  const cleared = replaceSkillAcrossSources(replacement.skills, [], local.id, {
    ...updated,
    teamSharedFrom: undefined,
    sharedTo: {},
  })
  assert.deepEqual(cleared.skills[0]?.sharedTo, {})
  assert.equal(cleared.skills[0]?.teamSharedFrom, undefined)
})

test('a failed automatic sync or Team share does not report a completed flow', async () => {
  await assert.rejects(shareSkillWithServerSync({
    skill: {},
    currentUserId: 'user-1',
    teamId: 'team-1',
    sync: async () => null,
    share: async () => undefined,
  }), /has not finished syncing to your account/)
  await assert.rejects(shareSkillWithServerSync({
    skill: { serverId: 'skill-1', serverOwnerId: 'user-1' },
    currentUserId: 'user-1',
    teamId: 'team-1',
    sync: async () => null,
    share: async () => { throw new Error('share failed') },
  }), /share failed/)
})

test('author-only actions replace a stale server binding before use', async () => {
  const calls: string[] = []
  const result = await ensureCurrentAccountServerSkill({
    skill: { serverId: 'legacy-skill', serverOwnerId: 'legacy-user' },
    currentUserId: 'current-user',
    sync: async () => {
      calls.push('sync')
      return { serverId: 'current-skill', serverOwnerId: 'current-user' }
    },
  })
  assert.deepEqual(calls, ['sync'])
  assert.equal(result.serverId, 'current-skill')
})

test('local recycle is never blocked by a foreign or failed server deletion', async () => {
  const foreignCalls: string[] = []
  const foreign = await moveLocalSkillToRecycle({
    skill: { serverId: 'foreign-skill', serverOwnerId: 'foreign-user', localPath: '/local/skill' },
    currentUserId: 'current-user',
    deleteRemote: async () => { foreignCalls.push('remote') },
    deleteLocal: async () => { foreignCalls.push('local') },
  })
  assert.deepEqual(foreignCalls, ['local'])
  assert.equal(foreign.remoteWarning, undefined)

  const ownedCalls: string[] = []
  const owned = await moveLocalSkillToRecycle({
    skill: { serverId: 'owned-skill', serverOwnerId: 'current-user', localPath: '/local/skill' },
    currentUserId: 'current-user',
    deleteRemote: async () => { ownedCalls.push('remote'); throw new Error('temporary outage') },
    deleteLocal: async () => { ownedCalls.push('local') },
  })
  assert.deepEqual(ownedCalls, ['local'])
  assert.equal(owned.remoteWarning, undefined)
})

test('Skill cards ignore hidden Agent roots and read the shared, focus-refreshed detection', () => {
  assert.match(skillCard, /visibleAgentKeys\(installedAgents, skill\.agents\)/)
  assert.match(skillCard, /visibleAgentEntries[\s\S]*?filter\(\(\[key\]\) => visibleAgents\.has\(key\)\)/)
  assert.match(skillCard, /const issueSkill = \{ \.\.\.skill, agents: Object.fromEntries\(visibleAgentEntries\) \}/)
  assert.match(skillCard, /issueForSkill\(issueSkill, envKeys/)
  assert.doesNotMatch(skillCard, /const brokenAgents = orderedAgentEntries\(skill\.agents\)\.filter/)
  // One App-level refresh replaces a native call and focus listener per card.
  assert.match(skillCard, /const installedAgents = useStore\(\(state\) => state\.agentCapabilities\)/)
  assert.doesNotMatch(skillCard, /getInstalledAgents|addEventListener\('focus'/)
  assert.match(app, /window\.addEventListener\('focus', refresh\)/)
  assert.match(app, /refreshAgentCapabilities\(\)/)
  assert.match(agentDetection, /setAgentCapabilities\(agents\)/)
})

test('Team sharing discards every stale result after an account switch', () => {
  const flow = readFileSync(new URL('../src/components/TeamShareDialog.tsx', import.meta.url), 'utf8')
  const operations = readFileSync(new URL('../src/lib/use-operation-jobs.ts', import.meta.url), 'utf8')
  assert.match(flow, /current.currentUser\?\.id === userId && sameSpace\(space, current.authSpace\)/)
  assert.match(flow, /await submitShare\(submission, matchesScope/)
  assert.match(flow, /if \(!matchesScope\(\)\) return\s+submitted\.current\.add/)
  assert.match(operations, /read !== readSequence \|\| !current\(\)/)
  assert.doesNotMatch(flow, /requestLibrarySync|apiShareSkillToTeam/)
})

test('Team share rows match the Marketplace row and 「共享钥匙给团队」 opens the share dialog', () => {
  const start = component.indexOf('function TeamShareTab')
  const flow = component.slice(start, component.indexOf('function MarketplaceDiscussTab', start))
  assert.match(flow, /className="marketplace-share-card team-share-row">\s*<span className="tava2"[^>]*>\{team\.name\[0\]\}<\/span>\s*<div className="marketplace-share-copy"><b>\{team\.name\}<\/b>/)
  assert.match(component, /setKeysPageIntent\(\{ tab: 'personal' \}\); setView\('keys'\)/)
  assert.doesNotMatch(component, /share-row compact|key-share-hint/)
})

test('Sharing exposes Marketplace above Team sharing without requiring login for local use', () => {
  assert.match(component, /<div className="insp-sec-title"><span>Sharing<\/span><\/div>/)
  const marketplace = component.indexOf('<MarketplaceShareBlock')
  const team = component.indexOf('<TeamShareTab')
  assert.ok(marketplace >= 0)
  assert.ok(team > marketplace)
  assert.match(component, /Sign in to submit to the public catalog\./)
  assert.match(component, /apiGetMarketplaceState\(ownedServerId, space\)/)
  assert.match(component, /ensureCurrentAccountServerSkill\(\{/)
})

test('Marketplace submissions use remote version IDs and the shared dialog without a privacy banner', () => {
  assert.match(component, /versions=\{remoteVersions\} selectedVersionId=\{selectedVersionId\}/)
  assert.match(component, /apiSubmitMarketplaceSkill\(actionServerId, \{\s*versionId: selectedVersionId,\s*note: submitterNote.trim\(\)/s)
  assert.match(component, /onSubmit=\{submit\}/)
  assert.doesNotMatch(component, /className="marketplace-disclosure"/)
})

test('Marketplace keeps listing and submission state independent', () => {
  assert.match(component, /const latestSubmission = marketplace\?\.latestSubmission \?\? null/)
  assert.match(component, /const listing = marketplace\?\.listing \?\? publicListing/)
  assert.match(component, /latestSubmission\.version\.version/)
  assert.match(component, /the live listing remains public\./)
  assert.match(component, /apiWithdrawMarketplaceSubmission\(latestSubmission\.id, space\)/)
  assert.match(component, /apiUnpublishMarketplaceSkill\(ownedServerId, space\)/)
  assert.match(component, /latestSubmission\.reviewNote/)
  assert.match(component, /Resubmit/)
  assert.match(component, /Unpublished from Store/)
  assert.doesNotMatch(component, /审核已通过，正在上架/)
})

test('a non-author Marketplace source shows only public author and version identity', () => {
  assert.match(component, /if \(!canManage\)/)
  assert.match(component, /Published on Store/)
  assert.match(component, /const publicListing = isPublicMarketplaceSource\(skill\)/)
  assert.match(component, /skill\.marketplaceSkillMd !== undefined/)
  assert.match(component, /&& !skill\.teamSharedFrom/)
  assert.match(component, /skill\.authorName \?\? 'Store Author'/)
  assert.match(component, /\{listing\.version\}/)

  const marketplaceBlockStart = component.indexOf('function MarketplaceShareBlock')
  const publicCardStart = component.indexOf('if (!canManage)', marketplaceBlockStart)
  const ownerCardStart = component.indexOf('if (!currentUser)', publicCardStart)
  assert.ok(marketplaceBlockStart >= 0)
  assert.ok(publicCardStart >= 0)
  assert.ok(ownerCardStart > publicCardStart)
  assert.doesNotMatch(component.slice(publicCardStart, ownerCardStart), /<button/)
})

test('Marketplace sharing has loading, error, and clean card layout states', () => {
  assert.match(component, /Loading store status…/)
  assert.match(component, /<b>\{loadFailedMessage\('Store status'\)\}<\/b>/)
  assert.match(component, /role="alert"/)
  assert.match(styles, /\.marketplace-share-card\s*\{/)
})

test('Skill sheet and nested dialogs trap focus, consume Escape, and restore the opener', () => {
  assert.match(component, /<FocusTrapDialog className="detail-sheet on pop-in"/)
  assert.match(component, /aria-label="Close inspector"/)
  assert.match(focusTrap, /event\.stopImmediatePropagation\(\)/)
  assert.match(focusTrap, /event\.key !== 'Tab'/)
  assert.match(focusTrap, /restoreFocus\.focus\(\{ preventScroll: true \}\)/)
  assert.match(focusTrap, /isTopmostDialog\(dialog\)/)
})

test('Skill detail tabs expose automatic keyboard tab semantics', () => {
  assert.match(component, /className="sh-tabs" role="tablist"/)
  assert.match(component, /role="tab"[\s\S]*?aria-selected=\{tab === item\.key\}[\s\S]*?aria-controls=/)
  assert.match(component, /role="tabpanel" aria-labelledby=/)
  assert.match(component, /nextRovingIndex\(index, detailTabs\.length, event\.key, 'horizontal'\)/)
})

test('the bundled SkillHub Manager stays visible and read-only', () => {
  assert.match(component, /skill\?\.isSystem/)
  assert.match(component, /System Managed/)
  assert.match(component, /!skill\.isSystem && !isMarketplaceCatalogSource\(skill\) && \(\s*<SharingSection/)
  assert.match(component, /skill\.localPath && !skill\.isSystem/)
})

test('version hash copy failures are visible', () => {
  assert.match(component, /Copy failed:/)
})

test('Details tab renders SKILL.md through the native inspector and previews listed files', () => {
  const start = component.indexOf('function DetailsTab')
  const end = component.indexOf('function VersionsTab', start)
  const details = component.slice(start, end)
  assert.match(details, /inspectSkillMarkdown\(source\)/)
  assert.match(details, /readSkillFile\(managedSkillId, selectedPath\)/)
  assert.match(details, /inspection\.lint\.map/)
  assert.match(details, /<FrontmatterTable fields=\{inspection\.fields\} \/>/)
  assert.match(details, /documentView === 'source' \|\| !inspection/)
  assert.match(details, /classifyMarkdownLink\(href, skillFiles, selectedPath\)/)
  assert.match(details, /entry\.kind === 'file'[\s\S]*?className="skill-tree-file"/)
  assert.match(component, /dangerouslySetInnerHTML=\{\{ __html: html \}\}/)
})

test('Narrow document headers stay clean inside the compact inspector', () => {
  assert.match(styles, /\.details-panel-head\s*\{[^}]*display: flex;[^}]*align-items: center;[^}]*justify-content: space-between;/s)
  assert.match(styles, /\.details-head-actions\s*\{[^}]*display: flex;[^}]*align-items: center;/s)
  assert.match(styles, /\.document-view-toggle button\s*\{/)
})

test('header problem icon (#289): red circle-alert with a portaled non-modal issue details popover, repair and diagnostics', () => {
  assert.match(component, /<div className="insp-actions">[\s\S]*?<SkillProblemButton skill=\{skill\} onRepair=\{\(brokenAgents\) => void openInstall\(brokenAgents\)\} \/>/)
  assert.match(component, /className="sh-problem-button" aria-label=\{`\$\{count\} \$\{count === 1 \? 'issue' : 'issues'\}, view details`\} aria-expanded=\{open\} aria-haspopup="dialog"/)
  assert.match(component, /<Icon name="circle-alert" size=\{16\} \/>/)
  assert.match(component, /className="sh-problem-popover"\s+role="dialog"\s+aria-modal="false"\s+aria-label="Issue details"/)
  assert.match(component, /'Projection not refreshed'/)
  assert.match(component, /Projection identity, permissions, or link is invalid\. SkillHub preserved the existing folder without overwriting\./)
  // Retry Repair reuses the guarded install repair for every broken Agent; diagnostics go to the clipboard.
  assert.match(component, /onRepair=\{\(brokenAgents\) => void openInstall\(brokenAgents\)\}/)
  assert.match(component, /onClick=\{\(\) => \{ setOpen\(false\); onRepair\(broken\) \}\}><Icon name="wrench" size=\{12\} \/>Retry Repair<\/button>/)
  assert.match(component, /listRunHistory\(localManagedSkillId\(skill\)/)
  assert.match(component, /navigator\.clipboard\.writeText\(`\$\{skillDiagnosticsText\(skill, lastRun\)\}/)
  // Escape (captured so the sheet stays open) and outside pointer close it; focus moves in, then back.
  assert.match(component, /document\.addEventListener\('keydown', closeOnEscape, true\)/)
  assert.match(component, /panelRef\.current\?\.querySelector<HTMLButtonElement>\('button'\)\?\.focus\(\)/)
  assert.match(component, /buttonRef\.current\?\.focus\(\)/)
  assert.match(styles, /\.sh-problem-button\s*\{[^}]*width: 26px;\s*height: 26px;[^}]*color: var\(--color-warning\);/s)
})

test('origin metadata is surfaced in the hero kicker and profile details', () => {
  assert.match(component, /const heroOrigin = detailTeamName \?\?/)
  assert.match(component, /const line = skillOriginLine\(skill, \{ currentUserId, teamName, storeListing: isMarketplaceCatalogSource\(skill\) \}\)/)
  assert.match(component, /<span className="sh-origin-updated">Updated \{line\.updated\}<\/span>/)
})
