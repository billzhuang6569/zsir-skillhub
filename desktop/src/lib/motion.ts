export const STAGGER_LIMIT = 8
export const STAGGER_STEP_MS = 30

export function staggerDelay(index: number): number | null {
  return index >= 0 && index < STAGGER_LIMIT ? index * STAGGER_STEP_MS : null
}

export function tabEnterClass(previous: number, next: number): string {
  return next === previous ? '' : next > previous ? 'tab-enter-r' : 'tab-enter-l'
}
