<template>
  <view class="page">
    <text class="hello">做完就交付</text>
    <text class="sub">按图解做，每件独立包装，整箱寄仓。提交之后等验收，这一步还不能打款。</text>

    <view v-if="mine.length === 0" class="card">
      <text class="sub">{{ weaver.name }} 还没有待交付的活。</text>
      <button class="btn ghost" @click="goPick">去筛选</button>
    </view>

    <view v-for="task in mine" :key="task.id" class="card">
      <text class="name">{{ styleOf(task.styleId)?.name }}</text>
      <text class="sub">{{ task.qty }} 件 · {{ task.due }}前寄到仓库</text>
      <text class="sub">{{ styleOf(task.styleId)?.diagramNote }}</text>
      <text v-if="task.status === 'submitted'" class="sub">已提交，等仓库点收。</text>
      <button v-else class="btn" @click="send(task.id)">交付 {{ task.qty }} 件</button>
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
  uni.showToast({ title: "已交付，去看这笔钱卡在哪", icon: "none" });
  uni.redirectTo({ url: "/pages/pay/pay" });
}

function goPick() {
  uni.redirectTo({ url: "/pages/pick/pick" });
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
.hello {
  display: block;
  font-size: 44rpx;
  font-weight: 650;
}
.sub {
  display: block;
  margin-top: 8rpx;
  font-size: 26rpx;
  line-height: 1.6;
  color: #6d584c;
}
.card {
  margin-top: 24rpx;
  padding: 28rpx;
  border-radius: 24rpx;
  background: #fffdf8;
}
.name {
  display: block;
  font-size: 36rpx;
  font-weight: 650;
}
.btn {
  margin-top: 20rpx;
  background: #8c3e2f;
  color: #fffdf8;
  border-radius: 999rpx;
  font-size: 28rpx;
}
.ghost {
  background: transparent;
  color: #8c3e2f;
  border: 1px solid #8c3e2f;
}
</style>
