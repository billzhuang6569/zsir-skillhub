export type ProjectionErrorCode = 'UNMANAGED_CONFLICT' | 'PROJECTION_BROKEN' | 'PROJECTION_THREE_WAY_CONFLICT' | 'NEEDS_CONSENT'
export function projectionErrorCode(error: unknown): ProjectionErrorCode | null {
  if (!error || typeof error !== 'object' || !('code' in error)) return null
  const code = error.code
  return code === 'UNMANAGED_CONFLICT' || code === 'PROJECTION_BROKEN' || code === 'PROJECTION_THREE_WAY_CONFLICT' || code === 'NEEDS_CONSENT' ? code : null
}
