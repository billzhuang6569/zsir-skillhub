import MotionPresence from '../components/MotionPresence.js'
import { captureSessionScope, requireSessionSpace, sessionScopeMatches, sessionSpaceMatches } from '../lib/session-scope.js'
import Collapse from '../components/Collapse.js'
import { t, useI18n, currentLanguage } from '../lib/i18n.js'
import ServiceSettings from '../components/ServiceSettings.js'
import { refreshDeployments, setDevicePolicy } from '../lib/deployments.js'
import { BrandMark } from '../components/BrandMark.js'
import LocalStorage from '../components/LocalStorage.js'
import { useUnifiedKeys } from '../lib/use-unified-keys.js'
import OrganizerSyncStatus from '../components/OrganizerSyncStatus.js'
import MigrationSettings from '../components/MigrationActivity.js'
import CatalogLogin from '../components/CatalogLogin.js'
import InstanceAiSettings from '../components/InstanceAiSettings.js'
import AvatarSettings from '../components/AvatarSettings.js'
import DocHelp from '../components/DocHelp.js'
import InstanceSettingsPage from './InstanceSettingsPage.js'
import { useSpaceCapabilities } from '../lib/use-space-capabilities.js'
import { userMessage } from '../lib/user-message.js'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { getVersion } from '@tauri-apps/api/app'
import { openUrl } from '@tauri-apps/plugin-opener'
import { Icon } from '../components/Icon.js'
import { PageHeading } from '../components/PageHeading.js'
import {
  checkShellIntegration,
  disableLegacyShellIntegration,
  getRuntimeCliStatus,
  getRuntimeCliStorage,
  cleanupRuntimeCli,
  listTrashItems,
  openTrashItem,
  rollbackMarketplaceReplacement,
  restoreTrashItem,
  libraryListEntries, libraryRestoreEntry,
  deleteEnvBackups,
  getKeyVaultSettings,
  listEnvBackups,
  revealEnvBackups,
  setKeyAutoAllow,
} from '../lib/tauri.js'
import { refreshAgentCapabilities, refreshAgentCapabilitiesIfStale } from '../lib/agent-detection.js'
import { UNCONFIRMED_SKILL_ROOT_HINT, agentAcceptsSkillWrites, agentStateLabel, agentStateTitle } from '../lib/agents.js'
import type { AgentInfo, EnvBackupSummary, RuntimeCliStatus, RuntimeCliStorage, TrashItem } from '../lib/tauri.js'
import { apiGetSkillTrash, apiRestoreSkill } from '../lib/api.js'
import type { ApiDeletedSkill } from '../lib/api.js'
import { LIBRARY_ENTRIES_CHANGED_EVENT, type LibraryEntryList, type LibraryEntrySummary } from '../lib/library-sync.js'
import { toast } from '../components/Toast.js'
import ConfirmModal from '../components/ConfirmModal.js'
import AgentBrandIcon from '../components/AgentBrandIcon.js'
import { useStore } from '../store/index.js'
import { THEME_PREFERENCES, THEME_PREFERENCE_LABELS, type ThemePreference } from '../lib/theme.js'
import { SegmentedControl, type SegmentedOption } from '../components/SegmentedControl.js'
import { Switch } from '../components/Switch.js'
import { Tooltip } from '../components/Tooltip.js'
import { SETTINGS_KEY_COPY, envBackupConfirmTitle, envBackupTitle, formatBytes, revealFolderLabel } from '../lib/env-backups.js'
import type { SkillTitlePreference } from '../lib/skill-title.js'
import { useTheme } from '../lib/use-theme.js'
import FeedbackAdminPanel from '../components/FeedbackAdminPanel.js'
import { checkForAppUpdate, supportsAppUpdates } from '../lib/app-updater.js'
import { LEGAL_LINKS, openLegalLink } from '../lib/legal-links.js'
import './SettingsPage.css'

function messageOf(error: unknown): string { return userMessage(error) }

const TITLE_OPTIONS: readonly SegmentedOption<SkillTitlePreference>[] = [
  { value: 'skill-name', get label() { return t("Skill Slug") }, icon: 'code' },
  { value: 'ai-title', get label() { return t("Friendly Name") }, icon: 'type' },
]

const THEME_ICONS = { system: 'monitor', light: 'sun', dark: 'moon' } as const

const THEME_OPTIONS: readonly SegmentedOption<ThemePreference>[] = THEME_PREFERENCES.map((value) => ({ value, get label() { return THEME_PREFERENCE_LABELS[value] }, icon: THEME_ICONS[value] }))


function agentDetailText(agent: AgentInfo): string {
  const lines = [agentStateLabel(agent), t("Skill dir: {dir}", { dir: agent.dir })]
  if (agent.detected) {
    lines.push(agent.skillsStatus === 'unconfirmed' ? UNCONFIRMED_SKILL_ROOT_HINT : agent.skillsStatus === 'ready' ? t("Directory ready") : t("Created on first install"))
  }
  const issues = agentStateTitle(agent)
  if (issues) lines.push('', issues)
  return lines.join('\n')
}

function AgentDetailTip({ agent }: { agent: AgentInfo }) {
  useI18n()
  const hasIssues = (agent.detectionIssues ?? []).length > 0
  return <Tooltip content={agentDetailText(agent)} align="start" className="agent-tool-tip">
    <span className={`agent-tool-info${hasIssues ? ' warn' : ''}`} tabIndex={0} role="img" aria-label={t("{name} details", { name: agent.name })}>
      <Icon name={hasIssues ? 'circle-alert' : 'info'} size={14} />
    </span>
  </Tooltip>
}

type AgentToolsPanelProps = {
  agents: AgentInfo[]
  status: 'idle' | 'checking' | 'success' | 'error'
  onDetect: () => void
  children?: ReactNode
}

export function AgentToolsPanel({ agents, status, onDetect, children }: AgentToolsPanelProps) {
  useI18n()
  const policy = useStore(state => state.deployments?.devicePolicy)
  const [showMissing, setShowMissing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [policyError, setPolicyError] = useState<string | null>(null)
  const savingRef = useRef(false)
  const checking = status === 'idle' || status === 'checking'
  const detected = agents.filter(agent => agent.detected)
  const missing = agents.filter(agent => !agent.detected)
  const defaults = policy?.autoEnableMode === 'default_agents' ? policy.defaultAgents : []
  useEffect(() => { void refreshDeployments().catch((error: unknown) => setPolicyError(userMessage(error))) }, [])
  const toggleDefault = async (key: string, enabled: boolean): Promise<void> => {
    if (!policy || savingRef.current) return
    savingRef.current = true; setSaving(true); setPolicyError(null)
    const defaultAgents = enabled ? [...new Set([...defaults, key])] : defaults.filter(id => id !== key)
    try { await setDevicePolicy({ ...policy, defaultAgents, autoEnableMode: defaultAgents.length ? 'default_agents' : 'library_only' }) }
    catch (error: unknown) { setPolicyError(userMessage(error)) }
    finally { savingRef.current = false; setSaving(false) }
  }
  const row = (agent: AgentInfo): ReactNode => {
    const checked = defaults.includes(agent.key)
    return <div key={agent.key} className="settings-row agent-unified-row">
      <span className={`agent-icon-frame${agent.detected ? '' : ' is-muted'}`}><AgentBrandIcon agent={agent} size={22} /></span>
      <div className="settings-row-info"><div className="agent-name-line"><b>{agent.name}</b><span className={`agent-status-pill ${agent.detected ? 'is-ok' : 'is-off'}`}><i className="agent-status-dot" />{agent.detected ? t('Detected') : t('Not detected')}</span><AgentDetailTip agent={agent} /></div><div className="agent-meta-line"><span>{agentStateLabel(agent)}</span><span>·</span><span className="mono" title={agent.dir}>{agent.dir}</span></div></div>
      <div className="agent-default-ctl"><span className={`agent-default-lbl${checked ? ' is-on' : ''}`}>{t('Default enabled')}</span><Switch checked={checked} disabled={!policy || saving || !agent.detected || !agentAcceptsSkillWrites(agent)} aria-label={t('Default on sync: {name}', { name: agent.name })} onChange={enabled => void toggleDefault(agent.key, enabled)} /></div>
    </div>
  }
  return <div className="settings-group agents-unified-card" aria-busy={checking}>
    <div className="settings-row s-head"><div className="settings-row-info"><div className="about-row-title"><b>{t('Agents')}</b><span className="agents-stat-pill" role="status"><i className="agents-stat-dot" />{t('{detected} detected · {defaults} default', { detected: detected.length, defaults: detected.filter(agent => defaults.includes(agent.key)).length })}</span></div><span className="agents-head-sub">{t('New or imported skills auto-enable on agents toggled as default')}</span></div><button type="button" className="btn btn-white btn-sm" disabled={checking} onClick={onDetect}><Icon name="refresh" size={12} />{t('Re-detect')}</button></div>
    {status === 'error' && <div className="agent-tools-error"><div className="banner banner-error full">{t('Could not detect local agents. Current selections kept.')}</div></div>}
    {policyError && <p className="agent-tools-error" role="alert">{policyError}</p>}
    {agents.length === 0 && checking && <div className="agent-tool-skeleton" aria-hidden="true"><span /><span /></div>}
    {detected.map(row)}
    {!checking && status === 'success' && !detected.length && <p className="agent-tools-empty">{t('Install a supported coding agent and click Re-detect.')}</p>}
    {missing.length > 0 && <><button type="button" className="agents-undetected-toggle" aria-expanded={showMissing} aria-controls="agents-undetected" onClick={() => setShowMissing(!showMissing)}><span className="agents-undetected-toggle-l">{t('Not detected ({count})', { count: missing.length })}</span><span className="agents-undetected-chev"><Icon name="chevron-down" size={13} /></span></button><Collapse collapsed={!showMissing} id="agents-undetected"><div className="agents-undetected-inner">{missing.map(row)}</div></Collapse></>}
    <div className="policy-note"><Icon name="terminal" size={13} /><span>{t('Applied when new skills arrive on this machine. Manually disabled skills will not be re-enabled by future sync.')}</span></div>
    {children}
  </div>
}

function trashKindLabel(item: TrashItem): string {
  if (item.reason === 'marketplace_version_replacement' && item.status === 'in_progress') return t("Store switch interrupted")
  if (item.reason === 'marketplace_version_replacement') return t("Store version backup")
  if (item.kind === 'managed_asset') return t("Local skill backup")
  if (item.kind === 'agent_name_conflict') return t("Name conflict backup")
  if (item.kind === 'agent_adoption') return t("Agent original backup")
  return t("Recovery item")
}

function trashSourceLabel(item: TrashItem): string {
  if (item.reason === 'marketplace_version_replacement' && item.status === 'in_progress') {
    return t("Previous version switch was interrupted; both versions are kept and nothing will be overwritten without confirmation.")
  }
  if (item.reason === 'marketplace_version_replacement') return t("Switch back to this version while keeping the current version.")
  if (item.kind === 'managed_asset') return t("Backup of local files, versions, and config; cloud content is managed separately.")
  if (item.sourceCount > 0) return t("From {sourceCount} agent conflict{value2}", { sourceCount: item.sourceCount, value2: currentLanguage() === 'zh-CN' ? '' : item.sourceCount === 1 ? '' : 's' })
  return t("From agent import backup")
}

function trashStatusLabel(item: TrashItem): string {
  if (item.status === 'restored') return 'Restored'
  if (item.reason === 'marketplace_version_replacement' && item.status === 'in_progress') return 'Interrupted · verify'
  if (!item.restorable) return t("Not restorable")
  return 'Restorable'
}

function trashActionLabel(item: TrashItem, restoring: boolean): string {
  const marketplaceVersion = item.reason === 'marketplace_version_replacement'
  if (restoring) return marketplaceVersion ? t("Switching…") : t("Restoring…")
  if (marketplaceVersion && item.status === 'in_progress') return t("Restore version")
  return marketplaceVersion ? t("Switch version") : t("Restore")
}

function trashDate(timestamp: number): Date | null {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return null
  const date = new Date(timestamp > 1_000_000_000_000 ? timestamp : timestamp * 1000)
  return Number.isNaN(date.getTime()) ? null : date
}

function formatTrashTime(timestamp: number): string {
  const date = trashDate(timestamp)
  if (!date) return t("Unknown date")
  const includeYear = date.getFullYear() !== new Date().getFullYear()
  return new Intl.DateTimeFormat('en-US', {
    ...(includeYear ? { year: 'numeric' as const } : {}),
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date)
}

function trashActionError(error: unknown): string {
  const message = messageOf(error)
  if (message.includes('\u5df2\u6709\u65b0\u5185\u5bb9') || message.includes('\u672a\u8986\u76d6')) {
    return t("Target location already contains newer files; nothing was overwritten. Inspect the folder first.")
  }
  if (message.includes('\u4e0d\u53ef\u6062\u590d') || message.includes('\u6062\u590d\u5185\u5bb9\u4e0d\u5b58\u5728')) {
    return t("This item was already restored or its backup is incomplete.")
  }
  return message
}


function RuntimeCliPathNotice({ guidance, ready = true }: { guidance: NonNullable<RuntimeCliStatus['pathGuidance']>; ready?: boolean }) {
  useI18n()
  const command = guidance.command
  const copy = async (): Promise<void> => {
    if (!command) return
    try { await navigator.clipboard.writeText(command); toast(t('PATH command copied')) }
    catch (error: unknown) { toast(userMessage(error), 'error') }
  }
  return <div className="settings-row cli-path-row"><div className="settings-row-info about-row-main"><div className="about-row-title"><b>{t('Terminal PATH')}</b><span className={`agent-status-pill ${ready ? 'is-ok' : 'is-off'}`}><i className="agent-status-dot" />{ready ? t('CLI Ready') : t('CLI setup issue')}</span></div><span className="about-row-desc">{guidance.message}</span>{command && <button type="button" className="about-cmd-pill mono" onClick={() => void copy()}><code>{command}</code><Icon name="copy" size={11} /></button>}</div><div className="s-acts">{command && <button type="button" className="btn btn-white btn-sm" onClick={() => void copy()}><Icon name="copy" size={12} />{t('Copy Command')}</button>}</div></div>
}

export default function SettingsPage() {
  useI18n()
  const unifiedVault = useUnifiedKeys()
  const contentRef = useRef<HTMLDivElement>(null)
  const [activeSection, setActiveSection] = useState('settings-service')
  const serverInfo = useStore(state => state.serverInfo)
  const capabilities = useSpaceCapabilities()
  const space = useStore(state => state.activeSpace)
  const [instanceOpen, setInstanceOpen] = useState(false)
  useEffect(() => { setInstanceOpen(false) }, [space?.spaceId, space?.generation])
  const [focusServerUpdate, setFocusServerUpdate] = useState(false)
  const [serverUpdateNonce, setServerUpdateNonce] = useState(0)
  const serverUpdateNavigation = useStore(state => state.pendingServerUpdateNavigation)
  useEffect(() => {
    if (!serverUpdateNavigation) return
    const state = useStore.getState()
    useStore.setState({ pendingServerUpdateNavigation: null })
    if (state.activeSpace?.spaceId !== serverUpdateNavigation.space.spaceId || state.activeSpace.generation !== serverUpdateNavigation.space.generation
      || state.currentUser?.id !== serverUpdateNavigation.userId || state.serverInfo?.instance?.id !== serverUpdateNavigation.instanceId || state.currentUser.marketplaceRole !== 'admin') return
    setFocusServerUpdate(true); setServerUpdateNonce(value => value + 1); setInstanceOpen(true)
  }, [serverUpdateNavigation])
  const currentUser = useStore((state) => state.currentUser)
  const skillTitlePreference = useStore((state) => state.skillTitlePreference)
  const setSkillTitlePreference = useStore((state) => state.setSkillTitlePreference)
  const theme = useTheme()
  const language = useStore((state) => state.language)
  const setLanguage = useStore((state) => state.setLanguage)
  const appUpdate = useStore((state) => state.appUpdate)
  const agents = useStore((state) => state.agentCapabilities)
  const agentDetectionStatus = useStore((state) => state.agentDetectionStatus)
  const [shellIntegrated, setShellIntegrated] = useState<boolean | null>(null)
  const [confirmLegacyDisable, setConfirmLegacyDisable] = useState(false)
  const [disablingLegacy, setDisablingLegacy] = useState(false)
  const [runtimeCliStatus, setRuntimeCliStatus] = useState<RuntimeCliStatus | null>(null)
  const [runtimeCliError, setRuntimeCliError] = useState<string | null>(null)
  const [runtimeCliChecking, setRuntimeCliChecking] = useState(true)
  const [cliStorage, setCliStorage] = useState<RuntimeCliStorage | null>(null)
  const [cliStorageError, setCliStorageError] = useState<string | null>(null)
  const [cliCleanupWarnings, setCliCleanupWarnings] = useState<string[]>([])
  const [cliStorageBusy, setCliStorageBusy] = useState(false)
  const cliStorageBusyRef = useRef(false)
  const [trashItems, setTrashItems] = useState<TrashItem[]>([])
  const [accountTrashItems, setAccountTrashItems] = useState<ApiDeletedSkill[]>([])
  const [libraryTrashList, setLibraryTrashList] = useState<LibraryEntryList | null>(null)
  const libraryTrash = libraryTrashList && libraryTrashList.userId === currentUser?.id ? libraryTrashList.entries.filter(entry => entry.deleted) : []
  const [trashLoading, setTrashLoading] = useState(true)
  const [trashRefreshing, setTrashRefreshing] = useState(false)
  const [trashError, setTrashError] = useState<string | null>(null)
  const [restoringTrashId, setRestoringTrashId] = useState<string | null>(null)
  const [appVersion, setAppVersion] = useState('')
  const trashGenerationRef = useRef(0)
  // 钥匙 rows (#289): the account-level auto-allow switch and the backup folder.
  const storedAutoAllow = useStore((state) => state.keyVault.autoAllow)
  const [autoAllow, setAutoAllow] = useState(storedAutoAllow)
  const [autoAllowState, setAutoAllowState] = useState<'loading' | 'ready' | 'busy' | 'error'>('loading')
  const [envBackups, setEnvBackups] = useState<EnvBackupSummary | null>(null)
  const [envBackupError, setEnvBackupError] = useState<string | null>(null)
  const [confirmBackupDelete, setConfirmBackupDelete] = useState(false)
  const [deletingBackups, setDeletingBackups] = useState(false)
  const accountUserId = currentUser?.id ?? null

  const loadAutoAllow = useCallback(async (): Promise<void> => {
    setAutoAllowState('loading')
    try {
      const settings = await getKeyVaultSettings(accountUserId)
      if ((useStore.getState().currentUser?.id ?? null) !== accountUserId) return
      setAutoAllow(settings.autoAllow)
      setAutoAllowState('ready')
    } catch {
      if ((useStore.getState().currentUser?.id ?? null) === accountUserId) setAutoAllowState('error')
    }
  }, [accountUserId])
  const toggleAutoAllow = async (enabled: boolean): Promise<void> => {
    setAutoAllowState('busy')
    try {
      await setKeyAutoAllow(enabled, null, accountUserId)
      if ((useStore.getState().currentUser?.id ?? null) !== accountUserId) return
      setAutoAllow(enabled)
      const vault = useStore.getState().keyVault
      if (vault.accountUserId === accountUserId) useStore.getState().setKeyVault({ ...vault, autoAllow: enabled })
      setAutoAllowState('ready')
    } catch (error: unknown) {
      toast(messageOf(error), 'error')
      setAutoAllowState('ready')
    }
  }
  const loadEnvBackups = useCallback(async (): Promise<void> => {
    try {
      setEnvBackups(await listEnvBackups())
      setEnvBackupError(null)
    } catch (error: unknown) {
      setEnvBackups(null)
      setEnvBackupError(messageOf(error))
    }
  }, [])
  const revealBackups = async (): Promise<void> => {
    try { await revealEnvBackups() }
    catch (error: unknown) { toast(t("Could not open folder: {value}", { value: messageOf(error) }), 'error') }
  }
  const deleteBackups = async (): Promise<void> => {
    setDeletingBackups(true)
    try {
      const { removed } = await deleteEnvBackups()
      toast(SETTINGS_KEY_COPY.backupDeleted(removed))
      setConfirmBackupDelete(false)
    } catch (error: unknown) {
      toast(messageOf(error), 'error')
    } finally {
      setDeletingBackups(false)
      await loadEnvBackups()
    }
  }
  useEffect(() => { void loadAutoAllow() }, [loadAutoAllow])
  useEffect(() => { void loadEnvBackups() }, [loadEnvBackups])

  const detectAgents = useCallback(async (force = false): Promise<void> => {
    await (force ? refreshAgentCapabilities() : refreshAgentCapabilitiesIfStale())
  }, [])
  const checkShell = useCallback(async (): Promise<void> => {
    try { setShellIntegrated(await checkShellIntegration()) }
    catch (error: unknown) { toast(messageOf(error), 'error') }
  }, [])
  const refreshCliStorage = useCallback(async (): Promise<void> => {
    setCliStorageError(null)
    try {
      setCliStorage(await getRuntimeCliStorage())
    } catch (error: unknown) {
      setCliStorage(null)
      setCliStorageError(messageOf(error))
    }
  }, [])
  const reloadCliStorage = async (): Promise<void> => {
    if (cliStorageBusyRef.current) return
    cliStorageBusyRef.current = true
    setCliStorageBusy(true)
    try { await refreshCliStorage() }
    finally {
      cliStorageBusyRef.current = false
      setCliStorageBusy(false)
    }
  }
  const cleanCliStorage = async (): Promise<void> => {
    if (cliStorageBusyRef.current || runtimeCliChecking || runtimeCliStatus?.managed !== true) return
    cliStorageBusyRef.current = true
    setCliStorageBusy(true)
    setCliCleanupWarnings([])
    try {
      const result = await cleanupRuntimeCli()
      setCliCleanupWarnings(result.warnings)
      toast(t("Cleaned {deletedCount} old {value2}, freed {value3}", { deletedCount: result.deletedCount, value2: result.deletedCount === 1 ? t("copy") : t("copies"), value3: formatBytes(result.freedBytes) }), result.warnings.length ? 'warn' : 'default')
    } catch (error: unknown) {
      setCliCleanupWarnings([messageOf(error)])
    } finally {
      await refreshCliStorage()
      cliStorageBusyRef.current = false
      setCliStorageBusy(false)
    }
  }
  const checkRuntimeCli = useCallback(async (recheck = false): Promise<void> => {
    if (cliStorageBusyRef.current) return
    setRuntimeCliChecking(true)
    setRuntimeCliError(null)
    try {
      setRuntimeCliStatus(await getRuntimeCliStatus(recheck))
      if (recheck) await refreshCliStorage()
    } catch (error: unknown) {
      setRuntimeCliStatus(null)
      setRuntimeCliError(messageOf(error))
    } finally {
      setRuntimeCliChecking(false)
    }
  }, [refreshCliStorage])
  const refreshTrash = useCallback(async (initial = false): Promise<boolean> => {
    const scope = captureSessionScope()
    const generation = ++trashGenerationRef.current
    const current = async (): Promise<boolean> => await sessionSpaceMatches(scope) && generation === trashGenerationRef.current
    if (initial) setTrashLoading(true)
    else setTrashRefreshing(true)
    setTrashError(null)
    try {
      const space = await requireSessionSpace(scope)
      const [localResult, accountResult, libraryResult] = await Promise.allSettled([
        listTrashItems(space),
        currentUser ? apiGetSkillTrash(space) : Promise.resolve([]),
        currentUser ? libraryListEntries(space) : Promise.resolve(null),
      ])
      if (!await current()) return false
      const errors: string[] = []
      if (libraryResult.status === 'fulfilled') setLibraryTrashList(libraryResult.value)
      else errors.push(t("Could not load sync trash: {value}", { value: trashActionError(libraryResult.reason) }))
      if (localResult.status === 'fulfilled') setTrashItems(localResult.value)
      else {
        setTrashItems([])
        errors.push(t("Could not load local trash: {value}", { value: trashActionError(localResult.reason) }))
      }
      if (accountResult.status === 'fulfilled') setAccountTrashItems(accountResult.value)
      else {
        setAccountTrashItems([])
        errors.push(t("Could not load account trash: {value}", { value: trashActionError(accountResult.reason) }))
      }
      setTrashError(errors.length > 0 ? errors.join('; ') : null)
      return localResult.status === 'fulfilled'
    } catch (error: unknown) {
      if (await current()) {
        setTrashItems([])
        setAccountTrashItems([])
        setTrashError(t("Could not load Trash: {value}", { value: trashActionError(error) }))
      }
      return false
    } finally {
      if (await current()) {
        if (initial) setTrashLoading(false)
        else setTrashRefreshing(false)
      }
    }
  }, [currentUser])
  const openTrash = async (item: TrashItem): Promise<void> => {
    try {
      await openTrashItem(item.id)
    } catch (error: unknown) {
      toast(t("Could not open folder: {value}", { value: trashActionError(error) }), 'error')
    }
  }
  const restoreTrash = async (item: TrashItem): Promise<void> => {
    const scope = captureSessionScope()
    if (!item.restorable || restoringTrashId) return
    setRestoringTrashId(item.id)
    const name = item.displayName || item.skillId
    const marketplaceVersionSwap = item.reason === 'marketplace_version_replacement'
    try {
      const space = await requireSessionSpace(scope)
      if (marketplaceVersionSwap) await rollbackMarketplaceReplacement(item.id, space)
      else await restoreTrashItem(item.id, space)
      await requireSessionSpace(scope)
      if (!sessionScopeMatches(scope)) return
      let accountRestored = true
      let accountRestoreError: string | null = null
      const shouldRestoreAccount = Boolean(
        !marketplaceVersionSwap
        && currentUser
        && item.serverId
        && item.serverOwnerId === currentUser.id
        && accountTrashItems.some((skill) => skill.id === item.serverId),
      )
      if (shouldRestoreAccount && item.serverId) {
        try {
          await apiRestoreSkill(item.serverId, space)
        } catch (error: unknown) {
          accountRestored = false
          accountRestoreError = t("Local files restored, but account copy is still in Trash: {value}", { value: trashActionError(error) })
        }
      }
      await requireSessionSpace(scope)
      const refreshed = await refreshTrash()
      await requireSessionSpace(scope)
      if (accountRestoreError) setTrashError(accountRestoreError)
      const target = marketplaceVersionSwap
        ? t("My Skills (previous version kept in Trash)")
        : item.kind === 'managed_asset' ? t("My Skills") : t("original agent directory")
      toast(
        refreshed && accountRestored ? t("\"{name}\" restored to {target}", { name: name, target: target }) : t("\"{name}\" restored locally; retry account sync later", { name: name }),
        refreshed && accountRestored ? 'default' : 'warn'
      )
    } catch (error: unknown) {
      if (await sessionSpaceMatches(scope)) toast(t("Could not restore \"{name}\": {value2}", { name: name, value2: trashActionError(error) }), 'error')
    } finally {
      if (await sessionSpaceMatches(scope)) setRestoringTrashId(null)
    }
  }
  const restoreAccountTrash = async (skill: ApiDeletedSkill): Promise<void> => {
    if (restoringTrashId) return
    const scope = captureSessionScope()
    const restoreId = `account:${skill.id}`
    setRestoringTrashId(restoreId)
    try {
      await apiRestoreSkill(skill.id, await requireSessionSpace(scope))
      await requireSessionSpace(scope)
      await refreshTrash()
      await requireSessionSpace(scope)
      toast(t("\"{displayName}\" restored to account", { displayName: skill.displayName }))
    } catch (error: unknown) {
      if (await sessionSpaceMatches(scope)) toast(t("Could not restore \"{displayName}\": {value2}", { displayName: skill.displayName, value2: trashActionError(error) }), 'error')
    } finally {
      if (await sessionSpaceMatches(scope)) setRestoringTrashId(null)
    }
  }
  const disableLegacy = async (): Promise<void> => {
    setDisablingLegacy(true)
    try {
      const backup = await disableLegacyShellIntegration()
      setShellIntegrated(false)
      setConfirmLegacyDisable(false)
      toast(backup ? t("Legacy global shell loading disabled; .zshrc backed up to {backup}", { backup: backup }) : t("Legacy global shell loading disabled"))
    } catch (error: unknown) {
      toast(messageOf(error), 'error')
    } finally {
      setDisablingLegacy(false)
    }
  }
  useEffect(() => {
    setTrashItems([])
    setAccountTrashItems([])
    setLibraryTrashList(null)
    setRestoringTrashId(null)
    setTrashRefreshing(false)
    void refreshTrash(true)
    return () => { trashGenerationRef.current += 1 }
  }, [refreshTrash, space?.spaceId, space?.generation])
  useEffect(() => {
    void Promise.all([detectAgents(), checkShell(), checkRuntimeCli()])
    void getVersion().then(setAppVersion).catch(() => undefined)
  }, [checkRuntimeCli, checkShell, detectAgents])

  useEffect(() => {
    if (!runtimeCliStatus || runtimeCliStatus.managed === false || runtimeCliStatus.commandPath) return
    const timer = window.setInterval(() => { void checkRuntimeCli() }, 1000)
    return () => window.clearInterval(timer)
  }, [runtimeCliStatus, checkRuntimeCli])

  useEffect(() => {
    void refreshCliStorage()
  }, [refreshCliStorage])

  const runtimeCliReady = !runtimeCliChecking && runtimeCliStatus?.ready === true
  const runtimeCliUnmanaged = runtimeCliStatus?.managed === false
  const runtimeCliIssue = runtimeCliError ?? runtimeCliStatus?.error ?? null
  const showFeedback = capabilities.profile === 'official' && currentUser?.marketplaceRole === 'admin'
  const settingsSections = [
    { id: 'settings-service', label: t("Service & Account") },
    { id: 'settings-agents', label: t("Agents") },
    { id: 'settings-storage', label: t("Local Storage") },
    { id: 'settings-keys', label: t("Keys") },
    ...(capabilities.profile === 'local' ? [] : [{ id: 'settings-ai', label: t("AI & Avatars") }, { id: 'settings-sync', label: t("Sync & Migration") }]),
    ...(capabilities.profile === 'official' ? [] : [{ id: 'settings-store', label: t("Store Account") }]),
    { id: 'settings-preferences', label: t("Preferences") },
    { id: 'settings-language', label: t("Language") },
    { id: 'settings-trash', label: t("Trash") },
    ...(showFeedback ? [{ id: 'settings-feedback', label: t("Feedback") }] : []),
    { id: 'settings-help', label: t("About") },
  ]
  useEffect(() => {
    const main = contentRef.current?.closest('.list-scroll') ?? contentRef.current?.closest('.app-main')
    if (!main) return
    const updateActive = (): void => {
      const headings = contentRef.current?.querySelectorAll<HTMLElement>('[data-settings-section]')
      if (!headings?.length) return
      if (main.scrollTop + main.clientHeight >= main.scrollHeight - 4) {
        setActiveSection(headings[headings.length - 1].id)
        return
      }
      const top = main.getBoundingClientRect().top + 100
      let current = headings[0].id
      for (const heading of headings) {
        if (heading.getBoundingClientRect().top > top) break
        current = heading.id
      }
      setActiveSection(current)
    }
    main.addEventListener('scroll', updateActive, { passive: true })
    updateActive()
    return () => main.removeEventListener('scroll', updateActive)
  }, [capabilities.profile, showFeedback])
  const localServerIds = new Set(trashItems.flatMap((item) => (
    item.kind === 'managed_asset'
    && item.restorable
    && item.serverId
    && item.serverOwnerId === currentUser?.id
      ? [item.serverId]
      : []
  )))
  const accountOnlyTrash = accountTrashItems.filter((skill) => !localServerIds.has(skill.id))
  const trashItemCount = trashItems.filter((item) => item.restorable).length + accountOnlyTrash.length + libraryTrash.length

  const restoreLibraryTrash = async (entry: LibraryEntrySummary): Promise<void> => {
    if (restoringTrashId) return
    const scope = captureSessionScope()
    setRestoringTrashId(`library:${entry.entryId}`)
    try {
      const report = await libraryRestoreEntry(entry.entryId, await requireSessionSpace(scope))
      await requireSessionSpace(scope)
      toast(report.problems.length ? t("Restored; files will sync shortly") : t("Restored; syncing across devices"))
      window.dispatchEvent(new Event(LIBRARY_ENTRIES_CHANGED_EVENT))
      await refreshTrash()
    } catch (error: unknown) { if (await sessionSpaceMatches(scope)) toast(trashActionError(error), 'error') }
    finally { if (await sessionSpaceMatches(scope)) setRestoringTrashId(null) }
  }

  if (instanceOpen && capabilities.profile === 'selfhost' && space && currentUser?.marketplaceRole === 'admin') {
    return <InstanceSettingsPage key={`${space.spaceId}:${space.generation}:${currentUser.id}`} space={space} focusServerUpdate={focusServerUpdate} serverUpdateNonce={serverUpdateNonce} onBack={() => setInstanceOpen(false)} />
  }
  return <div className="v2-page">
    <PageHeading title={t("Settings")} />
    <div className="list-scroll">
    <div className="settings-page">
      <nav className="settings-nav" aria-label={t("Settings sections")}>{settingsSections.map(section => <button key={section.id} type="button" className={activeSection === section.id ? 'active' : ''} aria-current={activeSection === section.id ? 'location' : undefined} onClick={() => document.getElementById(section.id)?.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' })}>{section.label}</button>)}</nav>
      <div className="settings-content" ref={contentRef}>
      <div id="settings-service" data-settings-section><ServiceSettings onOpenInstance={() => { setFocusServerUpdate(false); setInstanceOpen(true) }} /></div>
      <p className="settings-label" id="settings-agents" data-settings-section>{t("Agents")} <DocHelp topic="agents" variant="section" label={t("Supported agents")} /></p>
      <AgentToolsPanel agents={agents} status={agentDetectionStatus} onDetect={() => void detectAgents(true)}>
        {(!runtimeCliChecking || shellIntegrated) && <div className="agent-runtime-notices">
          {runtimeCliUnmanaged ? <div className="agent-runtime-notice"><Icon name="info" size={14} /><div><b>{t("Dev build does not manage CLI")}</b><span>{t("Agents continue using the release CLI binary.")}</span></div></div> : !runtimeCliChecking && !runtimeCliReady && <div className={`agent-runtime-notice ${runtimeCliStatus?.commandPath ? 'danger' : ''}`}><Icon name="warn" size={14} /><div><b>{runtimeCliStatus?.commandPath ? t("CLI setup issue") : t("Initializing CLI")}</b><span>{runtimeCliIssue ?? t("Could not install local skillhub CLI")}</span><small className="mono">{t("Path:")} {runtimeCliStatus?.commandPath ?? '~/.local/bin/skillhub'}</small></div><button className="btn btn-white btn-sm" onClick={() => void checkRuntimeCli(true)}><Icon name="refresh" size={12} />{t("Recheck")}</button></div>}
          {shellIntegrated && <div className="agent-runtime-notice warning"><Icon name="warn" size={14} /><div><b>{t("Legacy shell injection active")}</b><span>{t("Disable to load keys strictly per-skill at runtime.")}</span></div><button className="btn btn-danger-soft btn-sm" onClick={() => setConfirmLegacyDisable(true)}><Icon name="trash" size={12} />{t("Disable")}</button></div>}
        </div>}
      </AgentToolsPanel>
      <p className="settings-label" id="settings-storage" data-settings-section>{t("Local Storage")}</p>
      <LocalStorage />

      <p className="settings-label" id="settings-keys" data-settings-section>{t("Keys")} <DocHelp topic="keys" variant="section" label={t("How keys work")} /></p>
      <div className="settings-group">
        {unifiedVault.context && <div className="settings-row settings-switch-row">
          <div className="settings-row-info"><b id="settings-auto-allow-title">{t("Auto-allow personal keys")}</b><span id="settings-auto-allow-description">{t("Automatically grant your own keys to verified local skills without prompting.")}</span></div>
          <Switch checked={autoAllow} busy={autoAllowState === 'busy'} disabled={autoAllowState === 'loading' || autoAllowState === 'error'} onChange={(next) => void toggleAutoAllow(next)} aria-labelledby="settings-auto-allow-title" aria-describedby="settings-auto-allow-description" />
        </div>}
        <div className="settings-row settings-backup-row">
          <div className="settings-row-info"><b>{t("Key backups")}</b><span>{envBackupError ? t("Could not read backups: {envBackupError}", { envBackupError: envBackupError }) : t("Encrypted snapshots created before key updates or migrations.")} <DocHelp topic="backup" variant="inline" label={t("Learn more")} /></span></div>
          {envBackups && envBackups.count > 0
            ? <div className="settings-row-actions">
              <button type="button" className="btn btn-white btn-sm" title={envBackups.dir} onClick={() => void revealBackups()}><Icon name="folder" size={12} />{t("Reveal")}</button>
              <button type="button" className="btn btn-danger-soft btn-sm" onClick={() => setConfirmBackupDelete(true)}><Icon name="trash" size={12} />{t("Delete")}</button>
            </div>
            : !envBackupError && envBackups && <span className="settings-row-muted">{t("No backups")}</span>}
        </div>
      </div>

      {capabilities.profile !== 'local' && <>
        <p className="settings-label" id="settings-ai" data-settings-section>{t("AI & Avatars")} <DocHelp topic="ai" variant="section" label={t("AI & avatars")} /></p>
        <section className="settings-group">
          {capabilities.profile === 'official' ? <div className="settings-row">
            <div className="settings-row-info"><b>{t("AI Skill Analysis")}</b><span>{t("Generates summaries, triggers, and tags via Yitan Cloud.")}</span></div>
            <span className="chip">{serverInfo ? capabilities.ai ? t("Enabled") : t("Disabled") : t("Unknown")}</span>
          </div> : space && currentUser && <InstanceAiSettings key={`${space.spaceId}:${space.generation}:${currentUser.id}:${currentUser.marketplaceRole}`} space={space} admin={currentUser.marketplaceRole === 'admin'} />}
          {space && currentUser ? <AvatarSettings key={`${space.spaceId}:${space.generation}:${currentUser.id}:${currentUser.marketplaceRole}`} space={space} admin={currentUser.marketplaceRole === 'admin'} selfhost={capabilities.profile === 'selfhost'} />
            : <div className="settings-row"><div className="settings-row-info"><b>{t("Avatar Style")}</b><span>{t("Sign in to customize generated skill avatars.")}</span></div></div>}
        </section>
        <p className="settings-label" id="settings-sync" data-settings-section>{t("Sync & Migration")} <DocHelp topic="migrate" variant="section" label={t("Migration guide")} /></p>
        <section className="settings-group">
          <OrganizerSyncStatus />
          <MigrationSettings />
        </section>
      </>}
      {capabilities.profile !== 'official' && <>
        <p className="settings-label" id="settings-store" data-settings-section>{t("Store Account")} <DocHelp topic="storeLogin" variant="section" label={t("Store login")} /></p>
        <section className="settings-group"><CatalogLogin /></section>
      </>}

      <p className="settings-label" id="settings-preferences" data-settings-section>{t("Preferences")}</p>
      <div className="settings-group">
        <div className="settings-row settings-choice-row">
          <div className="settings-row-info"><b>{t("Primary Skill Title")}</b><span>{t("Choose whether lists highlight the skill slug or friendly name.")}</span></div>
          <SegmentedControl mode="radiogroup" size="sm" aria-label={t("Primary skill title")} options={TITLE_OPTIONS} value={skillTitlePreference} onChange={setSkillTitlePreference} />
        </div>
        <div className="settings-row settings-choice-row">
          <div className="settings-row-info"><b>{t("Appearance")}</b><span>{t("Pearl light, Obsidian dark, or follow system.")}</span></div>
          <SegmentedControl mode="radiogroup" size="sm" aria-label={t("Appearance")} options={THEME_OPTIONS} value={theme.preference} onChange={theme.setPreference} />
        </div>
      </div>

      <p className="settings-label" id="settings-language" data-settings-section>{t("Language")}</p>
      <div className="settings-group">
        <div className="settings-row settings-choice-row">
          <div className="settings-row-info"><b>{t("Display Language")}</b><span>{t("Applies to every view instantly and is remembered on this device")}</span></div>
          <SegmentedControl mode="radiogroup" size="sm" aria-label={t("Display Language")} options={[{ value: 'en', label: t("English") }, { value: 'zh-CN', label: '简体中文' }]} value={language} onChange={setLanguage} />
        </div>
      </div>

      <p className="settings-label" id="settings-trash" data-settings-section>{t("Trash")}</p>
      <section className="settings-group trash-group" aria-busy={trashLoading || trashRefreshing} aria-labelledby="trash-heading">
        <div className="trash-head">
          <div><b id="trash-heading">{t("Recoverable Items")}</b><span>{t("Removed skills and version backups are kept here safely.")}</span></div>
          <div className="trash-head-actions">
            {!trashLoading && <span className="trash-count">{trashItemCount} {t("items")}</span>}
            <button className="ico-btn" type="button" title={t("Refresh trash")} aria-label={t("Refresh trash")} disabled={trashLoading || trashRefreshing || restoringTrashId !== null} onClick={() => void refreshTrash()}><Icon name="refresh" size={13} /></button>
          </div>
        </div>
        {trashError && <div className="trash-error" role="alert"><span>{trashError}</span><button className="btn btn-white btn-sm" type="button" onClick={() => void refreshTrash()}>{t("Retry")}</button></div>}
        {trashLoading ? <div className="trash-loading" role="status"><span className="spin-icon" aria-hidden="true" /><span>{t("Loading trash…")}</span></div>
          : trashItems.length === 0 && accountOnlyTrash.length === 0 && libraryTrash.length === 0 ? <div className="trash-empty"><span className="trash-empty-icon" aria-hidden="true"><Icon name="trash" size={15} /></span><div><b>{t("Trash is empty")}</b><span>{t("Deleted skills and conflict backups appear here for recovery.")}</span></div></div>
            : <div className="trash-list">{trashItems.map((item) => {
                const createdAt = trashDate(item.createdAt)
                const name = item.displayName || item.skillId
                return <article className="trash-item" key={item.id}>
                  <span className={`trash-kind-icon ${item.kind === 'managed_asset' ? 'managed' : 'backup'}`} aria-hidden="true"><Icon name={item.kind === 'managed_asset' ? 'skills' : 'hist'} size={14} /></span>
                  <div className="trash-item-copy">
                    <div className="trash-item-name"><b title={name}>{name}</b><span>{trashKindLabel(item)}</span></div>
                    <div className="trash-item-meta"><span>{trashSourceLabel(item)}</span><time dateTime={createdAt?.toISOString()}>{formatTrashTime(item.createdAt)}</time></div>
                  </div>
                  <div className="trash-actions">
                    <button className="btn btn-white trash-action" type="button" title={item.location} disabled={restoringTrashId !== null} onClick={() => void openTrash(item)}><Icon name="folder" size={12} />{t("Reveal")}</button>
                    {item.restorable ? <button className="btn btn-soft trash-action" type="button" disabled={restoringTrashId !== null} onClick={() => void restoreTrash(item)}><Icon name="hist" size={12} />{t("Restore")}</button> : <span className="trash-item-status">{trashStatusLabel(item)}</span>}
                  </div>
                </article>
              })}{accountOnlyTrash.map((skill) => <article className="trash-item" key={`account:${skill.id}`}>
                <span className="trash-kind-icon account" aria-hidden="true"><Icon name="server" size={14} /></span>
                <div className="trash-item-copy">
                  <div className="trash-item-name"><b title={skill.displayName}>{skill.displayName}</b><span>{t("Cloud")}</span></div>
                  <div className="trash-item-meta"><time dateTime={skill.deletedAt}>{formatTrashTime(new Date(skill.deletedAt).getTime())}</time></div>
                </div>
                <div className="trash-actions">
                  <button className="btn btn-soft trash-action" type="button" disabled={restoringTrashId !== null} onClick={() => void restoreAccountTrash(skill)}><Icon name="hist" size={12} />{restoringTrashId === `account:${skill.id}` ? t("Restoring…") : t("Restore")}</button>
                </div>
              </article>)}{libraryTrash.map(entry => <article className="trash-item" key={`library:${entry.entryId}`}>
                <span className="trash-kind-icon account" aria-hidden="true"><Icon name="cloud" size={14} /></span>
                <div className="trash-item-copy"><div className="trash-item-name"><b>{entry.displayName}</b><span>{t("Synced")}</span></div><div className="trash-item-meta">{t("Restores across all signed-in devices")}</div></div>
                <div className="trash-actions"><button type="button" className="btn btn-soft trash-action" disabled={restoringTrashId !== null} onClick={() => void restoreLibraryTrash(entry)}><Icon name="hist" size={12} />{restoringTrashId === `library:${entry.entryId}` ? t("Restoring…") : t("Restore")}</button></div>
              </article>)}</div>}
      </section>

      {showFeedback && <><p className="settings-label" id="settings-feedback" data-settings-section>{t("Feedback Admin")}</p><FeedbackAdminPanel /></>}

      <p className="settings-label" id="settings-help" data-settings-section>{t("About")}</p>
      <div className="settings-group about-card">
        <RuntimeCliPathNotice guidance={runtimeCliStatus?.pathGuidance ?? { message: t('Add the user directory to PATH to run skillhub from any terminal.'), command: null }} ready={runtimeCliReady} />
        <div className="settings-row cli-storage-row" aria-busy={cliStorageBusy}><div className="settings-row-info about-row-main"><div className="about-row-title"><b>{t('CLI Storage')}</b></div>
          {cliStorage ? <span className="about-row-desc">{t('Active')} {formatBytes(cliStorage.currentBytes)} {t('· Reclaimable')} {formatBytes(cliStorage.reclaimableBytes)}</span> : <span className="about-row-desc">{cliStorageError ? t('Could not read storage: {cliStorageError}', { cliStorageError: cliStorageError }) : t('Calculating…')}</span>}
          {[...new Set([...cliCleanupWarnings, ...(cliStorage?.warnings ?? [])])].map(warning => <small key={warning} role="alert">{warning}</small>)}
          </div><div className="s-acts">
          {runtimeCliStatus?.managed === true && cliStorage && cliStorage.reclaimableBytes > 0 && <button type="button" className="btn btn-ghost btn-sm" disabled={cliStorageBusy || runtimeCliChecking} onClick={() => void cleanCliStorage()}><Icon name="trash" size={12} />{cliStorageBusy ? t('Cleaning…') : t('Clean Old Copies')}</button>}
          <button type="button" className="btn btn-white btn-sm" disabled={cliStorageBusy || runtimeCliChecking} onClick={() => void reloadCliStorage()}><Icon name="refresh" size={12} />{t('Refresh')}</button>
        </div></div>
        <div className="settings-row"><div className="settings-row-info"><b>{t("Documentation")}</b><span>{t("Guides for skills, keys, teams, and self-hosting.")}</span></div><DocHelp topic="docs" label={t("Open Docs")} /></div>
        <div className="settings-row"><div className="settings-row-info"><b>{t("Onboarding Tour")}</b><span>{t("Replay the introductory walkthrough.")}</span></div><button className="btn btn-white btn-sm" onClick={() => window.dispatchEvent(new Event('skillhub-show-onboarding'))}>{t("Replay")}</button></div>
        <div className="settings-row"><div className="settings-row-info"><b>{t("App Updates")}</b><span>{appUpdate.phase === 'checking' ? t("Checking update channel…") : appUpdate.phase === 'latest' ? t("You are up to date") : appUpdate.phase === 'available' ? t("v{version} available", { version: appUpdate.version ?? "?" }) : appUpdate.phase === 'downloading' ? t("Downloading and verifying signature…") : appUpdate.phase === 'ready' ? t("Update installed — restart to apply") : appUpdate.phase === 'error' ? appUpdate.error : t("Signed automatic updates")}</span></div><button type="button" className="btn btn-white btn-sm" disabled={!supportsAppUpdates() || appUpdate.phase === 'checking' || appUpdate.phase === 'downloading'} onClick={() => void checkForAppUpdate()}><Icon name="refresh" size={12} />{t("Check Updates")}</button></div>
        <div className="settings-row settings-about-row"><div className="about-brand-row"><BrandMark size={34} className="about-brand-mark" /><div className="about-row-main"><div className="about-row-title"><b>{t("Yitan SkillHub")}</b>{appVersion && <span className="chip mono">v{appVersion}</span>}</div><span className="about-row-desc">Copyright Reserved by @一探究竟的小庄Sir &amp; 北京超光子文化传媒有限公司</span></div></div><div className="s-acts">{LEGAL_LINKS.map((link) => <button key={link.url} type="button" className="btn btn-white btn-sm" onClick={() => void openLegalLink(link, openUrl, (message) => toast(message, 'error'), messageOf)}>{link.label}</button>)}</div></div>
      </div>
      </div>
    </div>
    </div>
    <MotionPresence>{confirmBackupDelete && envBackups && <ConfirmModal eyebrow={t("Key Backups")} title={envBackupConfirmTitle(envBackups.count)} description={SETTINGS_KEY_COPY.backupConfirmDescription} confirmLabel={t("Delete Backups")} destructive busy={deletingBackups} onCancel={() => setConfirmBackupDelete(false)} onConfirm={() => void deleteBackups()} />}</MotionPresence>
    <MotionPresence>{confirmLegacyDisable && <ConfirmModal eyebrow={t("Security")} title={t("Disable legacy global shell injection?")} description={t("SkillHub will back up .zshrc and remove only the .skillhub/active.env loader line. Your local key values remain intact.")} confirmLabel={t("Backup & Disable")} destructive busy={disablingLegacy} onCancel={() => setConfirmLegacyDisable(false)} onConfirm={() => void disableLegacy()} />}</MotionPresence>
  </div>
}
