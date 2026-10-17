<template>
  <view class="u-page income">
    <view class="head">
      <text class="u-eyebrow">钱</text>
      <text class="u-h1">工钱</text>
      <text class="u-lead">按件算钱。两周发一次。买家收货后才发。</text>
    </view>

    <view class="hero">
      <view class="u-between">
        <text class="hero-label">待发</text>
        <text class="hero-cycle">{{ nextCycle }}</text>
      </view>
      <text class="hero-value">{{ yuan(row.releasable) }}</text>
      <text class="hero-note">
        {{
          row.releasable > 0
            ? "到日子自动到微信零钱。"
            : "还没有可发的钱。检查合格、买家收货后才有。"
        }}
      </text>
    </view>

    <view class="mini">
      <view class="mini-card">
        <text class="mini-label">一共该得</text>
        <text class="mini-value">{{ yuan(row.accrued) }}</text>
        <text class="mini-hint">含没发的</text>
      </view>
      <view class="mini-card">
        <text class="mini-label">已到账</text>
        <text class="mini-value">{{ yuan(row.paid) }}</text>
        <text class="mini-hint">{{ paidCount }} 笔</text>
      </view>
    </view>

    <view class="section">
      <view class="section-head">
        <text class="u-h3">每笔钱</text>
        <text class="count">{{ rows.length }} 笔</text>
      </view>

      <view v-if="!rows.length" class="u-card empty">
        <text class="empty-text">还没有货。做完寄回，检查合格后会有钱。</text>
      </view>

      <view v-else class="u-card list">
        <view v-for="item in rows" :key="item.task.id" class="row">
          <view class="row-main">
            <text class="row-title">{{ styleOf(item.task.styleId)?.name }}</text>
            <text class="row-meta">{{ item.task.qty }} 件 × {{ yuan(styleOf(item.task.styleId)?.pieceRate ?? 0) }}</text>
          </view>
          <view class="row-right">
            <text class="row-amount">{{ yuan(item.amount) }}</text>
            <text class="row-status" :class="{ settled: item.settled }">
              {{ item.settled ? "已发" : "待发" }}
            </text>
          </view>
        </view>
      </view>
      <text v-if="rows.length" class="list-note">按到仓库先后算。</text>
    </view>

    <Disclosure title="发钱记录" :summary="`${payouts.length} 笔`">
      <text v-if="!payouts.length" class="empty-plain">还没有发过钱。到日子统一发。</text>
      <view v-else class="plain-lines">
        <view v-for="item in payouts" :key="item.id" class="row">
          <view class="row-main">
            <text class="row-title">发钱</text>
            <text class="row-meta">{{ formatDay(item.id) }}</text>
          </view>
          <text class="row-amount">{{ yuan(item.amount) }}</text>
        </view>
      </view>
    </Disclosure>

    <view class="u-card pay-method">
      <view class="u-between">
        <view>
          <text class="pm-title">微信零钱</text>
          <text class="pm-note">尾号 0421</text>
        </view>
      </view>
    </view>

    <Disclosure title="发钱规则" summary="每月 15 日和月底">
      <view class="plain-lines">
        <view class="rule">
          <text class="rule-num">01</text>
          <text class="rule-text">检查合格，记应得。</text>
        </view>
        <view class="rule">
          <text class="rule-num">02</text>
          <text class="rule-text">买家收货，进待发。</text>
        </view>
        <view class="rule">
          <text class="rule-num">03</text>
          <text class="rule-text">每月 15 日、月末统一发放，退款在下一期抵扣。</text>
        </view>
      </view>
      <text class="rules-note">工钱不含线钱。线自己买，剩的归你。</text>
    </Disclosure>

    <tab-bar current="/pages/pay/pay" />
  </view>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { onShow } from "@dcloudio/uni-app";
import TabBar from "@/components/tab-bar.vue";
import Disclosure from "@/components/Disclosure.vue";
import { currentWeaver, ledger, shop, styleOf, yuan } from "@/store";
import { requireLogin } from "@/apply-store";

const row = computed(() => {
  void shop.tasks;
  void shop.payouts;
  return ledger();
});

const accepted = computed(() =>
  shop.tasks.filter((task) => task.weaverId === shop.weaverId && task.status === "accepted"),
);

// 发放记录是整笔金额，这里按先入库先结算把已发部分摊到批次上，仅为展示。
const rows = computed(() => {
  let settledLeft = row.value.paid;
  return accepted.value.map((task) => {
    const amount = (styleOf(task.styleId)?.pieceRate ?? 0) * task.qty;
    const settled = settledLeft >= amount;
    if (settled) settledLeft -= amount;
    return { task, amount, settled };
  });
});

const payouts = computed(() =>
  shop.payouts.filter((item) => item.weaverId === currentWeaver().id),
);

const paidCount = computed(() => payouts.value.length);

const nextCycle = computed(() => {
  const now = new Date();
  const day = now.getDate();
  const last = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  if (day < 15) return `下次发钱 · ${now.getMonth() + 1} 月 15 日`;
  if (day < last) return `下次发钱 · ${now.getMonth() + 1} 月 ${last} 日`;
  return "下次发钱 · 下月 15 日";
});

onShow(() => {
  requireLogin();
});

function formatDay(id: string) {
  const stamp = Number(id.replace("pay-", ""));
  if (!stamp) return "本期";
  const date = new Date(stamp);
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}

function notify(title: string) {
  uni.showToast({ title, icon: "none" });
}
</script>

<style scoped>
.income {
  padding-bottom: calc(224rpx + env(safe-area-inset-bottom));
}

.head {
  padding-top: 9rpx;
}

.head .u-h1 {
  margin-top: 11rpx;
}

.head .u-lead {
  margin-top: 16rpx;
}

.hero {
  margin-top: 36rpx;
  padding: 36rpx;
  border-radius: 31rpx;
  background: var(--brand);
  color: var(--card);
}

.hero-label {
  font-size: 27rpx;
  color: rgba(255, 253, 248, 0.78);
}

.hero-cycle {
  font-size: 27rpx;
  color: rgba(255, 253, 248, 0.7);
}

.hero-value {
  display: block;
  margin-top: 16rpx;
  font-size: 81rpx;
  font-weight: 650;
  letter-spacing: -1rpx;
}

.hero-note {
  display: block;
  margin-top: 13rpx;
  font-size: 27rpx;
  line-height: 1.6;
  color: rgba(255, 253, 248, 0.76);
}

.mini {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 16rpx;
  margin-top: 16rpx;
}

.mini-card {
  padding: 27rpx 29rpx;
  border-radius: 27rpx;
  background: var(--card);
}

.mini-label {
  display: block;
  font-size: 27rpx;
  color: var(--ink-3);
}

.mini-value {
  display: block;
  margin-top: 9rpx;
  font-size: 38rpx;
  font-weight: 650;
}

.mini-hint {
  display: block;
  margin-top: 7rpx;
  font-size: 27rpx;
  color: var(--ink-3);
}

.section {
  margin-top: 45rpx;
}

.section-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  margin: 0 0 18rpx;
}

.count {
  font-size: 27rpx;
  color: var(--ink-3);
}

.list {
  padding: 4rpx 31rpx;
}

.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 22rpx;
  padding: 25rpx 0;
  border-bottom: 1px solid var(--line);
}

.row:last-child {
  border-bottom: none;
}

.row-main {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 7rpx;
}

.row-title {
  font-size: 30rpx;
  font-weight: 500;
}

.row-meta {
  font-size: 27rpx;
  color: var(--ink-3);
}

.row-right {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 7rpx;
}

.row-amount {
  font-size: 31rpx;
  font-weight: 600;
}

.row-status {
  font-size: 27rpx;
  color: var(--brand);
}

.row-status.settled {
  color: var(--ink-3);
}

.list-note {
  display: block;
  margin-top: 13rpx;
  padding: 0 9rpx;
  font-size: 27rpx;
  line-height: 1.6;
  color: var(--ink-3);
}

.empty {
  padding: 34rpx 31rpx;
}

.empty-text {
  font-size: 27rpx;
  line-height: 1.65;
  color: var(--ink-3);
}

.pay-method {
  margin-top: 27rpx;
}

.pm-title {
  display: block;
  font-size: 30rpx;
  font-weight: 500;
}

.pm-note {
  display: block;
  margin-top: 7rpx;
  font-size: 27rpx;
  color: var(--ink-3);
}

.pm-action {
  font-size: 27rpx;
  color: var(--brand);
}

.rules {
  margin-top: 27rpx;
}

.rules-title {
  display: block;
  font-size: 30rpx;
  font-weight: 600;
  margin-bottom: 9rpx;
}

.rule {
  display: flex;
  gap: 18rpx;
  padding: 13rpx 0;
}

.rule-num {
  flex: none;
  font-size: 27rpx;
  color: var(--brand);
  padding-top: 4rpx;
}

.rule-text {
  flex: 1;
  font-size: 27rpx;
  line-height: 1.6;
  color: var(--ink-2);
}

.rules-note {
  display: block;
  margin-top: 16rpx;
  padding-top: 18rpx;
  border-top: 1px solid var(--line);
  font-size: 27rpx;
  line-height: 1.6;
  color: var(--ink-3);
}

.empty-plain {
  display: block;
  padding: 9rpx 0;
  font-size: 27rpx;
  color: var(--ink-3);
}

.plain-lines .row:first-child {
  padding-top: 0;
}

.plain-lines .row:last-child {
  border-bottom: none;
}

.plain-lines .rule:first-child {
  padding-top: 0;
}
</style>
