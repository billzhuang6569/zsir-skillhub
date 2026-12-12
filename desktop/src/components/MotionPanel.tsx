import { useState, type HTMLAttributes } from 'react'
import { tabEnterClass } from '../lib/motion.js'

/** Remember the order that produced this render; no frame loop or remount. */
export function useTabEntry(index: number): { index: number; className: string; phase: boolean } {
  const [entry, setEntry] = useState({ index, className: '', phase: false })
  let current = entry
  if (entry.index !== index) {
    current = { index, className: tabEnterClass(entry.index, index), phase: !entry.phase }
    setEntry(current)
  }
  return current
}

export default function MotionPanel({ index, children, className = '', ...props }: HTMLAttributes<HTMLDivElement> & { index: number }) {
  const entry = useTabEntry(index)
  return <div {...props} data-motion-phase={entry.phase} className={`${className} ${entry.className}`}>{children}</div>
}
