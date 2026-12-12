import { t } from './i18n.ts'
import type { InstanceAiDraft, InstanceAiPolicy, InstanceAiSettings, AnalysisPreview, InstanceMember, InstanceOverview } from './api.js'

export const AI_PROTOCOLS = [
  { value: 'openai', get label() { return t("OpenAI compatible") } }, { value: 'anthropic', get label() { return t("Anthropic") } }, { value: 'openai-responses', get label() { return t("OpenAI Responses") } },
] as const
export type AiForm = InstanceAiDraft & InstanceAiPolicy & { replacingKey: boolean; draftToken: string | null }
export function aiForm(settings: InstanceAiSettings): AiForm {
  return { protocol: settings.protocol ?? 'openai', baseUrl: settings.baseUrl ?? '', model: settings.model ?? '',
    apiKey: '', replacingKey: settings.source === 'none', limits: settings.limits, allowedPrivateHosts: settings.allowedPrivateHosts, draftToken: null }
}
export function changeAiForm(form: AiForm, change: Partial<AiForm>): AiForm {
  return { ...form, ...change, draftToken: null }
}
export function aiDraft(form: AiForm): InstanceAiDraft {
  return { protocol: form.protocol, baseUrl: form.baseUrl, model: form.model, ...(form.replacingKey && form.apiKey ? { apiKey: form.apiKey } : {}) }
}
export function canSaveAi(form: AiForm, busy: boolean): boolean { return !busy && Boolean(form.draftToken) }
export function maskedAiKey(last4: string | null): string { return last4 ? t("•••• {last4} (last 4 digits)", { last4: last4 }) : '•••• Saved' }
export const INSTANCE_ERRORS: Record<string, string> = {
  get INVALID_REQUEST() { return t("Check your inputs and daily limit (0–100,000).") }, get INVALID_BASE_URL() { return t("Enter a valid API URL without credentials, query parameters, or a fragment.") },
  get INVALID_ALLOWED_HOST() { return t("The allowlist accepts only host or host:port, not URLs, wildcards, or network ranges.") }, get API_KEY_REQUIRED() { return t("Enter an API key.") },
  get TEST_REQUIRED() { return t("Settings changed or the test expired. Test again before saving.") }, get ENV_OVERRIDE() { return t("Configured by server environment variables. Edit the server configuration to change it.") },
  get SSRF_BLOCKED() { return t("The server blocked this address. For a trusted private service, add its host or host:port to the private network allowlist and test again.") },
  get AI_REDIRECT_BLOCKED() { return t("The API redirected the request. Enter the final API URL.") }, get AI_PROVIDER_ERROR() { return t("AI request failed. Check the key, model, and provider quota.") },
  get AI_INVALID_RESPONSE() { return t("Invalid AI response. Check the protocol and model.") }, get AI_RESPONSE_TOO_LARGE() { return t("AI response is too large. Try another model or API.") },
  get AI_NETWORK_ERROR() { return t("The server cannot connect to the AI service. Check the URL and network.") }, get AI_TIMEOUT() { return t("AI request timed out. Try again later.") },
  get AI_DRAFT_CAPACITY() { return t("Too many unsaved tests. Try again later.") }, get INSTANCE_SETTINGS_UNAVAILABLE() { return t("Cannot read or save instance settings. Check the server configuration and try again.") },
  get AI_INSTANCE_DAILY_LIMIT() { return t("The instance has reached its daily AI limit.") }, get AI_USER_DAILY_LIMIT() { return t("You have reached your daily AI limit.") }, get AI_RATE_LIMIT() { return t("Too many requests. Try again later.") }, get AI_BUSY() { return t("The AI service is busy. Try again later.") },
  get CONFIRMATION_REQUIRED() { return t("Preview and confirm the analysis scope and cost first.") }, get AI_NOT_CONFIGURED() { return t("AI is not configured for this instance. Contact an administrator.") }, get BATCH_RUNNING() { return t("An analysis batch is already running. Wait for it to finish.") },
  get BATCH_CAPACITY() { return t("Too many analysis jobs. Try again later.") }, get BATCH_NOT_FOUND() { return t("The batch no longer exists; the server may have restarted. Check the results before analyzing again.") },
  get LAST_ADMIN() { return t("At least one administrator must remain. You cannot demote the last administrator.") }, get ADMIN_REQUIRED() { return t("Only instance administrators can do this.") }, get MEMBER_NOT_FOUND() { return t("Member no longer exists. Refresh the page.") },
  get INVITE_CODE_REQUIRED() { return t("Click “Generate another” to create an invite code first.") }, get REGISTRATION_CLOSED() { return t("Registration is closed for this instance.") },
}
export function instanceError(error: unknown): string {
  const failure = error as { code?: string; status?: number; kind?: string } | null
  if (failure?.code && typeof INSTANCE_ERRORS[failure.code] === 'string') return INSTANCE_ERRORS[failure.code]
  if (failure?.status === 403) return t("Only instance administrators can do this.")
  if (failure?.status === 401) return t("Your session has expired. Sign in again.")
  if (failure?.kind === 'aborted') return t("The space or account changed. This operation was stopped.")
  return t("Operation failed. Check your connection and try again.")
}
export function analysisConfirmation(preview: AnalysisPreview): string {
  return t("{total} Skills total; {eligible} eligible, {coverable} covered this time. Remaining today: {instance} for the instance, {user} for you. Analysis may incur costs and will not overwrite tags you edited manually.", { total: preview.total, eligible: preview.eligible, coverable: preview.coverable, instance: preview.remaining.instance, user: preview.remaining.user })
}
export function lastAdministrator(member: InstanceMember, members: InstanceMember[]): boolean {
  return member.role === 'admin' && members.filter(item => item.role === 'admin').length <= 1
}
export function isServerUnanalysed(profile: string, status: string | undefined): boolean {
  return profile === 'selfhost' && status === 'unanalysed'
}
export function instanceIsLoopback(baseUrl: string): boolean {
  const host = new URL(baseUrl).hostname
  return host === 'localhost' || host === '[::1]' || /^127\./.test(host)
}
export function instanceSummary(overview: InstanceOverview): string {
  const address = overview.addresses.primary.baseUrl
  const deployment = instanceIsLoopback(address) ? t("Local deployment") : t("Server deployment")
  const storage = overview.storage.provider === 'builtin' ? t("Local directory storage") : t("{provider} storage", { provider: overview.storage.provider })
  return t("{memberCount} members · {deployment} ({address}) · {storage} · Server {server}", { memberCount: overview.memberCount, deployment: deployment, address: address, storage: storage, server: overview.version.server })
}
