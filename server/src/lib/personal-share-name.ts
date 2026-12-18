/** A detached personal asset is tagged by its own immutable author ID. */
export function personalShareAssetName(skillId: string): string {
  return `skill-${skillId}`
}

export function sharedPackageName(skill: { id: string; name: string }, snapshotName?: string | null): string {
  return skill.name === personalShareAssetName(skill.id) && snapshotName ? snapshotName : skill.name
}
