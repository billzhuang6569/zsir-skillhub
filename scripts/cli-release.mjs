#!/usr/bin/env node
// Independent Ed25519 protocol. Never shares the APP updater's keys or API.
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const platforms = ['linux-x86_64', 'linux-aarch64']
export function validateManifest(m) {
  if (m?.schemaVersion !== 1 || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(m.version) ||
      !['stable', 'preview'].includes(m.channel) || !/^\d+\.\d+$/.test(m.minGlibc) ||
      !/^[A-Za-z0-9._-]{1,64}$/.test(m.publicKeyVersion) ||
      typeof m.publishedAt !== 'string' || !Number.isFinite(Date.parse(m.publishedAt)) ||
      Object.keys(m.artifacts ?? {}).sort().join() !== [...platforms].sort().join()) throw new Error('Invalid CLI manifest')
  for (const [platform, a] of Object.entries(m.artifacts)) {
    const url = new URL(a.url)
    if (url.protocol !== 'https:' || url.username || url.password || url.hash ||
        !/^[A-Za-z0-9._-]+$/.test(a.filename) || !a.filename.includes(platform) ||
        basename(url.pathname) !== a.filename || !Number.isSafeInteger(a.size) || a.size <= 0 || a.size > 512 * 1024 * 1024 ||
        !/^[a-f0-9]{64}$/.test(a.sha256) || !/^[A-Za-z0-9+/]{86}==$/.test(a.signature)) throw new Error(`Invalid artifact: ${platform}`)
    const n = a.notices, noticesUrl = new URL(n?.url)
    if (noticesUrl.protocol !== 'https:' || noticesUrl.username || noticesUrl.password || noticesUrl.hash ||
        !Number.isSafeInteger(n.size) || n.size <= 0 || n.size > 8 * 1024 * 1024 || !/^[a-f0-9]{64}$/.test(n.sha256)) throw new Error(`Invalid notices: ${platform}`)
  }
  return m
}
export function assertElf(bytes, platform) {
  const machine = platform === 'linux-x86_64' ? 62 : 183
  if (bytes.length < 64 || bytes.subarray(0, 4).toString('hex') !== '7f454c46' || bytes[4] !== 2 || bytes[5] !== 1 || bytes.readUInt16LE(18) !== machine) throw new Error('ELF architecture mismatch')
}
export function generateManifest({ version, channel, publishedAt, minGlibc, publicKeyVersion, baseUrl, artifacts, notices, privateKey }) {
  const key = createPrivateKey(privateKey)
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('CLI signing key must be Ed25519')
  const manifest = { schemaVersion: 1, version, channel, publishedAt, minGlibc, publicKeyVersion, artifacts: {} }
  for (const platform of platforms) {
    const path = artifacts[platform], bytes = readFileSync(path)
    assertElf(bytes, platform)
    const noticeBytes = readFileSync(notices[platform])
    manifest.artifacts[platform] = { url: `${baseUrl.replace(/\/$/, '')}/${basename(path)}`, filename: basename(path), size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'), signature: sign(null, bytes, key).toString('base64'),
      notices: { url: `${baseUrl.replace(/\/$/, '')}/${basename(notices[platform])}`, size: noticeBytes.length, sha256: createHash('sha256').update(noticeBytes).digest('hex') } }
  }
  const bytes = Buffer.from(`${JSON.stringify(validateManifest(manifest), null, 2)}\n`)
  return { bytes, signature: sign(null, bytes, key).toString('base64') }
}
export function verifyManifest(bytes, signature, publicKey, publicKeyVersion) {
  const key = createPublicKey(publicKey)
  if (key.asymmetricKeyType !== 'ed25519' || !verify(null, bytes, key, Buffer.from(signature.trim(), 'base64'))) throw new Error('CLI manifest signature rejected')
  const m = validateManifest(JSON.parse(bytes))
  if (m.publicKeyVersion !== publicKeyVersion) throw new Error('Untrusted public key version')
  return m
}
export function verifyArtifact(m, platform, bytes, publicKey) {
  const a = m.artifacts[platform]
  if (!a || bytes.length !== a.size || createHash('sha256').update(bytes).digest('hex') !== a.sha256 ||
      !verify(null, bytes, publicKey, Buffer.from(a.signature, 'base64'))) throw new Error('CLI artifact verification rejected')
  assertElf(bytes, platform)
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [command, ...args] = process.argv.slice(2), options = {}
    for (let i = 0; i < args.length; i += 2) {
      if (!args[i].startsWith('--') || !args[i + 1] || args[i + 1].startsWith('--') || options[args[i].slice(2)]) throw new Error('Expected unique --name value arguments')
      options[args[i].slice(2)] = args[i + 1]
    }
    const required = name => { if (!options[name]) throw new Error(`Missing --${name}`); return options[name] }
    if (command === 'generate') {
      const result = generateManifest({ version: required('version'), channel: required('channel'), publishedAt: required('published-at'),
        minGlibc: required('min-glibc'), publicKeyVersion: required('public-key-version'), baseUrl: required('base-url'),
        artifacts: Object.fromEntries(platforms.map(p => [p, required(p)])), notices: Object.fromEntries(platforms.map(p => [p, required(`${p}-notices`)])), privateKey: readFileSync(required('private-key')) })
      writeFileSync(required('output'), result.bytes)
      writeFileSync(`${required('output')}.sig`, `${result.signature}\n`)
    } else if (command === 'verify') {
      const key = readFileSync(required('public-key'))
      const m = verifyManifest(readFileSync(required('manifest')), readFileSync(required('signature'), 'utf8'), key, required('public-key-version'))
      if (options.artifact) verifyArtifact(m, required('platform'), readFileSync(options.artifact), key)
      process.stdout.write(`CLI_RELEASE_VERIFIED version=${m.version}\n`)
    } else throw new Error('Usage: cli-release.mjs generate|verify --name value ...')
  } catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1 }
}
