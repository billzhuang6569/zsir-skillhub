import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { findRunAt } from '../src/lib/run-log.ts'

const source = (path: string): string => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')

test('notification target matches the exact timestamp and never guesses', () => {
  const records = [{ at: 1000 }, { at: 1002 }]
  assert.equal(findRunAt(records, 1002), records[1])
  assert.equal(findRunAt(records, 1001), undefined)
  assert.equal(findRunAt(records, undefined), undefined)
})

test('run failures navigate to the log and key failures retain the key action', () => {
  const notifications = source('components/NotificationCenter.tsx')
  assert.match(notifications, /openSkillSheet\(record\.skillId, 'environment', 'env'\)/)
  assert.match(notifications, /openSkillSheet\(record\.skillId, 'logs', `run:\$\{record\.at\}`\)/)
})

test('log tab is available for local and system skills and delegates rendering', () => {
  const detail = source('components/SkillDetailSheet.tsx')
  assert.match(detail, /skill\.localPath \|\| skill\.isSystem/)
  assert.match(detail, /tab === 'logs' && detailTabs\.some\(\(item\) => item\.key === 'logs'\) && <RunLogTab/)
  const log = source('components/RunLogTab.tsx')
  assert.match(log, /clearRunHistory/)
  assert.match(log, /stderrTail/)
  assert.match(log, /handledFocus\.current === focus/)
  assert.match(log, /error && !records && <button[^>]*[^]*?清除记录/)
  assert.match(detail, /key: 'logs', label: '日志', icon: 'activity'/)
})
