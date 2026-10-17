<template>
  <view class="u-page me">
    <view class="profile">
      <view class="avatar">南</view>
      <view class="profile-text">
        <view class="name-row">
          <text class="name">{{ apply.nickname }}</text>
          <text class="u-badge" :class="apply.status === 'approved' ? 'u-badge-sage' : 'u-badge-amber'">
            {{ apply.status === "approved" ? "已通过" : "报名中" }}
          </text>
        </view>
      </view>
    </view>

    <view class="stats">
      <view class="stat">
        <text class="stat-value">{{ deliveredQty }}</text>
        <text class="stat-label">已交</text>
      </view>
      <view class="stat">
        <text class="stat-value">{{ styleCount }}</text>
        <text class="stat-label">会做</text>
      </view>
      <view class="stat">
        <text class="stat-value">{{ yuan(row.paid) }}</text>
        <text class="stat-label">已到账</text>
      </view>
    </view>

    <view class="menu">
      <view class="menu-row" @click="goPortfolio">
        <text class="menu-label">我的作品</text>
        <view class="menu-right">
          <text class="menu-value">{{ apply.portfolio.items.length }} 张</text>
          <text class="chev">›</text>
        </view>
      </view>
      <view class="menu-row" @click="goTerms">
        <text class="menu-label">合作条件</text>
        <view class="menu-right">
          <text class="menu-value">{{ apply.chat.agreedAt ? "已同意" : "没谈" }}</text>
          <text class="chev">›</text>
        </view>
      </view>
      <view class="menu-row" @click="notify('收钱方式：微信零钱（示例）')">
        <text class="menu-label">收钱方式</text>
        <view class="menu-right">
          <text class="menu-value">微信零钱</text>
          <text class="chev">›</text>
        </view>
      </view>
      <view class="menu-row" @click="goApply">
        <text class="menu-label">报名记录</text>
        <view class="menu-right">
          <text class="menu-value">{{ progressText }}</text>
          <text class="chev">›</text>
        </view>
      </view>
      <view class="menu-row" @click="showApplyNote">
        <text class="menu-label">报名说明</text>
        <text class="chev">›</text>
      </view>
    </view>

    <view class="menu">
      <view class="menu-row" @click="notify('按件算钱，检查合格才算')">
        <text class="menu-label">发钱规则</text>
        <text class="chev">›</text>
      </view>
      <view class="menu-row" @click="notify('客服微信：gouzhi-service')">
        <text class="menu-label">联系负责人</text>
        <text class="chev">›</text>
      </view>
      <view class="menu-row" @click="notify('协议是示例文案')">
        <text class="menu-label">协议</text>
        <text class="chev">›</text>
      </view>
    </view>

    <text class="logout" @click="askLogout">退出</text>

    <tab-bar current="/pages/me/me" />
  </view>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { onShow } from "@dcloudio/uni-app";
import TabBar from "@/components/tab-bar.vue";
import { apply, logout, requireLogin, stageDone } from "@/apply-store";
import { currentWeaver, ledger, shop, yuan } from "@/store";

const weaver = computed(() => currentWeaver());
const row = computed(() => {
  void shop.tasks;
  void shop.payouts;
  return ledger();
});
const deliveredQty = computed(() =>
  shop.tasks
    .filter((task) => task.weaverId === shop.weaverId && task.status === "accepted")
    .reduce((sum, task) => sum + task.qty, 0),
);
const styleCount = computed(() => weaver.value.skills.length);

const progressText = computed(() => {
  const done = stageDone();
  const count = [done.quiz, done.portfolio, done.trial, done.chat].filter(Boolean).length;
  return `${count} / 4`;
});

onShow(() => {
  requireLogin();
});

function goPortfolio() {
  uni.navigateTo({ url: "/pages/apply/portfolio" });
}

function goTerms() {
  if (!apply.chat.agreedAt) {
    uni.navigateTo({ url: "/pages/apply/chat" });
    return;
  }
  uni.navigateTo({ url: "/pages/apply/done" });
}

function goApply() {
  uni.navigateTo({ url: "/pages/apply/apply" });
}

function notify(title: string) {
  uni.showToast({ title, icon: "none" });
}

function showApplyNote() {
  uni.showModal({
    title: "报名说明",
    content: "只问会不会做、做得稳不稳。不收报名费，没过也说哪里不行。",
    showCancel: false,
    confirmText: "知道了",
  });
}

function askLogout() {
  uni.showModal({
    title: "退出登录",
    content: "报名记录会保留。",
    confirmText: "退出",
    success: (res) => {
      if (!res.confirm) return;
      logout();
      uni.reLaunch({ url: "/pages/login/login" });
    },
  });
}
</script>

<style scoped>
.me {
  padding-bottom: calc(246rpx + env(safe-area-inset-bottom));
}

.profile {
  display: flex;
  align-items: center;
  gap: 25rpx;
  padding-top: 9rpx;
}

.avatar {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 121rpx;
  height: 121rpx;
  border-radius: 50%;
  background: #e5d3bf;
  color: #6b4634;
  font-size: 45rpx;
  font-weight: 600;
}

.profile-text {
  display: flex;
  flex-direction: column;
  gap: 11rpx;
}

.name-row {
  display: flex;
  align-items: center;
  gap: 16rpx;
}

.name {
  font-size: 43rpx;
  font-weight: 650;
}

.sub {
  font-size: 27rpx;
  color: var(--ink-3);
}

.stats {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  margin-top: 36rpx;
  padding: 29rpx 0;
  border-radius: 29rpx;
  background: var(--card);
}

.stat {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 9rpx;
  border-right: 1px solid var(--line);
}

.stat:last-child {
  border-right: none;
}

.stat-value {
  font-size: 38rpx;
  font-weight: 650;
}

.stat-label {
  font-size: 27rpx;
  color: var(--ink-3);
}

.menu {
  margin-top: 27rpx;
  border-radius: 29rpx;
  background: var(--card);
  overflow: hidden;
}

.menu-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 34rpx 31rpx;
  border-bottom: 1px solid rgba(230, 216, 198, 0.7);
}

.menu-row:last-child {
  border-bottom: none;
}

.menu-label {
  font-size: 30rpx;
}

.menu-right {
  display: flex;
  align-items: center;
  gap: 11rpx;
}

.menu-value {
  font-size: 27rpx;
  color: var(--ink-3);
}

.chev {
  font-size: 36rpx;
  color: #c2ac96;
}

.version {
  display: block;
  margin-top: 45rpx;
  text-align: center;
  font-size: 27rpx;
  color: #b09a85;
}

.logout {
  display: block;
  margin-top: 22rpx;
  text-align: center;
  font-size: 27rpx;
  color: var(--danger);
}
</style>
