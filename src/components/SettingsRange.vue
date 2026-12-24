<script setup lang="ts">
defineProps<{ label: string; min: number; max: number; step: number; precision: number }>()

const value = defineModel<number>({ required: true })

function updateValue(next: number | null | undefined) {
  if (typeof next === 'number' && Number.isFinite(next)) value.value = next
}
</script>

<template>
  <div class="settings-range">
    <el-slider
      v-model="value"
      :min="min"
      :max="max"
      :step="step"
      :show-tooltip="false"
      :aria-label="label"
    />
    <el-input-number
      :model-value="value"
      :controls="false"
      :min="min"
      :max="max"
      :step="step"
      :precision="precision"
      :aria-label="label"
      @update:model-value="updateValue"
    />
  </div>
</template>
