<template>
  <view class="disc">
    <view class="disc-head" @click="open = !open">
      <text class="disc-title">{{ title }}</text>
      <view class="disc-right">
        <text v-if="summary && !open" class="disc-summary">{{ summary }}</text>
        <text class="disc-arrow" :class="{ up: open }">›</text>
      </view>
    </view>
    <view v-if="open" class="disc-body">
      <slot />
    </view>
  </view>
</template>

<script setup lang="ts">
import { ref } from "vue";

defineProps<{
  title: string;
  summary?: string;
}>();

const open = ref(false);
</script>

<style scoped>
.disc {
  border-bottom: 1px solid var(--line);
}

.disc-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 22rpx;
  padding: 31rpx 0;
}

.disc-title {
  font-size: 31rpx;
  font-weight: 600;
  color: var(--ink);
}

.disc-right {
  display: flex;
  align-items: center;
  gap: 13rpx;
}

.disc-summary {
  font-size: 27rpx;
  color: var(--ink-3);
}

.disc-arrow {
  font-size: 38rpx;
  line-height: 1;
  color: var(--ink-3);
  transform: rotate(90deg);
  transition: transform 0.2s ease;
}

.disc-arrow.up {
  transform: rotate(-90deg);
}

.disc-body {
  padding-bottom: 27rpx;
}
</style>
