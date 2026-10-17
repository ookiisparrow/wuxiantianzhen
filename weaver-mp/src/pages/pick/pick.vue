<template>
  <view class="page">
    <view class="who">
      <text class="eyebrow">织女小程序</text>
      <text class="hello">{{ weaver.name }}，先选一单接得下的</text>
      <text class="sub">这周还能接 {{ free }} 件。件酬按款固定，线自己买，不另报销。</text>
    </view>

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
      <view class="chip" :class="{ on: onlySkilled }" @click="onlySkilled = !onlySkilled">只看我会的</view>
      <view class="chip" :class="{ on: hideTrial }" @click="hideTrial = !hideTrial">先不看试制款</view>
    </view>

    <view v-if="rows.length === 0" class="card muted">没有符合筛选的可接任务。</view>

    <view v-for="row in rows" :key="row.task.id" class="card">
      <view class="row">
        <text class="tag">{{ row.style?.tier === "trial" ? "试制款" : "引流款" }}</text>
        <text class="due">{{ row.task.qty }} 件 · {{ row.task.due }}前</text>
      </view>
      <text class="name">{{ row.style?.name }}</text>
      <text class="body">
        件酬 {{ yuan(row.style?.pieceRate ?? 0) }}，线材定额 {{ yuan(row.style?.materialCost ?? 0) }}，大约
        {{ row.style?.laborMinutes }} 分钟一件。
      </text>
      <text class="body muted">{{ row.style?.qcStandard }}</text>
      <text v-if="row.reason" class="warn">{{ row.reason }}</text>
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

const onlySkilled = ref(true);
const hideTrial = ref(true);
const weaver = computed(() => currentWeaver());
const free = computed(() => freeCapacity());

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
          ? `这周还剩 ${free.value} 件产能，这单要 ${task.qty} 件`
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
  padding: 32rpx 32rpx 180rpx;
}
.who {
  display: flex;
  flex-direction: column;
  gap: 8rpx;
}
.eyebrow {
  font-size: 22rpx;
  letter-spacing: 4rpx;
  color: #8c3e2f;
}
.hello {
  font-size: 44rpx;
  font-weight: 650;
  line-height: 1.3;
}
.sub,
.body,
.due {
  font-size: 26rpx;
  line-height: 1.6;
  color: #6d584c;
}
.people,
.filters {
  display: flex;
  gap: 16rpx;
  margin-top: 28rpx;
  white-space: nowrap;
}
.chip {
  display: inline-block;
  margin-right: 16rpx;
  padding: 12rpx 24rpx;
  border-radius: 999rpx;
  border: 1px solid #e4d5c4;
  background: #fffdf8;
  font-size: 26rpx;
}
.chip.on {
  background: #8c3e2f;
  color: #fffdf8;
  border-color: #8c3e2f;
}
.card {
  margin-top: 24rpx;
  padding: 28rpx;
  border-radius: 24rpx;
  background: #fffdf8;
}
.row {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.tag {
  font-size: 22rpx;
  color: #8c3e2f;
  background: #f6e7df;
  padding: 4rpx 14rpx;
  border-radius: 999rpx;
}
.name {
  display: block;
  margin: 16rpx 0 8rpx;
  font-size: 36rpx;
  font-weight: 650;
}
.muted {
  color: #8a7366;
}
.warn {
  display: block;
  margin-top: 12rpx;
  color: #9a3412;
  font-size: 26rpx;
}
.btn {
  margin-top: 20rpx;
  background: #8c3e2f;
  color: #fffdf8;
  border-radius: 999rpx;
  font-size: 28rpx;
}
</style>
