import Fastify, { type FastifyInstance } from 'fastify'
import sensible from '@fastify/sensible'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { config } from '../config.js'
import { registerRoutes } from '../register-routes.js'
import * as adminAccess from '../middleware/admin-agent.js'

const upsert = vi.hoisted(() => vi.fn())
vi.mock('../db.js', () => ({ db: {
  appReleaseDownloadMetric: { upsert },
  $transaction: vi.fn().mockResolvedValue(undefined),
} }))

function manifest(version: '0.36.2' | '0.36.3') {
  const targets = [['darwin', 'aarch64'], ['darwin', 'x86_64'], ['windows', 'x86_64']]
  if (version === '0.36.2') targets.push(['windows', 'aarch64'])
  const releases = targets.map(([target, arch]) => {
    const mac = target === 'darwin'
    const base = `https://downloads.example.org/v${version}/SkillHub_${version}_`
    const url = base + (mac ? arch + '.dmg' : arch === 'x86_64' ? 'x64-setup.exe' : 'arm64-setup.exe')
    return {
      target, arch, version, notes: '更新说明', pubDate: '2026-12-16T00:00:00Z',
      minimumSystemVersion: mac ? '11.0' : '10.0',
      installer: { kind: mac ? 'dmg' : 'nsis', url, sha256: 'a'.repeat(64), size: 1024 },
      updater: { url: mac ? base + arch + '.app.tar.gz' : url, signature: `fixture-${target}-${arch}` },
    }
  })
  return { schemaVersion: 2, releases }
}

describe.each(['yitan-official', 'selfhost'] as const)('desktop release compatibility (%s)', profile => {
  let app: FastifyInstance
  let directory: string
  const original = { SKILLHUB_PROFILE: config.SKILLHUB_PROFILE, APP_UPDATE_MANIFEST_PATH: config.APP_UPDATE_MANIFEST_PATH }
  const current = manifest('0.36.3')
  const latest = '/api/app-releases/latest'
  const arm = '?target=windows&arch=aarch64'

  beforeEach(async (): Promise<void> => {
    upsert.mockClear()
    directory = await mkdtemp(join(tmpdir(), 'skillhub-release-'))
    config.SKILLHUB_PROFILE = profile
    config.APP_UPDATE_MANIFEST_PATH = join(directory, 'current.json')
    await writeFile(config.APP_UPDATE_MANIFEST_PATH, JSON.stringify(current))
    app = Fastify()
    await app.register(sensible)
    vi.spyOn(adminAccess, 'createAdminAgentAccess').mockReturnValue({
      authenticate: async (request): Promise<void> => {
        request.verifiedAgentKey = { id: 'test', issuerAdminId: 'admin', scopes: ['ops:read'], lastUsedAt: null }
      },
      releaseSlot: async (): Promise<void> => {},
    })
    await registerRoutes(app, config)
  })

  afterEach(async (): Promise<void> => {
    vi.restoreAllMocks()
    Object.assign(config, original)
    await app.close()
    await rm(directory, { recursive: true, force: true })
  })

  it('returns empty 204 without redirect or metrics for missing Windows ARM', async (): Promise<void> => {
    for (const url of [
      ...['0.0.0', '0.36.1', '0.36.2', '0.36.3'].map(version => '/api/app-updates/windows/aarch64/' + version),
      latest + arm, latest + '/download' + arm,
    ]) {
      const response = await app.inject({ url })
      expect(response.statusCode, url).toBe(204)
      expect(response.body).toBe('')
      expect(response.headers.location).toBeUndefined()
      expect(response.headers['cache-control']).toBe('no-store')
    }
    expect(upsert).not.toHaveBeenCalled()
  })

  it.each(current.releases)('serves exact $target/$arch updater and installer', async (release): Promise<void> => {
    const { target, arch, version, installer, updater } = release
    const updates = `/api/app-updates/${target}/${arch}/`
    const query = `?target=${target}&arch=${arch}`
    const update = await app.inject({ url: updates + '0.36.2' })
    expect(update.statusCode).toBe(200)
    expect(update.json()).toEqual({ version, notes: release.notes, pub_date: release.pubDate, ...updater })
    for (const installed of [version, '1.0.0']) {
      expect((await app.inject({ url: updates + installed })).statusCode).toBe(204)
    }
    const metadata = await app.inject({ url: latest + query })
    expect(metadata.statusCode).toBe(200)
    expect(metadata.json()).toMatchObject({ target, arch, version, download: installer })
    expect(upsert).not.toHaveBeenCalled()
    const download = await app.inject({ url: latest + '/download' + query })
    expect(download.statusCode).toBe(307)
    expect(download.headers.location).toBe(installer.url)
    expect(upsert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      create: expect.objectContaining({ target, arch, version, count: 1 }),
    }))
    for (const response of [update, metadata, download]) expect(response.headers['cache-control']).toBe('no-store')
  })

  it('preserves defaults and lists only the three declared targets in official Admin', async (): Promise<void> => {
    for (const query of ['', '?arch=aarch64', '?target=darwin']) {
      expect((await app.inject({ url: latest + query })).json()).toMatchObject({ target: 'darwin', arch: 'aarch64' })
    }
    expect((await app.inject({ url: latest + '?target=windows' })).json()).toMatchObject({ target: 'windows', arch: 'x86_64' })
    const dmg = await app.inject({ url: latest + '/dmg' })
    expect(dmg.statusCode).toBe(307)
    expect(dmg.headers.location).toBe(current.releases[0].installer.url)
    const admin = await app.inject({ url: '/api/admin/v1/releases' })
    if (profile === 'selfhost') {
      expect(admin.statusCode).toBe(404)
      return
    }
    expect(admin.statusCode).toBe(200)
    expect(admin.json()).toMatchObject({ meta: { status: 'partial' }, data: { app: {
      status: 'declared',
      releases: current.releases.map(({ target, arch, version, pubDate, installer }) =>
        ({ target, arch, version, pubDate, installerSize: installer.size })),
    } } })
  })

  it('reads a restored four-target current without substituting x64', async (): Promise<void> => {
    const old = manifest('0.36.2')
    await writeFile(config.APP_UPDATE_MANIFEST_PATH, JSON.stringify(old))
    const { version, updater, installer } = old.releases[3]
    const updates = '/api/app-updates/windows/aarch64/'
    const update = await app.inject({ url: updates + '0.36.1' })
    expect(update.statusCode).toBe(200)
    expect(update.json()).toMatchObject({ version, ...updater })
    expect((await app.inject({ url: updates + version })).statusCode).toBe(204)
    const metadata = await app.inject({ url: latest + arm })
    expect(metadata.statusCode).toBe(200)
    expect(metadata.json()).toMatchObject({ version, download: installer })
    const download = await app.inject({ url: latest + '/download' + arm })
    expect(download.statusCode).toBe(307)
    expect(download.headers.location).toBe(installer.url)
  })

  it('rejects duplicate targets even when the row count is three', async (): Promise<void> => {
    const invalid = manifest('0.36.3')
    invalid.releases[1] = invalid.releases[0]
    await writeFile(config.APP_UPDATE_MANIFEST_PATH, JSON.stringify(invalid))
    for (const url of [latest, latest + '/download', '/api/app-updates/windows/x86_64/0.36.2']) {
      expect((await app.inject({ url })).statusCode).toBe(503)
    }
    expect(upsert).not.toHaveBeenCalled()
  })
})
