<template>
  <view class="bar">
    <view
      v-for="item in items"
      :key="item.path"
      class="item"
      :class="{ on: current === item.path }"
      @click="go(item.path)"
    >
      <text class="label">{{ item.label }}</text>
    </view>
  </view>
</template>

<script setup lang="ts">
const props = defineProps<{ current: string }>();

const items = [
  { path: "/pages/pick/pick", label: "接活" },
  { path: "/pages/make/make", label: "做活" },
  { path: "/pages/pay/pay", label: "工钱" },
  { path: "/pages/me/me", label: "我的" },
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
  z-index: 40;
  display: flex;
  gap: 9rpx;
  padding: 13rpx 27rpx calc(13rpx + env(safe-area-inset-bottom));
  background: #fffdf8;
  border-top: 1px solid #eadfce;
}

.item {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  height: 90rpx;
  border-radius: 1119rpx;
}

.label {
  font-size: 30rpx;
  color: #8a7366;
}

.on {
  background: #8c3e2f;
}

.on .label {
  color: #fffdf8;
  font-weight: 600;
}
</style>
