import assert from 'node:assert/strict'
import { readFileSync } from './helpers/english-ui-source.ts'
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

test('log tab typography uses design tokens only and loads with a skeleton', () => {
  const css = source('components/RunLogTab.css'), log = source('components/RunLogTab.tsx')
  assert.doesNotMatch(css, /font-size:\s*\d/)
  for (const [selector, token] of [['.run-log-summary', '--font-size-micro'], ['.run-log-outcome', '--font-size-micro'], ['.run-log-meta', '--font-size-micro'], ['.run-log-reason', '--font-size-caption'], ['.run-log-stderr', '--font-size-micro']]) {
    assert.match(css, new RegExp(`${selector.replace('.', '\\.')} \\{[^}]*font-size: var\\(${token}\\)`))
  }
  assert.match(css, /\.run-log-stderr \{[^}]*overflow: auto[^}]*font-family: var\(--font-mono\)/)
  assert.match(log, /<SkeletonBlock layout="text" compact label=\{LOADING_COPY\.runLog\} \/>/)
  assert.match(log, /<pre className="run-log-stderr">/)
})

test('log tab is available for local and system skills and delegates rendering', () => {
  const detail = source('components/SkillDetailSheet.tsx')
  assert.match(detail, /skill\.localPath \|\| skill\.isSystem/)
  assert.match(detail, /tab === 'logs' && detailTabs\.some\(\(item\) => item\.key === 'logs'\) && <RunLogTab/)
  const log = source('components/RunLogTab.tsx')
  assert.match(log, /clearRunHistory/)
  assert.match(log, /stderrTail/)
  assert.match(log, /handledFocus\.current === focus/)
  assert.match(log, /error && !records && <button[^>]*[^]*?Clear/)
  assert.match(detail, /key: 'logs', label: 'Runs', icon: 'activity'/)
})
