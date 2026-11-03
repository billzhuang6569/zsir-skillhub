import { useEffect, useRef, useState } from 'react'
import { apiInstanceHealth, apiInstanceOverview, sameSpace, type ApiHealth } from '../lib/api.js'
import { fetchPublicReleaseHistory, publicReleaseHistoryStatus, type SpaceHandle } from '../lib/tauri.js'
import { evaluateServerUpdate, serverBlock, shouldAutoRefresh, upgradeTemplate, SERVER_UPDATE_AUTO_KEY, type PublicReleaseHistory, type UpdateStatus } from '../lib/server-update.js'
import { useStore } from '../store/index.js'
import DocHelp from './DocHelp.js'
import { Switch } from './Switch.js'
import { Icon } from './Icon.js'

const STATUS: Record<UpdateStatus, string> = { unchecked: '尚未检查', checking: '正在检查…', update_available: '有 Server 更新', up_to_date: '版本号已是最新', unavailable: '暂时无法检查，请稍后重试或查看手动升级指南', unrecognized_version: '无法按公开稳定版比较；请人工核对，不建议降级' }
const COMPATIBILITY = { supported: '标准发行版的版本路径受支持', requires_intermediate: '需要分段升级', unsupported: '当前版本低于支持基线', unknown: '升级路径信息不足，请人工核对' }
const EMPTY: PublicReleaseHistory = { history: null, checkedAt: null, stale: false, retryAt: null }
function time(value: number | null): string { return value === null ? '尚未检查' : new Date(value).toLocaleString('zh-CN') }
function autoPreference(): boolean { try { return localStorage.getItem(SERVER_UPDATE_AUTO_KEY) !== 'false' } catch { return false } }

export default function ServerUpdatePanel({ space, onPermissionLost, focusOnMount = false, focusNonce = 0 }: { space: SpaceHandle; onPermissionLost: () => void; focusOnMount?: boolean; focusNonce?: number }) {
  const userId = useStore(state => state.currentUser?.id)
  const [health, setHealth] = useState<{ value: ApiHealth; checkedAt: number } | null>(null)
  const [healthFresh, setHealthFresh] = useState(false)
  const [snapshot, setSnapshot] = useState(EMPTY)
  const [checking, setChecking] = useState(false)
  const [failed, setFailed] = useState(false)
  const [automatic, setAutomatic] = useState(autoPreference)
  const [expanded, setExpanded] = useState(false)
  const [guide, setGuide] = useState(false)
  const [copyMessage, setCopyMessage] = useState('')
  const [checkMessage, setCheckMessage] = useState('')
  const alive = useRef(false)
  const running = useRef(false)
  const section = useRef<HTMLElement>(null)
  const current = (): boolean => alive.current && sameSpace(space, useStore.getState().activeSpace) && useStore.getState().currentUser?.id === userId && useStore.getState().currentUser?.marketplaceRole === 'admin'
  const check = async (manual: boolean): Promise<void> => {
    if (running.current || !current()) return
    running.current = true; setChecking(true); setFailed(false); setHealthFresh(false); setGuide(false); setCheckMessage('')
    try {
      // Role caches never grant access. Revalidate before health and public-network work.
      await apiInstanceOverview(space)
      if (!current()) return
      const value = await apiInstanceHealth(space)
      if (!current()) return
      if (value.profile !== 'selfhost' || value.status !== 'ok' || typeof value.version !== 'string' || !value.instance?.id || !value.instance.publicKey) throw new Error('实例信息不完整')
      const pinned = useStore.getState().serverInfo?.instance
      if (pinned && (value.instance.id !== pinned.id || value.instance.publicKey !== pinned.publicKey)) throw new Error('实例身份已变化')
      setHealth({ value, checkedAt: Date.now() }); setHealthFresh(true)
      let publicRecords = await publicReleaseHistoryStatus()
      if (!current()) return
      const previousCheck = publicRecords.checkedAt
      if (manual || shouldAutoRefresh(publicRecords.checkedAt, automatic)) publicRecords = await fetchPublicReleaseHistory()
      if (current()) {
        setSnapshot(publicRecords); setFailed(publicRecords.stale)
        if (manual && !publicRecords.stale && publicRecords.checkedAt !== null && publicRecords.checkedAt === previousCheck) setCheckMessage(`已在 ${time(publicRecords.checkedAt)} 检查过，当前使用这次记录。`)
      }
    } catch (failure: unknown) {
      if (!current()) return
      setHealthFresh(false); setFailed(true)
      if ((failure as { status?: number })?.status === 403 || (failure as { status?: number })?.status === 401) onPermissionLost()
    } finally { running.current = false; if (current()) setChecking(false) }
  }
  useEffect(() => {
    alive.current = true
    if (!focusOnMount) void check(false)
    return () => { alive.current = false }
  }, [])
  useEffect(() => {
    if (focusOnMount) { section.current?.focus(); section.current?.scrollIntoView({ block: 'start' }) }
  }, [focusOnMount, focusNonce])
  const result = snapshot.history && health ? evaluateServerUpdate(snapshot.history, health.value.version!, health.value.buildId ?? null) : null
  const fresh = healthFresh && !snapshot.stale && !failed && !checking && snapshot.checkedAt !== null && Date.now() - snapshot.checkedAt <= 24 * 60 * 60 * 1000
  const status: UpdateStatus = checking ? 'checking' : failed ? 'unavailable' : !fresh || !result ? 'unchecked' : result.status
  const template = fresh && result?.directTemplateAllowed && result.target ? upgradeTemplate(result.target.version) : null
  return <section id="instance-server-update" ref={section} tabIndex={-1} aria-labelledby="server-update-title" className="server-update-section">
    <p className="settings-label" id="server-update-title">Server 更新 <DocHelp topic="backup" variant="section" label="手动升级指南" /></p>
    <div className="settings-group instance-panel" aria-busy={checking}>
      <div className="settings-row"><b>当前实例</b><code>{health?.value.instance?.id ?? '等待核验'}</code></div>
      <div className="settings-row"><b>当前版本</b><span><code>{health?.value.version ?? '尚未读取'}</code>{health && !healthFresh && '（旧信息）'}</span></div>
      <div className="settings-row"><b>实例读取时间</b><span>{time(health?.checkedAt ?? null)}</span></div>
      <div className="settings-row"><b>发布记录检查时间</b><span>{time(snapshot.checkedAt)}{snapshot.stale && '（旧记录）'}</span></div>
      <p role="status" className="inline-status">{STATUS[status]}</p>
      {fresh && result?.currentWithdrawn && <p className="banner banner-warn"><Icon name="circle-alert" size={16} />当前版本已撤回，请核对受支持的替代版本。</p>}
      {result?.target && <>
        <div className="settings-row"><b>最新公开 Server</b><span><code>{result.target.version}</code> · {result.target.releasedAt ?? '发布日期未记录'}</span></div>
        {fresh && status === 'update_available' && <div className="settings-row"><b>版本路径</b><span>{COMPATIBILITY[result.compatibility]}</span></div>}
        {fresh && result.pathAvailable && result.requiredIntermediateVersions.length > 0 && <div className="settings-row"><b>必经版本</b><code>{result.requiredIntermediateVersions.join(' → ')} → {result.target.version}</code></div>}
        {fresh && result.status === 'update_available' && <>
          {!result.intervalNotesComplete && <p className="banner banner-warn"><Icon name="circle-alert" size={16} />区间说明不完整，请逐版核对迁移与人工步骤。</p>}
          <div className="settings-row"><b>数据库迁移</b><span>{result.migrationRequired ? '区间内包含迁移' : result.intervalNotesComplete ? '区间内无迁移' : '尚未确认'}</span></div>
          <button type="button" className="btn btn-soft" aria-expanded={expanded} aria-controls="server-update-changes" onClick={() => setExpanded(!expanded)}>{expanded ? '收起区间变化' : '查看区间变化'}</button>
          {expanded && <div id="server-update-changes">{result.interval.map(release => <div key={release.version} className="server-update-release"><b><code>{release.version}</code> · {release.releasedAt ?? '日期未记录'}{serverBlock(release)?.withdrawn && '（已撤回）'}</b><ul>{(serverBlock(release)?.serverHighlights ?? ['此版本的 Server 说明未知']).map((line, i) => <li key={i}>{line}</li>)}</ul></div>)}</div>}
        </>}
      </>}
      {fresh && result && <p className="connection-caption">{result.buildIdStatus === 'matched' ? '构建摘要与当前版本的公开标准版一致。' : result.buildIdStatus === 'different' ? '构建内容与公开标准版不同，请确认本地修改。换行、定制代码或构建条件都可能造成差异。' : '当前构建来源无法核对。'} 版本路径仅针对标准发行版，未验证定制构建与主机环境。</p>}
      <div className="settings-row"><div className="settings-row-info"><b id="server-update-auto-label">进入页面时自动检查</b><span>仅在发布记录超过 24 小时或从未检查时访问官网；会暴露本机网络出口 IP。</span></div><Switch aria-labelledby="server-update-auto-label" checked={automatic} onChange={value => { try { localStorage.setItem(SERVER_UPDATE_AUTO_KEY, String(value)); setAutomatic(value) } catch { setCopyMessage('偏好未能保存，请检查本机存储权限。') } }} /></div>
      <div className="instance-actions"><button type="button" className="btn btn-primary" disabled={checking} onClick={() => void check(true)}>{checking ? '正在检查…' : '检查更新'}</button><button type="button" className="btn btn-soft" aria-expanded={guide} aria-controls="server-upgrade-guide" onClick={() => setGuide(!guide)}>查看升级指引</button></div>
      {checkMessage && <p role="status">{checkMessage}</p>}
      {snapshot.retryAt !== null && (snapshot.stale || checking) && <p className="connection-caption">重复检查受冷却与失败退避限制；可再次请求时间：{time(snapshot.retryAt)}</p>}
      {guide && <div id="server-upgrade-guide" className="server-update-guide">
        <p>请在服务器的原安装仓库操作。先核对本地修改、备份空间与维护窗口；升级会停机，备份失败会停止。APP 不执行升级。</p>
        {fresh && result?.manualSteps.length ? <><b>先处理以下人工步骤</b><ul>{result.manualSteps.map((step, i) => <li key={i}>{step}</li>)}</ul></> : null}
        {template ? <><pre><code>{template}</code></pre><button type="button" className="btn btn-soft" onClick={() => void navigator.clipboard.writeText(template).then(() => setCopyMessage('升级命令已复制'), () => setCopyMessage('复制失败，请手动选择命令'))}>复制升级命令</button></> : <p>请先检查当前实例与公开记录，核对目标和各必经版本的支持下限、迁移及人工步骤，逐段按公开指南操作。当前不提供直达目标的完整命令。</p>}
        <p>原升级脚本不会拉取 Git 源码；命令链任一步失败都应停止。不要执行 reset --hard，不删除 .env 或重建 KEK，不执行 down -v。备份、恢复文件和口令分开保管；迁移后不能只回退镜像，应在空环境恢复完整备份。升级后重新读取健康状态，并用原账号验收真实业务。定制部署需自行适配。</p>
        <DocHelp topic="backup" label="打开备份、恢复与升级指南" />
      </div>}
      {copyMessage && <p role="status">{copyMessage}</p>}
    </div>
  </section>
}
