<template>
  <view class="bar">
    <view
      v-for="item in items"
      :key="item.path"
      class="item"
      :class="{ on: current === item.path }"
      @click="go(item.path)"
    >
      {{ item.label }}
    </view>
  </view>
</template>

<script setup lang="ts">
const props = defineProps<{ current: string }>();

const items = [
  { path: "/pages/pick/pick", label: "筛选" },
  { path: "/pages/make/make", label: "交付" },
  { path: "/pages/pay/pay", label: "结款" },
];

function go(path: string) {
  if (path === props.current) return;
  uni.redirectTo({ url: path });
}
</script>

<style scoped>
.bar {
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 20;
  display: flex;
  padding: 12rpx 24rpx calc(12rpx + env(safe-area-inset-bottom));
  background: #fffdf8;
  border-top: 1px solid #eadfce;
}
.item {
  flex: 1;
  text-align: center;
  font-size: 28rpx;
  line-height: 72rpx;
  color: #8a7366;
  border-radius: 999rpx;
}
.on {
  color: #fffdf8;
  background: #8c3e2f;
  font-weight: 600;
}
</style>
