import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { stageImagePack, activateImagePack, activePath, getImagePackPaths, discardImagePack } = require('../desktop/electron/image-pack.cjs')
const root = await mkdtemp(join(tmpdir(), 'shotai-image-pack-'))
const modelBytes = Buffer.concat([Buffer.from('GGUF'), Buffer.alloc(32)])
const executable = Buffer.from('image runtime test fixture')
const sha256 = createHash('sha256').update(executable).digest('hex')
const checksums = { linux: { 'sd-server': sha256 }, windows: { 'sd-server.exe': sha256 } }

try {
  for (const [platform, platformLabel, runtimeName] of [
    ['linux', 'ubuntu', 'sd-server'], ['win32', 'windows', 'sd-server.exe'],
  ]) {
    const source = join(root, platform, 'offline')
    const dataRoot = join(root, platform, 'data')
    const legacy = join(dataRoot, 'runtime', 'image')
    const runtime = join(source, 'runtime', 'image')
    const models = join(source, 'models')
    await mkdir(runtime, { recursive: true })
    await mkdir(models, { recursive: true })
    await writeFile(join(runtime, runtimeName), executable)
    const manifest = { platform: platformLabel, architecture: 'x86_64', files: { [runtimeName]: sha256 } }
    await writeFile(join(source, 'manifest.json'), JSON.stringify(manifest))
    await writeFile(join(models, 'flux2-klein-4b-Q4_K.gguf'), modelBytes)
    const events = []
    const options = { source, dataRoot, platform, runtimeDirectory: legacy, checksums, progress: event => events.push(event) }
    await assert.rejects(stageImagePack(options), /text encoder.*VAE/)
    await writeFile(join(models, 'Qwen3-4B-Q4_K.gguf'), modelBytes)
    await writeFile(join(models, 'flux2-vae.gguf'), modelBytes)
    const first = await stageImagePack(options)
    await assert.rejects(readFile(activePath(dataRoot)), { code: 'ENOENT' })
    await activateImagePack(dataRoot, first)
    const paths = getImagePackPaths(dataRoot, first)
    assert.equal(Object.keys(paths.files).length, 3)
    assert.deepEqual(await readFile(join(paths.runtime, runtimeName)), executable)
    if (platform === 'linux') assert.ok((await stat(join(paths.runtime, runtimeName))).mode & 0o100)
    assert.equal(events.at(-1).copied, events.at(-1).total)

    await writeFile(join(runtime, runtimeName), 'changed binary')
    await assert.rejects(stageImagePack(options), /Verification failed/)
    assert.deepEqual(JSON.parse(await readFile(activePath(dataRoot), 'utf8')), first)
    assert.deepEqual((await readdir(join(dataRoot, 'image-packs'))).sort(), ['active.json', first.id].sort())

    await writeFile(join(source, 'manifest.json'), JSON.stringify({ ...manifest, platform: 'other' }))
    await assert.rejects(stageImagePack(options), /does not match this platform/)
    const second = await stageImagePack({ ...options, source: models, runtimeDirectory: paths.runtime })
    assert.equal(getImagePackPaths(dataRoot, second).runtime, paths.runtime)
    await discardImagePack(dataRoot, second)
    if (platform === 'linux') {
      const bundled = await stageImagePack({ ...options, runtimeDirectory: paths.runtime, runtimeBundled: true })
      const stored = JSON.parse(JSON.stringify(bundled))
      assert.equal(getImagePackPaths(dataRoot, stored).runtime, null)
      assert.deepEqual(await readdir(join(dataRoot, 'image-packs', bundled.id)), ['models'])
      await discardImagePack(dataRoot, bundled)
    }
    assert.deepEqual(JSON.parse(await readFile(activePath(dataRoot), 'utf8')), first)
  }
  console.log('Image packs: Ubuntu and Windows folder import, missing components, pinned runtime, rollback, and runtime reuse passed.')
} finally {
  await rm(root, { recursive: true, force: true })
}
