import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PrismaClient } from '@prisma/client'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const postgresUrl = process.env.SKILLHUB_PG_TEST_URL
const migration = '20261211000000_library_unnumbered_revisions'

describe.skipIf(!postgresUrl)('library revision upgrade (real migrate deploy over legacy data)', () => {
  const schema = `library_revisions_${randomUUID().replaceAll('-', '')}`
  const userId = randomUUID(), entryId = randomUUID(), receiptId = randomUUID(), cardSha256 = 'a'.repeat(64)
  let admin: PrismaClient, prisma: PrismaClient, directory: string

  function migrate(schemaPath: string, url: string): void {
    execFileSync(process.execPath, [fileURLToPath(new URL('../../node_modules/prisma/build/index.js', import.meta.url)), 'migrate', 'deploy', '--schema', schemaPath],
      { env: { ...process.env, DATABASE_URL: url }, stdio: 'pipe' })
  }

  beforeAll(async (): Promise<void> => {
    admin = new PrismaClient({ datasources: { db: { url: postgresUrl } } })
    await admin.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`)
    const url = new URL(postgresUrl!); url.searchParams.set('schema', schema)
    directory = mkdtempSync(join(tmpdir(), 'library-revision-upgrade-'))
    const migrations = fileURLToPath(new URL('../../prisma/migrations/', import.meta.url))
    cpSync(fileURLToPath(new URL('../../prisma/schema.prisma', import.meta.url)), join(directory, 'schema.prisma'))
    // The predecessor set is also the migration set shipped in v0.35.1.
    for (const name of readdirSync(migrations).filter(name => name < migration || name === 'migration_lock.toml')) {
      cpSync(join(migrations, name), join(directory, 'migrations', name), { recursive: true })
    }
    migrate(join(directory, 'schema.prisma'), url.toString())
    prisma = new PrismaClient({ datasources: { db: { url: url.toString() } } })
    await prisma.user.create({ data: { id: userId, email: `${userId}@example.invalid`, displayName: 'Migration fixture' } })
    await prisma.skillCard.create({ data: { sha256: cardSha256, contentHash: cardSha256, size: 1, storageKey: 'fixture' } })
    await prisma.libraryEntry.create({ data: { id: entryId, userId, cardSha256, name: 'legacy', requestDigest: 'legacy', versionHighWater: 10 } })
    await prisma.$executeRaw`INSERT INTO "library_entry_versions" ("id", "entryId", "label", "cardSha256") VALUES (${receiptId}, ${entryId}, '0.1.0', ${cardSha256})`
    await prisma.libraryEntry.update({ where: { id: entryId }, data: { currentVersionReceiptId: receiptId } })
    cpSync(join(migrations, migration), join(directory, 'migrations', migration), { recursive: true })
    migrate(join(directory, 'schema.prisma'), url.toString())
    migrate(join(directory, 'schema.prisma'), url.toString())
  }, 120_000)

  afterAll(async (): Promise<void> => {
    await prisma?.$disconnect()
    if (admin) { await admin.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); await admin.$disconnect() }
    if (directory) rmSync(directory, { recursive: true, force: true })
  })

  it('preserves numbered receipt identity and pointers while backfilling defaults', async (): Promise<void> => {
    expect(await prisma.libraryEntryVersion.findUniqueOrThrow({ where: { id: receiptId } })).toMatchObject({
      entryId, label: '0.1.0', cardSha256, source: 'local_edit', publishable: true, publishError: null, deviceLabel: null,
    })
    expect(await prisma.libraryEntry.findUniqueOrThrow({ where: { id: entryId } })).toMatchObject({ currentVersionReceiptId: receiptId, versionHighWater: 10 })
    expect(await prisma.$queryRaw<Array<{ applied: boolean }>>`SELECT EXISTS(SELECT 1 FROM "_prisma_migrations" WHERE migration_name = ${migration} AND finished_at IS NOT NULL AND rolled_back_at IS NULL) AS applied`).toEqual([{ applied: true }])
  })

  it('enforces the partial unique index for labels while admitting multiple null labels', async (): Promise<void> => {
    await expect(prisma.libraryEntryVersion.create({ data: { entryId, label: '0.1.0', cardSha256 } })).rejects.toMatchObject({ code: 'P2002' })
    await prisma.libraryEntryVersion.createMany({ data: [0, 1].map(() => ({ entryId, label: null, cardSha256 })) })
    expect(await prisma.libraryEntryVersion.count({ where: { entryId, label: null } })).toBe(2)
    const indexes = await prisma.$queryRaw<Array<{ indexdef: string }>>`SELECT indexdef FROM pg_indexes WHERE schemaname = ${schema} AND indexname = 'library_entry_versions_entryId_label_key'`
    expect(indexes[0]?.indexdef).toContain('WHERE (label IS NOT NULL)')
  })
})
