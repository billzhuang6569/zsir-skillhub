import assert from 'node:assert/strict'
import test from 'node:test'
import { deploymentBadge } from '../src/lib/deployment-badge.ts'
import type { DeploymentRow } from '../src/lib/deployments.ts'

const row = (state: DeploymentRow['state'], intent: DeploymentRow['intent']): DeploymentRow =>
  ({ assetKey: 'a', skillId: 's', agentKey: 'claude', slot: 's', intent, state, error: null })

test('a never-enabled skill is a plain off switch with no label', () => {
  assert.equal(deploymentBadge(row('off', 'unset')), '')
  assert.equal(deploymentBadge(row('unmanaged_only', 'unset')), '')
})

test('only an explicit disable shows the prototype Disabled label', () => {
  assert.equal(deploymentBadge(row('off', 'disabled')), 'Disabled')
  assert.equal(deploymentBadge(row('unmanaged_only', 'disabled')), '')
})

test('actionable states keep their labels', () => {
  assert.equal(deploymentBadge(row('active', 'enabled')), 'Active')
  assert.equal(deploymentBadge(row('projection_broken', 'enabled')), 'Projection broken · Rebuild')
})
