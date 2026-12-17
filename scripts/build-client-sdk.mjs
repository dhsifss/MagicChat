import { spawnSync } from 'node:child_process'
import { existsSync, cpSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const sdk = path.join(root, 'client/sdk')
function run(command, args) {
  const result = spawnSync(command, args, { cwd: sdk, stdio: 'inherit', shell: process.platform === 'win32' })
  if (result.status !== 0) process.exit(result.status ?? 1)
}
if (!existsSync(path.join(sdk, 'node_modules/typescript'))) run('npm', ['ci', '--ignore-scripts'])
run('npm', ['run', 'build'])
// Expo Web serves module workers verbatim. Native builds embed the same WASM
// in the Rust host; no engine is evaluated on the React Native JS thread.
const mobileAssets = path.join(root, 'client/mobile/public/sdk')
mkdirSync(mobileAssets, { recursive: true })
cpSync(path.join(sdk, 'dist'), mobileAssets, { recursive: true })
