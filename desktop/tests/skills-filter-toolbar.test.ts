import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from './helpers/english-ui-source.ts'

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')

test('My Skills bottom command dock provides search, agent icon filters, shared toggle, and sort', () => {
  const page = read('src/pages/SkillsPage.tsx')
  assert.match(page, /className="cmd-dock"/)
  assert.match(page, /aria-label="Search skills"/)
  assert.match(page, /className=\{`flt-pill\$\{agentFilter\.includes\(agent\.key\) \? ' active' : ''\}`\}/)
  assert.match(page, /setAgentFilter\(\(current\) => current\.includes\(agent\.key\) \? current\.filter\(key => key !== agent\.key\) : \[\.\.\.current, agent\.key\]\)/)
  assert.match(page, /aria-pressed=\{agentFilter\.includes\(agent\.key\)\}/)
  assert.match(page, /matchesDeploymentAgents\(skill, agentFilter, deployments\)/)
  assert.match(page, /const personalManagedSkillCount = filtered\.length/)
  assert.match(page, /agentFilter\.length > 0 && !agentHasSkills \? EMPTY_COPY\.skillsAgentScope/)
  assert.match(page, /setAgentFilter\(\[\]\)/)
  assert.match(page, /Shared/)
  const css = read('src/styles/app.css')
  assert.match(css, /\.cmd-dock\s*\{[^}]*border-radius:/)
})

test('the sort control toggles between Latest and A–Z and persists on this computer (#488)', () => {
  const page = read('src/pages/SkillsPage.tsx')
  assert.match(page, /setSkillSortPreference\(sortIsName \? 'time' : 'name'\)/)
  assert.match(page, /orderSkills\(managedSkills\.filter/)
  assert.match(page, /\), skillSortPreference\)\n\s+\}, \[agentFilter, deployments, categoryFilter, currentUser\?\.id, managedScope, managedSkills, searchQuery, skillSortPreference, teamIds, taxonomy.supported, taxonomy.items, skillTab\]\)/)
  assert.match(page, /orderSkillsByName\(unmanagedSkills\.filter/)
  const store = read('src/store/index.ts')
  assert.match(store, /SKILL_SORT_PREFERENCE_KEY = 'yitan-skillhub\.skill-sort-preference\.v1'/)
  assert.match(store, /setSkillSortPreference: \(skillSortPreference\) => \{\s+writePreference\(SKILL_SORT_PREFERENCE_KEY, skillSortPreference\)/)
})
