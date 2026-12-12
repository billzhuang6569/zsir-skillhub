import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
  if (context.parentURL?.includes('/desktop/src/') && specifier.startsWith('.') && specifier.endsWith('.js')) {
    const candidate = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL)
    if (existsSync(fileURLToPath(candidate))) return nextResolve(candidate.href, context)
  }
  return nextResolve(specifier, context)
} })
const { readSkillSortPreference, useStore } = await import('../src/store/index.ts')
hooks.deregister()

test('store reads legacy values, round-trips all directions, and tolerates unavailable storage', () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const memory = new Map<string, string>()
  const key = 'yitan-skillhub.skill-sort-preference.v1'
  try {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
      getItem: (key: string): string | null => memory.get(key) ?? null,
      setItem: (key: string, value: string): void => { memory.set(key, value) },
    } })
    assert.equal(readSkillSortPreference(), 'name')
    for (const preference of ['name', 'time', 'name-desc', 'time-asc'] as const) {
      memory.set(key, preference)
      assert.equal(readSkillSortPreference(), preference)
      useStore.getState().setSkillSortPreference(preference)
      assert.equal(memory.get(key), preference)
      assert.equal(useStore.getState().skillSortPreference, preference)
      assert.equal(readSkillSortPreference(), preference)
    }
    memory.set(key, 'invalid')
    assert.equal(readSkillSortPreference(), 'name')
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
      getItem: (): never => { throw new Error('storage unavailable') },
      setItem: (): never => { throw new Error('storage full') },
    } })
    assert.equal(readSkillSortPreference(), 'name')
    useStore.getState().setSkillSortPreference('time-asc')
    assert.equal(useStore.getState().skillSortPreference, 'time-asc')
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: (): never => { throw new Error('denied') } })
    assert.equal(readSkillSortPreference(), 'name')
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  }
})

test('My Skills bottom command dock exposes sort toggle wired to persisted skillSortPreference', () => {
  const page = readFileSync(new URL('../src/pages/SkillsPage.tsx', import.meta.url), 'utf8')
  assert.match(page, /className="cmd-dock"/)
  assert.match(page, /setSkillSortPreference\(sortIsName \? 'time' : 'name'\)/)
  assert.match(page, /orderSkills\(managedSkills\.filter/)
})
