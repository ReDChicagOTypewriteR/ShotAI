<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { t } from '../services/i18n'
import { getRuntimeSettings, saveRuntimeSettings } from '../services/system'
import type { RuntimeSettingsSnapshot } from '../services/system'
const snapshot = ref<RuntimeSettingsSnapshot>()
const mode = ref('single'), parallel = ref(1), loading = ref(true), saving = ref(false), error = ref(''), saved = ref(false)
const names: Record<string, string> = { single: '单实例自动分配', spread: '多卡分担同一模型', 'per-gpu': '每卡一个实例' }
onMounted(async () => {
  try {
    snapshot.value = await getRuntimeSettings()
    mode.value = snapshot.value.configured.mode
    parallel.value = snapshot.value.configured.parallelPerInstance
  } catch { error.value = '无法读取运行设置' }
  finally { loading.value = false }
})
async function save() {
  saving.value = true; error.value = ''; saved.value = false
  try { snapshot.value = await saveRuntimeSettings(mode.value, parallel.value); saved.value = true }
  catch (cause) { error.value = cause instanceof Error ? cause.message : '运行设置保存失败' }
  finally { saving.value = false }
}
function selectMode(value: string) {
  mode.value = value
  if (mode.value === 'per-gpu') parallel.value = 1
  saved.value = false
}
</script>
<template>
  <section class="runtime-settings" :aria-label="t('模型运行方式')">
    <strong>{{ t('模型运行方式') }}</strong>
    <small>{{ t('根据单人分析或多人使用选择显卡分配方式') }}</small>
    <p v-if="loading">{{ t('正在读取运行设置') }}</p>
    <template v-if="snapshot">
      <small>{{ t('当前运行') }} · {{ t(names[snapshot.active.mode] || '单实例自动分配') }} · {{ snapshot.gpuCount }} GPU</small>
      <p v-if="!snapshot.supported">{{ t('外部运行服务请在服务所在主机配置') }}</p>
      <template v-else>
        <div class="parameter-list">
          <div class="parameter-row parameter-select-row">
            <div class="parameter-copy">
              <strong>{{ t('显卡分配') }}</strong>
              <span v-if="mode === 'single'">{{ t('由运行时选择显卡，模型单卡可容纳时通常使用一张卡。') }}</span>
              <span v-else-if="mode === 'spread'">{{ t('让同一模型使用多张可见显卡，单次回答是否提速需要实测。') }}</span>
              <span v-else>{{ t('不同请求分配到不同显卡，适合多人使用；每卡分别占用模型显存。') }}</span>
            </div>
            <el-select
              id="runtime-mode"
              popper-class="settings-select-popover"
              :model-value="mode"
              :aria-label="t('显卡分配')"
              :disabled="saving"
              @update:model-value="selectMode"
            >
              <el-option v-for="(name, key) in names" :key="key" :label="t(name)" :value="key"
                :disabled="key !== 'single' && snapshot.gpuCount < 2" />
            </el-select>
          </div>
          <div class="parameter-row parameter-select-row">
            <div class="parameter-copy">
              <strong>{{ t('每实例并行上限') }}</strong>
              <span>{{ t('逐卡模式建议先用1；实际并发仍受模型、上下文和资源限制。') }}</span>
            </div>
            <el-select
              id="runtime-parallel"
              v-model="parallel"
              popper-class="settings-select-popover"
              :aria-label="t('每实例并行上限')"
              :disabled="saving"
              @change="saved = false"
            >
              <el-option v-for="value in 5" :key="value" :label="String(value)" :value="value" />
            </el-select>
          </div>
        </div>
        <el-button class="runtime-settings-save" type="primary" :loading="saving" @click="save">{{ t('保存运行设置') }}</el-button>
        <small v-if="snapshot.restartRequired && mode === snapshot.configured.mode && parallel === snapshot.configured.parallelPerInstance" role="status">{{ t('设置已保存。从系统托盘完全退出并重启 ShotAI 后生效，当前任务不会被中断。') }}</small>
        <small v-else-if="saved" role="status">{{ t('当前运行设置已保存') }}</small>
      </template>
    </template>
    <p v-if="error" role="alert">{{ t(error) }}</p>
  </section>
</template>
<style scoped>
.runtime-settings { display: grid; gap: 10px; padding: 18px 0; border-top: 1px solid var(--border); }
strong { font-size: 14px; color: var(--text-primary); }
small, p { font-size: 12px; color: var(--text-secondary); line-height: 1.7; margin: 0; }
.runtime-settings-save { justify-self: start; margin-top: 4px; }
</style>
