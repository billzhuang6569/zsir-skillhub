export function findRunAt<T extends { at: number }>(records: readonly T[], at: number | undefined): T | undefined {
  return at === undefined ? undefined : records.find((record) => record.at === at)
}
