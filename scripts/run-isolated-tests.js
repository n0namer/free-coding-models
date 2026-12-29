import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const profileRoot = mkdtempSync(join(tmpdir(), 'fcm-test-profile-'))
const profileHome = join(profileRoot, 'home')
const profileConfig = join(profileRoot, 'config')
const profileData = join(profileRoot, 'data')
const profileState = join(profileRoot, 'state')
const profileCache = join(profileRoot, 'cache')
const profileAppData = join(profileRoot, 'appdata')
const profileLocalAppData = join(profileRoot, 'localappdata')
for (const path of [profileHome, profileConfig, profileData, profileState, profileCache, profileAppData, profileLocalAppData]) {
  mkdirSync(path, { recursive: true })
}

const env = {
  ...process.env,
  HOME: profileHome,
  USERPROFILE: profileHome,
  XDG_CONFIG_HOME: profileConfig,
  XDG_DATA_HOME: profileData,
  XDG_STATE_HOME: profileState,
  XDG_CACHE_HOME: profileCache,
  APPDATA: profileAppData,
  LOCALAPPDATA: profileLocalAppData,
}

// Test child processes must not inherit paths or credentials that can redirect
// fixtures into the developer's real OpenCode/FCM profile.
delete env.OPENCODE_CONFIG
delete env.OPENCODE_CONFIG_DIR
delete env.OPENCODE_CONFIG_CONTENT
delete env.FCM_CONFIG_DIR
delete env.FCM_ROUTER_TOKEN

const requested = process.argv.slice(2).filter((arg) => arg !== '--')
const files = requested.length > 0
  ? requested.map((file) => resolve(file))
  : ['test/*.test.js', 'test/test.js']

let exitCode = 1
try {
  const result = spawnSync(process.execPath, ['--test', ...files], {
    cwd: process.cwd(),
    env,
    stdio: 'inherit',
    shell: false,
  })
  exitCode = result.error ? 1 : (result.status ?? 1)
  if (result.error) console.error(`Unable to start isolated test process: ${result.error.message}`)
} finally {
  rmSync(profileRoot, { recursive: true, force: true })
}

process.exitCode = exitCode
