<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { ArrowRight, FolderOpened, Picture } from '@element-plus/icons-vue'
import { t } from '../services/i18n'
import type { ImageRuntimeStatus, ImageSetupProgress } from '../services/image-runtime'

defineProps<{ runtime: ImageRuntimeStatus; canManage: boolean; refreshing: boolean }>()
const emit = defineEmits<{ refresh: []; diagnostics: [] }>()
const modelTools = window.shotaiImages
const busy = ref(false)
const progress = ref<ImageSetupProgress>()
const error = ref('')
const stopListening = modelTools?.onProgress(value => { progress.value = value })
onBeforeUnmount(() => stopListening?.())

const phase = computed(() => {
  if (progress.value?.stage === 'copying') return t('正在复制与校验文件')
  if (progress.value?.stage === 'testing') return t('正在试出图，首次加载可能需要几分钟')
  return t('正在检查模型与运行组件')
})
const percentage = computed(() => progress.value?.total
  ? Math.round((progress.value.copied ?? 0) / progress.value.total * 100) : undefined)

async function run(action: 'import' | 'test') {
  if (!modelTools || busy.value) return
  error.value = ''
  progress.value = action === 'test' ? { stage: 'testing' } : undefined
  busy.value = true
  try {
    if (action === 'import') await modelTools.importFolder()
    else await modelTools.test()
  } catch (cause) {
    error.value = (cause instanceof Error ? cause.message : String(cause))
      .replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
  } finally {
    busy.value = false
    progress.value = undefined
    emit('refresh')
  }
}
</script>

<template>
  <section class="image-capabilities" :aria-label="t('图片能力')">
    <h3>{{ t('离线图片模型') }}</h3>
    <div class="image-settings-row">
      <div class="image-settings-label">
        <el-icon><Picture /></el-icon>
        <div>
          <strong>{{ runtime.modelConfigured ? runtime.modelLabel : t('尚未导入图片模型') }}</strong>
          <small>{{ runtime.verified ? t('试出图成功') : runtime.serviceOnline ? t('服务已启动，尚未试出图') : t('图片任务在主机上运行') }}</small>
        </div>
      </div>
      <span class="image-ready" :class="{ 'is-verified': runtime.verified }">
        <i aria-hidden="true"></i>{{ runtime.verified ? t('可用') : runtime.serviceOnline ? t('待测试') : t('未就绪') }}
      </span>
    </div>
    <p v-if="runtime.verified" class="image-settings-note">
      {{ runtime.compute === 'cuda' ? t('已观察到图片进程使用 CUDA 显存') : t('本次出图成功，尚未确认 GPU 加速') }}
    </p>
    <slot />
    <h3>{{ t('运行诊断') }}</h3>
    <button type="button" class="image-settings-row image-log-button" @click="emit('diagnostics')">
      <span>{{ t('查看诊断信息') }}</span><el-icon><ArrowRight /></el-icon>
    </button>
    <p v-if="runtime.runtimeError && !error" class="image-settings-note">{{ t(runtime.runtimeError) }}</p>
    <p v-if="!modelTools || !canManage" class="image-settings-note">{{ t('请在主机的 ShotAI 桌面窗口导入模型并试运行。') }}</p>
    <p v-else class="image-settings-note">
      {{ runtime.runtimeFound ? t('图片运行组件已就绪，选择包含全部权重的模型文件夹即可。') : t('首次可选完整离线包目录，已有引擎时可直接选模型文件夹。') }}
    </p>
    <p v-if="error" class="image-setup-error" role="alert">
      <strong>{{ t('图片准备未完成') }}</strong><br />{{ error }}
    </p>
    <div v-if="progress" class="image-setup-progress" role="status">
      <span>{{ phase }}</span>
      <progress v-if="percentage !== undefined" :value="percentage" max="100">{{ percentage }}%</progress>
      <small v-if="progress.file">{{ progress.file }} · {{ percentage }}%</small>
    </div>
    <div class="image-settings-actions">
      <el-button :loading="refreshing" :disabled="busy" @click="emit('refresh')">{{ t('刷新状态') }}</el-button>
      <template v-if="canManage && modelTools">
        <el-button :disabled="busy || !runtime.serviceOnline" @click="run('test')">{{ t('运行测试') }}</el-button>
        <el-button type="primary" :disabled="busy" @click="run('import')">
          <el-icon><FolderOpened /></el-icon>{{ runtime.runtimeFound ? t('导入图片模型') : t('导入图片能力') }}
        </el-button>
      </template>
    </div>
  </section>
</template>
