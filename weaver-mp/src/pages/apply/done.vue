<template>
  <view class="done">
    <view class="badge-wrap">
      <view class="ring">
        <text class="check">✓</text>
      </view>
    </view>

    <text class="u-eyebrow center">第 4 步 · 完成</text>
    <text class="title">合作成了</text>
    <text class="lead">
      活已经放好。按自己的时间接。
    </text>

    <view class="u-card summary">
      <view class="summary-head">
        <text class="summary-title">你的条件</text>
        <text class="u-badge u-badge-sage">已同意</text>
      </view>
      <view class="row">
        <text class="k">款式</text>
        <text class="v">{{ apply.chat.terms.styles }}</text>
      </view>
      <view class="row">
        <text class="k">工钱</text>
        <text class="v">{{ apply.chat.terms.pieceRate }}</text>
      </view>
      <view class="row">
        <text class="k">发钱</text>
        <text class="v">{{ apply.chat.terms.cycle }}</text>
      </view>
      <view class="row">
        <text class="k">首批</text>
        <text class="v">{{ apply.chat.terms.firstBatch }}</text>
      </view>
    </view>

    <text class="next-line">接活 → 做完寄回 → 到日子发钱</text>

    <button class="u-btn cta" @click="enter">开始接活</button>
  </view>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { onShow } from "@dcloudio/uni-app";
import { apply, nextSettlementLabel, requireLogin } from "@/apply-store";

const nextSettlement = computed(() => nextSettlementLabel());

onShow(() => {
  if (!requireLogin()) return;
  if (!apply.chat.agreedAt) {
    uni.reLaunch({ url: "/pages/apply/chat" });
  }
});

function enter() {
  uni.reLaunch({ url: "/pages/pick/pick" });
}

function goMe() {
  uni.reLaunch({ url: "/pages/me/me" });
}
</script>

<style scoped>
.done {
  min-height: 100vh;
  padding: calc(var(--status-bar-height, 0px) + 67rpx) 45rpx calc(67rpx + env(safe-area-inset-bottom));
  text-align: center;
}

.badge-wrap {
  display: flex;
  justify-content: center;
}

.ring {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 166rpx;
  height: 166rpx;
  border-radius: 50%;
  background: var(--sage-soft);
  border: 2rpx solid rgba(79, 107, 82, 0.2);
}

.check {
  font-size: 72rpx;
  color: var(--sage);
}

.center {
  display: block;
  margin-top: 49rpx;
  text-align: center;
}

.title {
  display: block;
  margin-top: 18rpx;
  font-size: 63rpx;
  font-weight: 650;
  letter-spacing: -1rpx;
}

.lead {
  display: block;
  margin: 22rpx auto 0;
  max-width: 672rpx;
  font-size: 29rpx;
  line-height: 1.75;
  color: var(--ink-2);
}

.summary {
  margin-top: 54rpx;
  text-align: left;
}

.summary-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-bottom: 20rpx;
}

.summary-title {
  font-size: 31rpx;
  font-weight: 650;
}

.row {
  display: flex;
  gap: 22rpx;
  padding: 18rpx 0;
  border-top: 1px solid rgba(230, 216, 198, 0.7);
}

.k {
  flex: none;
  width: 116rpx;
  font-size: 27rpx;
  color: var(--ink-3);
}

.v {
  flex: 1;
  font-size: 28rpx;
  line-height: 1.5;
  text-align: left;
}

.next {
  margin-top: 54rpx;
  text-align: left;
}

.next-item {
  display: flex;
  gap: 22rpx;
  padding: 25rpx 0;
  border-bottom: 1px solid rgba(230, 216, 198, 0.6);
}

.next-item:last-child {
  border-bottom: none;
}

.n {
  flex: none;
  font-size: 27rpx;
  letter-spacing: 2rpx;
  color: var(--brand);
  padding-top: 4rpx;
}

.n-body {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 7rpx;
}

.n-title {
  font-size: 30rpx;
  font-weight: 600;
}

.n-text {
  font-size: 27rpx;
  line-height: 1.6;
  color: var(--ink-3);
}

.next-line {
  display: block;
  margin-top: 40rpx;
  font-size: 29rpx;
  color: var(--ink-2);
  text-align: center;
}

.cta {
  margin-top: 58rpx;
}

.secondary {
  display: block;
  margin-top: 25rpx;
  font-size: 27rpx;
  color: var(--ink-3);
  text-decoration: underline;
  text-underline-offset: 7rpx;
}
</style>
