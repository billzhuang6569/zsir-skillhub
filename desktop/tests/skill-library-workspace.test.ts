import assert from 'node:assert/strict'
import { readFileSync } from './helpers/english-ui-source.ts'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const app = readFileSync(resolve(desktopRoot, 'src/App.tsx'), 'utf8')
const agentDetection = readFileSync(resolve(desktopRoot, 'src/lib/agent-detection.ts'), 'utf8')
const skillsPage = readFileSync(resolve(desktopRoot, 'src/pages/SkillsPage.tsx'), 'utf8')
const list = readFileSync(resolve(desktopRoot, 'src/components/SkillLibraryList.tsx'), 'utf8')
const listStyles = readFileSync(resolve(desktopRoot, 'src/components/SkillLibraryList.css'), 'utf8')
const detail = readFileSync(resolve(desktopRoot, 'src/components/SkillDetailSheet.tsx'), 'utf8')
const detailStyles = readFileSync(resolve(desktopRoot, 'src/components/SkillDetailSheet.css'), 'utf8')

test('My Skills uses a persistent directory and automatically selects a visible managed Skill', () => {
  assert.match(skillsPage, /<SkillLibraryList skills=\{filtered\}/)
  assert.match(skillsPage, /orderSkills\(managedSkills\.filter/)
  assert.match(skillsPage, /orderSkillsByName\(unmanagedSkills\.filter/)
  assert.match(skillsPage, /filtered\.some\(\(skill\) => skill\.id === sheet\.skillId\)/)
  assert.match(skillsPage, /openSkillSheet\(firstSkill\.id\)/)
  assert.match(skillsPage, /placeholder="Search skills or tags…/)
  assert.match(skillsPage, /skillhub:open-import-modal/)
})

test('Skill workspace keeps the directory and floating inset inspector with draggable resizer side by side', () => {
  assert.match(app, /className=\{`app-workspace\$\{skillWorkspaceAvailable \|\| localSkillWorkspace \? ' skill-browser-open' : ''\}/)
  assert.match(app, /className=\{`inspector-resizer\$\{inspectorResizing \? ' dragging' : ''\}`\}/)
  assert.match(app, /<SkillDetailSheet\s+mode="workspace"/)
  assert.match(app, /localSkillWorkspace && <LocalSkillPreviewPanel/)
  assert.match(detail, /<section className="detail-sheet workspace on"/)
  assert.match(detail, /<button type="button" className="ico-btn sm" onClick=\{closeSheet\}[^>]*aria-label="Close inspector"/)
  assert.match(detailStyles, /\.detail-sheet\.workspace\s*\{[^}]*border-radius:\s*var\(--radius-panel\);[^}]*position:\s*relative;/s)
})

test('Skill directory rows expose compact identity, Agent state, issues, inset selected ring, and vertical keyboard navigation', () => {
  assert.match(list, /className="skill-library-list"/)
  assert.match(list, /role="listbox"/)
  assert.match(list, /role="option"/)
  assert.match(list, /nextRovingIndex\(index, skills\.length, event\.key, 'vertical'\)/)
  assert.match(list, /<AgentBrandIcon/)
  assert.match(list, /issueForSkill/)
  assert.match(list, /orderedAgentEntries\(skill\.agents\)/)
  assert.match(list, /data-row-agent=\{agentKey\}/)
  assert.match(list, /supportedAgentKeys\.has\(agentKey\)/)
  assert.match(app, /refreshAgentCapabilities\(\)/)
  assert.match(agentDetection, /setAgentCapabilities\(agents\)/)
  assert.match(skillsPage, /platformAgents\.map\(\(agent\) => agent\.key\)/)
  assert.doesNotMatch(skillsPage, /import \{[^}]*AGENT_KEYS/)
  assert.match(listStyles, /\.skill-library-row\s*\{[^}]*display:\s*flex;/s)
  // Anti-clipping guardrail: selected rows use inset obsidian ring, never outer outline.
  assert.match(listStyles, /\.skill-library-row\.selected\s*\{[^}]*border-color:\s*var\(--color-obsidian\);[^}]*box-shadow:\s*inset 0 0 0 0\.75px var\(--color-obsidian\)/s)
})

test('Skill directory avatar owns one stable geometry and uses rotating conic-gradient aura when team-shared', () => {
  assert.match(list, /function SkillRowAvatar\(/)
  assert.match(list, /useMediaUrl\(avatarUrl, previewUrl, instanceMedia\)/)
  assert.match(listStyles, /\.skill-av\s*\{[^}]*width:\s*36px;[^}]*height:\s*36px;[^}]*display:\s*grid;[^}]*place-items:\s*center;/s)
  assert.match(listStyles, /\.skill-av\.shared::after\s*\{[^}]*conic-gradient\(from var\(--aura-angle\)/s)
  assert.match(listStyles, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.skill-av\.shared::after \{ animation: none; \}/)
  assert.doesNotMatch(listStyles, /@media[^}]+\.skill-av\s*\{[^}]*width:/s)
})

test('team sharing is explained cleanly alongside inline download progress', () => {
  assert.match(list, /title=\{shared \? 'Shared with team' : undefined\}/)
  assert.match(list, /aria-label=\{`Inspect \$\{title\.primary\}\$\{teamShared \? ', shared with team' : ''\}`\}/)
  assert.match(list, /className="prog-track"><span className="prog-fill" style=\{\{ width: `\$\{pct \?\? 35\}%` \}\}/)
  assert.match(listStyles, /\.prog-fill\s*\{[^}]*background:\s*var\(--color-obsidian\);/)
})
