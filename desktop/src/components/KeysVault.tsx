import MotionPresence, { MotionSurface } from './MotionPresence.js'
import MotionList from './MotionList.js'
import { Tooltip } from './Tooltip.js'
import { t, useI18n } from '../lib/i18n.js'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useStore } from '../store/index.js'
import {
  createUnifiedKey,
  declareSkillEnv,
  readSkillEnvDeclaration,
  selectSkillKey,
  shareUnifiedKey,
  unshareUnifiedKey,
  updateUnifiedKey,
  type KeyResolution,
  type UnifiedKey,
  type UnifiedKeyContext,
} from '../lib/tauri.js'
import {
  canEditKey,
  canManageKeyPurpose,
  graphConnectionKeyId,
  graphKeys,
  graphPurpose,
  graphSkillId,
  graphSkillRef,
  groupKeyValues,
  maskedValueLabel,
  type KeyGraphTarget,
} from '../lib/key-graph.js'
import { keyError, keysForTeam } from '../lib/unified-keys.js'
import { notifyEnvReadinessChanged } from '../lib/env-readiness.js'
import { KeySelectionDialog, openKeySkill } from './UnifiedKeys.js'
import { KeyNewVariableCard, keyContextCurrent, removeKeyDeclaration } from './KeyValuePanel.js'
import { SegmentedControl } from './SegmentedControl.js'
import { Switch } from './Switch.js'
import { EmptyState } from './StateViews.js'
import { Icon } from './Icon.js'
import { toast } from './Toast.js'
import './KeysVault.css'

export type KeysVaultProps = {
  context: UnifiedKeyContext
  targets: KeyGraphTarget[]
  search: string
  source: string
  teamId?: string
  disabled: boolean
  onRefresh: () => void
  onRetry: () => void
  onAdd: () => void
  newVariables?: string[]
  onRemoveNew?: (id: string) => void
  onAction: (action: 'share' | 'delete' | 'update', key: UnifiedKey) => void
  headerSlot?: ReactNode
}

type InspectorTab = 'skills' | 'share'

function linkedTargetsForKey(keyId: string, envName: string, targets: readonly KeyGraphTarget[]): KeyGraphTarget[] {
  return targets.filter((target) => {
    const row = target.rows.find((entry) => entry.envName === envName)
    return graphConnectionKeyId(row) === keyId
  })
}

function keyMatchesBidirectionalSearch(
  key: UnifiedKey,
  query: string,
  targets: readonly KeyGraphTarget[],
  teamNamesById: ReadonlyMap<string, string>,
): boolean {
  const q = query.trim().toLocaleLowerCase()
  if (!q) return true
  const grantTeamNames = (key.grants ?? [])
    .map((grant) => (grant.team ? grant.team.name || teamNamesById.get(grant.team.id) || '' : ''))
    .filter(Boolean)
  const sourceNames = (key.sources ?? []).map((src) =>
    src.kind === 'team' ? `${src.teamName} ${src.sharedBy?.displayName ?? ''}` : src.kind === 'user' ? src.sharedBy?.displayName ?? '' : '',
  )
  const linkedNames = linkedTargetsForKey(key.keyId, key.envName, targets)
    .map((target) => `${target.skill.name} ${target.skill.displayName ?? ''}`)
  const haystack = [
    key.envName,
    key.note,
    ...(key.tags ?? []),
    key.owner?.displayName ?? '',
    ...grantTeamNames,
    ...sourceNames,
    ...linkedNames,
  ].join(' ').toLocaleLowerCase()
  return haystack.includes(q)
}

export function KeysVault({
  context,
  targets,
  search,
  source,
  teamId,
  disabled,
  onRefresh,
  onAdd,
  onAction,
  newVariables = [],
  onRemoveNew,
  headerSlot,
}: KeysVaultProps) {
  useI18n()
  const teams = useStore((state) => state.teams)
  const teamNamesById = useMemo(() => new Map(teams.map((team) => [team.id, team.name])), [teams])
  const [selectedKeyId, setSelectedKeyId] = useState<string | null>(null)
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('skills')
  const [skillSearch, setSkillSearch] = useState('')
  const [otherOpen, setOtherOpen] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [draftBusy, setDraftBusy] = useState<Record<string, boolean>>({})
  const [inspectorBusy, setInspectorBusy] = useState(false)
  const [inspectorError, setInspectorError] = useState<string | null>(null)
  const [replaceOpen, setReplaceOpen] = useState(false)
  const [replaceValue, setReplaceValue] = useState('')
  const [consent, setConsent] = useState<{ skillId: string; row: KeyResolution; keyId: string } | null>(null)
  const [contextMenu, setContextMenu] = useState<{ key: UnifiedKey; x: number; y: number } | null>(null)
  const [pendingKeys, setPendingKeys] = useState<UnifiedKey[]>([])
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setPendingKeys((current) => current.filter((item) => !context.keys.some((k) => k.keyId === item.keyId)))
  }, [context.keys])

  const allKeys = useMemo(
    () => graphKeys(
      [...context.keys, ...pendingKeys.filter((item) => !context.keys.some((k) => k.keyId === item.keyId))],
      targets.flatMap((target) => target.rows),
    ),
    [context.keys, pendingKeys, targets],
  )

  const selectedKey = useMemo(
    () => (selectedKeyId ? allKeys.find((item) => item.keyId === selectedKeyId) ?? null : null),
    [allKeys, selectedKeyId],
  )

  useEffect(() => {
    if (selectedKeyId && !selectedKey) setSelectedKeyId(null)
  }, [selectedKeyId, selectedKey])
  useEffect(() => { setSelectedKeyId(null) }, [teamId])

  useEffect(() => {
    setReplaceOpen(false)
    setReplaceValue('')
    setInspectorError(null)
  }, [selectedKeyId])

  useEffect(() => {
    if (!contextMenu) return
    const close = (): void => setContextMenu(null)
    const onKey = (event: KeyboardEvent): void => { if (event.key === 'Escape') close() }
    document.addEventListener('pointerdown', close)
    document.addEventListener('keydown', onKey)
    window.addEventListener('scroll', close, true)
    return () => {
      document.removeEventListener('pointerdown', close)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('scroll', close, true)
    }
  }, [contextMenu])

  // Bidirectional filtering: first apply scope filter via groupKeyValues, then filter by key/team/linked-skill search.
  const groups = useMemo(() => {
    const filteredKeys = teamId ? keysForTeam(allKeys, teamId) : allKeys
    const baseGroups = groupKeyValues(filteredKeys, teamId ? [] : targets.flatMap((target) => target.envNames), '', source)
    const q = search.trim().toLocaleLowerCase()
    if (!q) return baseGroups
    return baseGroups.flatMap((group) => {
      const envMatch = group.envName.toLocaleLowerCase().includes(q)
      const declaringSkillMatch = targets.some(
        (target) => target.envNames.includes(group.envName)
          && `${target.skill.name} ${target.skill.displayName ?? ''}`.toLocaleLowerCase().includes(q),
      )
      const matchingValues = group.values.filter((item) => keyMatchesBidirectionalSearch(item, q, targets, teamNamesById))
      if (matchingValues.length > 0) return [{ envName: group.envName, values: matchingValues }]
      if (envMatch || declaringSkillMatch) return [group]
      return []
    })
  }, [allKeys, targets, source, search, teamNamesById, teamId])

  const openInspector = (keyId: string, tab: InspectorTab): void => {
    setSelectedKeyId(keyId)
    setInspectorTab(tab)
    setInspectorError(null)
  }

  const saveDraftValue = async (envName: string): Promise<void> => {
    const value = (drafts[envName] ?? '').trim()
    if (!value || draftBusy[envName] || disabled) return
    setDraftBusy((current) => ({ ...current, [envName]: true }))
    try {
      const created = await createUnifiedKey(context.space, context.accountUserId, {
        operationId: crypto.randomUUID(),
        envName,
        note: '',
        value,
      })
      setDrafts((current) => {
        const next = { ...current }
        delete next[envName]
        return next
      })
      setPendingKeys((current) => [...current, created])
      notifyEnvReadinessChanged()
      toast(t("Saved {envName}", { envName: envName }))
      onRefresh()
    } catch (error: unknown) {
      toast(keyError(error), 'error')
    } finally {
      setDraftBusy((current) => ({ ...current, [envName]: false }))
    }
  }

  const toggleSkillBinding = async (target: KeyGraphTarget, key: UnifiedKey, currentlyLinked: boolean): Promise<void> => {
    if (inspectorBusy || disabled) return
    const skillId = graphSkillId(target.skill)
    setInspectorBusy(true)
    setInspectorError(null)
    try {
      if (!keyContextCurrent(context)) throw new Error(t("Account or space switched. Return and retry."))
      if (currentlyLinked) {
        if (!canManageKeyPurpose(target.skill)) {
          throw new Error(t("Declared by skill author — switch to another key value instead of unlinking."))
        }
        const removed = await removeKeyDeclaration(context, skillId, key.envName)
        if (removed && removed.updated.id === target.skill.id) {
          useStore.getState().replaceSkill(target.skill.id, removed.updated)
        }
        toast(t("Unlinked {name}", { name: target.skill.name }))
      } else {
        if (!target.envNames.includes(key.envName)) {
          const snapshot = await readSkillEnvDeclaration(skillId)
          if (snapshot.state === 'invalid') throw new Error(t("Invalid SKILL.md env declaration."))
          if (!snapshot.entries.some((entry) => entry.key === key.envName)) {
            const updated = await declareSkillEnv(
              skillId,
              [...snapshot.entries, { key: key.envName, required: true }],
              snapshot.contentSha256,
            )
            if (updated.id === target.skill.id) useStore.getState().replaceSkill(target.skill.id, updated)
          }
        }
        const rows = await selectSkillKey(context.space, context.accountUserId, skillId, key.envName, key.keyId)
        const permission = rows.find((entry) => entry.envName === key.envName && entry.state === 'needs_consent')
        if (permission) setConsent({ skillId, row: permission, keyId: key.keyId })
        toast(t("Linked {envName} → {name}", { envName: key.envName, name: target.skill.name }))
      }
      notifyEnvReadinessChanged()
      onRefresh()
    } catch (error: unknown) {
      setInspectorError(keyError(error))
    } finally {
      setInspectorBusy(false)
    }
  }

  const toggleTeamShare = async (key: UnifiedKey, teamId: string, existingGrantId: string | null): Promise<void> => {
    if (inspectorBusy || disabled || !key.isOwner) return
    setInspectorBusy(true)
    setInspectorError(null)
    try {
      if (existingGrantId) {
        await unshareUnifiedKey(context.space, context.accountUserId, key.keyId, existingGrantId)
        toast(t("Stopped sharing key with team"))
      } else {
        await shareUnifiedKey(context.space, context.accountUserId, key.keyId, { teamId })
        toast(t("Shared key with team"))
      }
      onRefresh()
    } catch (error: unknown) {
      setInspectorError(keyError(error))
    } finally {
      setInspectorBusy(false)
    }
  }

  const submitReplaceSecret = async (key: UnifiedKey): Promise<void> => {
    const nextValue = replaceValue.trim()
    if (!nextValue || inspectorBusy || !canEditKey(key)) return
    setInspectorBusy(true)
    setInspectorError(null)
    try {
      await updateUnifiedKey(context.space, context.accountUserId, key.keyId, {
        expectedRevision: key.revision,
        value: nextValue,
      })
      setReplaceValue('')
      setReplaceOpen(false)
      notifyEnvReadinessChanged()
      toast(t("Updated secret for {envName}", { envName: key.envName }))
      onRefresh()
    } catch (error: unknown) {
      setInspectorError(keyError(error))
    } finally {
      setInspectorBusy(false)
    }
  }

  // 3-tier matcher for the active inspector key
  const inspectorTiers = useMemo(() => {
    if (!selectedKey) return { linked: [] as KeyGraphTarget[], needs: [] as KeyGraphTarget[], other: [] as KeyGraphTarget[] }
    const q = skillSearch.trim().toLocaleLowerCase()
    const matchesSearch = (target: KeyGraphTarget): boolean => (
      !q || `${target.skill.name} ${target.skill.displayName ?? ''}`.toLocaleLowerCase().includes(q)
    )
    const linked: KeyGraphTarget[] = []
    const needs: KeyGraphTarget[] = []
    const other: KeyGraphTarget[] = []
    for (const target of targets) {
      if (!target.skill.localPath || target.error || !matchesSearch(target)) continue
      const row = target.rows.find((entry) => entry.envName === selectedKey.envName)
      const activeKeyId = graphConnectionKeyId(row)
      if (activeKeyId === selectedKey.keyId) linked.push(target)
      else if (target.envNames.includes(selectedKey.envName)) needs.push(target)
      else if (canManageKeyPurpose(target.skill) && !selectedKey.keyId.startsWith('legacy-team:')) other.push(target)
    }
    return { linked, needs, other }
  }, [selectedKey, targets, skillSearch])

  const otherExpanded = otherOpen || skillSearch.trim().length > 0

  return (
    <div className="keys-vault-shell">
      <div className="keys-vault-main">
        {headerSlot}
        <MotionList className="keys-vault-list list-scroll" role="list" aria-label={t("Environment keys")} resetKey={JSON.stringify([search, source])} index={['all', 'owner', 'team'].indexOf(source)}>
          {groups.map(({ envName, values }) => {
            const declaringTargets = targets.filter((target) => target.envNames.includes(envName))
            const missingCount = declaringTargets.filter((target) => {
              const row = target.rows.find((entry) => entry.envName === envName)
              return !graphConnectionKeyId(row)
            }).length
            const purpose = graphPurpose(envName, targets).text || values.find((item) => item.note.trim())?.note.trim() || ''
            const hasDraft = envName in drafts
            return (
              <section
                key={envName}
                data-variable={envName}
                className={`kv-var-card${missingCount > 0 || values.length === 0 ? ' missing' : ''}`}
                role="listitem"
              >
                <div className="kv-var-head">
                  <span className="kv-var-icon"><Icon name="key-round" size={14} /></span>
                  <div className="kv-var-title">
                    <code>{envName}</code>
                    {purpose && <span className="kv-var-purpose" title={purpose}>{purpose}</span>}
                  </div>
                  {missingCount > 0 && (
                    <span className="kv-var-missing-pill">
                      <Icon name="warn" size={11} />
                      {missingCount} {t("missing")}
                    </span>
                  )}
                  <button
                    type="button"
                    className="kv-var-add"
                    disabled={disabled}
                    onClick={() => setDrafts((current) => (envName in current ? current : { ...current, [envName]: '' }))}
                  >
                    <Icon name="plus" size={12} />
                    {t("Value")}
                  </button>
                </div>

                {values.map((item) => {
                  const linked = linkedTargetsForKey(item.keyId, item.envName, targets)
                  const isSelected = selectedKeyId === item.keyId
                  const teamGrants = (item.grants ?? []).filter((grant) => Boolean(grant.team))
                  const teamSource = item.sources.find((src) => src.kind === 'team')
                  const ownerTeamName = teamGrants[0]?.team ? teamGrants[0].team.name || teamNamesById.get(teamGrants[0].team.id) || t("Team") : ''
                  const fromTeamLabel = teamSource && teamSource.kind === 'team'
                    ? `${teamSource.sharedBy?.displayName || item.owner.displayName} · ${teamSource.teamName}`
                    : item.owner.displayName
                  const peekText = linked.length > 0
                    ? linked.slice(0, 3).map((t) => t.skill.name).join(', ') + (linked.length > 3 ? ` +${linked.length - 3}` : '')
                    : t("No linked skills")

                  return (
                    <div
                      key={item.keyId}
                      id={`key-${item.keyId}`}
                      className="val-row"
                      onContextMenu={(event) => {
                        event.preventDefault()
                        setContextMenu({ key: item, x: event.clientX, y: event.clientY })
                      }}
                    >
                      <div
                        role="button"
                        tabIndex={0}
                        className={`val-cap${isSelected ? ' selected' : ''}${!item.isOwner ? ' from-team' : ''}`}
                        aria-pressed={isSelected}
                        aria-label={t("{envName}, {value2}, {length} linked skills", { envName: item.envName, value2: maskedValueLabel(item), length: linked.length })}
                        onClick={() => openInspector(item.keyId, 'skills')}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault()
                            openInspector(item.keyId, 'skills')
                          }
                        }}
                      >
                        {!item.isOwner && <Icon name="lock" size={13} className="val-cap-lock" />}
                        <span className="val-cap-mask">{maskedValueLabel(item)}</span>
                        {(item.tags?.length || item.syncState !== 'synced') ? (
                          <span className="val-cap-tags">
                            {item.syncState !== 'synced' && item.isOwner && <span className="val-cap-local">{t("Local")}</span>}
                            {(item.tags ?? []).map((tag) => <span key={tag} className="val-cap-tag">{tag}</span>)}
                          </span>
                        ) : null}

                        {item.isOwner ? (
                          teamGrants.length > 0 ? (
                            <button
                              type="button"
                              className="val-share-pill shared-out"
                              title={t("Manage team sharing")}
                              onClick={(event) => { event.stopPropagation(); openInspector(item.keyId, 'share') }}
                            >
                              <Icon name="arrow-up-right" size={11} />
                              {ownerTeamName}{teamGrants.length > 1 ? ` +${teamGrants.length - 1}` : ''}
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="val-share-pill private"
                              title={t("Share with a team")}
                              onClick={(event) => { event.stopPropagation(); openInspector(item.keyId, 'share') }}
                            >
                              <Icon name="arrow-up-right" size={11} />
                              {t("Share")}
                            </button>
                          )
                        ) : (
                          <span className="val-share-pill from-team" title={t("Read-only key from team")}>
                            <Icon name="arrow-down-left" size={11} />
                            {fromTeamLabel}
                          </span>
                        )}
                      </div>

                      <Tooltip content={peekText} className="val-count-wrap">
                        <button
                          type="button"
                          className={`val-count-btn${linked.length > 0 ? ' has-links' : ''}${isSelected && inspectorTab === 'skills' ? ' active' : ''}`}
                          aria-label={t("{length} linked skills — inspect {envName}", { length: linked.length, envName: item.envName })}
                          onClick={() => openInspector(item.keyId, 'skills')}
                        >
                          {linked.length}
                        </button>
                      </Tooltip>
                    </div>
                  )
                })}

                {(hasDraft || values.length === 0) && (
                  <form
                    className="kv-draft-row"
                    onSubmit={(event) => { event.preventDefault(); void saveDraftValue(envName) }}
                  >
                    <input
                      type="password"
                      className="kv-draft-input"
                      autoComplete="new-password"
                      aria-label={t("New value for {envName}", { envName: envName })}
                      placeholder={values.length === 0 ? t("Paste secret for {envName}, press Enter…", { envName: envName }) : t("Paste new value, press Enter…")}
                      disabled={disabled || Boolean(draftBusy[envName])}
                      value={drafts[envName] ?? ''}
                      onChange={(event) => setDrafts((current) => ({ ...current, [envName]: event.target.value }))}
                      onKeyDown={(event) => {
                        if (event.key === 'Escape' && hasDraft) {
                          setDrafts((current) => { const next = { ...current }; delete next[envName]; return next })
                        }
                      }}
                    />
                    {(drafts[envName] ?? '').trim().length > 0 && (
                      <button type="submit" className="btn btn-primary btn-sm" disabled={disabled || Boolean(draftBusy[envName])}>
                        {draftBusy[envName] ? t("Saving…") : t("Save")}
                      </button>
                    )}
                  </form>
                )}
              </section>
            )
          })}

          {!groups.length && !newVariables.length && (
            <EmptyState
              compact
              icon="key-round"
              copy={{
                title: allKeys.length || targets.length ? t("No matching keys") : t("No keys yet"),
                hint: disabled
                  ? t("Sign in or upgrade the server to manage account keys.")
                  : t("Add an environment variable key, then link it to your skills."),
              }}
            />
          )}

          {newVariables.map((id) => (
            <KeyNewVariableCard
              key={id}
              context={context}
              disabled={disabled}
              onCancel={() => onRemoveNew?.(id)}
              onDone={(created) => {
                setPendingKeys((current) => [...current.filter((item) => item.keyId !== created.keyId), created])
                onRemoveNew?.(id)
                onRefresh()
                openInspector(created.keyId, 'skills')
              }}
            />
          ))}

          <button type="button" className="key-add-card" disabled={disabled} onClick={onAdd}>
            <Icon name="plus" size={14} />
            {t("Add New Key")}
          </button>
        </MotionList>
      </div>

      {/* Unified Floating Right Key Inspector (Skills | Share) */}
      <aside
        className={`key-inspector-slot${selectedKey ? ' open' : ''}`}
        aria-label={t("Key Inspector")}
        aria-hidden={!selectedKey || undefined}
        ref={element => { if (element) element.inert = !selectedKey }}
      >
        <MotionPresence duration={220}>{selectedKey && (
          <div className="key-inspector">
            <div className="ki-head">
              <div className="ki-head-info">
                <code>{selectedKey.envName}</code>
                <span className="ki-head-mask">{maskedValueLabel(selectedKey)}</span>
              </div>
              <button
                type="button"
                className="ico-btn"
                aria-label={t("Close key inspector")}
                onClick={() => setSelectedKeyId(null)}
              >
                <Icon name="x" size={15} />
              </button>
            </div>

            <div className="ki-tabs">
              <SegmentedControl
                size="sm"
                aria-label={t("Key inspector section")}
                value={inspectorTab}
                onChange={setInspectorTab}
                options={[
                  { value: 'skills', label: t("Skills"), icon: 'layers', count: inspectorTiers.linked.length },
                  { value: 'share', label: t("Share"), icon: 'users', count: (selectedKey.grants ?? []).filter((g) => Boolean(g.team)).length },
                ]}
              />
            </div>

            <div key={`${selectedKey.keyId}:${inspectorTab}`} className="ki-body">
              {inspectorError && <div className="banner banner-error" role="alert">{inspectorError}</div>}

              {inspectorTab === 'skills' ? (
                <>
                  <label className="ki-search">
                    <Icon name="search" size={13} />
                    <input
                      aria-label={t("Search skills to link")}
                      placeholder={t("Search skills…")}
                      value={skillSearch}
                      onChange={(event) => setSkillSearch(event.target.value)}
                    />
                  </label>

                  {/* Tier 1: LINKED */}
                  <div className="ki-tier">
                    <div className="ki-tier-label">
                      <span>{t("Linked")}</span>
                      <span>{inspectorTiers.linked.length}</span>
                    </div>
                    {inspectorTiers.linked.length === 0 ? (
                      <p className="key-choose-empty">{t("Not linked to any local skill yet.")}</p>
                    ) : (
                      inspectorTiers.linked.map((target) => (
                        <div key={graphSkillId(target.skill)} className="ki-skill-row">
                          <div className="ki-skill-info">
                            <button
                              type="button"
                              className="ki-skill-name"
                              onClick={() => openKeySkill(graphSkillRef(target.skill))}
                            >
                              <span>{target.skill.name}</span>
                              <Icon name="arrow-up-right" size={11} />
                            </button>
                            {target.skill.displayName && <span className="ki-skill-sub">{target.skill.displayName}</span>}
                          </div>
                          <div className="ki-skill-actions">
                            <Switch
                              checked={true}
                              disabled={inspectorBusy || disabled || !canManageKeyPurpose(target.skill)}
                              aria-label={t("Unlink {name}", { name: target.skill.name })}
                              onChange={() => { void toggleSkillBinding(target, selectedKey, true) }}
                            />
                          </div>
                        </div>
                      ))
                    )}
                  </div>

                  {/* Tier 2: NEEDS {VAR} */}
                  {inspectorTiers.needs.length > 0 && (
                    <div className="ki-tier">
                      <div className="ki-tier-label">
                        <span>{t("Needs")} {selectedKey.envName}</span>
                        <span>{inspectorTiers.needs.length}</span>
                      </div>
                      {inspectorTiers.needs.map((target) => {
                        const row = target.rows.find((entry) => entry.envName === selectedKey.envName)
                        const usingOther = Boolean(graphConnectionKeyId(row))
                        return (
                          <div key={graphSkillId(target.skill)} className="ki-skill-row">
                            <div className="ki-skill-info">
                              <button
                                type="button"
                                className="ki-skill-name"
                                onClick={() => openKeySkill(graphSkillRef(target.skill))}
                              >
                                <span>{target.skill.name}</span>
                                <Icon name="arrow-up-right" size={11} />
                              </button>
                              <span className="ki-skill-sub">
                                {usingOther ? t("Using another value — switch") : t("Missing key value")}
                              </span>
                            </div>
                            <div className="ki-skill-actions">
                              <Switch
                                checked={false}
                                disabled={inspectorBusy || disabled}
                                aria-label={t("Link {envName} to {name}", { envName: selectedKey.envName, name: target.skill.name })}
                                onChange={() => { void toggleSkillBinding(target, selectedKey, false) }}
                              />
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}

                  {/* Tier 3: Other skills (collapsed by default, auto-expands during search) */}
                  {inspectorTiers.other.length > 0 && (
                    <div className="ki-tier">
                      <button
                        type="button"
                        className="ki-tier-toggle"
                        aria-expanded={otherExpanded}
                        onClick={() => setOtherOpen((open) => !open)}
                      >
                        <span>{t("Other skills (")}{inspectorTiers.other.length})</span>
                        <Icon name="chev" size={13} />
                      </button>
                      <div className={`ki-accordion${otherExpanded ? ' open' : ''}`} aria-hidden={!otherExpanded} ref={element => { if (element) element.inert = !otherExpanded }}>
                        <div className="ki-accordion-inner">
                          {inspectorTiers.other.map((target) => (
                            <div key={graphSkillId(target.skill)} className="ki-skill-row">
                              <div className="ki-skill-info">
                                <button
                                  type="button"
                                  className="ki-skill-name"
                                  onClick={() => openKeySkill(graphSkillRef(target.skill))}
                                >
                                  <span>{target.skill.name}</span>
                                </button>
                                <span className="ki-skill-sub">{t("Declares")} {selectedKey.envName} {t("on link")}</span>
                              </div>
                              <div className="ki-skill-actions">
                                <Switch
                                  checked={false}
                                  disabled={inspectorBusy || disabled}
                                  aria-label={t("Declare and link {envName} to {name}", { envName: selectedKey.envName, name: target.skill.name })}
                                  onChange={() => { void toggleSkillBinding(target, selectedKey, false) }}
                                />
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  )}
                </>
              ) : (
                <>
                  {!selectedKey.isOwner ? (
                    <div className="banner banner-info">
                      {t("Read-only key shared by")} <strong>{selectedKey.owner.displayName}</strong>{t(". You can link it to your local skills in the Skills tab.")}
                    </div>
                  ) : context.local || selectedKey.syncState !== 'synced' ? (
                    <div className="banner banner-info">
                      {t("Sync this key with a signed-in account to share it with teams.")}
                    </div>
                  ) : teams.length === 0 ? (
                    <p className="key-choose-empty">{t("Join or create a team to share this key.")}</p>
                  ) : (
                    teams.map((team) => {
                      const grant = (selectedKey.grants ?? []).find((entry) => entry.team?.id === team.id)
                      return (
                        <div key={team.id} className="ki-team-row">
                          <div className="ki-team-info">
                            <span className="ki-team-dot" style={{ background: team.color }} aria-hidden="true" />
                            <div>
                              <div className="ki-team-name">{team.name}</div>
                              <div className="ki-team-meta">{team.memberCount} {t("members")}</div>
                            </div>
                          </div>
                          <Switch
                            checked={Boolean(grant)}
                            disabled={inspectorBusy || disabled}
                            aria-label={t("Share {envName} with {name}", { envName: selectedKey.envName, name: team.name })}
                            onChange={() => { void toggleTeamShare(selectedKey, team.id, grant?.id ?? null) }}
                          />
                        </div>
                      )
                    })
                  )}
                </>
              )}
            </div>

            {canEditKey(selectedKey) && (
              <div className="ki-foot">
                {replaceOpen ? (
                  <form
                    className="ki-replace-form"
                    onSubmit={(event) => { event.preventDefault(); void submitReplaceSecret(selectedKey) }}
                  >
                    <input
                      type="password"
                      autoFocus
                      autoComplete="new-password"
                      aria-label={t("Replace secret for {envName}", { envName: selectedKey.envName })}
                      placeholder={t("Paste new secret value…")}
                      disabled={inspectorBusy}
                      value={replaceValue}
                      onChange={(event) => setReplaceValue(event.target.value)}
                    />
                    <div className="ki-foot-actions">
                      <button type="button" className="btn btn-ghost btn-sm" disabled={inspectorBusy} onClick={() => { setReplaceOpen(false); setReplaceValue('') }}>{t("Cancel")}</button>
                      <button type="submit" className="btn btn-primary btn-sm" disabled={inspectorBusy || !replaceValue.trim()}>{inspectorBusy ? t("Saving…") : t("Save Secret")}</button>
                    </div>
                  </form>
                ) : (
                  <div className="ki-foot-actions">
                    <button type="button" className="btn btn-soft btn-sm" disabled={disabled} onClick={() => setReplaceOpen(true)}>
                      <Icon name="pencil" size={13} />
                      {t("Replace Secret")}
                    </button>
                    <button type="button" className="btn btn-danger-soft btn-sm" disabled={disabled} onClick={() => onAction('delete', selectedKey)}>
                      <Icon name="trash" size={13} />
                      {t("Delete")}
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}</MotionPresence>
      </aside>

      <MotionPresence>{contextMenu && createPortal(
        <MotionSurface><div
          ref={menuRef}
          className="kv-context-menu"
          role="menu"
          aria-label={t("{envName} actions", { envName: contextMenu.key.envName })}
          style={{ left: Math.max(10, Math.min(contextMenu.x, window.innerWidth - 210)), top: Math.max(10, Math.min(contextMenu.y, window.innerHeight - 220)) }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <button type="button" role="menuitem" onClick={() => { openInspector(contextMenu.key.keyId, 'skills'); setContextMenu(null) }}>
            <Icon name="layers" size={14} />{t("Link Skills…")}
          </button>
          {contextMenu.key.isOwner && !context.local && contextMenu.key.syncState === 'synced' && (
            <button type="button" role="menuitem" onClick={() => { openInspector(contextMenu.key.keyId, 'share'); setContextMenu(null) }}>
              <Icon name="users" size={14} />{t("Share with Teams…")}
            </button>
          )}
          <button type="button" role="menuitem" onClick={() => {
            void navigator.clipboard.writeText(contextMenu.key.envName).then(() => toast(t("Variable name copied"))).catch(() => undefined)
            setContextMenu(null)
          }}>
            <Icon name="copy" size={14} />{t("Copy Variable Name")}
          </button>
          {canEditKey(contextMenu.key) && (
            <>
              <hr role="separator" />
              <button type="button" role="menuitem" onClick={() => { openInspector(contextMenu.key.keyId, 'share'); setReplaceOpen(true); setContextMenu(null) }}>
                <Icon name="pencil" size={14} />{t("Replace Secret")}
              </button>
              <button type="button" role="menuitem" className="danger" onClick={() => { onAction('delete', contextMenu.key); setContextMenu(null) }}>
                <Icon name="trash" size={14} />{t("Delete Key")}
              </button>
            </>
          )}
        </div></MotionSurface>,
        document.body,
      )}</MotionPresence>

      <MotionPresence>{consent && (
        <KeySelectionDialog
          context={context}
          skillId={consent.skillId}
          row={consent.row}
          initialKeyId={consent.keyId}
          onClose={() => setConsent(null)}
          onDone={() => { setConsent(null); onRefresh() }}
        />
      )}</MotionPresence>
    </div>
  )
}
