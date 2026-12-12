import Fastify, { type FastifyInstance } from 'fastify'
import jwt from '@fastify/jwt'
import { PrismaClient } from '@prisma/client'
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const postgresUrl = process.env['SKILLHUB_PG_TEST_URL']
const issuer = 'https://account.example.test/realms/device-pg'
const subject = 'cli-device-727'
const email = 'device-727@example.test'
const describePostgres = postgresUrl ? describe : describe.skip

describePostgres('PostgreSQL device exchange with real signed token verification', () => {
  let prisma: PrismaClient
  let app: FastifyInstance
  let signingKey: CryptoKey
  let userId: string | undefined

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: postgresUrl } } })
    vi.doMock('../db.js', () => ({ db: prisma }))
    const actualConfig = await vi.importActual<typeof import('../config.js')>('../config.js')
    vi.doMock('../config.js', () => ({ config: {
      ...actualConfig.config, SKILLHUB_PROFILE: 'yitan-official', AUTH_MODE: 'yitan',
      YITAN_OIDC_ISSUER: issuer, YITAN_OIDC_DEVICE_ALLOWED_AZP: ['skillhub-cli'],
    } }))
    const pair = await generateKeyPair('RS256')
    signingKey = pair.privateKey
    const jwk = await exportJWK(pair.publicKey)
    const actual = await vi.importActual<typeof import('../lib/yitan-oidc.js')>('../lib/yitan-oidc.js')
    const verifier = actual.createYitanOidcVerifier({
      issuer, audience: 'skillhub-api', jwksUrl: 'https://unused.example.test/keys',
      allowedAuthorizedParties: ['skillhub-desktop', 'skillhub-web'], deviceAuthorizedParties: ['skillhub-cli'],
      clockToleranceSeconds: 0, maxTokenAgeSeconds: 600,
    }, createLocalJWKSet({ keys: [{ ...jwk, kid: 'device-pg', alg: 'RS256', use: 'sig' }] }))
    vi.doMock('../lib/yitan-oidc.js', () => ({ ...actual, verifyYitanTokenPair: verifier }))
    const { authRoutes } = await import('./auth.js')
    app = Fastify()
    await app.register(jwt, { secret: 'device-pg-jwt-secret-for-tests-only' })
    await app.register(authRoutes, { prefix: '/api/auth' })
    await app.ready()
    await prisma.oidcLogoutWatermark.deleteMany({ where: { issuer, subject } })
    await prisma.user.deleteMany({ where: { email } })
  })

  afterAll(async () => {
    if (app) await app.close()
    if (prisma) {
      if (userId) await prisma.user.deleteMany({ where: { id: userId } })
      await prisma.oidcLogoutWatermark.deleteMany({ where: { issuer, subject } })
      await prisma.$disconnect()
    }
    vi.doUnmock('../db.js'); vi.doUnmock('../config.js'); vi.doUnmock('../lib/yitan-oidc.js')
  })

  async function tokens(client: string, nonce?: string): Promise<{ accessToken: string; idToken: string }> {
    const now = Math.floor(Date.now() / 1000)
    const common = { iss: issuer, sub: subject, iat: now, exp: now + 300 }
    const sign = async (claims: Record<string, unknown>): Promise<string> => new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'device-pg' }).sign(signingKey)
    return {
      accessToken: await sign({ ...common, aud: 'skillhub-api', azp: client }),
      idToken: await sign({ ...common, aud: client, ...(nonce ? { nonce } : {}), email, email_verified: true, name: 'Device PG' }),
    }
  }

  it('refuses missing desktop nonce and unapproved clients before creating any account', async () => {
    for (const client of ['skillhub-desktop', 'unapproved-cli']) {
      const pair = await tokens(client)
      for (const payload of [pair, { ...pair, grantType: 'device_code' }]) {
        const response = await app.inject({ method: 'POST', url: '/api/auth/yitan/exchange', payload })
        expect([400, 401]).toContain(response.statusCode)
      }
    }
    expect(await prisma.user.count({ where: { email } })).toBe(0)
  })

  it('exchanges a dedicated device token, respects exact mapping, revocation and logout watermark', async () => {
    const pair = await tokens('skillhub-cli')
    const exchange = (): ReturnType<typeof app.inject> => app.inject({ method: 'POST', url: '/api/auth/yitan/exchange', payload: { ...pair, grantType: 'device_code' } })
    const first = await exchange()
    expect(first.statusCode).toBe(200)
    const session = first.json<{ token: string; user: { id: string } }>()
    userId = session.user.id
    expect((await prisma.externalIdentity.findUnique({ where: { issuer_subject: { issuer, subject } } }))?.userId).toBe(userId)
    const headers = { authorization: `Bearer ${session.token}` }
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers })).statusCode).toBe(200)
    expect((await app.inject({ method: 'POST', url: '/api/auth/logout-all', headers })).statusCode).toBe(204)
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers })).statusCode).toBe(401)
    // Portal logout and local product JWT revocation remain separate existing constraints.
    await prisma.oidcLogoutWatermark.create({ data: { issuer, subject, latestLogoutAt: new Date() } })
    const revoked = await exchange()
    expect(revoked.statusCode).toBe(401)
    expect(revoked.json()).toMatchObject({ error: 'YITAN_TOKEN_REVOKED' })
    expect(await prisma.user.count({ where: { email } })).toBe(1)
  })
})
