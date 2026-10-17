<template>
  <view class="u-page task-page">
    <view class="head">
      <text class="u-h1">做完就交</text>
      <text class="u-lead">
        按图解做，包好寄回。合格才算工钱。
      </text>
    </view>

    <view v-if="mine.length === 0" class="u-card empty">
      <text class="empty-title">{{ weaver.name }}，现在没有活</text>
      <text class="empty-text">去「接活」看看。有活时会出现在这里。</text>
      <button class="u-btn-ghost empty-btn" @click="goPick">去接活</button>
    </view>

    <view v-for="task in mine" :key="task.id" class="u-card task-card">
      <view class="u-between card-head">
        <text
          class="u-badge"
          :class="task.status === 'submitted' ? 'u-badge-amber' : 'u-badge-brand'"
        >
          {{ task.status === "submitted" ? "等检查" : "在做" }}
        </text>
        <text class="task-meta">{{ task.qty }} 件 · {{ task.due }}前</text>
      </view>

      <text class="task-name">{{ styleOf(task.styleId)?.name }}</text>
      <text class="task-note">{{ styleOf(task.styleId)?.diagramNote }}</text>

      <view class="u-hr" />

      <template v-if="task.status === 'submitted'">
        <text class="task-hint">已交 {{ task.qty }} 件，等检查。</text>
      </template>
      <template v-else>
        <button class="u-btn task-cta" @click="send(task.id)">交 {{ task.qty }} 件</button>
      </template>
    </view>

    <tab-bar current="/pages/make/make" />
  </view>
</template>

<script setup lang="ts">
import { computed } from "vue";
import TabBar from "@/components/tab-bar.vue";
import { currentWeaver, deliver, shop, styleOf } from "@/store";

const weaver = computed(() => currentWeaver());
const mine = computed(() =>
  shop.tasks.filter(
    (task) =>
      task.weaverId === shop.weaverId &&
      (task.status === "assigned" || task.status === "submitted"),
  ),
);

function send(taskId: string) {
  deliver(taskId);
  uni.showToast({ title: "交了，去看看工钱", icon: "none" });
  uni.redirectTo({ url: "/pages/pay/pay" });
}

function goPick() {
  uni.redirectTo({ url: "/pages/pick/pick" });
}
</script>

<style scoped>
.task-page {
  padding-bottom: calc(246rpx + env(safe-area-inset-bottom));
}

.head {
  padding-top: 9rpx;
}

.head .u-h1 {
  margin-top: 0;
}

.head .u-lead {
  margin-top: 18rpx;
}

.empty {
  margin-top: 31rpx;
  padding: 36rpx;
}

.empty-title {
  display: block;
  font-size: 34rpx;
  font-weight: 600;
  line-height: 1.5;
}

.empty-text {
  display: block;
  margin-top: 11rpx;
  font-size: 27rpx;
  line-height: 1.65;
  color: var(--ink-3);
}

.empty-btn {
  margin-top: 27rpx;
}

.task-card {
  margin-top: 27rpx;
  padding: 34rpx;
}

.card-head {
  margin-bottom: 20rpx;
}

.task-meta {
  font-size: 27rpx;
  color: var(--ink-3);
}

.task-name {
  display: block;
  font-size: 40rpx;
  line-height: 1.35;
  font-weight: 650;
}

.task-note {
  display: block;
  margin-top: 11rpx;
  font-size: 28rpx;
  line-height: 1.65;
  color: var(--ink-2);
}

.u-hr {
  margin: 25rpx 0 20rpx;
}

.task-hint {
  display: block;
  font-size: 27rpx;
  line-height: 1.6;
  color: var(--ink-3);
}

.task-cta {
  margin-top: 20rpx;
}
</style>
