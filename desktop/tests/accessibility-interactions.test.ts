import assert from 'node:assert/strict'
import { readFileSync } from './helpers/english-ui-source.ts'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const skillsPage = readFileSync(resolve(desktopRoot, 'src/pages/SkillsPage.tsx'), 'utf8')
const sidebar = readFileSync(resolve(desktopRoot, 'src/components/Sidebar.tsx'), 'utf8')
const skillDetail = readFileSync(resolve(desktopRoot, 'src/components/SkillDetailSheet.tsx'), 'utf8')
const settings = readFileSync(resolve(desktopRoot, 'src/pages/SettingsPage.tsx'), 'utf8')
const appStyles = readFileSync(resolve(desktopRoot, 'src/styles/app.css'), 'utf8')
const globalStyles = readFileSync(resolve(desktopRoot, 'src/styles/global.css'), 'utf8')
const focusTrap = readFileSync(resolve(desktopRoot, 'src/components/FocusTrapDialog.tsx'), 'utf8')

test('cloud batch dialog stays above the filtered list and selection resets do not remount it', () => {
  const list = readFileSync(resolve(desktopRoot, 'src/components/SkillLibraryList.tsx'), 'utf8')
  const batch = readFileSync(resolve(desktopRoot, 'src/components/SkillBatchDialog.tsx'), 'utf8')
  assert.doesNotMatch(skillsPage, /<SkillSection\s+key=/)
  assert.match(skillsPage, /selectionResetKey=\{JSON\.stringify\(\[searchQuery, categoryFilter, managedScope(?:, [^\]]+)?\]\)\}/)
  assert.match(skillsPage, /<SkillLibraryList[\s\S]*?selectionResetKey=\{/)
  assert.match(skillsPage, /\{cloudBatch && <SkillBatchDialog skills=\{cloudBatch\.skills\} action=\{cloudBatch\.action\}/)
  assert.doesNotMatch(list, /SkillBatchDialog|setBatchAction/)
  assert.match(list, /focusOnly\s*\? focusCloudRow/)
  assert.match(list, /if \(!focusOnly\) openSkill/)
  const sharing = readFileSync(resolve(desktopRoot, 'src/components/TeamShareDialog.tsx'), 'utf8')
  assert.match(batch, /<TeamShareDialog skills=\{skills\}/)
  assert.match(sharing, /<FocusTrapDialog[\s\S]*?type="search"[\s\S]*?role="group"[\s\S]*?type="checkbox"/)
  assert.match(sharing, /setAttempt\(value => value \+ 1\)/)
})

test('My Skills source and local preview keep batch selection keyboard-accessible without a view switcher', () => {
  assert.match(skillsPage, /<SegmentedControl[\s\S]*?className="skills-source-tabs"[\s\S]*?aria-label="Skill source"/)
  assert.match(skillsPage, /value: 'skillhub', label: <>\{capabilities\.library \? 'Library' : 'Managed'\} \{managedSkills\.length\}/)
  assert.match(skillsPage, /agentFilter\.length > 0 && <span className="seg-filter"[^]*?personalManagedSkillCount/)
  assert.match(skillsPage, /\{ value: 'local', label: 'Unmanaged', icon: 'hard-drive', count: unmanagedSkills\.length \}/)
  assert.doesNotMatch(skillsPage, /className="seg-ctrl"|skills-scope-switch/)
  assert.doesNotMatch(skillsPage, /本地 Skill 视图|localView|grid-view|list-view/)
  assert.doesNotMatch(skillsPage, /skill-team-menu|不查看团队共享/)
  assert.match(skillsPage, /role="listbox"/)
  assert.match(skillsPage, /role="checkbox"/)
  assert.match(skillsPage, /tabIndex=\{focusedLocalId === skill\.id \? 0 : -1\}/)
  assert.match(skillsPage, /nextRovingIndex\(index, visibleLocalIds\.length, event\.key, 'vertical'\)/)
  assert.match(skillsPage, /event\.key === 'Enter'[^]*setLocalSkillPreview/s)
  assert.match(skillsPage, /event\.key === ' ' && !managedNames\.has\(skill\.name\)/)
  assert.match(skillsPage, /if \(next\.has\(skill\.id\)\) next\.delete\(skill\.id\)[^]*else next\.add\(skill\.id\)/)
  assert.match(appStyles, /\.local-skills-list\s*\{[^}]*flex-direction:\s*column;/s)
})

test('cloud Skill rows use the same real version and failure explanation as detail views', () => {
  const list = readFileSync(resolve(desktopRoot, 'src/components/SkillLibraryList.tsx'), 'utf8')
  assert.match(list, /const versionDisplay = skillVersionDisplay\(skill\)/)
  assert.match(list, /versionDisplay\.label/)
  assert.doesNotMatch(list, /skill-library-problem|role="status">\{versionDisplay\.problem\}/)
  assert.match(list, /versionDisplay\.problem/)
  assert.match(list, /skill\.hasWorkingCopy/)
  assert.doesNotMatch(list, /未编号|version \|\| '0\.1\.0'/)
})

test('ordinary read notifications stay static while mention notifications remain actionable', () => {
  // #295: the popover body lives in NotificationCenter; titles and descriptions in lib/notification-center.
  const center = readFileSync(resolve(desktopRoot, 'src/components/NotificationCenter.tsx'), 'utf8')
  const centerLib = readFileSync(resolve(desktopRoot, 'src/lib/notification-center.ts'), 'utf8')
  assert.match(center, /const clickable = entry\.origin === 'server' && \(entry\.type === 'comment_mention' \|\| entry\.type === 'team_key_scope_added' \|\| entry\.type === 'key_access_changed' \|\| entry\.unread\)/)
  assert.match(center, /clickable[^]*<button[^]*openServerEntry\(entry\)[^]*: <article/s)
  assert.match(center, /setPendingCommentNavigation\(\{ teamId, serverSkillId, commentId \}\)/)
  const notificationsPage = readFileSync(resolve(desktopRoot, 'src/pages/NotificationsPage.tsx'), 'utf8')
  assert.match(notificationsPage, /<NotificationCenter entries=\{entries\}/)
  assert.doesNotMatch(sidebar, /view: 'notifications', icon: 'bell'/)
  assert.match(sidebar, /<NotificationPeek \/>/)
  assert.doesNotMatch(sidebar, /sidebar-spotlight/)
  assert.match(centerLib, /marketplace_approved: 'Skill approved for the store'/)
  assert.match(centerLib, /marketplace_rejected: 'Skill not approved for the store'/)
  assert.match(centerLib, /marketplace_withdrawn: 'Skill removed from the store'/)
  assert.match(centerLib, /const reviewNote = payloadText\(payload, 'reviewNote'\)/)
  // v2.3 renderNotificationsPage: All / Action / Team / Store segmented filter + "Mark all read".
  assert.match(center, /<SegmentedControl\n\s*className="notification-filter"\n\s*aria-label="Notification categories"/)
  for (const label of ["'All'", "'Action'", "'Team'", "'Store'"]) assert.match(center, new RegExp(`label: ${label}`))
  assert.match(center, /Mark all read/)
  assert.doesNotMatch(center, /Needs attention|Mark all as read|Showing notifications from the last 30 days/)
})

test('team shared and team management use distinct navigation icons', () => {
  assert.match(sidebar, /view: 'team-skills',\s+icon: 'users'/)
  assert.match(sidebar, /view: 'teams',\s+icon: 'layout-grid'/)
})

test('a broken Agent Profile action enters the guarded install repair flow', () => {
  assert.match(skillDetail, /onRepairAgent=\{\(agent\) => void openInstall\(\[agent\]\)\}/)
  assert.match(skillDetail, /const broken = status === 'broken'[\s\S]*?broken \? \([\s\S]*?onClick=\{\(\) => onRepairAgent\(agent\)\}>Repair<\/button>/s)
  assert.match(skillDetail, /className="agent-row"/)
  assert.doesNotMatch(skillDetail, /<h[234][^>]*>Agent 投影|className="agent-projection"/)
  assert.doesNotMatch(skillDetail, /openAgentSkillConflict/)
  assert.match(skillDetail, /plan\.sources\.length > 0 && installPreflight\?\.planDigest !== plan\.planDigest/)
})

test('local Skill import closes immediately and continues as background work', () => {
  const close = skillsPage.indexOf('closeImport()', skillsPage.indexOf('const executeImport'))
  const background = skillsPage.indexOf('void (async (): Promise<void> =>', close)
  const firstAwait = skillsPage.indexOf('await ', background)
  assert.ok(close >= 0)
  assert.ok(background > close)
  assert.ok(firstAwait > background)
  assert.doesNotMatch(skillsPage, /确认并执行|我同意将脱敏后的 SKILL\.md/)
  assert.match(skillsPage, /const accountSpace = currentUser \? readAuthSpace\(\) : null/)
  assert.match(skillsPage, /readAuthSpace\(\) === accountSpace/)
  assert.match(skillsPage, /apiImportSkill\([^]*\}, accountSpace\)/)
  assert.ok(skillsPage.match(/if \(!sessionStillMatches\(\)\)/g)?.length === 3)
  assert.match(skillsPage, /preflightImportSkill\(candidate\.path, candidate\.skillId\)/)
  assert.match(skillsPage, /replaceConflicts: plan\.hasConflicts/)
  assert.match(skillsPage, /planDigest: plan\.planDigest/)
  assert.match(skillsPage, /Existing copies in .* will be backed up to Trash\./)
})

test('managed Skill filters are driven by Profile labels with a category fallback', () => {
  assert.match(skillsPage, /managedSkills\.flatMap\(\(skill\) =>/)
  assert.match(skillsPage, /skill\.labels\.includes\(categoryFilter\)/)
  assert.match(skillsPage, /skill\.labels\.length === 0 && skill\.category === categoryFilter/)
})

test('Settings reports the real runtime CLI readiness and offers a retry', () => {
  assert.match(settings, /getRuntimeCliStatus/)
  assert.match(settings, /runtimeCliStatus\?\.ready === true/)
  assert.match(settings, /CLI setup issue/)
  assert.match(settings, /Path: \{runtimeCliStatus\?\.commandPath/)
  assert.match(settings, /onClick=\{\(\) => void checkRuntimeCli\(true\)\}/)
  assert.doesNotMatch(settings, /settings-label">环境变量/)
})

test('dev CLI status is informational, with no repair button or initialization polling', () => {
  assert.match(settings, /runtimeCliUnmanaged = runtimeCliStatus\?\.managed === false/)
  assert.match(settings, /if \(!runtimeCliStatus \|\| runtimeCliStatus\.managed === false \|\| runtimeCliStatus\.commandPath\) return/)
  const notice = settings.split('{runtimeCliUnmanaged ? ')[1]?.split(' : !runtimeCliChecking')[0]
  assert.ok(notice)
  assert.match(notice, /Dev build does not manage CLI/)
  assert.doesNotMatch(notice, /<button|checkRuntimeCli|CLI setup issue/)
})

test('global interaction styles respect reduced motion', () => {
  assert.match(globalStyles, /@media \(prefers-reduced-motion: reduce\)/)
  assert.match(globalStyles, /animation-duration: \.01ms !important/)
  assert.match(appStyles, /\.ico-btn\s*\{[^}]*width:\s*30px;\s*height:\s*30px;/s)
  assert.match(globalStyles, /body\s*\{[^}]*user-select:\s*none;/s)
  assert.match(globalStyles, /input,[^}]*\.selectable-text\s*\{[^}]*user-select:\s*text;/s)
})

test('dialogs escape workspace stacking contexts through a document-level portal', () => {
  assert.match(focusTrap, /import \{ createPortal \} from 'react-dom'/)
  assert.match(focusTrap, /return createPortal\(<MotionSurface>\{dialog\}<\/MotionSurface>, document\.body\)/)
})

test('My Skills filter controls are React-controlled dock pills, never native details (#318)', () => {
  // WKWebView/WebView2 dropped native <details> toggles; filter controls live as React buttons in .cmd-dock.
  assert.doesNotMatch(skillsPage, /<details className="agent-filter/)
  assert.match(skillsPage, /className="cmd-dock"/)
  assert.match(skillsPage, /className=\{`flt-pill\$\{agentFilter\.includes\(agent\.key\) \? ' active' : ''\}`\}/)
  assert.match(skillsPage, /onClick=\{\(\) => setAgentFilter\(\(current\) => current\.includes\(agent\.key\) \? current\.filter\(key => key !== agent\.key\) : \[\.\.\.current, agent\.key\]\)\}/)
  assert.match(skillsPage, /onClick=\{\(\) => setManagedScope\(\(current\) => current === 'team' \? 'all' : 'team'\)\}/)
  assert.match(skillsPage, /if \(event\.key === 'Escape' && searchQuery\)/)
  assert.doesNotMatch(appStyles, /\.agent-filter summary/)
})
