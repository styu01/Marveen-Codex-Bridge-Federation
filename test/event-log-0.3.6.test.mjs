import assert from 'node:assert/strict'
import { test } from 'node:test'
import { eventLevel } from '../src/event-log.mjs'

test('0.3.6 journal: alert events are warnings, routine events info', () => {
  assert.equal(eventLevel('approval_request_declined', { alert: true }), 'warn')
  assert.equal(eventLevel('workspace_path_repaired', { alert: true }), 'warn')
  assert.equal(eventLevel('tool_policy_violation', { alert: true }), 'warn')
  assert.equal(eventLevel('app_server_stderr', {}), 'warn')
  assert.equal(eventLevel('tool_policy_verified', { toolCount: 20 }), 'info')
  assert.equal(eventLevel('image_mirrored_to_workspace', { alert: 'yes' }), 'info', 'only a real true marks an alert')
})
