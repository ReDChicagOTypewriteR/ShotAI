<script setup lang="ts">
import { computed, ref } from 'vue'
import { Download, EditPen, RefreshLeft, Rank, View } from '@element-plus/icons-vue'
import { t } from '../services/i18n'
import type { ImageRegion } from '../services/image-region'

defineProps<{ src: string; name: string; original?: string; disabled: boolean }>()
const emit = defineEmits<{ edit: [region?: ImageRegion]; restore: []; download: [] }>()
const compare = ref(false)
const split = ref(48)
const selecting = ref(false)
const region = ref<ImageRegion>()
let anchor: { x: number; y: number } | undefined
let pointerId: number | undefined
const areaStyle = computed(() => region.value && ({
  left: `${region.value.x * 100}%`, top: `${region.value.y * 100}%`,
  width: `${region.value.width * 100}%`, height: `${region.value.height * 100}%`,
}))

function point(event: PointerEvent) {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  return {
    x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
    y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)),
  }
}

function begin(event: PointerEvent) {
  if (!selecting.value || event.button !== 0 || pointerId !== undefined) return
  anchor = point(event)
  region.value = undefined
  pointerId = event.pointerId
  ;(event.currentTarget as HTMLElement).setPointerCapture(pointerId)
}

function move(event: PointerEvent) {
  if (!anchor || event.pointerId !== pointerId) return
  const cursor = point(event)
  region.value = { x: Math.min(anchor.x, cursor.x), y: Math.min(anchor.y, cursor.y),
    width: Math.abs(anchor.x - cursor.x), height: Math.abs(anchor.y - cursor.y) }
}

function finish(event: PointerEvent) {
  if (event.pointerId !== pointerId) return
  if (event.type === 'pointerup') move(event)
  anchor = undefined
  pointerId = undefined
  if (event.type !== 'pointerup' || !region.value || region.value.width < 0.02 || region.value.height < 0.02) region.value = undefined
}

function toggleSelection() {
  compare.value = false
  region.value = undefined
  selecting.value = !selecting.value
}

function toggleCompare() {
  selecting.value = false
  region.value = undefined
  compare.value = !compare.value
}
</script>

<template>
  <figure class="image-result-preview">
    <div class="image-result-surface" :class="{ 'is-selecting': selecting }"
      @pointerdown="begin" @pointermove="move" @pointerup="finish" @pointercancel="finish" @lostpointercapture="finish">
      <img :src="src" :alt="name" draggable="false" />
      <template v-if="compare && original">
        <img class="image-result-original" :src="original" alt="" draggable="false"
          :style="{ clipPath: `inset(0 ${100 - split}% 0 0)` }" />
        <span class="image-result-line" :style="{ left: `${split}%` }"><Rank /></span>
        <span class="image-result-tag image-result-tag-before">{{ t('原图') }}</span>
        <span class="image-result-tag image-result-tag-after">{{ t('修改后') }}</span>
        <input v-model.number="split" class="image-result-wipe" type="range" min="0" max="100" :aria-label="t('调整前后对比位置')" />
      </template>
      <span v-if="region && selecting" class="image-result-region" :style="areaStyle"></span>
      <div class="image-result-tools" @pointerdown.stop>
        <button v-if="!selecting" type="button" :disabled="disabled" @click="emit('edit')"><EditPen />{{ t('继续修改') }}</button>
        <button v-else type="button" :disabled="disabled || !region" @click="emit('edit', region); selecting = false">
          <EditPen />{{ t('修改选区') }}
        </button>
        <button type="button" :aria-pressed="selecting" :disabled="disabled" @click="toggleSelection">{{ selecting ? t('取消圈选') : t('圈选') }}</button>
        <button v-if="original" type="button" :aria-pressed="compare" @click="toggleCompare"><View />{{ t('对比') }}</button>
        <button v-if="compare && original" type="button" :disabled="disabled" @click="emit('restore')"><RefreshLeft />{{ t('以原图继续') }}</button>
        <button type="button" :aria-label="t('下载图片')" :title="t('下载图片')" @click="emit('download')"><Download /></button>
      </div>
    </div>
    <figcaption v-if="selecting">{{ t('在图片上拖出要修改的范围。') }}</figcaption>
  </figure>
</template>
