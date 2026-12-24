import assert from 'node:assert/strict'
import { readFile, stat, access, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { constants } from 'node:fs'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
const root = new URL('..', import.meta.url).pathname
const { version } = JSON.parse(await readFile(join(root, 'package.json')))
const output = process.argv[2] ? resolve(process.argv[2]) : join(root, 'release/ubuntu')
const unpacked = join(output, 'linux-unpacked')
for (const file of ['serve-lan.mjs', 'inference-scheduler.mjs', 'model-health.mjs', 'import-diagnostics.mjs', 'model-maintenance.mjs', 'request-permissions.mjs', 'task-registry.mjs']) {
  assert.deepEqual(await readFile(join(unpacked, 'resources/shotai/server', file)), await readFile(join(root, 'scripts', file)))
}
assert.deepEqual(await readFile(join(unpacked, 'resources/shotai/web/index.html')), await readFile(join(root, 'dist/index.html')))
for (const file of await readdir(join(unpacked, 'resources/shotai/web/assets'))) {
  if (!/\.(js|css)$/.test(file)) continue
  assert.doesNotMatch(await readFile(join(unpacked, 'resources/shotai/web/assets', file), 'utf8'), /desktop-pet|desktopPetEnabled|开启桌面宠物/, '安装包仍包含宠物功能')
}
const config = JSON.parse(await readFile(join(unpacked, 'resources/shotai/lan.config.json')))
assert.equal(config.concurrency.maxActiveUsers, 5)
const binary = await readFile(join(unpacked, 'shotai'))
assert.equal(binary.subarray(0, 4).toString('hex'), '7f454c46')
assert.equal(binary.readUInt16LE(18), 62, 'Expected Linux x86_64 ELF')
const runtime = join(unpacked, 'resources/runtime/ollama/lib/ollama')
await access(join(runtime, 'cuda_v12'))
for (const excluded of ['cuda_v13', 'vulkan']) await assert.rejects(access(join(runtime, excluded)))
const image = join(unpacked, 'resources/runtime/image')
const pins = JSON.parse(await readFile(join(root, 'desktop/electron/image-runtime-checksums.json'))).linux
assert.deepEqual((await readdir(image)).sort(),
  [...Object.keys(pins), 'LICENSE.stable-diffusion.cpp.txt', 'SHOTAI_RUNTIME_INFO.txt'].sort())
await access(join(image, 'sd-server'), constants.X_OK)
for (const [file, expected] of Object.entries(pins)) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(join(image, file))) hash.update(chunk)
  assert.equal(hash.digest('hex'), expected, `Incorrect bundled image runtime file: ${file}`)
}
const targets = ['deb', 'AppImage']
const target = process.argv[3]
assert.ok(!target || targets.includes(target), 'Expected deb or AppImage')
for (const extension of target ? [target] : targets) {
  const name = `ShotAI-${version}-Ubuntu-22.04-x86_64-Ollama-CUDA12.${extension}`
  const path = join(output, name)
  const info = await stat(path)
  assert.ok(info.size > 100 * 1024 ** 2)
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  console.log(JSON.stringify({ artifact: name, bytes: info.size, sha256: hash.digest('hex') }))
}
console.log(JSON.stringify({ ubuntuArtifacts: true, currentServerModules: true, currentWeb: true, architecture: 'x86_64', cuda12Only: true, bundledImageRuntime: true }))
