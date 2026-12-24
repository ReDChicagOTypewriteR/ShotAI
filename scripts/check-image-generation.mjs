import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'

const appUrl = process.env.SHOTAI_TEST_URL || 'http://127.0.0.1:5173'
const browser = await chromium.launch({
  headless: true,
  executablePath:
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
})

let capturedRequest
let qualityRequest
let activeModelFile
const fixtureImage = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mNk+M/wn4GBgYGJAQoAHgQCAZ7HXmQAAAAASUVORK5CYII='
let editRequests = 0
let failNextImage = false
let routeRequests = 0
const sceneRequest = '给我一张雨夜街景'
const sceneDescription = '雨夜里的老街，青石路反光，街边店铺亮着暖色灯。'
const daytimeRequest = '同样的场景，再出一张白天版'
const daytimeDescription = '同一条青石老街，白天的自然光，沿街店铺与雨后的倒影。'
const posterRequest = '活动宣传图就拜托你了'
const posterQuestion = '海报上要放什么活动名称？'
const posterDescription = '秋季读书会活动海报，暖色书页和秋叶，标题为秋季读书会。'

const reply = (route, content) => route.fulfill({
  contentType: 'application/x-ndjson',
  body: JSON.stringify({ message: { content }, done: true }) + '\n',
})

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, locale: 'zh-CN' })
  let setupVerified = false
  await page.addInitScript(() => {
    window.shotaiImages = {
      onProgress: () => () => {},
      importFolder: async () => {
        await fetch('/__test-image-import', { method: 'POST' })
        return { verified: true }
      },
      test: async () => ({ verified: true, compute: 'cuda' }),
    }
  })
  await page.route('**/__test-image-import', route => {
    setupVerified = true
    return route.fulfill({ status: 204 })
  })
  page.on('console', (message) => {
    if (message.type() === 'error') console.error(message.text())
  })
  await page.route('**/image-runtime/status', async (route) => {
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        available: true,
        serviceOnline: true,
        serviceStatus: 200,
        runtimeFound: true,
        modelConfigured: true,
        verified: setupVerified,
        compute: setupVerified ? 'cuda' : undefined,
        modelLabel: 'FLUX.2 Klein 4B',
        modelFiles: ['flux2-klein-4b.q4_k.gguf', ...(activeModelFile ? [activeModelFile] : [])],
        activeModelFile,
        modelDirectory: 'models/image',
        runtimeDirectory: 'runtime/image',
      }),
    })
  })
  await page.route('**/shotai/system', async (route) => {
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        version: '1.0.0',
        isHost: true,
        canManage: true,
        port: 9090,
      }),
    })
  })
  await page.route('**/image/v1/images/generations', async (route) => {
    capturedRequest = route.request().postDataJSON()
    if (failNextImage) {
      failNextImage = false
      return route.fulfill({ status: 500, json: { error: '测试图片任务失败' } })
    }
    await new Promise((resolve) => setTimeout(resolve, 650))
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        created: Date.now(),
        data: [{ b64_json: fixtureImage }],
      }),
    })
  })
  await page.route('**/image/sdapi/v1/txt2img', route => {
    qualityRequest = route.request().postDataJSON()
    return route.fulfill({ json: { images: [fixtureImage] } })
  })
  await page.route('**/image/sdapi/v1/img2img', async (route) => {
    editRequests += 1
    await route.abort()
  })
  await page.route('**/ollama/api/**', async (route) => {
    const request = route.request()
    const pathname = new URL(request.url()).pathname

    if (pathname.endsWith('/version')) {
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ version: '0.33.0-image-test' }),
      })
    }
    if (pathname.endsWith('/tags')) {
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          models: [
            {
              name: 'local-chat-test:latest',
              model: 'local-chat-test:latest',
              modified_at: new Date().toISOString(),
              size: 5_700_000_000,
              digest: 'sha256:image-generation-test',
              details: {
                format: 'gguf',
                family: 'qwen',
                families: ['qwen'],
                parameter_size: '1B',
                quantization_level: 'Q4',
              },
            },
          ],
        }),
      })
    }
    if (pathname.endsWith('/ps')) {
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ models: [] }),
      })
    }
    if (pathname.endsWith('/show')) {
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          details: {
            format: 'gguf',
            family: 'qwen',
            parameter_size: '1B',
            quantization_level: 'Q4',
          },
          capabilities: ['completion'],
        }),
      })
    }
    if (pathname.endsWith('/chat')) {
      const messages = request.postDataJSON().messages
      const input = messages.at(-1).content
      const system = messages[0]?.content
      if (!system?.includes('任务调度器')) {
        return reply(route, input === '你好' ? '你好，有什么可以帮你？' : '夜景拍摄可以使用慢门和三脚架。')
      }
      routeRequests += 1
      if (input === sceneRequest) return reply(route, JSON.stringify({ action: 'image', prompt: sceneDescription, canvas: 'landscape' }))
      if (input === daytimeRequest) {
        assert.ok(messages.some(message => message.role === 'assistant' && message.content.includes(sceneDescription)))
        return reply(route, JSON.stringify({ action: 'image', prompt: daytimeDescription }))
      }
      if (input === posterRequest) return reply(route, JSON.stringify({ action: 'clarify', question: posterQuestion }))
      if (input === '秋季读书会') {
        assert.match(system, /待补充任务/)
        assert.ok(system.includes(posterRequest) && system.includes(posterQuestion))
        return reply(route, JSON.stringify({ action: 'image', prompt: posterDescription, canvas: 'portrait' }))
      }
      return reply(route, '{"action":"chat"}')
    }
    return route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({ error: `unhandled test route: ${pathname}` }),
    })
  })

  await page.goto(`${appUrl}/#workbench`, {
    waitUntil: 'networkidle',
    timeout: 20_000,
  })
  await page.waitForFunction(
    () => Boolean(document.querySelector('.model-select')?.textContent?.trim()),
    undefined,
    { timeout: 20_000 },
  )
  const chatModelBefore = await page.locator('.model-select').innerText()

  const composer = page.getByLabel('输入问题')
  await composer.fill('如何生成图片模型？')
  if (await page.locator('.composer-auto-route').count()) {
    throw new Error('image tutorial question was incorrectly routed to generation')
  }
  await composer.fill('帮我生成一段 Python 代码')
  if (await page.locator('.composer-auto-route').count()) {
    throw new Error('code generation request was incorrectly routed to image generation')
  }

  await composer.fill('怎么拍出一张有电影感的雨夜照片？')
  assert.equal(await page.locator('.composer-auto-route').count(), 0)

  const prompt = '给我一张银色航天器停在火星基地的照片'
  await composer.fill(prompt)
  const automaticGenerationRoute = page.locator('.composer-auto-route')
  await automaticGenerationRoute
    .getByText('将自动生成图片 · FLUX.2 Klein 4B', { exact: true })
    .waitFor()
  await page.screenshot({
    path: '/private/tmp/shotai-image-auto-route.png',
    fullPage: false,
  })
  await composer.press('Enter')
  const generatingState = page.locator('.inline-image-generating')
  await page.waitForTimeout(150)
  if (!(await generatingState.count())) {
    const state = await page.evaluate(() => ({
      text: document.body.innerText.slice(-1200),
      composer: document.querySelector('.composer-textarea')?.value,
      messageCount: document.querySelectorAll('.elx-bubble-list__item').length,
      messages: Array.from(document.querySelectorAll('.elx-bubble-list__item')).map(
        (node) => node.textContent,
      ),
    }))
    throw new Error(`inline generation did not start: ${JSON.stringify(state)}`)
  }
  await generatingState.waitFor({ state: 'visible', timeout: 5_000 })
  if (!(await generatingState.getByText(/正在载入并绘制/).count())) {
    throw new Error('inline image generation animation is missing status text')
  }
  assert.equal(await generatingState.locator('.inline-image-progress').count(), 0)
  assert.equal(await generatingState.locator('.task-status-elapsed').count(), 1)
  assert.equal(routeRequests, 0)
  await page.waitForFunction(
    () => document.body.innerText.includes('图片已根据你的描述在本地生成'),
    undefined,
    { timeout: 10_000 },
  )

  if (
    capturedRequest?.model !== 'FLUX.2 Klein 4B' ||
    capturedRequest?.prompt !== prompt ||
    capturedRequest?.width !== 1024 ||
    capturedRequest?.height !== 1024 ||
    capturedRequest?.size !== '1024x1024' ||
    capturedRequest?.response_format !== 'b64_json' ||
    capturedRequest?.steps !== 4 ||
    capturedRequest?.cfg_scale !== 1
  ) {
    throw new Error(
      `image request is incorrect: ${JSON.stringify(capturedRequest)}`,
    )
  }

  const imageLoaded = await page
    .locator('.message-image-grid img')
    .last()
    .evaluate((image) => image.complete && image.naturalWidth > 0)
  if (!imageLoaded) throw new Error('generated image preview did not load')
  if (!(await page.getByRole('button', { name: '保存生成的图片' }).count())) {
    throw new Error('generated image download action is missing')
  }
  const chatModelAfter = await page.locator('.model-select').innerText()
  if (chatModelAfter !== chatModelBefore) {
    throw new Error('chat model changed after image generation')
  }

  await composer.fill('再优化一下这段代码')
  if (await page.locator('.composer-auto-route').count()) {
    throw new Error('follow-up code request was incorrectly routed to image editing')
  }

  await composer.fill('再加一点蓝色，并让灯光更自然')
  assert.equal(await page.locator('.composer-auto-route').count(), 0)
  assert.equal(editRequests, 0)
  await composer.fill('')
  await page.waitForTimeout(600)
  const storedHistoryCount = await page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const openRequest = indexedDB.open('shotai-local')
        openRequest.onerror = () => reject(openRequest.error)
        openRequest.onsuccess = () => {
          const database = openRequest.result
          const request = database
            .transaction('image-history', 'readonly')
            .objectStore('image-history')
            .get('primary')
          request.onerror = () => reject(request.error)
          request.onsuccess = () => {
            resolve(Array.isArray(request.result) ? request.result.length : 0)
            database.close()
          }
        }
      }),
  )
  if (storedHistoryCount !== 1) {
    throw new Error(`generated image was not saved: ${storedHistoryCount}`)
  }
  await page.reload({ waitUntil: 'networkidle' })
  await page.locator('.message-image-grid img').first().waitFor({ timeout: 5_000 })
  if ((await page.locator('.message-image-grid img').count()) !== 1) {
    throw new Error('generated conversation image did not survive reload')
  }

  const preview = page.locator('.image-result-preview').last()
  await preview.getByRole('button', { name: '下载图片', exact: true }).waitFor()
  const enlarge = preview.getByRole('button', { name: /放大查看图片/ })
  const original = await enlarge.locator('img').getAttribute('src')
  await enlarge.click()
  const viewer = page.locator('.el-image-viewer__wrapper')
  await viewer.waitFor({ state: 'visible' })
  assert.equal(await viewer.locator('img').getAttribute('src'), original)
  await page.keyboard.press('Escape')
  await viewer.waitFor({ state: 'hidden' })
  assert.ok(await enlarge.evaluate(button => button === document.activeElement))
  await page.keyboard.press('Enter')
  await viewer.waitFor({ state: 'visible' })
  await viewer.locator('.el-image-viewer__close').click()
  await viewer.waitFor({ state: 'hidden' })
  for (const label of ['继续修改', '圈选', '对比', '以原图继续']) {
    assert.equal(await preview.getByRole('button', { name: label, exact: true }).count(), 0)
  }
  assert.equal(editRequests, 0)

  const send = async (input) => {
    await composer.fill(input)
    await composer.press('Enter')
  }
  const waitForImage = (count) => page.waitForFunction(
    expected => document.querySelectorAll('.message-image-grid img').length === expected,
    count,
  )
  await send(sceneRequest)
  await waitForImage(2)
  assert.equal(capturedRequest.prompt, sceneDescription)
  assert.equal(capturedRequest.size, '1152x768')

  await send(daytimeRequest)
  await waitForImage(3)
  assert.equal(capturedRequest.prompt, daytimeDescription)

  await send(posterRequest)
  await page.getByText(posterQuestion, { exact: true }).waitFor()
  failNextImage = true
  await send('秋季读书会')
  const retryImage = page.getByRole('button', { name: '重试本次请求', exact: true })
  await retryImage.waitFor()
  const routesBeforeRetry = routeRequests
  await retryImage.click()
  await waitForImage(4)
  assert.equal(routeRequests, routesBeforeRetry)
  assert.equal(capturedRequest.prompt, posterDescription)
  assert.equal(capturedRequest.size, '768x1152')

  await send('怎么拍出一张有电影感的雨夜照片？')
  await page.getByText('夜景拍摄可以使用慢门和三脚架。', { exact: true }).waitFor()
  assert.equal(await page.locator('.message-image-grid img').count(), 4)
  const previousRouteRequests = routeRequests
  await send('你好')
  await page.getByText('你好，有什么可以帮你？', { exact: true }).waitFor()
  assert.equal(routeRequests, previousRouteRequests)

  await page.getByRole('button', { name: '打开设置', exact: true }).click()
  await page.getByRole('button', { name: '图片能力', exact: true }).click()
  await page.getByText('服务已启动，尚未试出图').waitFor()
  await page.getByRole('button', { name: '导入图片模型', exact: true }).click()
  await page.getByText('已观察到图片进程使用 CUDA 显存').waitFor()
  await page.screenshot({ path: '/private/tmp/shotai-150-image-settings.png' })
  await page.keyboard.press('Escape')

  await page.screenshot({
    path: '/private/tmp/shotai-image-generation.png',
    fullPage: false,
  })

  async function checkQualityPreset(file, expected) {
    activeModelFile = file
    qualityRequest = undefined
    await page.reload({ waitUntil: 'networkidle' })
    await page.getByRole('button', { name: '新建对话', exact: true }).click()
    const request = page.waitForRequest('**/image/sdapi/v1/txt2img')
    await send(sceneRequest)
    await request
    await waitForImage(1)
    assert.equal(await page.locator('.message-image-grid img').first().getAttribute('src'), `data:image/png;base64,${fixtureImage}`)
    assert.deepEqual(qualityRequest, { prompt: sceneDescription, ...expected, batch_size: 1 })
  }
  await checkQualityPreset('juggernautXL_ragnarok.safetensors', {
    width: 1152, height: 896, steps: 30, cfg_scale: 6, sampler_name: 'DPM++ 2M SDE', scheduler: 'karras',
  })
  await checkQualityPreset('z_image_turbo-Q8_0.gguf', {
    width: 1152, height: 768, steps: 8, cfg_scale: 1, sampler_name: 'Euler',
  })

  console.log(
    JSON.stringify(
      {
        windowsRuntimeDetected: true,
        imageModelDetected: true,
        automaticModelRouting: true,
        chatModelUnchanged: true,
        imageRequestCorrect: true,
        ragnarokQualityPreset: true,
        zImageNativeEightSteps: true,
        indeterminateLocalProgress: true,
        semanticImageRouting: true,
        usesPriorImageDescription: true,
        clarificationResumesImageTask: true,
        imageRetryPreservesResolvedRequest: true,
        greetingsSkipTaskRouting: true,
        zeroClickImageGeneration: true,

        nonImageRequestsStayInChat: true,
        inlineAnimationVisible: true,

        automaticRouteScreenshot: '/private/tmp/shotai-image-auto-route.png',

        previewRendered: true,
        fullSizePreview: true,
        referenceImageEditingRemoved: true,
        downloadAvailable: true,
        localHistoryRestored: true,

        imageSettingsImportFlow: true,
        screenshot: '/private/tmp/shotai-image-generation.png',
      },
      null,
      2,
    ),
  )
} finally {
  await browser.close()
}
