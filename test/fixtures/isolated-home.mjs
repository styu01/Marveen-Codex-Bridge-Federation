// Import this first: the tests get their own home directory with a Marveen repository and a foreign
// credential folder, so they do not depend on what the machine (a developer PC or a CI runner) has.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'bridge-test-home-'))
process.on('exit', () => rmSync(home, { recursive: true, force: true }))
mkdirSync(join(home, 'marveen'))
mkdirSync(join(home, '.gemini'))
execFileSync('git', ['init', '-q', join(home, 'marveen')], { stdio: 'ignore', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } })
process.env.HOME = home
