import { useId, type KeyboardEvent } from 'react'
import type { AvatarHistoryItem } from '../lib/api.js'
import type { SpaceHandle } from '../lib/tauri.js'
import { t } from '../lib/i18n.js'
import { SkillAvatarIcon } from './SkillAvatarIcon.js'

export default function AvatarHistoryRail({ items, space, selectedId, disabled, onSelect }: {
  items: readonly AvatarHistoryItem[]
  space: SpaceHandle | null
  selectedId: string | null
  disabled: boolean
  onSelect: (item: AvatarHistoryItem) => void
}) {
  const headingId = useId()
  if (items.length < 2) return null
  const focusChoice = (button: HTMLButtonElement): void => {
    button.focus({ preventScroll: true })
    button.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
  }
  const move = (event: KeyboardEvent<HTMLDivElement>): void => {
    const { key } = event
    if (disabled || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return
    const buttons = Array.from(event.currentTarget.querySelectorAll('button'))
    const index = buttons.findIndex(button => button === event.target)
    if (index === -1) return
    event.preventDefault()
    const next = key === 'Home' ? 0 : key === 'End' ? buttons.length - 1
      : (index + (key === 'ArrowLeft' ? -1 : 1) + buttons.length) % buttons.length
    onSelect(items[next])
    focusChoice(buttons[next])
  }
  return <section className="avatar-history">
    <h3 id={headingId}>{t('Avatar history')}</h3>
    <div className="avatar-history-track" role="radiogroup" aria-labelledby={headingId} onKeyDown={move}>
      {items.map((item, index) => {
        const label = item.current
          ? item.url === null ? t('Current avatar, default') : t('Current avatar')
          : item.url === null ? t('Default avatar') : t('Previous avatar {index}', { index })
        return <button key={item.id} className="avatar-history-choice" type="button" role="radio"
          aria-label={label} title={label} aria-checked={item.id === selectedId}
          tabIndex={item.id === (selectedId ?? items[0].id) ? 0 : -1} disabled={disabled}
          onClick={event => { onSelect(item); focusChoice(event.currentTarget) }}>
          <SkillAvatarIcon avatarUrl={item.url} instanceMedia={space} size={48} className="skill-av avatar-history-thumbnail" />
          {item.current && <span className="avatar-history-current" aria-hidden="true">{t('Current')}</span>}
        </button>
      })}
    </div>
  </section>
}
