const { createReadStream, createWriteStream } = require('node:fs')
const { readFile, readdir, lstat, mkdir, mkdtemp, statfs, chmod, rm, rename, writeFile, open } = require('node:fs/promises')
const { basename, dirname, join, relative, resolve, sep } = require('node:path')
const { createHash, randomUUID } = require('node:crypto')
const { Transform } = require('node:stream')
const { pipeline } = require('node:stream/promises')
const trustedRuntimes = require('./image-runtime-checksums.json')

const weightExtension = /\.(?:gguf|safetensors|sft)$/i
const executableName = (platform) => platform === 'win32' ? 'sd-server.exe' : 'sd-server'
const platformName = (platform) => ({ linux: 'ubuntu', win32: 'windows' })[platform]
const packRoot = (dataRoot) => join(dataRoot, 'image-packs')
const activePath = (dataRoot) => join(packRoot(dataRoot), 'active.json')

async function fileIfPresent(path) {
  const info = await lstat(path).catch(error => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (info && !info.isFile()) throw new Error(`Invalid file: ${basename(path)}`)
  return info
}

async function jsonIfPresent(path) {
  const info = await fileIfPresent(path)
  if (!info) return null
  if (info.size > 65_536) throw new Error(`Invalid manifest: ${basename(path)}`)
  return JSON.parse(await readFile(path, 'utf8'))
}

async function scanWeights(root, depth = 0) {
  const files = []
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'runtime') continue
    const path = join(root, entry.name)
    if (entry.isDirectory() && depth < 3) files.push(...await scanWeights(path, depth + 1))
    if (entry.isFile() && weightExtension.test(entry.name)) files.push(path)
  }
  return files.sort()
}

function selectWeights(files) {
  const find = (pattern) => files.filter(file => pattern.test(basename(file)))
  const vaes = find(/(?:^|[-_.])(?:vae|ae)(?:[-_.]|$)|full.?encoder.?small.?decoder/i)
  vaes.push(...files.filter(file => /(?:^|[\\/])vae[\\/]/i.test(file) && /diffusion_pytorch_model\.safetensors$/i.test(file)))
  const encoders = find(/qwen|text.?encoder/i)
  const diffusion = find(/flux.?2.*klein|z.?image.*turbo/i).filter(file => !encoders.includes(file) && !vaes.includes(file))
  if (diffusion.length) {
    if (diffusion.length !== 1) throw new Error('Select a folder with one image model variant.')
    const size = /9b/i.test(basename(diffusion[0])) ? '8b' : '4b'
    const matches = encoders.filter(file => !/mmproj|vision/i.test(basename(file))
      && (basename(file).toLowerCase().includes(size) || /text.?encoder/i.test(basename(file))))
    const distinctVaes = [...new Set(vaes)]
    if (matches.length !== 1 || distinctVaes.length !== 1) {
      const need = [matches.length !== 1 ? `one Qwen ${size.toUpperCase()} text encoder` : '',
        distinctVaes.length !== 1 ? 'one matching VAE' : ''].filter(Boolean)
      throw new Error(`Image model requires ${need.join(' and ')}.`)
    }
    const label = /z.?image/i.test(basename(diffusion[0])) ? 'Z-Image Turbo'
      : size === '8b' ? 'FLUX.2 Klein 9B' : 'FLUX.2 Klein 4B'
    return { label, files: { diffusion: diffusion[0], textEncoder: matches[0], vae: distinctVaes[0] } }
  }
  const single = find(/stable.?diffusion|sdxl|sd.?3|juggernaut|dreamshaper/i).filter(file => !encoders.includes(file) && !vaes.includes(file))
  if (single.length === 1) return { label: basename(single[0]), files: { model: single[0] } }
  throw new Error('Choose a folder containing one supported image model and its required weights.')
}

async function checkWeightHeader(path) {
  const stat = await fileIfPresent(path)
  if (!stat || stat.size < 16) throw new Error(`Incomplete model file: ${basename(path)}`)
  const handle = await open(path, 'r')
  try {
    const bytes = Buffer.alloc(8)
    await handle.read(bytes, 0, bytes.length, 0)
    const valid = /\.gguf$/i.test(path) ? bytes.subarray(0, 4).toString() === 'GGUF'
      : bytes.readBigUInt64LE() > 1n && bytes.readBigUInt64LE() < BigInt(Math.min(stat.size - 8, 100 * 1024 * 1024))
    if (!valid) throw new Error(`Invalid model file: ${basename(path)}`)
    return stat.size
  } finally {
    await handle.close()
  }
}

async function copyChecked(source, target, bytes, onBytes, expectedHash) {
  const hash = expectedHash ? createHash('sha256') : null
  let copied = 0
  const measure = new Transform({
    transform(chunk, _encoding, done) {
      copied += chunk.length
      hash?.update(chunk)
      onBytes(chunk.length)
      done(null, chunk)
    },
  })
  await pipeline(createReadStream(source), measure, createWriteStream(target, { flags: 'wx' }))
  if (copied !== bytes || (hash && hash.digest('hex') !== expectedHash)) {
    throw new Error(`Verification failed: ${basename(source)}`)
  }
}

async function inspectRuntime(source, platform, checksums) {
  const runtime = join(source, 'runtime', 'image')
  const info = await lstat(runtime).catch(error => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (!info) return []
  const parent = await lstat(dirname(runtime))
  if (!info.isDirectory() || !parent.isDirectory()) throw new Error('Invalid image runtime folder.')
  const manifest = await jsonIfPresent(join(source, 'manifest.json'))
  if (!manifest || manifest.platform !== platformName(platform) || manifest.architecture !== 'x86_64') {
    throw new Error('The image runtime does not match this platform.')
  }
  const pins = checksums[platformName(platform) === 'ubuntu' ? 'linux' : 'windows']
  if (!pins?.[executableName(platform)]) throw new Error('Unsupported image runtime platform.')
  return Promise.all(Object.entries(pins).map(async ([name, hash]) => {
    const path = join(runtime, name)
    const stat = await fileIfPresent(path)
    if (!stat || manifest.files?.[name] !== hash) throw new Error(`Missing or unrecognized runtime file: ${name}`)
    return { path, name, hash, bytes: stat.size }
  }))
}

async function stageImagePack({ source, dataRoot, platform, runtimeDirectory, runtimeBundled = false, progress, checksums = trustedRuntimes }) {
  const selection = selectWeights(await scanWeights(source))
  const models = await Promise.all(Object.entries(selection.files).map(async ([role, path]) => ({
    role, path, name: basename(path), bytes: await checkWeightHeader(path),
  })))
  const runtime = runtimeBundled ? [] : await inspectRuntime(source, platform, checksums)
  if (!runtime.length && !await fileIfPresent(join(runtimeDirectory, executableName(platform)))) {
    throw new Error('Image runtime is missing. Choose a complete offline folder for this platform.')
  }
  const total = [...models, ...runtime].reduce((sum, file) => sum + file.bytes, 0)
  const root = packRoot(dataRoot)
  await mkdir(root, { recursive: true })
  const disk = await statfs(root)
  if (disk.bavail * disk.bsize < total) throw new Error('Not enough disk space to import the image model.')
  const folder = await mkdtemp(join(root, 'pack-'))
  const id = basename(folder)
  let copied = 0
  let item = ''
  let reported = -1
  const count = (bytes) => {
    copied += bytes
    const percent = Math.floor(copied / total * 100)
    if (percent === reported) return
    reported = percent
    progress({ stage: 'copying', copied, total, file: item })
  }
  try {
    const files = {}
    const modelsDir = join(folder, 'models')
    await mkdir(modelsDir)
    for (const file of models) {
      item = file.name
      const target = join(modelsDir, file.name)
      await copyChecked(file.path, target, file.bytes, count)
      files[file.role] = relative(root, target)
    }
    let installedRuntime = runtimeDirectory
    if (runtime.length) {
      installedRuntime = join(folder, 'runtime')
      await mkdir(installedRuntime)
      for (const file of runtime) {
        item = file.name
        await copyChecked(file.path, join(installedRuntime, file.name), file.bytes, count, file.hash)
      }
      if (platform === 'linux') await chmod(join(installedRuntime, 'sd-server'), 0o755)
    }
    return { id, label: selection.label, files, runtime: runtimeBundled ? null : relative(dataRoot, installedRuntime) }
  } catch (error) {
    await rm(folder, { recursive: true, force: true })
    throw error
  }
}

function getImagePackPaths(dataRoot, pack) {
  if (!pack) return null
  const root = packRoot(dataRoot)
  const files = {}
  for (const [key, value] of Object.entries(pack.files)) {
    const path = resolve(root, value)
    if (!path.startsWith(join(root, pack.id) + sep)) throw new Error('Invalid imported image model path.')
    files[key] = path
  }
  // Existing runtimes can also live outside the data directory after a legacy install.
  return { files, runtime: pack.runtime ? resolve(dataRoot, pack.runtime) : null }
}

async function activateImagePack(dataRoot, pack) {
  const path = activePath(dataRoot)
  const temporary = join(dirname(path), `active-${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, JSON.stringify(pack), { flag: 'wx' })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true }).catch(() => {})
  }
}

module.exports = {
  activePath, getImagePackPaths, stageImagePack, activateImagePack,
  discardImagePack: (dataRoot, pack) => rm(join(packRoot(dataRoot), pack.id), { recursive: true, force: true }),
}
