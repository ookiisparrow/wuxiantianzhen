<template>
  <view class="page">
    <text class="hello">这笔钱什么时候能发</text>
    <text class="sub">仓库验收通过，并且买家确认收货，件酬才变成可发放。直播间口头成交不算。</text>

    <view class="stats">
      <view class="stat">
        <text class="label">已入库应付</text>
        <text class="num">{{ yuan(row.accrued) }}</text>
      </view>
      <view class="stat">
        <text class="label">可发放</text>
        <text class="num">{{ yuan(row.releasable) }}</text>
      </view>
      <view class="stat">
        <text class="label">已发放</text>
        <text class="num">{{ yuan(row.paid) }}</text>
      </view>
    </view>

    <view v-for="task in waiting" :key="task.id" class="card">
      <text class="name">{{ styleOf(task.styleId)?.name }} 已交付，还不能结</text>
      <text class="sub">
        验收和确认收货不是织女做的。演示里可以快进，好看见 {{ yuan((styleOf(task.styleId)?.pieceRate ?? 0) * task.qty) }} 怎么变成可发放。
      </text>
      <button class="btn" @click="skip(task.id)">快进到可发放</button>
    </view>

    <view class="card">
      <text class="sub">
        {{
          row.releasable > 0
            ? `${weaver.name} 可以领 ${yuan(row.releasable)}。`
            : `${weaver.name} 现在没有可发放的钱。`
        }}
      </text>
      <button class="btn" :disabled="row.releasable <= 0" @click="take">领取本期报酬</button>
      <button class="btn ghost" @click="reset">恢复演示</button>
    </view>
    <tab-bar current="/pages/pay/pay" />
  </view>
</template>

<script setup lang="ts">
import { computed } from "vue";
import TabBar from "@/components/tab-bar.vue";
import { advance, collect, currentWeaver, ledger, resetShop, shop, styleOf, yuan } from "@/store";

const weaver = computed(() => currentWeaver());
const row = computed(() => {
  void shop.tasks;
  void shop.payouts;
  return ledger();
});
const waiting = computed(() =>
  shop.tasks.filter((task) => task.weaverId === shop.weaverId && task.status === "submitted"),
);

function skip(taskId: string) {
  advance(taskId);
  uni.showToast({ title: "仓库已验收，买家已确认收货", icon: "none" });
}

function take() {
  collect();
  uni.showToast({ title: "本期报酬已发放", icon: "none" });
}

function reset() {
  resetShop();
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
.stats {
  display: flex;
  gap: 12rpx;
  margin-top: 28rpx;
}
.stat,
.card {
  margin-top: 24rpx;
  padding: 24rpx;
  border-radius: 24rpx;
  background: #fffdf8;
}
.stat {
  flex: 1;
  margin-top: 28rpx;
}
.label {
  display: block;
  font-size: 22rpx;
  color: #8a7366;
}
.num {
  display: block;
  margin-top: 8rpx;
  font-size: 32rpx;
  font-weight: 650;
}
.name {
  display: block;
  font-size: 32rpx;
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
