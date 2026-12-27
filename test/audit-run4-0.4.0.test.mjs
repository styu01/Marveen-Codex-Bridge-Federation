import './helpers/fake-codex-env.mjs'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { NON_REPLAYABLE_ERRORS } from '../src/inbox-orchestrator.mjs'
import { sandboxContext } from '../src/sandbox-profile.mjs'

test('0.4.0 (audit run-4): two agents can never share a permission profile id', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'bridge-profile-id-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  for (const id of ['ab-c', 'ab_c', 'xy']) mkdirSync(join(base, id))
  const config = (ids) => ({ codex: { binary: process.execPath }, storage: { database: join(base, 'db.sqlite3') }, agents: ids.map((id) => ({ id, workspacePath: join(base, id), sandboxMode: 'workspace-write', readOnlyRoots: [] })) })
  assert.throws(() => sandboxContext({ config: config(['ab-c', 'ab_c']) }), /share the permission profile id marveen_bridge_ab_c/)
  assert.doesNotThrow(() => sandboxContext({ config: config(['ab-c', 'xy']) }))
})

test('0.4.0 (audit run-4): a stopped App Server and a policy stop are final at once', () => {
  for (const code of ['app_server_stopped', 'tool_not_allowed', 'app_server_restarted', 'federation_context_imitation']) assert.ok(NON_REPLAYABLE_ERRORS.has(code), code)
})
