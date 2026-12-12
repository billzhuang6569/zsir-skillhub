import { useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { t, useI18n } from '../lib/i18n.js'
import type { UnmanagedSkill } from '../lib/tauri.js'
import { openAgentSkillDir, openSkillDir } from '../lib/tauri.js'
import { userMessage } from '../lib/user-message.js'
import { Icon } from './Icon.js'
import AnchoredPopover from './AnchoredPopover.js'
import { toast } from './Toast.js'

export default function UnmanagedMenu({ skill, x, y, count, onImport, onIgnore, onClose }: { skill: UnmanagedSkill; x: number; y: number; count: number; onImport: () => void; onIgnore: () => void; onClose: () => void }) {
  useI18n()
  const anchor = useRef<HTMLSpanElement>(null), menu = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => { const target = document.activeElement; menu.current?.querySelector<HTMLButtonElement>('button')?.focus(); return () => { if (target instanceof HTMLElement && target.isConnected) target.focus({ preventScroll: true }) } }, [])
  const run = async (action: () => Promise<void>): Promise<void> => { try { await action() } catch (error: unknown) { toast(userMessage(error), 'error') } finally { onClose() } }
  return <>{createPortal(<span ref={anchor} style={{ position: 'fixed', left: x, top: y, width: 0, height: 0, pointerEvents: 'none' }} />, document.body)}
    <AnchoredPopover anchor={anchor} className="taxonomy-popover unmanaged-menu" onClose={onClose}><div ref={menu} role="menu" aria-label={t('{name} actions', { name: skill.name })} onKeyDown={event => {
      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) { event.preventDefault(); const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')); const index = items.indexOf(document.activeElement as HTMLButtonElement); items[event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus() }
      if (event.key === 'Tab') { event.preventDefault(); onClose() }
    }}>
      <button type="button" role="menuitem" onClick={() => { onImport(); onClose() }}><Icon name="import" size={14} />{count > 1 ? t('Import selected {count}', { count }) : t('Import to SkillHub')}</button>
      <button type="button" role="menuitem" disabled={!skill.managedSkillId && !skill.sources.length} onClick={() => void run(async () => { const source = skill.sources[0]; if (skill.managedSkillId) await openSkillDir(skill.managedSkillId); else if (source) await openAgentSkillDir(source.agentKey, source.entryName, source.group) })}><Icon name="folder" size={14} />{t('Open enclosing folder')}</button>
      <button type="button" role="menuitem" onClick={() => void run(async () => { await navigator.clipboard.writeText(skill.localPath); toast(t('Path copied')) })}><Icon name="copy" size={14} />{t('Copy full path')}</button>
      <hr /><button type="button" role="menuitem" className="danger" onClick={() => { onIgnore(); onClose() }}><Icon name="ban" size={14} />{t('Ignore this item')}</button>
    </div></AnchoredPopover>
  </>
}
