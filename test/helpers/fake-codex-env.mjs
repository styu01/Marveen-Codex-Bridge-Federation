import { mkdtempSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
// The fake Codex App Server is steered by these variables. The runtime passes only an allowlist to the
// Codex child process, so the test fixtures name them as explicit pass-through variables.
export const FAKE_CODEX_ENV_NAMES = Object.freeze([
  'FAKE_CODEX_VERSION',
  'FAKE_CODEX_LOGGED_OUT',
  'FAKE_CODEX_NO_TERRA',
  'FAKE_CODEX_NO_IMAGE',
  'FAKE_CODEX_PROTOCOL_LOG',
  'FAKE_CODEX_PROFILE_MISMATCH',
  'FAKE_CODEX_ENV_DUMP',
  'FAKE_CODEX_IMAGE_SAVED_PATH',
  'FAKE_CODEX_SKILLS_HIDDEN',
  'FAKE_CODEX_TOOLS',
  'FAKE_CODEX_TOOLS_GARBLED',
  'FAKE_CODEX_APP_SERVER',
  'FAKE_CODEX_APP_SLUG',
  'FAKE_CODEX_APP_ACTION',
  'FAKE_CODEX_APP_CONNECTOR',
  'FAKE_CODEX_APP_ALLOWED',
  'FAKE_CODEX_ITEM_TYPE',
  'FAKE_CODEX_APPROVAL_METHOD',
  'FAKE_CODEX_APPROVAL_POLICY_OVERRIDE',
  'FAKE_CODEX_DYNAMIC_CONTENT',
  'FAKE_CODEX_TOOLS_FORGED',
  'FAKE_CODEX_TOOLS_CLAIM',
  'FAKE_CODEX_CANARY_APP_CALL',
  'FAKE_CODEX_DYNAMIC_CONTENT',
  'FAKE_CODEX_TOP_LEVEL',
  'FAKE_CODEX_DEFERRED',
  'FAKE_CODEX_NO_WORLD_STATE',
  'FAKE_CODEX_PARENT_WAITS',
  'FAKE_CODEX_INTERRUPT_FAILS',
  'FAKE_CODEX_EARLY_ITEM',
  'FAKE_CODEX_CHECK_HANGS',
  'FAKE_CODEX_INTERRUPT_NO_COMPLETION',
  'FAKE_CODEX_KEEP_CONNECTOR_TOOLS',
  'FAKE_CODEX_GRANDCHILD_HOLDS_STDIO',
  'FAKE_CODEX_GRANDCHILD_PIDS',
  'FAKE_CODEX_INIT_DELAY_ONCE',
  'FAKE_CODEX_CAPS_DELAY_ONCE',
])
process.env.MARVEEN_CODEX_BRIDGE_ENV_PASSTHROUGH = FAKE_CODEX_ENV_NAMES.join(',')
// Tests never touch the real ~/.codex: the fake App Server keeps its rollout records in a temporary CODEX_HOME.
if (!process.env.CODEX_HOME || process.env.CODEX_HOME === join(homedir(), '.codex')) {
  process.env.CODEX_HOME = mkdtempSync(join(tmpdir(), 'bridge-test-codex-home-'))
}

// A real task turn (the Bridge's own tool-policy check turn before the first task on a thread excluded).
export function isTaskTurn(item) {
  return item?.method === 'turn/start' && !String(item.params?.input?.[0]?.text ?? '').includes('Bridge tool-policy check')
}
