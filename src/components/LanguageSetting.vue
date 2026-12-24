<script setup lang="ts">
import { languagePreference, setLanguage, t } from '../services/i18n'
</script>

<template>
  <div class="parameter-row parameter-select-row">
    <div class="parameter-copy">
      <strong>{{ t('界面语言') }}</strong>
      <span>{{ t('只改变界面，不翻译你的消息、文件或模型回答') }}</span>
    </div>
    <el-select
      id="shotai-language"
      popper-class="settings-select-popover"
      :model-value="languagePreference"
      :aria-label="t('界面语言')"
      @update:model-value="setLanguage"
    >
      <el-option value="auto" :label="t('跟随系统')" />
      <el-option value="zh-CN" label="简体中文" />
      <el-option value="en" label="English" />
    </el-select>
  </div>
</template>
