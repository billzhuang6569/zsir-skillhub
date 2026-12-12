import type { Prisma } from '@prisma/client'

// Callers hold the Skill or Team mutation lock. Grants deliberately survive.
export async function closeChangeProposals(
  transaction: Prisma.TransactionClient,
  where: Prisma.SkillChangeProposalWhereInput,
): Promise<void> {
  await transaction.skillChangeProposal.updateMany({
    where: { ...where, status: 'open' },
    data: { status: 'closed', resolvedAt: new Date() },
  })
}
