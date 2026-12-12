import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Icon, type IconName } from './Icon.js'
import './SegmentedControl.css'

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

export type SegmentedOption<V extends string> = {
  value: V
  label: ReactNode
  /** Lucide icon shown before the label. */
  icon?: IconName
  /** Compact tabular counter after the label. */
  count?: number
  disabled?: boolean
}

type SegmentedControlProps<V extends string> = {
  options: readonly SegmentedOption<V>[]
  value: V
  onChange: (value: V) => void
  'aria-label': string
  /** `tablist` when switching panels, `radiogroup` for a setting. */
  mode?: 'tablist' | 'radiogroup'
  size?: 'md' | 'sm'
  className?: string
}

/**
 * Pearl & Obsidian v2 segmented control with physical gliding white pill indicator.
 * Arrow keys rove selection; the selected segment is the single tab stop.
 */
export function SegmentedControl<V extends string>({
  options,
  value,
  onChange,
  mode = 'tablist',
  size = 'md',
  className,
  ...aria
}: SegmentedControlProps<V>) {
  const buttons = useRef<Array<HTMLButtonElement | null>>([])
  const [glider, setGlider] = useState<{ left: number; width: number } | null>(null)
  const itemRole = mode === 'tablist' ? 'tab' : 'radio'
  const activeIndex = options.findIndex((option) => option.value === value)

  useIsomorphicLayoutEffect(() => {
    const target = activeIndex >= 0 ? buttons.current[activeIndex] : null
    if (!target || target.offsetWidth === 0) {
      setGlider(null)
      return
    }
    const update = () => setGlider({ left: target.offsetLeft, width: target.offsetWidth })
    update()
    // Counts and labels can change after an asynchronous library refresh.
    // Observe all segments because an earlier segment can move the active one.
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
    buttons.current.forEach((button) => { if (button) observer?.observe(button) })
    return () => observer?.disconnect()
  }, [activeIndex, options.length, size])

  const move = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const delta = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0
    if (delta === 0) return
    event.preventDefault()
    const enabled = options.map((option, i) => (option.disabled ? -1 : i)).filter((i) => i >= 0)
    const position = enabled.indexOf(index)
    const next = enabled[(position + delta + enabled.length) % enabled.length]
    if (next === undefined) return
    const option = options[next]
    if (!option) return
    onChange(option.value)
    buttons.current[next]?.focus()
  }

  const classes = ['ui-seg', size === 'sm' ? 'ui-seg-sm' : '', glider ? 'ui-seg-gliding' : '', className].filter(Boolean).join(' ')
  return (
    <div className={classes} role={mode} aria-label={aria['aria-label']}>
      {glider && (
        <span
          className="ui-seg-glider"
          aria-hidden="true"
          style={{ width: `${glider.width}px`, transform: `translateX(${glider.left - 3}px)` }}
        />
      )}
      {options.map((option, index) => {
        const selected = option.value === value
        return (
          <button
            key={option.value}
            ref={(element) => { buttons.current[index] = element }}
            type="button"
            role={itemRole}
            className={`ui-seg-item${selected ? ' ui-seg-on' : ''}`}
            aria-selected={itemRole === 'tab' ? selected : undefined}
            aria-checked={itemRole === 'radio' ? selected : undefined}
            tabIndex={selected ? 0 : -1}
            disabled={option.disabled}
            onClick={() => onChange(option.value)}
            onKeyDown={(event) => move(event, index)}
          >
            {option.icon && <Icon name={option.icon} size={size === 'sm' ? 13 : 14} />}
            <span className="ui-seg-label">{option.label}</span>
            {option.count !== undefined && <span className="ui-seg-count">{option.count}</span>}
          </button>
        )
      })}
    </div>
  )
}
