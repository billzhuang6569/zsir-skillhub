import { t } from './i18n.ts'
import type { DeploymentRow } from './deployments.js'

/** Prototype v2.3: only an explicit disable (state off + intent disabled) is labelled; a never-enabled Skill is just an off switch. */
export function deploymentBadge(row: DeploymentRow): string {
  switch (row.state) {
    case 'active': return t("Active")
    case 'missing_link': return t("Auto-repair")
    case 'unmanaged_conflict': return t("Unmanaged conflict · Resolve")
    case 'waiting_for_agent': return t("Waiting for agent")
    case 'pending_download': return t("Waiting to download")
    case 'projection_broken': return t("Projection broken · Rebuild")
    case 'disabled_residual': return t("Auto-repair")
    case 'off': return row.intent === 'disabled' ? t("Disabled") : ''
    default: return ''
  }
}
