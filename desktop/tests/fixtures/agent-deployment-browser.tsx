/** Real list and inspector; isolated browser-only native transport, never user storage. */
import React from 'react'
import { createRoot } from 'react-dom/client'
import { useStore, type LocalSkill } from '../../src/store/index.js'
import SkillLibraryList from '../../src/components/SkillLibraryList.js'
import SkillDetailSheet from '../../src/components/SkillDetailSheet.js'
import ToastContainer from '../../src/components/Toast.js'
import { refreshDeployments, type DeploymentSnapshot } from '../../src/lib/deployments.js'
import { configureI18n } from '../../src/lib/i18n.js'
import '../../src/styles/design-tokens.css'
import '../../src/styles/global.css'
import '../../src/styles/app.css'
import '../../src/styles/motion.css'

const errors: string[] = []
window.addEventListener('error', event => errors.push(event.message))
window.addEventListener('unhandledrejection', event => errors.push(String(event.reason)))
const space = { spaceId: 'local', generation: 1 }
const keys = ['claude', 'codex', 'workbuddy', 'workbuddy-ai', 'doubao', 'cursor']
const names = ['Claude Code', 'ChatGPT', 'WorkBuddy', 'WorkBuddy AI', 'Doubao', 'Cursor']
const agents = keys.map((key, index) => ({ key, name: names[index], dir: `/fixture/${key}`, detected: true, detectionSource: 'cli' as const, skillsStatus: 'ready' as const }))
const raw: LocalSkill = { id: 'zsir-cinematic-gpt', name: 'zsir-cinematic-gpt', displayName: 'Cinematic GPT', description: 'Deployment regression fixture', localPath: '/fixture/zsir-cinematic-gpt', version: '0.1.0', installed: false, isOwn: false, acquisitionSource: 'local', agents: Object.fromEntries(keys.map(key => [key, 'off'])), sources: [], envDeps: [], sharedTo: {}, versions: [], labels: [], installCount: 0 }
const snapshot: DeploymentSnapshot = { generation: 1, devicePolicy: { autoEnableMode: 'library_only', defaultAgents: [] }, rows: keys.map(agentKey => ({ skillId: raw.id, assetKey: `local:${raw.id}`, agentKey, slot: raw.id, intent: 'disabled', state: 'off', error: null })) }
let delayed = false
const invoke = async (command: string, args: Record<string, unknown> = {}): Promise<unknown> => {
  if (command === 'current_space') return space
  if (command === 'get_installed_agents') return agents
  if (command === 'get_local_skill') return structuredClone(raw) // deliberately stale DTO after a write
  if (command === 'deployment_snapshot') {
    const captured = structuredClone(snapshot)
    if (delayed) { delayed = false; await new Promise(resolve => setTimeout(resolve, 2000)) }
    return captured
  }
  if (command === 'deployment_batch') {
    await new Promise(resolve => setTimeout(resolve, 200))
    const selected = args.agents as string[]
    const rows = snapshot.rows.filter(row => selected.includes(row.agentKey))
    for (const row of rows) { row.intent = args.enabled ? 'enabled' : 'disabled'; row.state = args.enabled ? 'active' : 'off' }
    return structuredClone({ ...snapshot, rows })
  }
  if (command === 'read_skill_md') return '# Cinematic GPT\nLocal browser fixture.'
  if (command === 'get_skill_version_state') return { versions: [], highWater: 0, pending: false }
  if (command === 'get_key_vault_settings') return { autoAllowOwnSkills: false }
  if (command === 'plugin:event|listen') return 1
  return []
}
Object.assign(window, { __TAURI_INTERNALS__: { invoke, transformCallback: () => 1, metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } } }, fixtureErrors: errors })
useStore.setState({ skills: [raw], activeSpace: space, authSpace: space, authStatus: 'guest', currentUser: null, spacePending: false, agentCapabilities: agents, agentDetectionStatus: 'success', deployments: snapshot, language: 'en', view: 'skills' })
configureI18n({ read: () => 'en', subscribe: () => () => {} })
function Fixture() {
  const skills = useStore(state => state.skills)
  return <div className="app-shell" style={{ padding: 20, gap: 20 }}>
    <main style={{ flex: 1 }}><h1>My Skills</h1><p>Browser fixture · Native disk operations tested separately</p>
      <button type="button" onClick={() => { delayed = true; void refreshDeployments() }}>Queue delayed snapshot</button>
      <SkillLibraryList skills={skills} />
    </main>
    <aside className="inspector" style={{ width: 440 }}><SkillDetailSheet skillId={raw.id} tab="profile" mode="workspace" /></aside>
    <ToastContainer />
  </div>
}
createRoot(document.getElementById('root')!).render(<Fixture />)
