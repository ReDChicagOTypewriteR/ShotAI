import {
  appendFileSync,
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  statfsSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createServer, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import {
  cpus,
  freemem,
  hostname,
  networkInterfaces,
  platform as operatingSystemPlatform,
  release as operatingSystemRelease,
  totalmem,
  uptime,
} from 'node:os'
import { basename, dirname, extname, join, normalize, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { InferenceScheduler } from './inference-scheduler.mjs'
import { saveImportDiagnostic } from './import-diagnostics.mjs'
import { ModelMaintenance, writeTaskEvent } from './model-maintenance.mjs'
import { inspectModel, loadedModelStatus, runtimeJson } from './model-health.mjs'
import { normalizeRemoteAddress, constantTimeEqual, parseCookies } from './request-permissions.mjs'
import { TaskRegistry } from './task-registry.mjs'
import { RuntimeMetadataCache } from './runtime-metadata.mjs'
import { runtimeDescriptors, runtimeParallelLimit } from './runtime-pool.mjs'
import { InferenceOutcome } from './inference-outcome.mjs'
import diagnostics from './runtime-diagnostics.cjs'
import runtimeSettings from './runtime-settings.cjs'
import { gpuProcesses, observeGpuProcesses } from './runtime-gpu.mjs'

const scriptDirectory = dirname(fileURLToPath(import.meta.url))
const projectDirectory =
  scriptDirectory.endsWith(`${process.platform === 'win32' ? '\\' : '/'}scripts`)
    ? dirname(scriptDirectory)
    : scriptDirectory
const dataDirectory = process.env.SHOTAI_DATA_ROOT
  ? resolve(process.env.SHOTAI_DATA_ROOT)
  : projectDirectory

const webDirectoryCandidates = [
  process.env.SHOTAI_WEB_ROOT
    ? resolve(process.env.SHOTAI_WEB_ROOT)
    : '',
  join(scriptDirectory, 'web'),
  join(projectDirectory, 'dist'),
].filter(Boolean)
const webDirectory = webDirectoryCandidates.find((candidate) =>
  existsSync(join(candidate, 'index.html')),
)

if (!webDirectory) {
  console.error('未找到网页构建产物。请先执行 npm run build。')
  process.exit(1)
}

const configCandidates = [
  process.env.SHOTAI_CONFIG_PATH
    ? resolve(process.env.SHOTAI_CONFIG_PATH)
    : '',
  join(scriptDirectory, 'lan.config.json'),
  join(projectDirectory, 'lan.config.json'),
].filter(Boolean)
const configPath = configCandidates.find((candidate) => existsSync(candidate))
const fileConfig = configPath
  ? JSON.parse(readFileSync(configPath, 'utf8'))
  : {}

const host = process.env.SHOTAI_LAN_HOST || fileConfig.host || '0.0.0.0'
const port = Number(process.env.SHOTAI_LAN_PORT || fileConfig.port || 9090)
const ollamaUrl = new URL(
  process.env.SHOTAI_OLLAMA_URL ||
    fileConfig.ollamaUrl ||
    'http://127.0.0.1:11434',
)
const imageRuntimeConfig = fileConfig.imageRuntime || {}
const imageRuntimeUrl = new URL(
  process.env.SHOTAI_IMAGE_RUNTIME_URL ||
    imageRuntimeConfig.url ||
    'http://127.0.0.1:1234',
)
const imageModelDirectory = process.env.SHOTAI_IMAGE_MODEL_DIRECTORY
  ? resolve(process.env.SHOTAI_IMAGE_MODEL_DIRECTORY)
  : join(dataDirectory, 'models', 'image')
const imageRuntimeDirectory = process.env.SHOTAI_IMAGE_RUNTIME_DIRECTORY
  ? resolve(process.env.SHOTAI_IMAGE_RUNTIME_DIRECTORY)
  : join(dataDirectory, 'runtime', 'image')
const ollamaModelDirectory = join(dataDirectory, 'models', 'ollama')
const ollamaRuntimeSource = process.env.SHOTAI_OLLAMA_SOURCE || 'external'
const ollamaRuntimePid = Number(process.env.SHOTAI_OLLAMA_PID || 0)
const ollamaRuntimeModelDirectory =
  process.env.SHOTAI_OLLAMA_MODEL_DIRECTORY || ollamaModelDirectory
const ollamaRuntimeIsolated = process.env.SHOTAI_OLLAMA_ISOLATED === '1'
const systemOllamaDetected = process.env.SHOTAI_SYSTEM_OLLAMA_DETECTED === '1'
const ollamaRuntimeComputeLibrary =
  process.env.SHOTAI_OLLAMA_COMPUTE_LIBRARY || ''
const ollamaRuntimeOffline = process.env.SHOTAI_OLLAMA_OFFLINE === '1'
const ollamaRuntimeLogPath = process.env.SHOTAI_OLLAMA_LOG_PATH
  ? resolve(process.env.SHOTAI_OLLAMA_LOG_PATH)
  : ''
const modelImportLogPath = process.env.SHOTAI_MODEL_IMPORT_LOG_PATH
  ? resolve(process.env.SHOTAI_MODEL_IMPORT_LOG_PATH)
  : join(dataDirectory, 'logs', 'ShotAI-model-import.log')
const installModelImportLogPath = process.env.SHOTAI_INSTALL_MODEL_IMPORT_LOG_PATH
  ? resolve(process.env.SHOTAI_INSTALL_MODEL_IMPORT_LOG_PATH)
  : ''
const runtimeLogDirectory = process.env.SHOTAI_LOG_DIRECTORY
  ? resolve(process.env.SHOTAI_LOG_DIRECTORY)
  : join(dataDirectory, 'logs')
const releaseVersion = process.env.SHOTAI_VERSION || fileConfig.version || '1.0.0'
const buildId = process.env.SHOTAI_BUILD_ID || 'development'
const allowLanAdministration = fileConfig.allowLanAdministration === true
const monitorConfig = fileConfig.monitoring || {}
const concurrencyConfig = fileConfig.concurrency || {}
const runtimeInstances = runtimeDescriptors(ollamaUrl,
  JSON.parse(process.env.SHOTAI_OLLAMA_INSTANCES || '[]'),
  Number(process.env.SHOTAI_RUNTIME_PARALLEL || 1))
const runtimeFor = job => runtimeInstances.find(instance => instance.id === job.runtimeId) || runtimeInstances[0]
const activeRuntimeSettings = { mode: process.env.SHOTAI_RUNTIME_MODE || runtimeSettings.normalizeRuntimeSettings(fileConfig.ollamaRuntime).mode,
  parallelPerInstance: Number(process.env.SHOTAI_RUNTIME_PARALLEL || 1) }
const maximumActiveUsers = Math.max(
  1,
  Math.min(5, Number(process.env.SHOTAI_MAX_ACTIVE_USERS || concurrencyConfig.maxActiveUsers || 5) || 5),
)
const maximumParallelInferences = Math.max(
  1,
  Math.min(
    maximumActiveUsers,
    Number(process.env.SHOTAI_MAX_PARALLEL_INFERENCES || concurrencyConfig.maxParallelInferences || 5) || 5,
  ),
)
const monitorUsername = String(
  process.env.SHOTAI_MONITOR_USERNAME || monitorConfig.username || 'admin',
)
const monitorPassword = String(
  process.env.SHOTAI_MONITOR_PASSWORD || monitorConfig.password || 'alexjoker443477',
)
const monitorSessions = new Map()
const monitorLoginFailures = new Map()
const connectedClients = new Map()
const MONITOR_SESSION_COOKIE = 'shotai_monitor_session'
const MONITOR_SESSION_TTL_MS = 8 * 60 * 60 * 1000
const CLIENT_ONLINE_TTL_MS = 70 * 1000
let serverStartedAt = Date.now()
let requestCount = 0
let previousCpuSnapshot = null
let gpuSnapshot = { checkedAt: 0, value: null }
let gpuRefresh = null
const modelOperationState = {
  activeCount: 0,
  stage: 'idle',
  status: '',
  startedAt: 0,
  completedAt: 0,
  transferredBytes: 0,
  totalBytes: 0,
}
globalThis.__shotaiModelOperationState = modelOperationState
let schedulingResources = { checkedAt: 0, value: null }
let resourceRefresh = null
const runtimeMetadata = new RuntimeMetadataCache()
const residentOptions = new Map()
let modelMutationActive = false
let preferredMetadataRuntime = runtimeInstances[0]

async function metadataFromAvailable(path, body, refresh = false) {
  let failure
  const candidates = [preferredMetadataRuntime, ...runtimeInstances.filter(instance => instance !== preferredMetadataRuntime)]
  for (const instance of candidates) {
    try {
      const result = await runtimeMetadata.read(instance.url, path, body, refresh)
      preferredMetadataRuntime = instance
      return result
    } catch (error) { failure = error }
  }
  throw failure
}

async function loadedAcrossRuntimes() {
  const [snapshots, gpu] = await Promise.all([Promise.all(runtimeInstances.map(async instance => {
    try {
      const ps = await runtimeMetadata.read(instance.url, '/api/ps')
      return { id: instance.id, gpuId: instance.gpuId || '', pid: instance.pid || null, online: true,
        models: (ps.models || []).map(model => ({ ...model, runtimeId: instance.id, gpuId: instance.gpuId || '' })) }
    } catch { return { id: instance.id, gpuId: instance.gpuId || '', pid: instance.pid || null, online: false, models: [] } }
  })), readGpuUsage()])
  for (const instance of snapshots) {
    instance.observedGpuIds = (gpu?.devices || []).filter(device => device.processes?.some(process => process.runtimeId === instance.id)).map(device => device.uuid)
    instance.placement = instance.observedGpuIds.length > 1 ? 'split-gpu' : instance.observedGpuIds.length === 1 ? 'single-gpu' : 'unconfirmed'
  }
  return { instances: snapshots, models: snapshots.flatMap(snapshot => snapshot.models) }
}

async function changeModelEverywhere(path, body, method = 'POST') {
  for (const instance of runtimeInstances) {
    try { await runtimeJson(instance.url, path, { method, body, timeout: 30000 }) }
    catch (error) { if (error.status !== 404) throw error }
  }
  runtimeMetadata.invalidate()
  schedulingResources.checkedAt = 0
}
const scheduler = new InferenceScheduler({ maxClients: maximumActiveUsers, ceiling: maximumParallelInferences,
  resourceProvider: async () => {
    if (Date.now() - schedulingResources.checkedAt < 2000) return schedulingResources.value
    if (resourceRefresh) return resourceRefresh
    resourceRefresh = (async () => {
      const [gpu, tags, observations] = await Promise.all([
        readGpuUsage(), metadataFromAvailable('/api/tags').catch(() => ({ models: [] })),
        Promise.all(runtimeInstances.map(async instance => {
          try {
            const [ps, version] = await Promise.all([runtimeMetadata.read(instance.url, '/api/ps'), runtimeMetadata.read(instance.url, '/api/version')])
            return { instance, ps, version: version.version, online: true }
          } catch { return { instance, ps: { models: [] }, version: '', online: false } }
        })),
      ])
      const instances = observations.map(({ instance, ps, version, online }) => {
        const loaded = ps.models || []
        const cards = instance.gpuId ? gpu?.devices?.filter(device => device.uuid === instance.gpuId || String(device.index) === instance.gpuId) : gpu?.devices
        const card = cards?.reduce((best, device) => !best || device.memoryTotalBytes - device.memoryUsedBytes < best.memoryTotalBytes - best.memoryUsedBytes ? device : best, null)
        const modelParallelLimits = {}
        for (const model of tags.models || []) {
          const limit = runtimeParallelLimit(model.details?.family, version, instance.parallel)
          for (const name of [model.name, model.model, model.name?.replace(/:latest$/, '')].filter(Boolean)) modelParallelLimits[name] = limit
        }
        return { id: instance.id, online, gpuTotal: card?.memoryTotalBytes || 0, gpuFree: card ? card.memoryTotalBytes - card.memoryUsedBytes : 0,
          ramTotal: totalmem(), ramFree: freemem(),
          // Never credit memory from a different process/card as reclaimable.
          loadedVram: card ? instance.gpuId
            ? Math.min(card.memoryUsedBytes, loaded.reduce((sum, model) => sum + Number(model.size_vram || 0), 0))
            : (card.processes || []).filter(process => process.runtimeId === instance.id).reduce((sum, process) => sum + (process.memoryBytes || 0), 0) : 0,
          loadedRam: loaded.reduce((sum, model) => sum + Math.max(0, Number(model.size || 0) - Number(model.size_vram || 0)), 0),
          loadedModels: loaded.map(loadedModelStatus), parallelLimit: instance.parallel, modelParallelLimits, singleModel: true,
          residentOptions: residentOptions.get(instance.id) }
      })
      const value = { models: tags.models || [], instances }
      schedulingResources = { checkedAt: Date.now(), value }; return value
    })().finally(() => { resourceRefresh = null })
    return resourceRefresh
  },
})
const localAddresses = new Set(
  Object.values(networkInterfaces())
    .flat()
    .filter(Boolean)
    .map((item) => item.address),
)
localAddresses.add('127.0.0.1')
localAddresses.add('::1')

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error(`无效端口：${port}`)
  process.exit(1)
}

const contentTypes = new Map([
  ['.css', 'text/css; charset=utf-8'],
  ['.gif', 'image/gif'],
  ['.html', 'text/html; charset=utf-8'],
  ['.ico', 'image/x-icon'],
  ['.jpeg', 'image/jpeg'],
  ['.jpg', 'image/jpeg'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.pdf', 'application/pdf'],
  ['.png', 'image/png'],
  ['.svg', 'image/svg+xml'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.wasm', 'application/wasm'],
  ['.webp', 'image/webp'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
])

function respondJson(response, statusCode, body, extraHeaders = {}) {
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-ShotAI-Version': releaseVersion,
    'X-ShotAI-API-Version': '2',
    ...extraHeaders,
  })
  response.end(JSON.stringify(body))
}

function respondMethodNotAllowed(response, allowed) {
  respondJson(
    response,
    405,
    {
      error: `不支持当前操作（收到的方法与此接口不匹配，应使用 ${allowed}）`,
      expectedMethod: allowed,
    },
    { Allow: allowed },
  )
}

function inferenceLoadSnapshot() {
  return scheduler.snapshot()
}

globalThis.__shotaiInferenceBusy = () => {
  const { running, queued } = inferenceLoadSnapshot()
  return running > 0 || queued > 0
}

function canManageRequest(request) {
  if (allowLanAdministration) return true
  return isHostRequest(request)
}

function isHostRequest(request) {
  const remoteAddress = normalizeRemoteAddress(request.socket.remoteAddress)
  return localAddresses.has(remoteAddress)
}

function monitorSession(request) {
  const token = parseCookies(request)[MONITOR_SESSION_COOKIE]
  const expiresAt = token ? monitorSessions.get(token) : 0
  if (!token || !expiresAt || expiresAt <= Date.now()) {
    if (token) monitorSessions.delete(token)
    return ''
  }
  monitorSessions.set(token, Date.now() + MONITOR_SESSION_TTL_MS)
  return token
}

function requireMonitorAccess(request, response) {
  if (!monitorSession(request)) {
    respondJson(response, 401, { error: '请先登录监控平台' })
    return false
  }
  return true
}

function markClientOnline(request, requestUrl) {
  if (requestUrl.pathname.startsWith('/shotai/monitor')) return
  const address = normalizeRemoteAddress(request.socket.remoteAddress)
  if (!address) return
  const existing = connectedClients.get(address) || {}
  connectedClients.set(address, {
    address,
    firstSeen: existing.firstSeen || Date.now(),
    lastSeen: Date.now(),
    userAgent: String(request.headers['user-agent'] || '').slice(0, 220),
    host: localAddresses.has(address),
  })
}

function pruneRuntimeState() {
  const now = Date.now()
  for (const [address, client] of connectedClients) {
    if (now - client.lastSeen > CLIENT_ONLINE_TTL_MS) connectedClients.delete(address)
  }
  for (const [token, expiresAt] of monitorSessions) {
    if (expiresAt <= now) monitorSessions.delete(token)
  }
  for (const [address, failure] of monitorLoginFailures) {
    if (now - failure.lastAttempt > 15 * 60 * 1000) monitorLoginFailures.delete(address)
  }
}

function cpuSnapshot() {
  return cpus().reduce(
    (summary, cpu) => {
      const values = Object.values(cpu.times)
      summary.idle += cpu.times.idle
      summary.total += values.reduce((sum, value) => sum + value, 0)
      return summary
    },
    { idle: 0, total: 0 },
  )
}

function currentCpuUsage() {
  const current = cpuSnapshot()
  if (!previousCpuSnapshot) {
    previousCpuSnapshot = current
    return 0
  }
  const totalDelta = current.total - previousCpuSnapshot.total
  const idleDelta = current.idle - previousCpuSnapshot.idle
  previousCpuSnapshot = current
  if (totalDelta <= 0) return 0
  return Math.max(0, Math.min(100, ((totalDelta - idleDelta) / totalDelta) * 100))
}

function readGpuUsage() {
  if (Date.now() - gpuSnapshot.checkedAt < 4_000) {
    return Promise.resolve(gpuSnapshot.value)
  }
  if (gpuRefresh) return gpuRefresh
  gpuRefresh = new Promise((resolveGpu) => {
    execFile(
      process.platform === 'win32' ? 'nvidia-smi.exe' : 'nvidia-smi',
      [
        '--query-gpu=uuid,name,utilization.gpu,memory.used,memory.total,temperature.gpu',
        '--format=csv,noheader,nounits',
      ],
      { windowsHide: true, timeout: 2_500 },
      (error, stdout) => {
        let value = null
        if (!error && stdout.trim()) {
          const devices = stdout
            .trim()
            .split('\n')
            .map((line, index) => {
              const [uuid, name, usage, memoryUsed, memoryTotal, temperature] = line
                .split(',')
                .map((item) => item.trim())
              return {
                index,
                uuid,
                name,
                usagePercent: Number(usage) || 0,
                memoryUsedBytes: (Number(memoryUsed) || 0) * 1024 * 1024,
                memoryTotalBytes: (Number(memoryTotal) || 0) * 1024 * 1024,
                temperatureCelsius: Number(temperature) || 0,
              }
            })
          const names = [...new Set(devices.map((device) => device.name))]
          value = {
            name:
              names.length === 1 && devices.length > 1
                ? `${names[0]} × ${devices.length}`
                : names.join(' + '),
            deviceCount: devices.length,
            usagePercent: Math.max(...devices.map((device) => device.usagePercent)),
            memoryUsedBytes: devices.reduce(
              (sum, device) => sum + device.memoryUsedBytes,
              0,
            ),
            memoryTotalBytes: devices.reduce(
              (sum, device) => sum + device.memoryTotalBytes,
              0,
            ),
            temperatureCelsius: Math.max(
              ...devices.map((device) => device.temperatureCelsius),
            ),
            devices,
          }
        }
        if (!value) { gpuSnapshot = { checkedAt: Date.now(), value }; resolveGpu(value); return }
        execFile(process.platform === 'win32' ? 'nvidia-smi.exe' : 'nvidia-smi',
          ['--query-compute-apps=gpu_uuid,pid,used_memory,process_name', '--format=csv,noheader,nounits'],
          { windowsHide: true, timeout: 2500 }, async (processError, processOutput) => {
            const processes = processError ? null : await observeGpuProcesses(gpuProcesses(processOutput), runtimeInstances)
            for (const device of value.devices) device.processes = processes?.filter(process => process.gpuId === device.uuid) ?? null
            gpuSnapshot = { checkedAt: Date.now(), value }
            resolveGpu(value)
          })
      },
    )
  }).finally(() => { gpuRefresh = null })
  return gpuRefresh
}

function tailText(path, maximumBytes = 512 * 1024) {
  if (!path || !existsSync(path)) return ''
  let descriptor
  try {
    const size = statSync(path).size
    const length = Math.min(size, maximumBytes)
    const buffer = Buffer.alloc(length)
    descriptor = openSync(path, 'r')
    readSync(descriptor, buffer, 0, length, size - length)
    return buffer.toString('utf8')
  } catch {
    return ''
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor)
      } catch {
        // The diagnostic log is optional.
      }
    }
  }
}

function latestGpuOffload() {
  const log = tailText(ollamaRuntimeLogPath)
  let result = null
  for (const match of log.matchAll(/offloaded\s+(\d+)\s*\/\s*(\d+)\s+layers?\s+to GPU/gi)) {
    result = {
      gpuLayers: Number(match[1]),
      totalLayers: Number(match[2]),
    }
  }
  return result
}

async function readOllamaInference() {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 3_000)
  try {
    const body = await loadedAcrossRuntimes()
    if (!body.instances.some(instance => instance.online)) throw new Error('Ollama runtime unavailable')
    const loaded = Array.isArray(body.models) ? body.models[0] : null
    if (!loaded) {
      return {
        state: modelOperationState.activeCount > 0 ? 'importing' : 'idle',
        backend: 'idle',
        model: '',
        modelBytes: 0,
        vramBytes: 0,
        contextLength: 0,
        gpuLayers: 0,
        totalLayers: 0,
        computeLibrary: ollamaRuntimeComputeLibrary,
        offline: ollamaRuntimeOffline,
        loadedModels: [],
        instances: body.instances,
      }
    }
    const modelBytes = Number(loaded.size || 0)
    const vramBytes = Number(loaded.size_vram || 0)
    return {
      state: 'running',
      backend: loadedModelStatus(loaded).backend,
      evidence: 'ollama-api-ps',
      loadedModels: body.models.map(loadedModelStatus),
      instances: body.instances,
      model: loaded.name || loaded.model || '',
      modelBytes,
      vramBytes,
      contextLength: Number(loaded.context_length || 0),
      // Historical runner logs cannot be attributed to the currently loaded model.
      gpuLayers: 0,
      totalLayers: 0,
      computeLibrary: ollamaRuntimeComputeLibrary,
      offline: ollamaRuntimeOffline,
    }
  } catch {
    return {
      state: modelOperationState.activeCount > 0 ? 'importing' : 'unavailable',
      backend: 'unknown',
      model: '',
      modelBytes: 0,
      vramBytes: 0,
      contextLength: 0,
      gpuLayers: 0,
      totalLayers: 0,
      computeLibrary: ollamaRuntimeComputeLibrary,
      offline: ollamaRuntimeOffline,
    }
  } finally {
    clearTimeout(timeout)
  }
}

async function getMonitorSnapshot() {
  pruneRuntimeState()
  const memoryTotal = totalmem()
  const memoryUsed = memoryTotal - freemem()
  let disk = null
  try {
    const stats = statfsSync(existsSync(dataDirectory) ? dataDirectory : projectDirectory)
    const totalBytes = stats.blocks * stats.bsize
    const freeBytes = stats.bavail * stats.bsize
    disk = {
      totalBytes,
      usedBytes: totalBytes - freeBytes,
      usagePercent: totalBytes ? ((totalBytes - freeBytes) / totalBytes) * 100 : 0,
    }
  } catch {
    // Older Node runtimes can still show CPU, memory and GPU information.
  }
  const clients = [...connectedClients.values()]
    .sort((left, right) => right.lastSeen - left.lastSeen)
    .map((client) => ({
      ip: client.address,
      host: client.host,
      firstSeen: client.firstSeen,
      lastSeen: client.lastSeen,
      userAgent: client.userAgent,
    }))
  const [gpu, inference] = await Promise.all([
    readGpuUsage(),
    readOllamaInference(),
  ])
  return {
    generatedAt: Date.now(),
    onlineCount: clients.length,
    clients,
    host: {
      name: hostname(),
      platform: operatingSystemPlatform(),
      release: operatingSystemRelease(),
      uptimeSeconds: uptime(),
      serverUptimeSeconds: Math.floor((Date.now() - serverStartedAt) / 1000),
    },
    performance: {
      cpu: { usagePercent: currentCpuUsage(), cores: cpus().length },
      memory: {
        usedBytes: memoryUsed,
        totalBytes: memoryTotal,
        usagePercent: memoryTotal ? (memoryUsed / memoryTotal) * 100 : 0,
      },
      disk,
      gpu,
      inference,
      modelOperation: {
        active: modelOperationState.activeCount > 0,
        stage: modelOperationState.stage,
        status: modelOperationState.status,
        startedAt: modelOperationState.startedAt,
        transferredBytes: modelOperationState.transferredBytes,
        totalBytes: modelOperationState.totalBytes,
      },
      concurrency: inferenceLoadSnapshot(),
      process: {
        memoryBytes: process.memoryUsage().rss,
        requestCount,
      },
    },
  }
}

function isProtectedOllamaRequest(request, requestUrl) {
  if (request.method === 'DELETE') return true
  return /^\/ollama\/api\/(?:create|pull|push|copy|blobs)(?:\/|$)/.test(
    requestUrl.pathname,
  )
}

function getImageModelName(requestUrl) {
  const prefix = '/image-runtime/models/'
  if (!requestUrl.pathname.startsWith(prefix)) return ''
  const decoded = decodeURIComponent(requestUrl.pathname.slice(prefix.length))
  const fileName = basename(decoded)
  return /\.(?:gguf|safetensors|sft|ckpt)$/i.test(fileName) ? fileName : ''
}

function normalizeSha256(value = '') {
  const normalized = String(value).trim().toLowerCase().replace(/^sha256[:-]/, '')
  return /^[a-f0-9]{64}$/.test(normalized) ? normalized : ''
}

function ollamaBlobPath(sha256) {
  return join(ollamaModelDirectory, 'blobs', `sha256-${sha256}`)
}

function ensureSharedOllamaBlob(source, sha256) {
  if (!sha256 || !source.toLowerCase().endsWith('.gguf')) return false
  const destination = ollamaBlobPath(sha256)
  if (existsSync(destination)) return true
  mkdirSync(dirname(destination), { recursive: true })
  try {
    linkSync(source, destination)
    return true
  } catch {
    return false
  }
}

function saveImageModel(request, response, requestUrl) {
  const fileName = getImageModelName(requestUrl)
  if (!fileName) {
    respondJson(response, 400, { error: '请选择有效的图片模型文件' })
    return
  }
  const contentLength = Number(request.headers['content-length'] || 0)
  if (!contentLength || contentLength > 30 * 1024 * 1024 * 1024) {
    respondJson(response, 413, { error: '模型文件大小无效或超过 30 GB' })
    return
  }

  mkdirSync(imageModelDirectory, { recursive: true })
  const destination = join(imageModelDirectory, fileName)
  const temporary = `${destination}.uploading`
  const output = createWriteStream(temporary, { flags: 'w' })
  const expectedSha256 = normalizeSha256(request.headers['x-shotai-sha256'])
  const hasher = createHash('sha256')
  let received = 0

  request.on('data', (chunk) => {
    received += chunk.length
    hasher.update(chunk)
  })
  request.on('aborted', () => output.destroy(new Error('上传已取消')))
  output.on('error', (error) => {
    if (existsSync(temporary)) unlinkSync(temporary)
    if (!response.headersSent) {
      respondJson(response, 500, { error: `保存失败：${error.message}` })
    }
  })
  output.on('finish', () => {
    if (received !== contentLength) {
      if (existsSync(temporary)) unlinkSync(temporary)
      respondJson(response, 400, { error: '文件上传不完整，请重新选择' })
      return
    }
    const sha256 = hasher.digest('hex')
    if (expectedSha256 && sha256 !== expectedSha256) {
      if (existsSync(temporary)) unlinkSync(temporary)
      respondJson(response, 400, { error: '文件校验没有通过，请重新选择原文件' })
      return
    }
    if (existsSync(destination)) unlinkSync(destination)
    renameSync(temporary, destination)
    respondJson(response, 201, {
      fileName,
      size: received,
      sha256,
      sharedWithChat: ensureSharedOllamaBlob(destination, sha256),
    })
  })
  request.pipe(output)
}

function getChatImportFileName(requestUrl) {
  const prefix = '/shotai/model-import/files/'
  if (!requestUrl.pathname.startsWith(prefix)) return ''
  let decoded = ''
  try {
    decoded = decodeURIComponent(requestUrl.pathname.slice(prefix.length))
  } catch {
    return ''
  }
  const fileName = basename(decoded)
  return fileName.toLowerCase().endsWith('.gguf') ? fileName : ''
}

function verifySavedGguf(path) {
  const descriptor = openSync(path, 'r')
  try {
    const header = Buffer.alloc(24)
    if (readSync(descriptor, header, 0, header.length, 0) !== header.length) {
      throw new Error('模型文件不完整')
    }
    if (header.toString('ascii', 0, 4) !== 'GGUF') {
      throw new Error('文件不是有效的 GGUF 模型')
    }
    const version = header.readUInt32LE(4)
    if (version < 2 || version > 3) {
      throw new Error(`不支持 GGUF V${version}，请使用 GGUF V3 模型`)
    }
  } finally {
    closeSync(descriptor)
  }
}

function ollamaBlobRequest(method, digest, bodyPath = '', size = 0) {
  return new Promise((resolveRequest, rejectRequest) => {
    const target = createOllamaTarget(`/api/blobs/${digest}`)
    const transport = target.protocol === 'https:' ? httpsRequest : httpRequest
    const internalRequest = transport(
      target,
      {
        method,
        headers: bodyPath
          ? {
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(size),
            }
          : {},
      },
      (internalResponse) => {
        const chunks = []
        let total = 0
        internalResponse.on('data', (chunk) => {
          if (total < 16 * 1024) chunks.push(chunk)
          total += chunk.length
        })
        internalResponse.on('end', () => {
          const status = internalResponse.statusCode || 500
          if (status >= 200 && status < 300) {
            resolveRequest({ status, exists: true })
            return
          }
          if (method === 'HEAD' && status === 404) {
            resolveRequest({ status, exists: false })
            return
          }
          let message = Buffer.concat(chunks).toString('utf8').trim()
          try {
            message = JSON.parse(message).error || message
          } catch {
            // Keep the service's plain-text error.
          }
          rejectRequest(new Error(message || `Ollama 写入失败（HTTP ${status}）`))
        })
      },
    )
    internalRequest.on('error', rejectRequest)
    if (bodyPath) {
      const input = createReadStream(bodyPath)
      input.on('error', rejectRequest)
      input.pipe(internalRequest)
    } else {
      internalRequest.end()
    }
  })
}

async function registerChatModelBlob(temporary, sha256, size) {
  const digest = `sha256:${sha256}`
  if (ollamaRuntimeIsolated) {
    const destination = join(
      resolve(ollamaRuntimeModelDirectory),
      'blobs',
      `sha256-${sha256}`,
    )
    mkdirSync(dirname(destination), { recursive: true })
    if (existsSync(destination) && statSync(destination).size === size) {
      unlinkSync(temporary)
      return { digest, reused: true, fastPath: true }
    }
    if (existsSync(destination)) unlinkSync(destination)
    renameSync(temporary, destination)
    return { digest, reused: false, fastPath: true }
  }

  const existing = await ollamaBlobRequest('HEAD', digest)
  if (existing.exists) {
    unlinkSync(temporary)
    return { digest, reused: true, fastPath: false }
  }
  await ollamaBlobRequest('POST', digest, temporary, size)
  unlinkSync(temporary)
  return { digest, reused: false, fastPath: false }
}

function saveChatModelFile(request, response, requestUrl) {
  const fileName = getChatImportFileName(requestUrl)
  if (!fileName) {
    respondJson(response, 400, { error: '请选择有效的 GGUF 聊天模型文件' })
    return
  }
  const contentLength = Number(request.headers['content-length'] || 0)
  if (!contentLength || contentLength > 80 * 1024 * 1024 * 1024) {
    respondJson(response, 413, { error: '模型文件大小无效或超过 80 GB' })
    return
  }

  const stagingDirectory = join(dataDirectory, 'models', 'imports')
  mkdirSync(stagingDirectory, { recursive: true })
  const temporary = join(
    stagingDirectory,
    `${Date.now()}-${randomBytes(8).toString('hex')}.uploading`,
  )
  const output = createWriteStream(temporary, { flags: 'wx' })
  const hasher = createHash('sha256')
  const operation = beginModelOperation(request, requestUrl)
  let received = 0
  let failed = false

  const fail = (status, error) => {
    if (failed) return
    failed = true
    if (existsSync(temporary)) unlinkSync(temporary)
    finishModelOperation(operation, false, error.message)
    if (!response.headersSent) respondJson(response, status, { error: error.message })
  }

  request.on('data', (chunk) => {
    received += chunk.length
    hasher.update(chunk)
  })
  request.on('aborted', () => {
    output.destroy()
    fail(499, new Error('模型导入已取消'))
  })
  output.on('error', (error) => fail(500, new Error(`保存失败：${error.message}`)))
  output.on('finish', async () => {
    if (failed) return
    try {
      if (received !== contentLength) throw new Error('文件上传不完整，请重新选择')
      verifySavedGguf(temporary)
      const sha256 = hasher.digest('hex')
      modelOperationState.stage = 'register'
      modelOperationState.status = ollamaRuntimeIsolated
        ? '正在登记模型文件'
        : '正在写入外部 Ollama'
      const registered = await registerChatModelBlob(temporary, sha256, received)
      finishModelOperation(operation, true)
      respondJson(response, 201, {
        fileName,
        size: received,
        sha256,
        ...registered,
      })
    } catch (error) {
      fail(500, error instanceof Error ? error : new Error(String(error)))
    }
  })
  request.pipe(output)
}

function readJsonRequest(request, maximumBytes = 64 * 1024) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = []
    let total = 0
    request.on('data', (chunk) => {
      total += chunk.length
      if (total > maximumBytes) {
        rejectBody(new Error('请求内容过大'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch {
        rejectBody(new Error('请求内容无法识别'))
      }
    })
    request.on('error', rejectBody)
  })
}

function safeLogText(value, maximumLength = 4_000) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .slice(0, maximumLength)
}

async function appendModelImportFailure(body) {
  const [ollama, gpu] = await Promise.all([checkOllama(), readGpuUsage()])
  const files = Array.isArray(body.files) ? body.files.slice(0, 32) : []
  const lines = [
    '',
    '============================================================',
    `Time: ${new Date().toISOString()}`,
    `ShotAI: ${releaseVersion}`,
    `Build: ${buildId}`,
    `Host: ${hostname()} | ${operatingSystemPlatform()} ${operatingSystemRelease()}`,
    `Ollama: ${safeLogText(ollama.version || ollama.error || 'unknown')}`,
    `Ollama source: ${safeLogText(ollamaRuntimeSource)} | ${safeLogText(ollamaUrl.origin)}`,
    `Ollama models: ${safeLogText(ollamaRuntimeModelDirectory)}`,
    `GPU: ${gpu ? `${safeLogText(gpu.name)} | VRAM ${Math.round(gpu.memoryUsedBytes / 1024 / 1024)} / ${Math.round(gpu.memoryTotalBytes / 1024 / 1024)} MiB` : 'not detected'}`,
    `Mode: ${safeLogText(body.mode || 'unknown', 80)}`,
    `Stage: ${safeLogText(body.stage || 'unknown', 120)}`,
    `Model name: ${safeLogText(body.modelName || '', 240)}`,
    'Files:',
    ...files.map((file) => {
      const name = safeLogText(file?.name || 'unknown', 500)
      const size = Number(file?.size) || 0
      return `  - ${name} (${size} bytes)`
    }),
    `Error: ${safeLogText(body.error || 'unknown error')}`,
    '============================================================',
    '',
  ]
  mkdirSync(dirname(modelImportLogPath), { recursive: true })
  const content = `${lines.join('\n')}\n`
  diagnostics.appendLog(modelImportLogPath, content)
  if (
    installModelImportLogPath &&
    installModelImportLogPath !== modelImportLogPath
  ) {
    mkdirSync(dirname(installModelImportLogPath), { recursive: true })
    diagnostics.appendLog(installModelImportLogPath, content)
  }
  const diagnostic = saveImportDiagnostic(runtimeLogDirectory, content,
    globalThis.__shotaiOllamaDiagnostic || { pid: ollamaRuntimePid, executable: '外部服务：未知', workingDirectory: '外部服务：未知' },
    { Ollama: ollamaRuntimeLogPath, ShotAI: join(runtimeLogDirectory, 'desktop.log'),
      Tasks: join(runtimeLogDirectory, 'tasks.jsonl'),
      ...Object.fromEntries(runtimeInstances.filter(instance => instance.id !== 'primary').map(instance => [instance.id, join(runtimeLogDirectory, `ollama-${instance.id}.log`)])) })
  return { ...diagnostic, downloadUrl: `/shotai/model-import-diagnostic/${diagnostic.filename}` }
}

async function reuseOllamaModelForImages(request, response) {
  try {
    const body = await readJsonRequest(request)
    const fileName = basename(String(body.fileName || ''))
    const sha256 = normalizeSha256(body.sha256)
    if (!fileName.toLowerCase().endsWith('.gguf') || !sha256) {
      respondJson(response, 400, { error: '模型文件信息不完整' })
      return
    }
    const source = ollamaBlobPath(sha256)
    if (!existsSync(source)) {
      respondJson(response, 404, { error: '没有找到可以复用的模型文件' })
      return
    }
    mkdirSync(imageModelDirectory, { recursive: true })
    const destination = join(imageModelDirectory, fileName)
    if (existsSync(destination)) unlinkSync(destination)
    linkSync(source, destination)
    respondJson(response, 200, { reused: true, fileName, sha256 })
  } catch (error) {
    respondJson(response, 500, { error: `复用失败：${error.message}` })
  }
}

function deleteImageModel(response, requestUrl) {
  const fileName = getImageModelName(requestUrl)
  if (!fileName) {
    respondJson(response, 400, { error: '没有找到要删除的模型文件' })
    return
  }
  const destination = join(imageModelDirectory, fileName)
  if (!existsSync(destination)) {
    respondJson(response, 404, { error: '模型文件已经不存在' })
    return
  }
  unlinkSync(destination)
  respondJson(response, 200, { fileName, deleted: true })
}

function createOllamaTarget(pathname, search = '') {
  const targetUrl = new URL(ollamaUrl)
  targetUrl.pathname = `${ollamaUrl.pathname.replace(/\/$/, '')}${pathname}`
  targetUrl.search = search
  return targetUrl
}

function createServiceTarget(baseUrl, pathname, search = '') {
  const targetUrl = new URL(baseUrl)
  targetUrl.pathname = `${baseUrl.pathname.replace(/\/$/, '')}${pathname}`
  targetUrl.search = search
  return targetUrl
}

async function checkOllama() {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 3_000)
  const startedAt = Date.now()

  try {
    const response = await fetch(createOllamaTarget('/api/version'), {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    })
    const body = response.ok ? await response.json() : {}
    return {
      ok: response.ok,
      status: response.status,
      version: body.version || 'unknown',
      latencyMs: Date.now() - startedAt,
    }
  } catch (error) {
    return {
      ok: false,
      status: 0,
      error:
        error instanceof Error && error.name === 'AbortError'
          ? 'Ollama 检测超时'
          : error.message,
      latencyMs: Date.now() - startedAt,
    }
  } finally {
    clearTimeout(timeout)
  }
}

function beginModelOperation(request, requestUrl) {
  const isBlob =
    /^\/ollama\/api\/blobs\//.test(requestUrl.pathname) ||
    requestUrl.pathname.startsWith('/shotai/model-import/files/')
  const token = { finished: false, statusBuffer: '' }
  modelOperationState.activeCount += 1
  modelOperationState.stage = isBlob ? 'upload' : 'create'
  modelOperationState.status = isBlob
    ? '正在写入模型文件'
    : '正在校验并安装模型，请勿退出 ShotAI'
  modelOperationState.startedAt ||= Date.now()
  modelOperationState.completedAt = 0
  modelOperationState.transferredBytes = 0
  modelOperationState.totalBytes = Number(request.headers['content-length'] || 0)
  if (isBlob) {
    request.on('data', (chunk) => {
      modelOperationState.transferredBytes += chunk.length
    })
  }
  return token
}

function updateModelOperationStatus(token, chunk) {
  token.statusBuffer += chunk.toString('utf8')
  const lines = token.statusBuffer.split('\n')
  token.statusBuffer = lines.pop() || ''
  for (const line of lines) {
    try {
      const body = JSON.parse(line)
      if (body.status) modelOperationState.status = String(body.status)
      if (body.error) modelOperationState.status = `模型安装失败：${body.error}`
    } catch {
      // Ollama create normally streams NDJSON; ignore non-JSON diagnostics.
    }
  }
}

function finishModelOperation(token, succeeded, message = '') {
  if (!token || token.finished) return
  runtimeMetadata.invalidate()
  token.finished = true
  modelOperationState.activeCount = Math.max(0, modelOperationState.activeCount - 1)
  if (message) modelOperationState.status = message
  else if (succeeded) modelOperationState.status = '模型文件处理完成'
  if (modelOperationState.activeCount === 0) {
    modelOperationState.stage = succeeded ? 'complete' : 'failed'
    modelOperationState.completedAt = Date.now()
    modelOperationState.startedAt = 0
  }
}

function imageResponseOutcome(chunks, status) {
  if (status >= 400) return { code: 'IMAGE_RUNTIME_HTTP_ERROR' }
  if (!chunks) return { code: 'IMAGE_RESPONSE_TOO_LARGE' }
  try {
    const result = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (result?.error) return { code: 'IMAGE_RUNTIME_ERROR' }
    const image = result?.data?.[0]
    const hasImage = [image?.b64_json, image?.url, result?.images?.[0]]
      .some(value => typeof value === 'string' && value.trim())
    return { code: hasImage ? undefined : 'IMAGE_OUTPUT_MISSING' }
  } catch {
    return { code: 'IMAGE_RESPONSE_INVALID' }
  }
}

function proxyLocalService(
  request,
  response,
  requestUrl,
  options,
) {
  const targetPath =
    requestUrl.pathname.replace(options.publicPrefix, '') || '/'
  const targetUrl = createServiceTarget(
    options.targetUrl,
    targetPath,
    requestUrl.search,
  )
  const proxyHeaders = { ...request.headers }
  const operation = options.operation || null
  let upstreamResponse = null
  let upstreamEnded = false
  let completed = false
  const outcome = options.inference ? new InferenceOutcome() : null
  let imageChunks = options.image ? [] : null
  let imageBytes = 0
  const complete = (failure) => {
    if (completed) return
    completed = true
    const result = failure || (options.image && upstreamEnded
      ? imageResponseOutcome(imageChunks, upstreamResponse.statusCode)
      : outcome?.finish())
    options.onComplete?.(upstreamEnded, result)
  }
  const failUpstream = (error) => {
    finishModelOperation(operation, false, `AI 服务连接中断：${error.message}`)
    complete(options.image ? { code: 'IMAGE_RUNTIME_CONNECTION_FAILED' } : undefined)
    if (response.destroyed) return
    if (response.headersSent) {
      response.destroy(error)
      return
    }
    respondJson(response, 502, {
      error: `无法连接主机上的${options.serviceLabel}：${error.message}`,
    })
  }
  const cancelUpstream = () => {
    if (completed) return
    finishModelOperation(operation, false, '模型导入连接已中断')
    if (upstreamResponse && !upstreamResponse.destroyed) {
      upstreamResponse.destroy()
    }
    if (!proxyRequest.destroyed) proxyRequest.destroy()
  }

  // The browser sends the public ShotAI address as Origin on POST requests.
  // Ollama only trusts loopback origins by default, so forwarding that header
  // makes LAN requests fail with 403 even though both services are on one host.
  // Ollama is intentionally kept behind this same-origin proxy.
  for (const header of [
    'host',
    'origin',
    'referer',
    'connection',
    'proxy-connection',
    'transfer-encoding',
    'upgrade',
  ]) {
    delete proxyHeaders[header]
  }
  proxyHeaders.host = targetUrl.host
  proxyHeaders['x-shotai-proxy'] = options.proxyName

  const proxyRequest = (targetUrl.protocol === 'https:' ? httpsRequest : httpRequest)(
    targetUrl,
    {
      method: request.method,
      headers: proxyHeaders,
    },
    (proxyResponse) => {
      upstreamResponse = proxyResponse
      if (outcome) proxyResponse.on('data', chunk => outcome.push(chunk))
      if (imageChunks) proxyResponse.on('data', chunk => {
        imageBytes += chunk.length
        if (imageBytes > 32 * 1024 * 1024) imageChunks = null
        else imageChunks?.push(chunk)
      })
      proxyResponse.once('end', () => { upstreamEnded = true })
      proxyResponse.once('aborted', () => failUpstream(new Error('AI 服务在响应完成前断开连接')))
      proxyResponse.once('error', failUpstream)
      response.writeHead(proxyResponse.statusCode || 502, proxyResponse.headers)
      if (operation) {
        proxyResponse.on('data', (chunk) => {
          if (options.captureStatus) updateModelOperationStatus(operation, chunk)
        })
        proxyResponse.once('end', () => {
          const status = proxyResponse.statusCode || 500
          finishModelOperation(
            operation,
            status >= 200 && status < 300,
            status >= 200 && status < 300
              ? ''
              : `模型文件处理失败（HTTP ${status}）`,
          )
          complete()
        })
      } else {
        proxyResponse.once('end', complete)
      }
      proxyResponse.pipe(response)
    },
  )

  proxyRequest.on('error', failUpstream)
  proxyRequest.once('close', complete)

  request.on('aborted', () => {
    cancelUpstream()
  })
  response.on('close', () => {
    // Once a POST body has arrived, aborting fetch() normally closes the
    // downstream response rather than emitting `aborted` on IncomingMessage.
    // Propagate that disconnect to Ollama/sd-server so the GPU task and its
    // concurrency slot do not survive a stopped or closed conversation.
    if (!response.writableEnded) cancelUpstream()
  })
  if (options.body) {
    proxyRequest.end(options.body)
  } else request.pipe(proxyRequest)
  return cancelUpstream
}

function proxyOllamaDirect(request, response, requestUrl, onComplete, body, target = ollamaUrl) {
  const trackedOperation =
    request.method === 'POST' &&
    /^\/ollama\/api\/(?:create|blobs\/)/.test(requestUrl.pathname)
      ? beginModelOperation(request, requestUrl)
      : null
  return proxyLocalService(request, response, requestUrl, {
    publicPrefix: /^\/ollama/,
    targetUrl: target,
    proxyName: 'lan',
    serviceLabel: 'AI 服务',
    operation: trackedOperation,
    captureStatus: requestUrl.pathname === '/ollama/api/create',
    onComplete,
    inference: isScheduledInference(request, requestUrl),
    body,
  })
}

function isScheduledInference(request, requestUrl) {
  return request.method === 'POST' &&
    /^\/ollama\/api\/(?:chat|generate|embed|embeddings)$/.test(requestUrl.pathname)
}

function proxyOllama(request, response, requestUrl) {
  const path = requestUrl.pathname.replace(/^\/ollama/, '')
  if (request.method === 'DELETE' && path === '/api/delete') {
    const load = inferenceLoadSnapshot()
    if (load.running || load.queued || modelOperationState.activeCount || modelMutationActive) {
      respondJson(response, 409, { code: 'MODEL_BUSY', error: '当前仍有任务，请结束后再删除模型' }); return
    }
    modelMutationActive = true
    void (async () => {
      try {
        const body = await readJsonRequest(request, 16384)
        if (typeof body.model !== 'string' || !body.model.trim()) { respondJson(response, 400, { code: 'INVALID_MODEL', error: '请指定有效模型名称' }); return }
        await changeModelEverywhere('/api/generate', { model: body.model, keep_alive: 0, stream: false })
        await changeModelEverywhere('/api/delete', { model: body.model }, 'DELETE')
        if (!response.destroyed) respondJson(response, 200, { deleted: true })
      } catch (error) {
        if (!response.destroyed) respondJson(response, error.status || 502, { code: 'MODEL_DELETE_FAILED', error: error.message })
      } finally { modelMutationActive = false }
    })()
    return
  }
  if ((request.method === 'GET' && ['/api/version', '/api/tags', '/api/ps'].includes(path)) ||
      (request.method === 'POST' && path === '/api/show')) {
    void (async () => {
      try {
        const body = request.method === 'POST' ? await readJsonRequest(request, 16384) : undefined
        const result = path === '/api/ps' ? await loadedAcrossRuntimes() : await metadataFromAvailable(path, body, request.headers['x-shotai-refresh'] === '1')
        if (path === '/api/ps' && !result.instances.some(instance => instance.online)) {
          respondJson(response, 503, { code: 'RUNTIME_UNAVAILABLE', error: 'AI 运行服务暂时不可用' }); return
        }
        if (!response.destroyed) respondJson(response, 200, result)
      } catch (error) {
        if (!response.destroyed) respondJson(response, error.status || 502, { error: error.message })
      }
    })()
    return
  }
  if (request.method !== 'GET') runtimeMetadata.invalidate()
  if (!isScheduledInference(request, requestUrl)) {
    proxyOllamaDirect(request, response, requestUrl)
    return
  }

  scheduleRequest(request, response, requestUrl, 'text')
}

function proxyImageDirect(request, response, requestUrl, onComplete, body) {
  return proxyLocalService(request, response, requestUrl, {
    publicPrefix: /^\/image/,
    targetUrl: imageRuntimeUrl,
    proxyName: 'shotai-image',
    serviceLabel: '图片创作服务',
    onComplete, body, image: Boolean(onComplete),
  })
}

function proxyImageRuntime(request, response, requestUrl) {
  const path = requestUrl.pathname
  if (request.method === 'POST' && ['/image/v1/images/generations', '/image/sdapi/v1/txt2img'].includes(path)) {
    scheduleRequest(request, response, requestUrl, 'image')
  } else if (request.method === 'GET' && path === '/image/v1/models') {
    proxyImageDirect(request, response, requestUrl)
  } else {
    respondJson(response, 404, { code: 'IMAGE_ROUTE_UNAVAILABLE', error: '图片服务仅提供文生图' })
  }
}

function clientIdentity(request) {
  const id = String(request.headers['x-shotai-client-id'] || '')
  return /^[a-zA-Z0-9_-]{8,80}$/.test(id) ? id : normalizeRemoteAddress(request.socket.remoteAddress)
}

async function scheduleRequest(request, response, requestUrl, kind) {
  if (globalThis.__shotaiImageSetupBusy) {
    respondJson(response, 503, { code: 'IMAGE_SETUP_IN_PROGRESS', error: '图片模型正在试运行，请稍后重试' }, { 'Retry-After': '5' })
    return
  }
  const id = randomBytes(16).toString('hex')
  response.setHeader('X-ShotAI-Task-Id', id)
  const operationHeader = String(request.headers['x-shotai-operation-id'] || '')
  const operationId = /^[a-zA-Z0-9_-]{8,100}$/.test(operationHeader) ? operationHeader : id
  const stageHeader = String(request.headers['x-shotai-task-stage'] || '')
  const stage = /^[a-z-]{1,40}$/.test(stageHeader) ? stageHeader : kind === 'image' ? 'image-generation' : 'inference'
  const task = inferenceTasks.create({ id, client: clientIdentity(request), kind, operationId, stage })
  const updateTask = (state, details) => inferenceTasks.update(id, state, details)
  const job = { client: clientIdentity(request), kind, ready: false, modelBytes: 0, context: 4096,
    start(done) {
      const runtimeId = kind === 'image' ? 'image' : runtimeFor(job).id
      updateTask('running', { model: job.model, runtimeId, requestOptions: job.requestOptions })
      if (kind === 'text') residentOptions.set(runtimeFor(job).id, { model: job.model, context: job.context, parallel: runtimeFor(job).parallel })
      let finished = false
      const finish = (upstreamEnded = false, result) => {
        if (finished) return
        finished = true
        const expectsDone = kind === 'text' && /\/(?:chat|generate)$/.test(requestUrl.pathname)
        const cancelled = task.state === 'cancel-requested'
        const success = upstreamEnded && response.statusCode < 400 && !result?.code && (!expectsDone || result?.done)
        updateTask(cancelled ? 'connection-closed' : success ? 'completed' : 'failed', {
          httpStatus: response.headersSent ? response.statusCode : undefined, model: job.model, runtimeId,
          code: cancelled ? 'CLIENT_CANCELLED' : result?.code || (success ? expectsDone ? 'MODEL_OUTPUT_COMPLETED' : 'HTTP_COMPLETED' : 'UPSTREAM_INCOMPLETE'),
          metrics: result,
        })
        if (cancelled && !upstreamEnded && kind === 'image' && globalThis.__shotaiRecoverCancelledImage) {
          // Keep the image barrier until the process that may still be sampling exits.
          void globalThis.__shotaiRecoverCancelledImage().catch(error => {
            console.error(`无法恢复已取消的图片服务：${error.message}`)
          }).finally(done)
        } else done()
      }
      const controller = new AbortController()
      job.abort = () => controller.abort()
      void (async () => {
        if (kind === 'image') {
          // The image barrier owns the slot; release idle LLM residency before diffusion.
          for (const instance of runtimeInstances) {
            let ps
            try {
              ps = await runtimeJson(instance.url, '/api/ps', { signal: controller.signal })
            } catch (error) {
              if (controller.signal.aborted) throw error
              console.warn(`[image] 任务 ${id} 无法读取 Ollama 实例 ${instance.id} 的驻留状态${error.status ? `（HTTP ${error.status}）` : ''}，继续请求图片服务。`)
              continue
            }
            for (const model of ps.models || []) {
              await runtimeJson(instance.url, '/api/generate', { body: { model: model.name || model.model, keep_alive: 0, stream: false }, signal: controller.signal, timeout: 30000 })
            }
          }
          schedulingResources.checkedAt = 0
        }
        if (controller.signal.aborted || response.destroyed) { finish(); return }
        job.abort = kind === 'image'
          ? proxyImageDirect(request, response, requestUrl, finish, job.body)
          : proxyOllamaDirect(request, response, requestUrl, finish, job.body, new URL(runtimeFor(job).url))
      })().catch((error) => {
        if (controller.signal.aborted || response.destroyed) { finish(); return }
        const code = 'GPU_TASK_PREPARE_FAILED'
        respondJson(response, 502, { code, error: kind === 'image' ? `无法为图片任务释放显存：${error.message}` : error.message })
        finish(false, { code })
      })
    } }
  if (!scheduler.enqueue(job)) {
    updateTask('rejected', { code: job.rejectionReason })
    const error = job.rejectionReason === 'client-queue-full'
      ? '当前设备已有两项任务正在处理或排队，请等待完成或停止已有任务后重试'
      : '当前服务的使用人数已达上限，请等待其他用户的任务结束后重试'
    respondJson(response, 429, { code: 'INFERENCE_QUEUE_FULL', reason: job.rejectionReason,
      error, concurrency: scheduler.snapshot() }, { 'Retry-After': '5' })
    return
  }
  const cancel = () => {
    if (job.state === 'done') return
    updateTask(job.state === 'queued' ? 'cancelled-before-start' : 'cancel-requested')
    scheduler.cancel(job)
  }
  request.once('aborted', cancel)
  response.once('close', () => { if (!response.writableEnded) cancel() })
  try {
    const chunks = []; let bytes = 0
    for await (const chunk of request) {
      bytes += chunk.length
      if (bytes > 64 * 1024 * 1024) {
        updateTask('failed', { code: 'INFERENCE_BODY_TOO_LARGE', httpStatus: 413 })
        scheduler.cancel(job); respondJson(response, 413, { code: 'INFERENCE_BODY_TOO_LARGE', error: '推理请求超过 64 MiB，请缩小图片或上下文' }); return
      }
      chunks.push(chunk)
    }
    if (job.state === 'done' || response.destroyed) return
    job.body = Buffer.concat(chunks)
    let body = {}
    if (/application\/json/i.test(request.headers['content-type'] || '')) {
      try { body = JSON.parse(job.body.toString('utf8')) } catch {
        updateTask('failed', { code: 'INVALID_JSON', httpStatus: 400 })
        scheduler.cancel(job); respondJson(response, 400, { code: 'INVALID_JSON', error: '请求格式无效' }); return
      }
    }
    job.model = String(body.model || '')
    if (kind === 'text' && requestUrl.pathname.endsWith('/generate') && Number(body.width) > 0 && Number(body.height) > 0) job.kind = 'image'
    job.context = Math.max(2048, Math.min(131072, Number(body.options?.num_ctx) || 4096))
    job.requestOptions = { contextLength: job.context, think: typeof body.think === 'boolean' ? body.think : null,
      outputTokens: Number.isFinite(body.options?.num_predict) ? body.options.num_predict : null }
    if (/\/(?:embed|embeddings)$/.test(requestUrl.pathname)) job.parallelLimit = 1
    // Metadata lookup never loads a model and is bounded; cancelled requests cannot resurrect.
    const resources = await scheduler.resourceProvider()
    const normalizeName = (name) => name.includes(':') ? name : `${name}:latest`
    const model = resources?.models.find((model) => normalizeName(model.name || model.model || '') === normalizeName(job.model))
    job.modelBytes = Number(model?.size || 0)
    if (job.state === 'done' || response.destroyed) return
    job.ready = true
    scheduler.drain()
  } catch (error) {
    if (job.state !== 'done') updateTask('failed', { code: 'INFERENCE_PREPARE_FAILED', httpStatus: 502 })
    scheduler.cancel(job)
    if (!response.destroyed && !response.headersSent) respondJson(response, 502, { code: 'INFERENCE_PREPARE_FAILED', error: error.message })
  }
}

function listImageModelFiles() {
  if (!existsSync(imageModelDirectory)) return []
  return readdirSync(imageModelDirectory, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() && /\.(?:gguf|safetensors|sft|ckpt)$/i.test(entry.name),
    )
    .map((entry) => entry.name)
    .sort()
}

function selectImageModelFiles(modelFiles) {
  const isComponent = (name) => /qwen|text.?encoder|full.?encoder.?small.?decoder|clip|t5|vae|(?:^|[-_.])ae(?:[-_.]|$)/i.test(name)
  const diffusion = modelFiles.find(
    (name) =>
      /flux.?2.*klein|z.?image.*turbo/i.test(name) && !isComponent(name),
  )
  if (diffusion) {
    const wantsEightB = /9b/i.test(diffusion)
    const encoders = modelFiles.filter(
      (name) => name.toLowerCase().endsWith('.gguf') && /qwen|text.?encoder/i.test(name),
    )
    const textEncoder =
      encoders.find((name) => wantsEightB ? /8b/i.test(name) : /4b/i.test(name)) ||
      encoders[0]
    const vae = modelFiles.find(
      (name) =>
        /full.?encoder.?small.?decoder|flux.?2.*vae|(?:^|[-_.])vae(?:[-_.]|$)|(?:^|[-_.])ae(?:[-_.]|$)/i.test(name) ||
        name.toLowerCase() === 'diffusion_pytorch_model.safetensors',
    )
    const missingFiles = []
    if (!textEncoder) missingFiles.push(wantsEightB ? 'Qwen3-8B 文字理解文件' : 'Qwen3-4B 文字理解文件')
    if (!vae) missingFiles.push('FLUX.2 图片处理文件')
    return {
      kind: 'pipeline',
      configured: missingFiles.length === 0,
      diffusion,
      textEncoder: textEncoder || '',
      vae: vae || '',
      missingFiles,
    }
  }

  const single = modelFiles.find(
    (name) =>
      /stable.?diffusion|sdxl|sd.?3|juggernaut|dreamshaper/i.test(name) &&
      !isComponent(name),
  )
  if (single) {
    return {
      kind: 'single',
      configured: true,
      single,
      missingFiles: [],
    }
  }
  return {
    kind: 'unknown',
    configured: false,
    missingFiles: modelFiles.length ? ['可识别的图片主模型文件'] : ['图片模型文件'],
  }
}

async function checkImageRuntime() {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 2_000)
  try {
    const response = await fetch(
      createServiceTarget(imageRuntimeUrl, '/v1/models'),
      { signal: controller.signal },
    )
    const body = response.ok ? await response.json().catch(() => null) : null
    return { online: Array.isArray(body?.data) && body.data.some(model => typeof model?.id === 'string' && model.id),
      status: response.status }
  } catch {
    return { online: false, status: 0 }
  } finally {
    clearTimeout(timeout)
  }
}

async function getImageRuntimeStatus() {
  const imported = globalThis.__shotaiImportedImageModel?.()
  const modelFiles = listImageModelFiles()
  const selection = selectImageModelFiles(modelFiles)
  const service = await checkImageRuntime()
  const runtimeFound =
    existsSync(join(imageRuntimeDirectory, 'sd-server.exe')) ||
    existsSync(join(imageRuntimeDirectory, 'sd-server'))
  const detectedModelLabel = modelFiles.some((name) => /z.?image.*turbo/i.test(name))
    ? 'Z-Image Turbo'
    : modelFiles.some((name) => /flux.?2.*klein.*9b/i.test(name))
      ? 'FLUX.2 Klein 9B'
      : modelFiles.some((name) => /flux.?2.*klein/i.test(name))
        ? 'FLUX.2 Klein 4B'
        : selection.single || imageRuntimeConfig.modelLabel || '本地图片模型'
  return {
    available: service.online,
    serviceOnline: service.online,
    serviceStatus: service.status,
    runtimeFound: imported?.runtimeFound ?? runtimeFound,
    modelConfigured: imported?.configured ?? selection.configured,
    modelLabel: imported?.label ?? detectedModelLabel,
    modelFiles: imported?.files ?? modelFiles,
    activeModelFile: globalThis.__shotaiImageRuntimeState?.activeModelFile || selection.single || selection.diffusion,
    modelKind: imported?.kind ?? selection.kind,
    missingFiles: imported ? [] : selection.missingFiles,
    managedPack: Boolean(imported),
    verified: service.online && globalThis.__shotaiImageRuntimeState?.verified === true,
    compute: service.online ? globalThis.__shotaiImageRuntimeState?.compute : undefined,
    runtimeError: service.online
      ? ''
      : globalThis.__shotaiImageRuntimeState?.error || '',
    modelDirectory: 'models/image',
    runtimeDirectory: 'runtime/image',
  }
}

function walkFiles(directory) {
  if (!existsSync(directory)) return []
  const files = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) files.push(...walkFiles(path))
    else if (entry.isFile()) files.push(path)
  }
  return files
}

function collectReferencedOllamaDigests() {
  const referenced = new Set()
  const manifestDirectory = join(ollamaModelDirectory, 'manifests')
  for (const path of walkFiles(manifestDirectory)) {
    try {
      const manifest = JSON.parse(readFileSync(path, 'utf8'))
      const digests = [manifest.config?.digest, ...(manifest.layers || []).map((layer) => layer.digest)]
      for (const digest of digests) {
        const normalized = normalizeSha256(digest)
        if (normalized) referenced.add(normalized)
      }
    } catch {
      // Ignore files that are not valid Ollama manifests.
    }
  }
  return referenced
}

function cleanupModelCache() {
  const removable = []
  for (const path of walkFiles(join(dataDirectory, 'models'))) {
    if (/\.(?:uploading|partial|tmp)$/i.test(path)) removable.push(path)
  }

  const referenced = collectReferencedOllamaDigests()
  const blobDirectory = join(ollamaModelDirectory, 'blobs')
  for (const path of walkFiles(blobDirectory)) {
    const fileName = basename(path)
    if (/^COPY\d+$/i.test(fileName)) {
      removable.push(path)
      continue
    }
    const match = fileName.match(/^sha256-([a-f0-9]{64})$/i)
    if (match && !referenced.has(match[1].toLowerCase())) removable.push(path)
  }

  let removedFiles = 0
  let removedBytes = 0
  for (const path of [...new Set(removable)]) {
    try {
      removedBytes += statSync(path).size
      unlinkSync(path)
      removedFiles += 1
    } catch {
      // A file may still be in use; leave it for the next cleanup.
    }
  }
  return { removedFiles, removedBytes }
}

const inferenceTasks = new TaskRegistry({ record: event => writeTaskEvent(runtimeLogDirectory, event), context: { version: releaseVersion, buildId } })
const maintenance = new ModelMaintenance({ directory: join(dataDirectory, 'maintenance'),
  list: async () => (await runtimeJson(ollamaUrl, '/api/tags')).models?.map(model => model.name || model.model).filter(Boolean) || [],
  unload: model => changeModelEverywhere('/api/generate', { model, keep_alive: 0, stream: false }),
  remove: model => changeModelEverywhere('/api/delete', { model }, 'DELETE'),
  cleanup: () => cleanupModelCache(),
})

function resolveStaticFile(pathname, acceptsHtml) {
  let decodedPath
  try {
    decodedPath = decodeURIComponent(pathname)
  } catch {
    return null
  }

  const requestedPath = decodedPath === '/' ? '/index.html' : decodedPath
  const candidate = resolve(webDirectory, `.${normalize(requestedPath)}`)
  const relativePath = relative(webDirectory, candidate)

  if (relativePath.startsWith('..') || relativePath.includes(`..${process.platform === 'win32' ? '\\' : '/'}`)) {
    return null
  }

  if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  if (acceptsHtml && !extname(requestedPath)) return join(webDirectory, 'index.html')
  return null
}

function serveStatic(request, response, requestUrl) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    respondJson(response, 405, { error: 'Method Not Allowed' })
    return
  }

  const filePath = resolveStaticFile(
    requestUrl.pathname,
    request.headers.accept?.includes('text/html') ?? false,
  )

  if (!filePath) {
    respondJson(response, 404, { error: 'Not Found' })
    return
  }

  const extension = extname(filePath).toLowerCase()
  const cacheControl =
    extension === '.html'
      ? 'no-store'
      : filePath.includes(`${process.platform === 'win32' ? '\\' : '/'}assets${process.platform === 'win32' ? '\\' : '/'}`)
        ? 'public, max-age=31536000, immutable'
        : 'public, max-age=3600'

  response.writeHead(200, {
    'Content-Type': contentTypes.get(extension) || 'application/octet-stream',
    'Content-Length': statSync(filePath).size,
    'Cache-Control': cacheControl,
  })

  if (request.method === 'HEAD') {
    response.end()
    return
  }
  createReadStream(filePath).pipe(response)
}

async function handleModelHealth(request, response) {
  if (request.method !== 'POST') { respondMethodNotAllowed(response, 'POST'); return }
  if (!canManageRequest(request)) { respondJson(response, 403, { code: 'ADMIN_REQUIRED', error: '请在主机上进行模型体检' }); return }
  const controller = new AbortController()
  let job
  response.once('close', () => {
    if (!response.writableEnded) { controller.abort(); if (job) scheduler.cancel(job) }
  })
  try {
    const chunks = []; let size = 0
    for await (const chunk of request) {
      size += chunk.length
      if (size > 8192) { respondJson(response, 413, { error: '体检参数过大' }); return }
      chunks.push(chunk)
    }
    const body = JSON.parse(Buffer.concat(chunks).toString())
    if (typeof body.model !== 'string' || !body.model.trim() || body.model.length > 200) {
      respondJson(response, 400, { code: 'INVALID_MODEL', error: '请指定有效模型名称' }); return
    }
    const run = async () => {
      const report = await inspectModel(runtimeFor(job || {}).url, body.model, { probe: body.probe === true, signal: controller.signal })
      try {
        mkdirSync(runtimeLogDirectory, { recursive: true })
        diagnostics.appendLog(join(runtimeLogDirectory, 'model-health.jsonl'), `${JSON.stringify({ ...report, buildId })}\n`)
      } catch { /* A read-only installation must not prevent the diagnostic response. */ }
      if (!response.destroyed) respondJson(response, 200, report)
    }
    if (body.probe !== true) { await run(); return }
    job = { client: clientIdentity(request), kind: 'text', model: body.model, modelBytes: 0, context: 2048, ready: false,
      abort: () => controller.abort(), start(done) { void run().catch((error) => {
        if (!response.destroyed) respondJson(response, 502, { error: error.message })
      }).finally(done) } }
    if (controller.signal.aborted) return
    if (!scheduler.enqueue(job)) { respondJson(response, 429, { code: 'INFERENCE_QUEUE_FULL', error: '任务额度已满，请稍后体检' }); return }
    const resources = await scheduler.resourceProvider()
    const normalizeName = (name) => name.includes(':') ? name : `${name}:latest`
    job.modelBytes = Number(resources?.models.find((model) => normalizeName(model.name || model.model || '') === normalizeName(body.model))?.size || 0)
    if (job.state === 'done' || controller.signal.aborted) return
    job.ready = true; scheduler.drain()
  } catch (error) {
    if (job) scheduler.cancel(job)
    if (!response.destroyed) respondJson(response, 400, { code: 'MODEL_HEALTH_REQUEST_FAILED', error: error.message })
  }
}

const server = createServer(async (request, response) => {
  const requestUrl = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`)
  if (requestUrl.pathname === '/shotai/runtime-settings') {
    if (!canManageRequest(request)) { respondJson(response, 403, { code: 'ADMIN_REQUIRED', error: '运行设置仅供主机管理员修改' }); return }
    const supported = ['embedded', 'managed'].includes(ollamaRuntimeSource)
    if (!['GET', 'POST'].includes(request.method)) { respondMethodNotAllowed(response, 'GET, POST'); return }
    try {
      const gpu = await readGpuUsage()
      const visible = String(process.env.CUDA_VISIBLE_DEVICES || '').split(',').map(value => value.trim()).filter(Boolean)
      const devices = (gpu?.devices || []).filter(device => !visible.length || visible.includes(device.uuid) || visible.includes(String(device.index)))
      if (request.method === 'POST') {
        if (!supported) { respondJson(response, 409, { code: 'EXTERNAL_RUNTIME', error: '外部运行服务请在服务所在主机配置' }); return }
        const body = await readJsonRequest(request, 2048)
        if (!runtimeSettings.modes.includes(body.mode) || !Number.isInteger(body.parallelPerInstance) || body.parallelPerInstance < 1 || body.parallelPerInstance > 5 || Object.keys(body).some(key => !['mode', 'parallelPerInstance'].includes(key))) {
          respondJson(response, 400, { code: 'INVALID_RUNTIME_SETTINGS', error: '无效的运行设置' }); return
        }
        if (body.mode !== 'single' && devices.length < 2) { respondJson(response, 400, { code: 'MULTIPLE_GPUS_REQUIRED', error: '需要检测到至少两张可见的 NVIDIA 显卡' }); return }
        const saved = runtimeSettings.saveRuntimeSettings(process.env.SHOTAI_CONFIG_PATH || join(dataDirectory, 'lan.config.json'), body, fileConfig)
        fileConfig.ollamaRuntime = saved.ollamaRuntime
      }
      const configured = runtimeSettings.normalizeRuntimeSettings(fileConfig.ollamaRuntime)
      respondJson(response, 200, { supported, configured, active: activeRuntimeSettings,
        restartRequired: configured.mode !== activeRuntimeSettings.mode || configured.parallelPerInstance !== activeRuntimeSettings.parallelPerInstance,
        gpuCount: devices.length, devices: devices.map(({ index, uuid, name }) => ({ index, uuid, name })) })
    } catch { respondJson(response, 500, { code: 'RUNTIME_SETTINGS_FAILED', error: '运行设置保存或读取失败，原配置保持不变' }) }
    return
  }
  if (requestUrl.pathname === '/shotai/task-events') {
    if (request.method !== 'POST') { respondMethodNotAllowed(response, 'POST'); return }
    try {
      const body = await readJsonRequest(request, 2048), operationId = String(request.headers['x-shotai-operation-id'] || '')
      const tools = ['decision', 'list_sources', 'read_document', 'search_document', 'answer_document', 'summarize_document', 'read_sheet', 'create_table', 'filter_table', 'aggregate_table', 'deduplicate_table', 'join_tables', 'compare_tables', 'write_file', 'edit_excel', 'replace_word', 'finish']
      if (!/^[a-zA-Z0-9_-]{8,100}$/.test(operationId) || !tools.includes(body.tool) || !['started', 'completed', 'failed'].includes(body.state) ||
        (body.durationMs !== undefined && (!Number.isFinite(body.durationMs) || body.durationMs < 0 || body.durationMs > 3600000)) || (body.cached !== undefined && typeof body.cached !== 'boolean')) {
        respondJson(response, 400, { code: 'INVALID_TASK_EVENT', error: '任务记录无效' }); return
      }
      writeTaskEvent(runtimeLogDirectory, { version: releaseVersion, buildId, operationId, id: operationId, kind: 'office', stage: 'tool',
        state: `tool-${body.state}`, tool: body.tool, durationMs: body.durationMs, cached: body.cached })
      respondJson(response, 200, { recorded: true })
    } catch { respondJson(response, 400, { code: 'INVALID_TASK_EVENT', error: '任务记录无效' }) }
    return
  }
  if (requestUrl.pathname === '/shotai/office-results') {
    if (request.method !== 'POST') { respondMethodNotAllowed(response, 'POST'); return }
    const operationId = String(request.headers['x-shotai-operation-id'] || '')
    try {
      const body = await readJsonRequest(request, 4096)
      if (!/^[a-zA-Z0-9_-]{8,100}$/.test(operationId) || !Array.isArray(body.files) || body.files.length < 1 || body.files.length > 4 ||
          body.files.some(file => !file || !['excel', 'word', 'pdf'].includes(file.kind) || !Number.isInteger(file.checks) || file.checks < 0 || file.checks > 1000)) {
        respondJson(response, 400, { code: 'INVALID_FILE_RESULT', error: '文件校验记录无效' }); return
      }
      writeTaskEvent(runtimeLogDirectory, { version: releaseVersion, buildId, id: operationId, operationId,
        kind: 'office', state: 'file-validated', evidence: 'client-file-validation', files: body.files.map(file => ({ kind: file.kind, checks: file.checks })) })
      respondJson(response, 200, { recorded: true })
    } catch { respondJson(response, 400, { code: 'INVALID_FILE_RESULT', error: '文件校验记录无效' }) }
    return
  }
  if (requestUrl.pathname.startsWith('/shotai/tasks/')) {
    if (request.method !== 'GET') { respondMethodNotAllowed(response, 'GET'); return }
    const task = inferenceTasks.get(requestUrl.pathname.slice('/shotai/tasks/'.length))
    if (!task || (task.client !== clientIdentity(request) && !canManageRequest(request))) { respondJson(response, 404, { code: 'TASK_NOT_FOUND', error: '任务不存在' }); return }
    respondJson(response, 200, { task }); return
  }
  if (requestUrl.pathname === '/shotai/model-maintenance') {
    if (!canManageRequest(request)) { respondJson(response, 403, { code: 'ADMIN_REQUIRED', error: '模型清理仅供主机管理员使用' }); return }
    if (request.method === 'GET') { respondJson(response, 200, { job: maintenance.snapshot() }); return }
    if (request.method !== 'POST') { respondMethodNotAllowed(response, 'POST'); return }
    if (!ollamaRuntimeIsolated) { respondJson(response, 403, { code: 'RUNTIME_NOT_ISOLATED', error: '不能清理外部或非隔离 Ollama' }); return }
    try {
      const body = await readJsonRequest(request, 1024)
      if (body.confirm !== '清理模型') { respondJson(response, 400, { code: 'CONFIRM_REQUIRED', error: '缺少清理确认' }); return }
      const load = inferenceLoadSnapshot()
      if (maintenance.active || modelMutationActive || modelOperationState.activeCount || load.running || load.queued) { respondJson(response, 409, { code: 'MODEL_BUSY', error: '当前仍有任务，请结束后再清理' }); return }
      const job = maintenance.start()
      writeTaskEvent(runtimeLogDirectory, { id: job.id, kind: 'maintenance', state: 'running' })
      void maintenance.done.then(() => writeTaskEvent(runtimeLogDirectory, { id: job.id, kind: 'maintenance', state: maintenance.snapshot().state }))
        .catch(error => console.error(`清理任务记录失败：${error.message}`))
      respondJson(response, 202, { job })
    } catch (error) { respondJson(response, 500, { code: 'MAINTENANCE_FAILED', error: error.message }) }
    return
  }
  if (maintenance.active && request.method !== 'GET' && /^\/(ollama|image|image-runtime|shotai\/model-import\/files|shotai\/model-cache|shotai\/models\/health)/.test(requestUrl.pathname)) {
    respondJson(response, 409, { code: 'MODEL_MAINTENANCE_ACTIVE', error: '模型清理正在后台执行，请稍后重试', taskId: maintenance.snapshot().id }); return
  }
  if (modelMutationActive && request.method !== 'GET' && /^\/(ollama|image|shotai\/models\/health)/.test(requestUrl.pathname)) {
    respondJson(response, 409, { code: 'MODEL_BUSY', error: '模型管理操作正在执行，请稍后重试' }); return
  }
  if (modelOperationState.activeCount && isScheduledInference(request, requestUrl)) {
    respondJson(response, 409, { code: 'MODEL_BUSY', error: '模型正在导入，请等待导入完成后重试' }); return
  }
  requestCount += 1
  markClientOnline(request, requestUrl)

  if (requestUrl.pathname === '/shotai/monitor/session') {
    if (request.method !== 'GET') {
      respondMethodNotAllowed(response, 'GET')
      return
    }
    respondJson(response, 200, {
      authenticated: Boolean(monitorSession(request)),
      username: monitorUsername,
    })
    return
  }

  if (requestUrl.pathname === '/shotai/monitor/login') {
    if (request.method !== 'POST') {
      respondMethodNotAllowed(response, 'POST')
      return
    }
    const remoteAddress = normalizeRemoteAddress(request.socket.remoteAddress)
    const failure = monitorLoginFailures.get(remoteAddress) || {
      attempts: 0,
      lockedUntil: 0,
      lastAttempt: 0,
    }
    if (failure.lockedUntil > Date.now()) {
      respondJson(response, 429, { error: '尝试次数过多，请稍后再试' })
      return
    }
    try {
      const body = await readJsonRequest(request, 8 * 1024)
      const valid =
        constantTimeEqual(body.username, monitorUsername) &&
        constantTimeEqual(body.password, monitorPassword)
      if (!valid) {
        failure.attempts += 1
        failure.lastAttempt = Date.now()
        if (failure.attempts >= 5) {
          failure.lockedUntil = Date.now() + 60 * 1000
          failure.attempts = 0
        }
        monitorLoginFailures.set(remoteAddress, failure)
        respondJson(response, 401, { error: '用户名或密码不正确' })
        return
      }
      monitorLoginFailures.delete(remoteAddress)
      const token = randomBytes(32).toString('hex')
      monitorSessions.set(token, Date.now() + MONITOR_SESSION_TTL_MS)
      response.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Set-Cookie': `${MONITOR_SESSION_COOKIE}=${token}; Path=/shotai/monitor; HttpOnly; SameSite=Strict; Max-Age=${MONITOR_SESSION_TTL_MS / 1000}`,
        'X-Content-Type-Options': 'nosniff',
        'X-ShotAI-Version': releaseVersion,
        'X-ShotAI-API-Version': '2',
      })
      response.end(JSON.stringify({ authenticated: true, username: monitorUsername }))
    } catch (error) {
      respondJson(response, 400, { error: error.message || '登录信息无法识别' })
    }
    return
  }

  if (requestUrl.pathname === '/shotai/monitor/logout') {
    if (request.method !== 'POST') {
      respondMethodNotAllowed(response, 'POST')
      return
    }
    const token = monitorSession(request)
    if (token) monitorSessions.delete(token)
    response.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Set-Cookie': `${MONITOR_SESSION_COOKIE}=; Path=/shotai/monitor; HttpOnly; SameSite=Strict; Max-Age=0`,
      'X-Content-Type-Options': 'nosniff',
      'X-ShotAI-Version': releaseVersion,
      'X-ShotAI-API-Version': '2',
    })
    response.end(JSON.stringify({ authenticated: false }))
    return
  }

  if (requestUrl.pathname === '/shotai/monitor/snapshot') {
    if (!requireMonitorAccess(request, response)) return
    if (request.method !== 'GET') {
      respondMethodNotAllowed(response, 'GET')
      return
    }
    respondJson(response, 200, await getMonitorSnapshot())
    return
  }

  if (requestUrl.pathname === '/shotai/system') {
    if (request.method !== 'GET') {
      respondMethodNotAllowed(response, 'GET')
      return
    }
    const canManage = canManageRequest(request)
    const hostRequest = isHostRequest(request)
    respondJson(response, 200, {
      version: releaseVersion,
      buildId,
      apiVersion: 2,
      platform: process.platform,
      isHost: hostRequest,
      canManage,
      port,
      ollama: {
        source: ollamaRuntimeSource,
        endpoint: ollamaUrl.origin,
        modelDirectory: hostRequest
          ? ollamaRuntimeModelDirectory
          : '由主机统一管理',
        pid: hostRequest && ollamaRuntimePid > 0 ? ollamaRuntimePid : undefined,
        isolated: ollamaRuntimeIsolated,
        systemOllamaDetected,
        computeLibrary: ollamaRuntimeComputeLibrary,
        offline: ollamaRuntimeOffline,
        instances: runtimeInstances.map(({ id, gpuId, parallel }) => ({ id, gpuId: gpuId || '', parallel })),
      },
      logs: {
        directory: hostRequest ? runtimeLogDirectory : '由主机统一管理',
      },
      concurrency: inferenceLoadSnapshot(),
    })
    return
  }

  if (requestUrl.pathname === '/shotai/models/health') {
    await handleModelHealth(request, response)
    return
  }
  if (requestUrl.pathname === '/shotai/models/loaded') {
    if (request.method !== 'GET') { respondMethodNotAllowed(response, 'GET'); return }
    try {
      const ps = await loadedAcrossRuntimes()
      respondJson(response, 200, { checkedAt: new Date().toISOString(), models: (ps.models || []).map(loadedModelStatus), concurrency: scheduler.snapshot() })
    } catch (error) { respondJson(response, 503, { code: 'MODEL_STATUS_UNAVAILABLE', error: error.message }) }
    return
  }

  if (requestUrl.pathname === '/shotai/model-import-log') {
    if (!canManageRequest(request)) {
      respondJson(response, 403, { error: '请在运行 ShotAI 的主机上记录模型导入日志' })
      return
    }
    if (request.method !== 'POST') {
      respondJson(response, 405, { error: '不支持这项操作' })
      return
    }
    try {
      const body = await readJsonRequest(request, 48 * 1024)
      const diagnostic = await appendModelImportFailure(body)
      respondJson(response, 201, { saved: true, ...diagnostic })
    } catch (error) {
      respondJson(response, 500, { error: `导入日志写入失败：${error.message}` })
    }
    return
  }

  if (requestUrl.pathname.startsWith('/shotai/model-import-diagnostic/')) {
    if (!canManageRequest(request)) { respondJson(response, 403, { error: '诊断文件仅供主机管理员查看' }); return }
    if (request.method !== 'GET') { respondMethodNotAllowed(response, 'GET'); return }
    const name = requestUrl.pathname.slice('/shotai/model-import-diagnostic/'.length)
    if (!/^model-import-diagnostic-\d+-[a-f0-9-]+\.log$/.test(name)) { respondJson(response, 400, { error: '无效诊断文件' }); return }
    const path = join(runtimeLogDirectory, name)
    if (!existsSync(path)) { respondJson(response, 404, { error: '诊断文件不存在' }); return }
    response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
    createReadStream(path).pipe(response)
    return
  }

  if (requestUrl.pathname === '/shotai/open-log-directory') {
    if (!isHostRequest(request)) { respondJson(response, 403, { error: '请在主机上打开日志目录' }); return }
    if (request.method !== 'POST') { respondMethodNotAllowed(response, 'POST'); return }
    if (typeof globalThis.__shotaiOpenLogDirectory !== 'function') { respondJson(response, 409, { error: `请手动打开 ${runtimeLogDirectory}` }); return }
    try {
      const error = await globalThis.__shotaiOpenLogDirectory()
      if (error) throw new Error(error)
      respondJson(response, 200, { opened: true })
    } catch (error) { respondJson(response, 500, { error: error.message }) }
    return
  }

  if (requestUrl.pathname.startsWith('/shotai/model-import/files/')) {
    if (!canManageRequest(request)) {
      respondJson(response, 403, { error: '请在运行 ShotAI 的主机上导入模型' })
      return
    }
    if (request.method !== 'PUT') {
      respondMethodNotAllowed(response, 'PUT')
      return
    }
    saveChatModelFile(request, response, requestUrl)
    return
  }

  if (requestUrl.pathname === '/healthz') {
    const [ollama, imageRuntime] = await Promise.all([
      checkOllama(),
      getImageRuntimeStatus(),
    ])
    respondJson(response, ollama.ok ? 200 : 503, {
      status: ollama.ok ? 'ok' : 'degraded',
      service: 'ShotAI LAN',
      web: { ok: true },
      proxy: { ok: true, stripsBrowserOrigin: true },
      ollama,
      imageRuntime,
    })
    return
  }

  if (requestUrl.pathname === '/image-runtime/status') {
    respondJson(response, 200, await getImageRuntimeStatus())
    return
  }

  if (requestUrl.pathname === '/image-runtime/models/reuse') {
    if (!canManageRequest(request)) {
      respondJson(response, 403, { error: '请在运行 ShotAI 的主机上管理模型' })
      return
    }
    if (request.method !== 'POST') {
      respondJson(response, 405, { error: '不支持这项操作' })
      return
    }
    await reuseOllamaModelForImages(request, response)
    return
  }

  if (requestUrl.pathname.startsWith('/image-runtime/models/')) {
    if (!canManageRequest(request)) {
      respondJson(response, 403, { error: '请在运行 ShotAI 的主机上管理图片模型' })
      return
    }
    if (request.method === 'PUT') {
      saveImageModel(request, response, requestUrl)
      return
    }
    if (request.method === 'DELETE') {
      deleteImageModel(response, requestUrl)
      return
    }
    respondJson(response, 405, { error: '不支持这项操作' })
    return
  }

  if (requestUrl.pathname === '/image-runtime/restart') {
    if (!canManageRequest(request)) {
      respondJson(response, 403, { error: '请在运行 ShotAI 的主机上重新载入图片模型' })
      return
    }
    const desktopRestart = globalThis.__shotaiRestartImageRuntime
    if (globalThis.__shotaiImageSetupBusy || globalThis.__shotaiImportedImageModel?.()) {
      respondJson(response, 409, { error: '请在设置中的图片能力页面管理已导入的模型' })
      return
    }
    const managedByDesktop =
      typeof desktopRestart === 'function' || typeof process.send === 'function'
    if (typeof desktopRestart === 'function') {
      Promise.resolve(desktopRestart()).catch((error) => {
        console.error(`图片服务重新载入失败：${error.message}`)
      })
    }
    else if (typeof process.send === 'function') {
      process.send({ type: 'restart-image-runtime' })
    }
    respondJson(response, 202, {
      accepted: true,
      restartRequired: !managedByDesktop,
      message: managedByDesktop
        ? '图片服务正在重新载入'
        : '请重新启动 ShotAI 以载入图片模型',
    })
    return
  }

  if (requestUrl.pathname === '/shotai/model-cache') {
    if (!canManageRequest(request)) {
      respondJson(response, 403, { error: '请在运行 ShotAI 的主机上清理模型临时文件' })
      return
    }
    if (request.method !== 'DELETE') {
      respondJson(response, 405, { error: '不支持这项操作' })
      return
    }
    const load = inferenceLoadSnapshot()
    if (modelOperationState.activeCount > 0 || load.running > 0 || load.queued > 0) {
      respondJson(response, 409, { error: '当前仍有模型导入或推理任务，请等待所有任务结束后再清理' })
      return
    }
    respondJson(response, 200, cleanupModelCache())
    return
  }

  if (requestUrl.pathname === '/ollama' || requestUrl.pathname.startsWith('/ollama/')) {
    if (request.method === 'DELETE') {
      const load = inferenceLoadSnapshot()
      if (modelOperationState.activeCount > 0 || load.running > 0 || load.queued > 0) {
        respondJson(response, 409, { error: '模型仍有导入或推理任务，请等待所有任务结束后再删除' })
        return
      }
    }
    if (isProtectedOllamaRequest(request, requestUrl) && !canManageRequest(request)) {
      respondJson(response, 403, { error: '模型由主机管理员统一管理' })
      return
    }
    if (request.method === 'POST' && isProtectedOllamaRequest(request, requestUrl)) {
      const load = inferenceLoadSnapshot()
      if (load.running || load.queued) { respondJson(response, 409, { code: 'MODEL_BUSY', error: '当前仍有任务，请结束后再管理模型' }); return }
    }
    proxyOllama(request, response, requestUrl)
    return
  }

  if (requestUrl.pathname === '/image' || requestUrl.pathname.startsWith('/image/')) {
    proxyImageRuntime(request, response, requestUrl)
    return
  }

  serveStatic(request, response, requestUrl)
})

const embeddedInDesktop = process.env.SHOTAI_EMBEDDED === '1'
globalThis.__shotaiLanServer = server

server.on('error', (error) => {
  globalThis.__shotaiLanServerError = error
  if (typeof process.send === 'function') {
    process.send({ type: 'server-error', message: error.message, code: error.code })
  }
  if (error.code === 'EADDRINUSE') {
    console.error(`端口 ${port} 已被占用，请修改 lan.config.json 中的 port。`)
  } else {
    console.error(error)
  }
  if (!embeddedInDesktop) process.exit(1)
})

server.listen(port, host, () => {
  console.log('')
  console.log('ShotAI 内网网页版已启动')
  console.log(`本机访问：http://127.0.0.1:${port}`)

  if (host === '0.0.0.0' || host === '::') {
    const addresses = Object.values(networkInterfaces())
      .flat()
      .filter(
        (item) =>
          item &&
          item.family === 'IPv4' &&
          !item.internal,
      )
      .map((item) => item.address)

    for (const address of [...new Set(addresses)]) {
      console.log(`内网访问：http://${address}:${port}`)
    }
  } else {
    console.log(`监听地址：http://${host}:${port}`)
  }

  console.log(`Ollama 代理：${ollamaUrl.origin}`)
  console.log('按 Ctrl+C 停止服务')
  console.log('')
  if (typeof process.send === 'function') {
    process.send({ type: 'server-ready', port, host })
  }
  globalThis.__shotaiLanServerReady = true
})

function shutdown() {
  server.close(() => process.exit(0))
}

if (!embeddedInDesktop) {
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}
