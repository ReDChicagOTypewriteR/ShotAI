const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  dialog,
  ipcMain,
  nativeImage,
  shell,
} = require('electron')
const { spawn, spawnSync, execFile } = require('node:child_process')
const { once } = require('node:events')
const { setTimeout: delay } = require('node:timers/promises')
const { activePath, getImagePackPaths, stageImagePack, activateImagePack, discardImagePack } = require('./image-pack.cjs')
const { createServer: createNetServer } = require('node:net')
const {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} = require('node:fs')
const { networkInterfaces } = require('node:os')
const { basename, dirname, extname, join, resolve } = require('node:path')
const { pathToFileURL } = require('node:url')
const { appendLog } = require(app.isPackaged
  ? join(process.resourcesPath, 'shotai', 'server', 'runtime-diagnostics.cjs')
  : '../../scripts/runtime-diagnostics.cjs')
const { normalizeRuntimeSettings } = require(app.isPackaged
  ? join(process.resourcesPath, 'shotai', 'server', 'runtime-settings.cjs')
  : '../../scripts/runtime-settings.cjs')

const APP_NAME = 'ShotAI'
function readBuildInfo() {
  return readJson(app.isPackaged
    ? join(process.resourcesPath, 'shotai', 'server', 'build-info.json')
    : join(app.getAppPath(), 'build-info.json'), { buildId: 'development' })
}
function nativeText(chinese, english) {
  const { systemLocale } = require('./locale.cjs')
  return systemLocale(process.env, app.getLocale()) === 'zh-CN' ? chinese : english
}
const DEFAULT_PORT = 9090
const CONTROL_TIMEOUT_MS = 30_000

let mainWindow = null
let tray = null
let ollamaProcess = null
const ollamaProcesses = new Set()
const requestedProcessStops = new WeakMap()
let imageProcess = null
let privateImageUrl = ''
let activeImagePack = null
let imageSetupActive = false
let quitting = false
let dataRoot = ''
let logPath = ''
let runtimeLogDirectory = ''
let config = null
let serverReady = false
let forceQuit = false
let quitPromptOpen = false
let shutdownStarted = false
const ollamaRuntimeState = {
  source: 'unavailable',
  endpoint: '',
  pid: 0,
  modelDirectory: '',
  isolated: false,
  systemOllamaDetected: false,
  computeLibrary: '',
  offline: false,
}
const imageRuntimeState = {
  state: 'idle',
  error: '',
  modelKind: 'unknown',
  activeModelFile: '',
}
globalThis.__shotaiImageRuntimeState = imageRuntimeState

const ownsInstance = app.requestSingleInstanceLock({ version: app.getVersion() })
if (!ownsInstance) {
  quitting = true
  app.quit()
}

function ensureDirectory(path) {
  mkdirSync(path, { recursive: true })
  return path
}

function runtimeLogFile(name) {
  return join(runtimeLogDirectory || join(dataRoot, 'logs'), name)
}

function prepareRuntimeLogDirectory() {
  const desktopDirectory = join(app.getPath('desktop'), 'ShotAI-logs')
  for (const directory of [desktopDirectory, join(dataRoot, 'logs')]) {
    try {
      ensureDirectory(directory)
      const probePath = join(directory, `.shotai-write-test-${process.pid}`)
      const descriptor = openSync(probePath, 'a')
      closeSync(descriptor)
      unlinkSync(probePath)
      if (directory !== desktopDirectory) {
        appendFileSync(join(directory, 'desktop.log'), `${new Date().toISOString()} 桌面日志目录不可写，日志备用位置：${directory}\n`)
      }
      return directory
    } catch (error) {
      console.error(`日志目录不可写 ${directory}：${error.message}`)
    }
  }
  throw new Error('桌面和数据目录均无法保存日志，请检查目录权限和磁盘空间')
}

function log(message) {
  const line = `${new Date().toISOString()} ${message}\n`
  if (logPath) {
    try {
      appendLog(logPath, line)
    } catch {
      // Logging must never prevent startup.
    }
  }
}

function readJson(path, fallback = {}) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}

function writeRuntimeConfig() {
  const bundled = readJson(
    app.isPackaged
      ? join(process.resourcesPath, 'shotai', 'lan.config.json')
      : join(app.getAppPath(), 'lan.config.json'),
  )
  const savedPath = join(dataRoot, 'lan.config.json')
  const saved = readJson(savedPath)
  config = {
    ...bundled,
    ...saved,
    host: saved.host || bundled.host || '0.0.0.0',
    port: Number(saved.port || bundled.port || DEFAULT_PORT),
    version: app.getVersion(),
    ollamaUrl: saved.ollamaUrl || bundled.ollamaUrl || 'http://127.0.0.1:11434',
    imageRuntime: {
      ...(bundled.imageRuntime || {}),
      ...(saved.imageRuntime || {}),
    },
    concurrency: {
      maxActiveUsers: 5,
      maxParallelInferences: 5,
      ...(bundled.concurrency || {}),
      ...(saved.concurrency || {}),
    },
    ollamaRuntime: {
      mode: 'single',
      parallelPerInstance: 2,
      ...(bundled.ollamaRuntime || {}),
      ...(saved.ollamaRuntime || {}),
    },
  }
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
    config.port = DEFAULT_PORT
  }
  Object.assign(config.ollamaRuntime, normalizeRuntimeSettings(config.ollamaRuntime))
  if (!Array.isArray(config.ollamaRuntime.gpuIds)) config.ollamaRuntime.gpuIds = []
  config.ollamaRuntime.gpuIds = [...new Set(config.ollamaRuntime.gpuIds.map(String))]
  writeFileSync(savedPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
  return savedPath
}

function executableCandidates(name, relativeDirectory) {
  const names = process.platform === 'win32'
    ? [`${name}.exe`, name]
    : [name, join('bin', name)]
  const roots = [
    join(dataRoot, 'runtime', relativeDirectory),
    join(process.resourcesPath, 'runtime', relativeDirectory),
    join(dirname(process.execPath), 'runtime', relativeDirectory),
  ]
  const candidates = roots.flatMap((root) => names.map((file) => join(root, file)))
  candidates.push(process.platform === 'win32' ? `${name}.exe` : name)
  return [...new Set(candidates)]
}

function findExecutable(name, relativeDirectory) {
  for (const candidate of executableCandidates(name, relativeDirectory)) {
    if (candidate === name || candidate === `${name}.exe` || existsSync(candidate)) {
      return candidate
    }
  }
  return ''
}

async function endpointOnline(url, timeout = 2_000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  try {
    const response = await fetch(url, { signal: controller.signal })
    return response.status > 0
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

function portAvailable(port) {
  return new Promise((resolvePort) => {
    const probe = createNetServer()
    probe.unref()
    probe.once('error', () => resolvePort(false))
    probe.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
      probe.close(() => resolvePort(true))
    })
  })
}

async function findPrivateOllamaUrl() {
  for (let port = 11435; port <= 11454; port += 1) {
    if (await portAvailable(port)) return `http://127.0.0.1:${port}`
  }
  throw new Error('ShotAI 无法找到可用的独立 AI 服务端口（11435–11454）')
}

async function waitForEndpoint(url, child, timeout = CONTROL_TIMEOUT_MS) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (child && (!child.pid || child.exitCode !== null || child.signalCode !== null)) {
      throw new Error(`AI 服务启动后提前停止，代码：${child.exitCode}`)
    }
    if (await endpointOnline(url, 1_000)) return
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250))
  }
  throw new Error('AI 服务启动超时，请查看 logs/ollama.log')
}

function openProcessLog(name) {
  const path = runtimeLogFile(name)
  return child => {
    for (const stream of [child.stdout, child.stderr]) {
      stream?.on('data', chunk => appendLog(path, chunk))
    }
  }
}

function cleanupInterruptedOllamaCopies(modelDirectory) {
  const blobDirectory = join(modelDirectory, 'blobs')
  if (!existsSync(blobDirectory)) return { files: 0, bytes: 0 }
  let files = 0
  let bytes = 0
  for (const entry of readdirSync(blobDirectory, { withFileTypes: true })) {
    if (!entry.isFile() || !/^COPY\d+$/i.test(entry.name)) continue
    const path = join(blobDirectory, entry.name)
    try {
      bytes += statSync(path).size
      unlinkSync(path)
      files += 1
    } catch (error) {
      log(`未能清理中断的模型临时文件 ${entry.name}：${error.message}`)
    }
  }
  if (files > 0) {
    log(`已清理 ${files} 个中断的模型转换临时文件，共 ${Math.round(bytes / 1024 / 1024)} MiB。`)
  }
  return { files, bytes }
}

function runtimeGpuIds() {
  if (config.ollamaRuntime.mode !== 'per-gpu') return []
  const result = spawnSync(process.platform === 'win32' ? 'nvidia-smi.exe' : 'nvidia-smi',
    ['--query-gpu=uuid,index', '--format=csv,noheader,nounits'], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
  if (result.status !== 0) throw new Error('无法读取 NVIDIA 显卡，无法启用逐卡实例模式')
  const visible = String(process.env.CUDA_VISIBLE_DEVICES || '').split(',').map(value => value.trim()).filter(Boolean)
  const selected = config.ollamaRuntime.gpuIds || []
  const devices = result.stdout.trim().split('\n').map(line => line.split(',').map(value => value.trim()))
    .filter(([uuid, index]) => (!visible.length || visible.includes(uuid) || visible.includes(index)) &&
      (!selected.length || selected.includes(uuid) || selected.includes(index)))
  if (!devices.length) throw new Error('逐卡实例模式没有可用的 NVIDIA 显卡，请检查显卡配置')
  return devices.slice(0, 5).map(([uuid]) => uuid)
}

function bundledCudaLibrary(executable, libraryName) {
  if (!executable || !existsSync(executable)) return ''
  const library = join(
    dirname(dirname(executable)),
    'lib',
    'ollama',
    libraryName,
    process.platform === 'win32' ? 'ggml-cuda.dll' : 'libggml-cuda.so',
  )
  return existsSync(library) ? libraryName : ''
}

async function startOllama() {
  const executable = findExecutable('ollama', 'ollama')
  const isBundledOllama = Boolean(
    executable && executable !== 'ollama' && executable !== 'ollama.exe',
  )
  const shotAIModelDirectory = join(dataRoot, 'models', 'ollama')
  ollamaRuntimeState.systemOllamaDetected = await endpointOnline(
    'http://127.0.0.1:11434/api/version',
  )

  // A separately installed Ollama often owns 11434 and may expose an unrelated
  // model store. The full package must use its own model directory and endpoint.
  // Keep the system Ollama available on 11434, but never mix its models into ShotAI.
  if (isBundledOllama) {
    config.ollamaUrl = await findPrivateOllamaUrl()
    Object.assign(ollamaRuntimeState, {
      source: 'embedded',
      endpoint: config.ollamaUrl,
      modelDirectory: shotAIModelDirectory,
      isolated: true,
    })
    log(
      `发现内置 Ollama。ShotAI 使用独立服务 ${config.ollamaUrl} 和独立模型目录 ${shotAIModelDirectory}。`,
    )
    if (ollamaRuntimeState.systemOllamaDetected) {
      log('同时检测到系统 Ollama（127.0.0.1:11434），已隔离，不会读取它的模型。')
    }
  }

  const versionUrl = new URL('/api/version', config.ollamaUrl).toString()
  if (!isBundledOllama && await endpointOnline(versionUrl)) {
    let version = '未知版本'
    try {
      const response = await fetch(versionUrl)
      const body = await response.json()
      version = body.version || version
    } catch {
      // The service is online; version details are diagnostic only.
    }
    log(
      `检测到已经运行的 Ollama（${version}，${config.ollamaUrl}）。`,
    )
    Object.assign(ollamaRuntimeState, {
      source: 'external',
      endpoint: config.ollamaUrl,
      modelDirectory: '由外部 Ollama 管理',
      isolated: false,
    })
    return
  }
  if (!executable) {
    ollamaRuntimeState.endpoint = config.ollamaUrl
    log('未找到 Ollama，工作台仍会启动。')
    return
  }
  const output = openProcessLog('ollama.log')
  try {
    // AppImage mounts and installer directories can disappear during upgrades.
    // Helpers inherit this directory, including GGUF validation and runners.
    const workingDirectory = ensureDirectory(join(dataRoot, 'runtime-work', 'ollama'))
    globalThis.__shotaiOllamaDiagnostic = { executable, workingDirectory, pid: 0, exitCode: null, signal: null }
    log(`Ollama 工作目录：${workingDirectory}；运行文件：${executable}`)
    cleanupInterruptedOllamaCopies(shotAIModelDirectory)
    const preferredComputeLibrary = isBundledOllama
      ? bundledCudaLibrary(executable, 'cuda_v12')
      : ''
    Object.assign(ollamaRuntimeState, {
      computeLibrary: preferredComputeLibrary,
      offline: isBundledOllama,
    })
    if (preferredComputeLibrary) {
      log(
        process.platform === 'linux'
          ? 'Ubuntu 离线包已固定使用 CUDA 12 运行库，以兼容 Tesla V100（Compute Capability 7.0）。'
          : 'Windows 完整包已固定使用内置 CUDA 12 运行库。',
      )
    }
    const gpuIds = runtimeGpuIds()
    const parallel = Math.max(1, Math.min(5, Number(config.ollamaRuntime.parallelPerInstance) || 1))
    const child = spawn(executable, ['serve'], {
      cwd: workingDirectory,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        OLLAMA_HOST: new URL(config.ollamaUrl).host,
        OLLAMA_MODELS: shotAIModelDirectory,
        OLLAMA_SCHED_SPREAD: config.ollamaRuntime.mode === 'spread' ? 'true' : 'false',
        ...(gpuIds.length ? { CUDA_VISIBLE_DEVICES: gpuIds[0] } : {}),
        ...(isBundledOllama
          ? {
              OLLAMA_NO_CLOUD: 'true',
              OLLAMA_DEBUG_LOG_REQUESTS: 'false',
              OLLAMA_CONTEXT_LENGTH: process.env.OLLAMA_CONTEXT_LENGTH || '4096',
              OLLAMA_NUM_PARALLEL: String(
                parallel,
              ),
              OLLAMA_MAX_QUEUE: String(
                Math.max(1, Math.min(5, config.concurrency?.maxActiveUsers || 5)),
              ),
              OLLAMA_MAX_LOADED_MODELS: '1',
              OLLAMA_KEEP_ALIVE: '5m',
            }
          : {}),
        ...(preferredComputeLibrary
          ? { OLLAMA_LLM_LIBRARY: preferredComputeLibrary }
          : {}),
      },
    })
    output(child)
    ollamaProcesses.add(child)
    ollamaProcess = child
    globalThis.__shotaiOllamaDiagnostic.pid = child.pid || 0
    Object.assign(ollamaRuntimeState, {
      source: isBundledOllama ? 'embedded' : 'managed',
      endpoint: config.ollamaUrl,
      pid: child.pid || 0,
      modelDirectory: shotAIModelDirectory,
      isolated: isBundledOllama,
    })
    child.on('error', (error) => log(`Ollama 启动失败：${error.message}`))
    child.on('exit', (code, signal) => {
      ollamaProcesses.delete(child)
      Object.assign(globalThis.__shotaiOllamaDiagnostic, { exitCode: code, signal })
      log(`Ollama 已停止，代码：${code}，信号：${signal || 'none'}，原因：${requestedProcessStops.get(child) || 'unexpected-or-unknown'}`)
    })
    await waitForEndpoint(versionUrl, child)
    ollamaRuntimeState.instances = [{ id: 'primary', url: config.ollamaUrl, pid: child.pid, gpuId: gpuIds[0] || '', parallel }]
    for (let index = 1; index < gpuIds.length; index++) {
      const endpoint = await findPrivateOllamaUrl()
      const id = `gpu-${index}`
      const extra = spawn(executable, ['serve'], {
        cwd: workingDirectory, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env,
          OLLAMA_HOST: new URL(endpoint).host, OLLAMA_MODELS: shotAIModelDirectory,
          OLLAMA_SCHED_SPREAD: 'false',
          OLLAMA_NO_CLOUD: 'true', OLLAMA_LLM_LIBRARY: preferredComputeLibrary,
          OLLAMA_DEBUG_LOG_REQUESTS: 'false',
          OLLAMA_NUM_PARALLEL: String(parallel), OLLAMA_MAX_LOADED_MODELS: '1', OLLAMA_MAX_QUEUE: '5',
          OLLAMA_CONTEXT_LENGTH: process.env.OLLAMA_CONTEXT_LENGTH || '4096', OLLAMA_KEEP_ALIVE: '5m',
          CUDA_VISIBLE_DEVICES: gpuIds[index],
        },
      })
      openProcessLog(`ollama-${id}.log`)(extra)
      ollamaProcesses.add(extra)
      extra.on('error', error => log(`Ollama 实例 ${id} 启动失败：${error.message}`))
      extra.on('exit', (code, signal) => {
        ollamaProcesses.delete(extra)
        log(`Ollama 实例 ${id} 退出，代码 ${code}，信号 ${signal || 'none'}，原因：${requestedProcessStops.get(extra) || 'unexpected-or-unknown'}`)
      })
      await waitForEndpoint(new URL('/api/version', endpoint).toString(), extra)
      ollamaRuntimeState.instances.push({ id, url: endpoint, pid: extra.pid, gpuId: gpuIds[index], parallel })
    }
    log(`Ollama 实例配置：${JSON.stringify(ollamaRuntimeState.instances)}`)
    log(`Ollama 已启动：${executable}（PID ${child.pid || '未知'}）`)
  } catch (error) {
    for (const child of ollamaProcesses) stopProcess(child)
    ollamaProcess = null
    log(`Ollama 启动失败：${error.message}`)
    if (isBundledOllama) throw error
  }
}

function imageFiles() {
  const directory = join(dataRoot, 'models', 'image')
  if (!existsSync(directory)) return []
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(?:gguf|safetensors|sft|ckpt)$/i.test(entry.name))
    .map((entry) => {
      const path = join(directory, entry.name)
      return { name: entry.name, path, size: statSync(path).size }
    })
    .sort((left, right) => right.size - left.size)
}

function imageServiceUrl() {
  return privateImageUrl || config.imageRuntime?.url || 'http://127.0.0.1:1234'
}

async function findPrivateImageUrl() {
  for (let port = 1235; port <= 1254; port += 1) {
    if (await portAvailable(port)) return `http://127.0.0.1:${port}`
  }
  throw new Error('ShotAI 无法分配独立图片服务端口（1235–1254）')
}

function configuredImagePath(value) {
  if (!value) return ''
  return resolve(dataRoot, value)
}

function selectImageArguments(pack = activeImagePack) {
  const settings = config.imageRuntime || {}
  const imported = getImagePackPaths(dataRoot, pack)?.files
  const files = imageFiles()
  let full = imported ? imported.model : configuredImagePath(settings.model)
  let diffusion = imported ? imported.diffusion : configuredImagePath(settings.diffusionModel)
  let textEncoder = imported ? imported.textEncoder : configuredImagePath(settings.textEncoder)
  let vae = imported ? imported.vae : configuredImagePath(settings.vae)

  if (!imported && !full && !diffusion) {
    const isComponent = (file) =>
      /qwen|text.?encoder|full.?encoder.?small.?decoder|clip|t5|vae|(?:^|[-_.])ae(?:[-_.]|$)/i.test(file.name)
    diffusion = files.find(
      (file) =>
        /flux.?2.*klein|z.?image.*turbo/i.test(file.name) &&
        !isComponent(file),
    )?.path || ''
    if (diffusion) {
      const wantsEightB = /9b/i.test(basename(diffusion))
      const encoders = files.filter(
        (file) => file.name.toLowerCase().endsWith('.gguf') && /qwen|text.?encoder/i.test(file.name),
      )
      textEncoder = (
        encoders.find((file) => wantsEightB ? /8b/i.test(file.name) : /4b/i.test(file.name)) ||
        encoders[0]
      )?.path || ''
      vae = files.find(
        (file) =>
          /full.?encoder.?small.?decoder|flux.?2.*vae|(?:^|[-_.])vae(?:[-_.]|$)|(?:^|[-_.])ae(?:[-_.]|$)/i.test(file.name) ||
          (file.name === 'diffusion_pytorch_model.safetensors' &&
            file.size < 1_000_000_000),
      )?.path || ''
    } else {
      full = files.find(
        (file) =>
          /stable.?diffusion|sdxl|sd.?3|juggernaut|dreamshaper/i.test(file.name) &&
          !isComponent(file),
      )?.path || ''
    }
  }

  const port = Number(new URL(imageServiceUrl()).port || 1234)
  const args = ['--listen-ip', '127.0.0.1', '--listen-port', String(port)]
  if (full && existsSync(full)) {
    imageRuntimeState.modelKind = 'single'
    args.push('--model', full)
  } else if ([diffusion, textEncoder, vae].every((path) => path && existsSync(path))) {
    imageRuntimeState.modelKind = 'pipeline'
    args.push('--diffusion-model', diffusion, '--llm', textEncoder, '--vae', vae)
  } else {
    imageRuntimeState.modelKind = diffusion ? 'pipeline' : 'unknown'
    imageRuntimeState.error = diffusion
      ? '图片模型文件不完整：请同时添加主模型、文字理解文件和图片处理文件。'
      : files.length
        ? '没有识别到可用的图片主模型，请确认文件名和下载页面说明。'
        : '尚未添加图片模型文件。'
    return null
  }
  args.push(
    '--steps', String(Number(settings.steps || 4)),
    '--cfg-scale', String(settings.cfgScale ?? 1),
    '--offload-to-cpu',
    '--diffusion-fa',
  )
  return { args, port, modelFile: basename(imageRuntimeState.modelKind === 'single' ? full : diffusion) }
}

function bundledUbuntuImageRuntime() {
  if (process.platform !== 'linux' || !app.isPackaged) return ''
  const root = join(process.resourcesPath, 'runtime', 'image')
  return existsSync(join(root, 'sd-server')) ? root : ''
}

function imageRuntimeDirectory(pack = activeImagePack) {
  const bundled = bundledUbuntuImageRuntime()
  if (bundled) return bundled
  const saved = getImagePackPaths(dataRoot, pack)?.runtime
  if (saved && existsSync(join(saved, process.platform === 'win32' ? 'sd-server.exe' : 'sd-server'))) {
    return saved
  }
  for (const root of [
    join(dataRoot, 'runtime', 'image'),
    join(process.resourcesPath, 'runtime', 'image'),
    join(dirname(process.execPath), 'runtime', 'image'),
  ]) {
    if (existsSync(join(root, process.platform === 'win32' ? 'sd-server.exe' : 'sd-server'))) {
      return root
    }
  }
  return join(dataRoot, 'runtime', 'image')
}

async function startImageRuntime(pack = activeImagePack, { requireManaged = false } = {}) {
  imageRuntimeState.activeModelFile = ''
  const settings = selectImageArguments(pack)
  const runtimeDirectory = imageRuntimeDirectory(pack)
  const executable = join(
    runtimeDirectory,
    process.platform === 'win32' ? 'sd-server.exe' : 'sd-server',
  )
  if (!settings || !existsSync(executable)) {
    imageRuntimeState.state = 'unavailable'
    if (settings && !existsSync(executable)) {
      imageRuntimeState.error = process.platform === 'linux'
        ? '图片模型文件已保存，但未找到内置图片运行组件。请确认使用完整的 Ubuntu 安装包。'
        : `图片模型文件已保存，但 Windows 图片运行扩展尚未安装。请将对应系统的图片运行文件放入 ${runtimeDirectory}，重启 ShotAI。`
    }
    log('图片运行组件或图片模型未准备，跳过图片服务。')
    return
  }
  if (privateImageUrl && !await portAvailable(settings.port)) {
    imageRuntimeState.state = 'error'
    imageRuntimeState.error = `ShotAI 图片服务端口 ${settings.port} 已被占用，请重启 ShotAI。`
    log(imageRuntimeState.error)
    if (requireManaged) throw new Error(imageRuntimeState.error)
    return
  }
  if (!privateImageUrl && await endpointOnline(`http://127.0.0.1:${settings.port}/v1/models`)) {
    if (requireManaged) throw new Error('The image service port is already in use.')
    imageRuntimeState.state = 'online'
    imageRuntimeState.error = ''
    log('检测到已经运行的图片服务。')
    return
  }
  const output = openProcessLog('image-runtime.log')
  imageRuntimeState.state = 'starting'
  imageRuntimeState.activeModelFile = settings.modelFile
  imageRuntimeState.error = ''
  const bundledCudaDirectory = join(
    process.resourcesPath,
    'runtime',
    'ollama',
    'lib',
    'ollama',
    'cuda_v12',
  )
  const imageLibraryPath = [
    runtimeDirectory,
    existsSync(bundledCudaDirectory) ? bundledCudaDirectory : '',
    process.env.LD_LIBRARY_PATH || '',
  ].filter(Boolean).join(':')
  const child = spawn(executable, settings.args, {
    cwd: runtimeDirectory,
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.platform === 'linux'
      ? { ...process.env, LD_LIBRARY_PATH: imageLibraryPath }
      : process.env,
  })
  output(child)
  imageProcess = child
  child.on('error', (error) => {
    if (imageProcess !== child) return
    imageRuntimeState.state = 'error'
    imageRuntimeState.error = `图片服务启动失败：${error.message}`
    log(imageRuntimeState.error)
  })
  child.on('exit', (code) => {
    if (imageProcess !== child) return
    imageRuntimeState.state = code === 0 ? 'stopped' : 'error'
    if (code !== 0) {
      imageRuntimeState.error = `图片服务启动后停止，代码 ${code}。请查看 logs/image-runtime.log。`
    }
    log(`图片服务已停止，代码：${code}`)
  })
  log(`图片服务已启动：${basename(executable)}`)
  return child
}

function stopProcess(child, reason = 'application-shutdown') {
  if (!child?.pid) return
  if (child.exitCode !== null || child.signalCode !== null) return
  requestedProcessStops.set(child, reason)
  log(`正在停止子进程 ${child.pid}，原因：${reason}`)
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    })
  } else {
    try {
      // Managed runtimes are placed in their own process group so helper
      // processes such as llama-quantize cannot survive a normal ShotAI exit.
      process.kill(-child.pid, 'SIGTERM')
    } catch {
      child.kill('SIGTERM')
    }
  }
}

async function restartImageRuntime() {
  if (imageSetupActive || globalThis.__shotaiImageSetupBusy) throw new Error('Image setup already in progress.')
  imageRuntimeState.verified = false
  await stopImageProcess('image-runtime-restart')
  imageRuntimeState.state = 'restarting'
  imageRuntimeState.error = ''
  await startImageRuntime()
}

async function recoverCancelledImage() {
  if (!imageProcess) return
  await stopImageProcess('image-task-cancelled')
  const child = await startImageRuntime()
  if (!child) return
  await waitForEndpoint(new URL('/v1/models', imageServiceUrl()).toString(), child, 120_000)
  imageRuntimeState.state = 'online'
}

async function stopImageProcess(reason) {
  const child = imageProcess
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    imageProcess = null
    return
  }
  const closed = once(child, 'close').then(() => true, () => true)
  stopProcess(child, reason)
  if (!await Promise.race([closed, delay(5_000, false, { ref: false })])) {
    child.kill('SIGKILL')
    if (!await Promise.race([closed, delay(3_000, false, { ref: false })])) {
      throw new Error('The image process did not stop.')
    }
  }
  if (imageProcess === child) imageProcess = null
}

function observeImageGpu(pid) {
  if (!pid || !['linux', 'win32'].includes(process.platform)) return Promise.resolve(false)
  return new Promise(resolve => {
    execFile(process.platform === 'win32' ? 'nvidia-smi.exe' : 'nvidia-smi', [
      '--query-compute-apps=pid,used_gpu_memory', '--format=csv,noheader,nounits',
    ], { timeout: 2_000, windowsHide: true }, (error, output) => resolve(!error && output.split('\n').some(line => {
      const [processId, memory] = line.split(',').map(value => value.trim())
      return Number(processId) === pid && Number(memory) > 0
    })))
  })
}

async function testImageOutput() {
  const base = new URL(imageServiceUrl())
  if (base.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(base.hostname)) {
    throw new Error('Image setup requires the local ShotAI image service.')
  }
  let gpu = await observeImageGpu(imageProcess?.pid)
  let sample
  try {
    sample = setInterval(() => {
      if (!gpu) void observeImageGpu(imageProcess?.pid).then(seen => { gpu ||= seen })
    }, 2_500)
    const response = await fetch(new URL('/v1/images/generations', base), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'local-image', prompt: 'A gray ceramic cup on a plain table',
        size: '512x512', width: 512, height: 512, steps: Number(config.imageRuntime?.steps || 4), n: 1, response_format: 'b64_json' }),
      signal: AbortSignal.timeout(180_000),
    })
    const body = await response.json()
    const encoded = body?.data?.[0]?.b64_json
    if (!response.ok || typeof encoded !== 'string' || !Buffer.from(encoded.slice(0, 24), 'base64').subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
      const detail = typeof body?.error === 'string' ? body.error : body?.error?.message
      throw new Error(detail || 'The image service did not produce a test image.')
    }
    gpu ||= await observeImageGpu(imageProcess?.pid)
    imageRuntimeState.verified = true
    imageRuntimeState.compute = gpu ? 'cuda' : 'unverified'
    imageRuntimeState.error = ''
    log(`图片测试出图成功，当前进程 GPU 显存观测：${imageRuntimeState.compute}`)
    return { verified: true, compute: imageRuntimeState.compute }
  } finally {
    clearInterval(sample)
  }
}

function lockImageInference() {
  if (globalThis.__shotaiInferenceBusy?.()) throw new Error('Wait for the current inference tasks to finish.')
  globalThis.__shotaiImageSetupBusy = true
}

async function importImageFolder(event) {
  if (imageSetupActive) throw new Error('Image setup already in progress.')
  if (!['linux', 'win32'].includes(process.platform) || process.arch !== 'x64') {
    throw new Error('Image installation is available on the Windows or Ubuntu x86_64 host.')
  }
  imageSetupActive = true
  let candidate
  let committed = false
  let runtimeChanged = false
  const previous = activeImagePack
  const previousStatus = { ...imageRuntimeState }
  const report = progress => { if (!event.sender.isDestroyed()) event.sender.send('shotai:image-progress', progress) }
  try {
    const bundledRuntime = bundledUbuntuImageRuntime()
    const result = await dialog.showOpenDialog(mainWindow, {
      title: bundledRuntime
        ? nativeText('选择图片模型文件夹', 'Select an image model folder')
        : nativeText('选择图片能力包或模型文件夹', 'Select an image package or model folder'),
      properties: ['openDirectory'],
    })
    if (result.canceled || !result.filePaths[0]) return { cancelled: true }
    report({ stage: 'checking' })
    candidate = await stageImagePack({
      source: result.filePaths[0], dataRoot, platform: process.platform,
      runtimeDirectory: imageRuntimeDirectory(), runtimeBundled: Boolean(bundledRuntime), progress: report,
    })
    lockImageInference()
    runtimeChanged = true
    imageRuntimeState.verified = false
    report({ stage: 'testing' })
    await stopImageProcess('image-import')
    const child = await startImageRuntime(candidate, { requireManaged: true })
    if (!child) throw new Error(imageRuntimeState.error || 'The image engine could not start.')
    const url = new URL('/v1/models', imageServiceUrl()).toString()
    await waitForEndpoint(url, child, 120_000)
    await testImageOutput()
    await activateImagePack(dataRoot, candidate)
    activeImagePack = candidate
    committed = true
    imageRuntimeState.state = 'online'
    return { verified: true }
  } catch (error) {
    log(`图片导入失败：${error.message}`)
    if (runtimeChanged) {
      try {
        await stopImageProcess('image-import-rollback')
        await startImageRuntime(previous)
        Object.assign(imageRuntimeState, { verified: previousStatus.verified, compute: previousStatus.compute })
      } catch (rollbackError) {
        log(`恢复图片运行失败：${rollbackError.message}`)
        throw new Error(`${error.message} — ${rollbackError.message}`)
      }
    }
    throw error
  } finally {
    if (candidate && !committed && !imageProcess?.spawnargs?.some(arg => arg.includes(candidate.id))) {
      await discardImagePack(dataRoot, candidate).catch(error => log(error.message))
    }
    globalThis.__shotaiImageSetupBusy = false
    imageSetupActive = false
  }
}

function registerImageActions() {
  const authorize = (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== event.sender.mainFrame
      || new URL(event.senderFrame.url).origin !== `http://127.0.0.1:${config.port}`) {
      throw new Error('Image installation is available only from the ShotAI host window.')
    }
  }
  ipcMain.handle('shotai:image-import', event => {
    authorize(event)
    return importImageFolder(event)
  })
  ipcMain.handle('shotai:image-test', async event => {
    authorize(event)
    if (imageSetupActive) throw new Error('Image setup already in progress.')
    lockImageInference()
    imageSetupActive = true
    try {
      imageRuntimeState.verified = false
      return await testImageOutput()
    } catch (error) {
      log(`图片试运行失败：${error.message}`)
      throw error
    } finally {
      globalThis.__shotaiImageSetupBusy = false
      imageSetupActive = false
    }
  })
}

function serverEnvironment(configPath) {
  const runtimeDirectory = imageRuntimeDirectory()
  return {
    ...process.env,
    SHOTAI_EMBEDDED: '1',
    SHOTAI_CONFIG_PATH: configPath,
    SHOTAI_OLLAMA_URL: config.ollamaUrl,
    SHOTAI_OLLAMA_INSTANCES: JSON.stringify(ollamaRuntimeState.instances || []),
    SHOTAI_RUNTIME_PARALLEL: String(config.ollamaRuntime.parallelPerInstance || 1),
    SHOTAI_RUNTIME_MODE: config.ollamaRuntime.mode,
    SHOTAI_OLLAMA_SOURCE: ollamaRuntimeState.source,
    SHOTAI_OLLAMA_PID: String(ollamaRuntimeState.pid || ''),
    SHOTAI_OLLAMA_MODEL_DIRECTORY: ollamaRuntimeState.modelDirectory,
    SHOTAI_OLLAMA_ISOLATED: ollamaRuntimeState.isolated ? '1' : '0',
    SHOTAI_OLLAMA_COMPUTE_LIBRARY: ollamaRuntimeState.computeLibrary,
    SHOTAI_OLLAMA_OFFLINE: ollamaRuntimeState.offline ? '1' : '0',
    SHOTAI_OLLAMA_LOG_PATH: runtimeLogFile('ollama.log'),
    SHOTAI_SYSTEM_OLLAMA_DETECTED: ollamaRuntimeState.systemOllamaDetected ? '1' : '0',
    SHOTAI_DATA_ROOT: dataRoot,
    SHOTAI_WEB_ROOT: app.isPackaged
      ? join(process.resourcesPath, 'shotai', 'web')
      : join(app.getAppPath(), 'dist'),
    SHOTAI_IMAGE_MODEL_DIRECTORY: join(dataRoot, 'models', 'image'),
    SHOTAI_IMAGE_RUNTIME_DIRECTORY: runtimeDirectory,
    ...(privateImageUrl ? { SHOTAI_IMAGE_RUNTIME_URL: privateImageUrl } : {}),
    SHOTAI_LOG_DIRECTORY: runtimeLogDirectory,
    SHOTAI_MODEL_IMPORT_LOG_PATH: runtimeLogFile('ShotAI-model-import.log'),
    SHOTAI_VERSION: app.getVersion(),
    SHOTAI_BUILD_ID: readBuildInfo().buildId || 'development',
    SHOTAI_MAX_ACTIVE_USERS: String(config.concurrency?.maxActiveUsers || 5),
    SHOTAI_MAX_PARALLEL_INFERENCES: String(
      config.concurrency?.maxParallelInferences || 5,
    ),
  }
}

async function startLanServer(configPath) {
  const script = app.isPackaged
    ? join(process.resourcesPath, 'shotai', 'server', 'serve-lan.mjs')
    : join(app.getAppPath(), 'scripts', 'serve-lan.mjs')
  const statusUrl = `http://127.0.0.1:${config.port}/shotai/system`
  if (await endpointOnline(statusUrl)) {
    let occupiedBy = '另一个程序'
    try {
      const response = await fetch(statusUrl)
      const body = await response.json()
      if (body?.version) occupiedBy = `仍在运行的 ShotAI ${body.version}`
    } catch {
      // The occupied port may not belong to ShotAI.
    }
    throw new Error(
      `端口 ${config.port} 已被${occupiedBy}占用。请先从托盘退出旧版 ShotAI，再启动当前版本。`,
    )
  }
  Object.assign(process.env, serverEnvironment(configPath))
  globalThis.__shotaiLanServer = null
  globalThis.__shotaiLanServerError = null
  globalThis.__shotaiLanServerReady = false
  globalThis.__shotaiRestartImageRuntime = restartImageRuntime
  globalThis.__shotaiRecoverCancelledImage = recoverCancelledImage
  globalThis.__shotaiOpenLogDirectory = () => shell.openPath(runtimeLogDirectory)
  globalThis.__shotaiImportedImageModel = () => activeImagePack && ({
    label: activeImagePack.label,
    files: Object.values(activeImagePack.files).map(path => basename(path)),
    configured: Object.values(getImagePackPaths(dataRoot, activeImagePack).files).every(existsSync),
    runtimeFound: existsSync(join(imageRuntimeDirectory(), process.platform === 'win32' ? 'sd-server.exe' : 'sd-server')),
    kind: activeImagePack.files.model ? 'single' : 'pipeline',
  })

  await import(pathToFileURL(script).href)
  const deadline = Date.now() + CONTROL_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (globalThis.__shotaiLanServerError) {
      throw globalThis.__shotaiLanServerError
    }
    if (globalThis.__shotaiLanServerReady && await endpointOnline(statusUrl)) {
      serverReady = true
      log(`网页服务已启动：${statusUrl}`)
      return
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 200))
  }
  throw new Error('9090 网页服务启动超时')
}

function iconPath() {
  return join(
    app.getAppPath(),
    'desktop',
    'electron',
    'assets',
    process.platform === 'win32' ? 'shotai.ico' : 'shotai.png',
  )
}

function showWindow() {
  if (!mainWindow) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1080,
    minHeight: 700,
    title: APP_NAME,
    icon: iconPath(),
    backgroundColor: '#0b0d0f',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: !app.isPackaged,
    },
  })
  mainWindow.loadURL(`http://127.0.0.1:${config.port}`)
  mainWindow.once('ready-to-show', () => mainWindow.show())
  mainWindow.on('close', (event) => {
    if (!quitting) {
      event.preventDefault()
      mainWindow.hide()
    }
  })
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const allowed = `http://127.0.0.1:${config.port}`
    if (!url.startsWith(allowed)) {
      event.preventDefault()
      if (/^https?:/i.test(url)) void shell.openExternal(url)
    }
  })
}

function lanAddresses() {
  return Object.values(networkInterfaces())
    .flat()
    .filter((item) => item && item.family === 'IPv4' && !item.internal)
    .map((item) => `http://${item.address}:${config.port}`)
}

function createTray() {
  const { systemLocale } = require('./locale.cjs')
  const chinese = systemLocale(process.env, app.getLocale()) === 'zh-CN'
  const image = nativeImage.createFromPath(iconPath()).resize({ width: 20, height: 20 })
  tray = new Tray(image)
  tray.setToolTip(`${APP_NAME} · ${chinese ? '端口' : 'Port'} ${config.port}`)
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: chinese ? '打开 ShotAI' : 'Open ShotAI', click: showWindow },
      {
        label: chinese ? '复制内网地址' : 'Copy LAN address',
        click: () => {
          const { clipboard } = require('electron')
          clipboard.writeText(lanAddresses()[0] || `http://127.0.0.1:${config.port}`)
        },
      },
      { type: 'separator' },
      {
        label: chinese ? '退出 ShotAI' : 'Quit ShotAI',
        click: () => {
          app.quit()
        },
      },
    ]),
  )
  tray.on('double-click', showWindow)
}

function shutdown() {
  if (shutdownStarted) return
  shutdownStarted = true
  try {
    globalThis.__shotaiLanServer?.close()
  } catch (error) {
    log(`网页服务停止失败：${error.message}`)
  }
  stopProcess(imageProcess)
  for (const child of ollamaProcesses) stopProcess(child)
}

function activeModelOperation() {
  const state = globalThis.__shotaiModelOperationState
  return state && Number(state.activeCount) > 0 ? state : null
}

async function confirmQuitDuringModelImport() {
  if (quitPromptOpen) return
  quitPromptOpen = true
  showWindow()
  try {
    const operation = activeModelOperation()
    if (!operation) return
    const result = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: nativeText('模型仍在导入', 'Model import in progress'),
      message: nativeText('模型文件正在安装或转换，现在退出会导致导入失败。', 'Model files are being imported or converted. Quitting now will interrupt the import.'),
      detail: operation.status
        ? `${nativeText('当前进度：', 'Current progress: ')}${operation.status}\n\n${nativeText('建议继续等待，直到界面显示模型创建成功。', 'Wait until the interface confirms the model was created.')}`
        : nativeText('建议继续等待，直到界面显示模型创建成功。', 'Wait until the interface confirms the model was created.'),
      buttons: [nativeText('继续导入', 'Continue import'), nativeText('仍然退出', 'Quit anyway')],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    })
    if (result.response === 1) {
      forceQuit = true
      quitting = true
      app.quit()
    }
  } finally {
    quitPromptOpen = false
  }
}

app.on('second-instance', (_event, _commandLine, _workingDirectory, additionalData) => {
  showWindow()
  const requestedVersion = additionalData?.version
  if (requestedVersion && requestedVersion !== app.getVersion()) {
    void dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: nativeText('检测到另一个 ShotAI 版本', 'Another ShotAI version detected'),
      message: nativeText(`当前运行的是 ${app.getVersion()}，刚刚启动的是 ${requestedVersion}。`, `Version ${app.getVersion()} is running; you just started ${requestedVersion}.`),
      detail: nativeText('请从系统托盘退出当前版本，再重新打开新版，避免网页和主机服务混用。', 'Quit the running version from the system tray, then open the new version to avoid mixing the interface and host service.'),
      buttons: [nativeText('知道了', 'OK')],
    })
  }
})
app.on('before-quit', (event) => {
  if (imageSetupActive) {
    event.preventDefault()
    showWindow()
    return
  }
  if (!forceQuit && activeModelOperation()) {
    event.preventDefault()
    quitting = false
    void confirmQuitDuringModelImport()
    return
  }
  quitting = true
  shutdown()
})
app.on('window-all-closed', () => {
  // The tray keeps ShotAI and LAN access available until the user chooses Exit.
})

app.whenReady().then(async () => {
  if (!ownsInstance || quitting) return
  app.setAppUserModelId('com.shotai.desktop')
  dataRoot = ensureDirectory(
    process.env.SHOTAI_DATA_ROOT || join(app.getPath('userData'), 'data'),
  )
  for (const directory of [
    'logs',
    join('models', 'ollama'),
    join('models', 'image'),
    join('runtime', 'ollama'),
    join('runtime', 'image'),
  ]) {
    ensureDirectory(join(dataRoot, directory))
  }
  runtimeLogDirectory = prepareRuntimeLogDirectory()
  logPath = runtimeLogFile('desktop.log')
  log(`${APP_NAME} ${app.getVersion()} 正在启动。数据目录：${dataRoot}`)
  log(`构建信息：${JSON.stringify(readBuildInfo())}`)
  log(`运行日志目录：${runtimeLogDirectory}`)
  const configPath = writeRuntimeConfig()

  try {
    activeImagePack = readJson(activePath(dataRoot), null)
    if (activeImagePack) {
      try { getImagePackPaths(dataRoot, activeImagePack) } catch (error) {
        log(`图片模型配置无法读取：${error.message}`)
        activeImagePack = null
      }
    }
    await startOllama()
    if (bundledUbuntuImageRuntime()) {
      privateImageUrl = await findPrivateImageUrl()
      log(`Ubuntu 内置图片组件使用独立服务 ${privateImageUrl}。`)
    }
    await startImageRuntime()
    await startLanServer(configPath)
    registerImageActions()
    createMainWindow()
    createTray()
    log(`工作台已启动：http://127.0.0.1:${config.port}`)
    if (process.env.SHOTAI_SMOKE_TEST === '1') {
      setTimeout(() => {
        quitting = true
        app.quit()
      }, 1_500)
    }
  } catch (error) {
    log(`启动失败：${error.message}`)
    dialog.showErrorBox(
      'ShotAI 启动失败',
      `${error.message}\n\n详细信息：${logPath}`,
    )
    quitting = true
    app.quit()
  }
})
