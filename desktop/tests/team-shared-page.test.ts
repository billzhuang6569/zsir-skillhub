import assert from 'node:assert/strict'
import { readFileSync } from './helpers/english-ui-source.ts'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { EMPTY_COPY, LOADING_COPY } from '../src/lib/state-copy.ts'

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const page = readFileSync(resolve(desktopRoot, 'src/pages/TeamSharedPage.tsx'), 'utf8')
const styles = readFileSync(resolve(desktopRoot, 'src/pages/TeamSharedPage.css'), 'utf8')
const picker = readFileSync(resolve(desktopRoot, 'src/components/TeamSwitcher.tsx'), 'utf8')

test('team shared page loads real memberships, remote shares, owned metadata, and local install state', () => {
  assert.match(page, /apiGetTeams\(expectedSpace \?\? undefined\)/)
  assert.match(page, /membershipTeams\.map\(\(team\) => apiGetTeamSkills\(team\.id, expectedSpace \?\? undefined\)\)/)
  assert.match(page, /apiGetMySkills\(expectedSpace \?\? undefined\)/)
  assert.match(page, /getLocalSkills\(expectedSpace\)/)
  assert.match(page, /mergeSkillSources\(localSkills, ownedSkills/)
  assert.doesNotMatch(page, /mock|demo/i)
})

test('team shared page scopes the persistent Skill directory to the selected team and keeps detail/install actions real', () => {
  assert.match(page, /const rows = cachedTeamSkills\[activeTeamId\] \?\? \[\]/)
  assert.match(page, /scopedTaxonomy \? rows\.map/)
  assert.doesNotMatch(page, /setSkills\(mergeSkillSources/)
  assert.match(page, /setActiveTeam\(teamId\)/)
  assert.match(page, /<SkillLibraryList/)
  assert.match(page, /context="team"/)
  assert.match(page, /openSkillSheet\(firstSkill\.id\)/)
  assert.match(page, /openTeamSheet\(activeTeam\.id\)/)
  assert.match(page, /getSkillEnvSourcePolicy/)
})

test('team shared page distinguishes loading, unavailable, empty, and filtered-empty states', () => {
  // Copy lives in lib/state-copy.ts (#263); the page picks one per state.
  assert.match(page, /<SkeletonBlock layout="rows" label=\{LOADING_COPY\.teamShared\} \/>/)
  assert.match(page, /EMPTY_COPY\.teamSharedUnavailable/)
  assert.match(page, /EMPTY_COPY\.teamSharedNone/)
  assert.match(page, /EMPTY_COPY\.skillsNoMatch/)
  assert.equal(LOADING_COPY.teamShared, 'Loading team spaces…')
  assert.equal(EMPTY_COPY.teamSharedUnavailable.title, 'Team skills unavailable')
  assert.equal(EMPTY_COPY.teamSharedNone.title, 'No shared skills in this team')
  assert.equal(EMPTY_COPY.skillsNoMatch.title, 'No matching skills')
  assert.match(picker, /className="team-shared-selector-trigger"/)
  assert.match(picker, /role="menu" aria-label="Switch team"/)
  assert.match(picker, /<AnchoredPopover anchor=\{anchor\}/)
  assert.match(styles, /\.team-picker-pop\s*\{[^}]*z-index: var\(--z-menu\)/s)
  assert.doesNotMatch(page, /已同步|>团队详情</)
  assert.doesNotMatch(styles, /\.team-shared-team-tabs/)
})

test('team shared refreshes on navigation and opens team details from the Manage button', () => {
  const sidebar = readFileSync(resolve(desktopRoot, 'src/components/Sidebar.tsx'), 'utf8')
  assert.match(sidebar, /item\.view === 'team-skills'[^\n]*skillhub:refresh-team-shares/)
  assert.match(page, /addEventListener\('skillhub:refresh-team-shares', refreshFromNavigation\)/)
  assert.match(page, /onClick=\{\(\) => openTeamSheet\(activeTeam\.id\)\}/)
})

test('team shared catalog exposes install-state filters and latest/download sorting', () => {
  assert.match(page, /<SegmentedControl\n\s*className="team-shared-availability"\n\s*mode="radiogroup"\n\s*size="sm"\n\s*aria-label="Install status"/)
  assert.match(page, /\{ value: 'all', label: 'All' \}/)
  assert.match(page, /\{ value: 'uninstalled', label: 'Available', count: availableCount \}/)
  assert.match(page, /\{ value: 'updates', label: 'Updates', count: updateCount \}/)
  assert.match(page, /const updateCount = teamSkills\.filter\(teamSkillHasUpdate\)\.length/)
  assert.match(page, /aria-haspopup="menu" aria-expanded=\{sortMenuOpen\}/)
  assert.match(page, /role="menu" aria-label="Sort order"/)
  assert.match(page, /\[\['latest', 'Latest'\], \['downloads', 'Downloads'\]\]/)
  assert.match(page, /role="menuitemradio" aria-checked=\{sortMode === value\}/)
  assert.match(page, /orderTeamSharedSkills\(matches, availabilityFilter, sortMode\)/)
  assert.match(page, /placeholder="Filter team skills…"/)
  assert.doesNotMatch(page, /team-shared-results-head|<h2>共享 Skill<\/h2>/)
})

test('team dashboard shows Shared / Installed / Updates / Team Keys and rows offer Install', () => {
  assert.match(page, /<b>\{teamSkills\.length\}<\/b>[^\n]*<span>Shared<\/span>/)
  assert.match(page, /<b>\{installedCount\}<\/b>[^\n]*<span>Installed locally<\/span>/)
  assert.match(page, /<b>\{updateCount\}<\/b>[^\n]*<span>Pending updates<\/span>/)
  assert.match(page, /<b>\{activeTeam\.credentialCount \?\? 0\}<\/b>[^\n]*<span>Team Keys<\/span>/)
  const list = readFileSync(resolve(desktopRoot, 'src/components/SkillLibraryList.tsx'), 'utf8')
  assert.match(list, /data-row-action="get"/)
  assert.match(list, /openSkillSheet\(skill\.id, 'profile', 'install'\)/)
  assert.match(list, /<TeamSkillUpdateButton skill=\{skill\} \/>/)
})
