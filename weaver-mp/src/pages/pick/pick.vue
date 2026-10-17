<template>
  <view class="page">
    <view class="who">
      <view class="who-top">
        <text class="filter-link" @click="filterOpen = !filterOpen">{{ filterOpen ? "收起" : "筛选" }}</text>
      </view>
      <text class="hello">{{ weaver.name }}，挑一单做</text>
      <text class="sub">这周还能做 {{ free }} 件。线自己买。</text>
    </view>

    <view v-if="filterOpen" class="filter-panel">
      <text class="people-label">换个人</text>
      <scroll-view scroll-x class="people" :show-scrollbar="false">
        <view
          v-for="item in weavers"
          :key="item.id"
          class="chip"
          :class="{ on: item.id === weaver.id }"
          @click="setWeaver(item.id)"
        >
          {{ item.name }}
        </view>
      </scroll-view>

      <view class="filters">
        <view class="chip" :class="{ on: onlySkilled }" @click="onlySkilled = !onlySkilled">只会做的</view>
        <view class="chip" :class="{ on: hideTrial }" @click="hideTrial = !hideTrial">先不看新款</view>
      </view>
    </view>

    <view v-if="rows.length === 0" class="card muted">
      <text class="empty-copy">没有能接的活。换个条件，或等新活。</text>
      <text class="empty-link" @click="showAll">看全部</text>
    </view>

    <view v-for="row in rows" :key="row.task.id" class="card">
      <view class="row">
        <text class="tag">{{ row.style?.tier === "trial" ? "新款" : "基础款" }}</text>
        <text class="due">{{ row.task.qty }} 件 · {{ row.task.due }}前</text>
      </view>
      <text class="name">{{ row.style?.name }}</text>
      <text class="body">
        工钱 {{ yuan(row.style?.pieceRate ?? 0) }}，线约 {{ yuan(row.style?.materialCost ?? 0) }}，{{ row.style?.laborMinutes }} 分钟。
      </text>
      <text class="body muted">检查：{{ row.style?.qcStandard }}</text>
      <view v-if="row.reason" class="reason-pill">
        <text class="warn">{{ row.reason }}</text>
      </view>
      <button v-else class="btn" @click="take(row.task.id, row.style?.name ?? '')">接这单</button>
    </view>
    <tab-bar current="/pages/pick/pick" />
  </view>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import TabBar from "@/components/tab-bar.vue";
import {
  claim,
  currentWeaver,
  freeCapacity,
  setWeaver,
  shop,
  styleOf,
  weavers,
  yuan,
} from "@/store";

const filterOpen = ref(false);
const onlySkilled = ref(true);
const hideTrial = ref(true);
const weaver = computed(() => currentWeaver());
const free = computed(() => freeCapacity());

function showAll() {
  onlySkilled.value = false;
  hideTrial.value = false;
  filterOpen.value = false;
}

const rows = computed(() => {
  void shop.tasks;
  void shop.weaverId;
  return shop.tasks
    .filter((task) => task.status === "open")
    .map((task) => {
      const style = styleOf(task.styleId);
      const skilled = weaver.value.skills.includes(task.styleId);
      const fits = free.value >= task.qty;
      const reason = !skilled
        ? "不会这款"
        : !fits
          ? `还能做 ${free.value} 件，这单要 ${task.qty} 件`
          : "";
      return { task, style, reason };
    })
    .filter((row) => (onlySkilled.value ? !row.reason.startsWith("不会") : true))
    .filter((row) => (hideTrial.value ? row.style?.tier !== "trial" : true))
    .sort((a, b) => (b.style?.pieceRate ?? 0) - (a.style?.pieceRate ?? 0));
});

function take(taskId: string, name: string) {
  const error = claim(taskId);
  if (error) {
    uni.showToast({ title: error, icon: "none" });
    return;
  }
  uni.showToast({ title: `已接${name}`, icon: "none" });
  uni.redirectTo({ url: "/pages/make/make" });
}
</script>

<style>
page {
  background: #f3eee4;
  color: #3a2a22;
}
.page {
  padding: 36rpx 36rpx 202rpx;
}
.who {
  display: flex;
  flex-direction: column;
  gap: 9rpx;
}
.eyebrow {
  font-size: 27rpx;
  letter-spacing: 4rpx;
  color: #8c3e2f;
}
.hello {
  font-size: 49rpx;
  font-weight: 650;
  line-height: 1.3;
}
.sub,
.body,
.due {
  display: block;
  font-size: 29rpx;
  line-height: 1.6;
  color: #6d584c;
}
.people-label {
  display: block;
  margin-top: 31rpx;
  font-size: 27rpx;
  letter-spacing: 2rpx;
  color: var(--ink-3);
}

.people,
.filters {
  display: flex;
  gap: 18rpx;
  margin-top: 13rpx;
  white-space: nowrap;
}

.filters {
  margin-top: 20rpx;
}
.chip {
  display: inline-block;
  margin-right: 18rpx;
  padding: 11rpx 25rpx;
  border-radius: 1119rpx;
  border: 1px solid var(--line);
  background: var(--card);
  font-size: 28rpx;
  color: var(--ink-2);
}

.chip.on {
  background: var(--brand-soft);
  color: var(--brand);
  border-color: #d9b9ab;
}

.people .chip.on {
  background: var(--brand);
  color: var(--card);
  border-color: var(--brand);
}
.card {
  margin-top: 22rpx;
  padding: 34rpx;
  border-radius: 31rpx;
  background: var(--card);
  border: 1px solid rgba(140, 62, 47, 0.07);
}
.row {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.tag {
  font-size: 27rpx;
  color: #8c3e2f;
  background: #f6e7df;
  padding: 4rpx 16rpx;
  border-radius: 1119rpx;
}
.name {
  display: block;
  margin: 18rpx 0 9rpx;
  font-size: 38rpx;
  font-weight: 650;
}
.muted {
  color: var(--ink-3);
  margin-top: 7rpx;
}
.reason-pill {
  display: inline-flex;
  margin-top: 16rpx;
  padding: 9rpx 16rpx;
  border-radius: 9rpx;
  background: var(--amber-soft);
}

.warn {
  font-size: 27rpx;
  line-height: 1.5;
  color: var(--amber);
}
.btn {
  display: flex;
  align-items: center;
  justify-content: center;
  margin-top: 20rpx;
  height: 99rpx;
  background: var(--brand);
  color: var(--card);
  border-radius: 1119rpx;
  font-size: 32rpx;
  font-weight: 600;
}

.who-top {
  display: flex;
  align-items: center;
  justify-content: flex-end;
}

.filter-link {
  font-size: 29rpx;
  color: var(--ink-3);
}

.filter-panel {
  padding-top: 9rpx;
}

.empty-copy {
  display: block;
}

.empty-link {
  display: block;
  margin-top: 14rpx;
  font-size: 30rpx;
  color: var(--brand);
  text-decoration: underline;
  text-underline-offset: 6rpx;
}
</style>
