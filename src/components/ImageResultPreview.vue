<script setup lang="ts">
import { nextTick, ref } from 'vue'
import { Download } from '@element-plus/icons-vue'
import { t } from '../services/i18n'

defineProps<{ src: string; name: string }>()
const emit = defineEmits<{ download: [] }>()
const previewOpen = ref(false)
const previewButton = ref<HTMLButtonElement>()

async function closePreview() {
  previewOpen.value = false
  await nextTick()
  previewButton.value?.focus()
}
</script>

<template>
  <figure class="image-result-preview">
    <div class="image-result-surface">
      <button
        ref="previewButton"
        class="image-result-zoom"
        type="button"
        :aria-label="t('放大查看图片 {0}', [name])"
        aria-haspopup="dialog"
        @click="previewOpen = true"
      >
        <img :src="src" :alt="name" draggable="false" />
      </button>
      <div class="image-result-tools">
        <button type="button" :aria-label="t('下载图片')" @click="emit('download')"><Download /></button>
      </div>
    </div>
    <el-image-viewer
      v-if="previewOpen"
      :url-list="[src]"
      hide-on-click-modal
      teleported
      @close="closePreview"
    />
  </figure>
</template>
