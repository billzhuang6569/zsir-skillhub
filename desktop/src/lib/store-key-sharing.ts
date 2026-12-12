import type { SkillEnvSourcePolicyRow, VaultKey } from './tauri.ts'

export type LinkedStoreKey = { id: string; key: string; env: string; variant: string | null; label: string | null }

/** Match the Skill's effective personal binding, never merely a declared ENV name. */
export function linkedStoreKeys(rows: readonly SkillEnvSourcePolicyRow[], vault: readonly VaultKey[]): LinkedStoreKey[] {
  const result = new Map<string, LinkedStoreKey>()
  for (const row of rows) {
    const resolution = row.resolution
    let key: VaultKey | undefined
    if (resolution) {
      if (resolution.state !== 'configured' && resolution.state !== 'needs_consent') continue
      key = vault.find(item => item.keyId === resolution.keyId)
    } else {
      const source = row.effective ?? row.selected
      if (!row.valid || row.source !== 'vault' || !source || !['personal', 'personalVariant'].includes(source.kind)) continue
      key = vault.find(item => (item.key === row.key || item.aliases.includes(row.key)) && (item.variant ?? null) === (row.selectedVariant ?? null))
    }
    if (!key) continue
    const id = key.keyId ?? JSON.stringify([key.key, key.variant ?? null])
    result.set(id, { id, key: key.key, env: row.key, variant: key.variant ?? null, label: key.label ?? null })
  }
  return [...result.values()]
}
