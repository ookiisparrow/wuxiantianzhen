<template>
  <view class="login">
    <view class="glow" />

    <view class="head" @longpress="demo">
      <view class="mark">钩</view>
      <view class="brand">
        <text class="brand-name">钩织合作社</text>
        <text class="brand-sub">织女合作计划</text>
      </view>
    </view>

    <view class="main">
      <view class="hero">
        <text class="u-eyebrow">织女报名</text>
        <text class="title">靠手艺，\n多挣点钱。</text>
        <text class="u-lead">
          四步报名。按件算钱，两周发一次。
        </text>
      </view>

      <view class="panel">
        <button class="wx" :loading="loading" @click="doLogin">
          <view class="wx-mark">微</view>
          <text>微信登录</text>
        </button>

        <view class="agree" @click="agreed = !agreed">
          <view class="check" :class="{ on: agreed }">
            <text v-if="agreed" class="tick">✓</text>
          </view>
          <text class="agree-text">
            我已看过<text class="link">《合作说明》</text>和<text class="link">《隐私政策》</text>
          </text>
        </view>

        <text class="note">只拿昵称和头像，不读通讯录。</text>
      </view>

      <view class="foot">
      </view>
    </view>
  </view>
</template>

<script setup lang="ts">
import { ref } from "vue";
import { onShow } from "@dcloudio/uni-app";
import {
  apply,
  confirmTerms,
  login,
  passTrial,
  seedDemoWorks,
  seedQuizAnswers,
  submitPortfolio,
  submitQuiz,
} from "@/apply-store";

const agreed = ref(false);
const loading = ref(false);

onShow(() => {
  if (!apply.loggedIn) return;
  uni.reLaunch({ url: apply.status === "approved" ? "/pages/pick/pick" : "/pages/apply/apply" });
});

function toast(title: string) {
  uni.showToast({ title, icon: "none" });
}

function doLogin() {
  if (!agreed.value) {
    toast("请先勾选同意");
    return;
  }
  loading.value = true;
  // 正式版本：uni.login({ provider: "weixin" }) 取 code，交后端换 session；
  // 再用 button open-type="chooseAvatar" 与 input type="nickname" 补头像昵称。
  // 这里保留演示登录，方便在 H5 和开发者工具里预览完整流程。
  setTimeout(() => {
    login();
    loading.value = false;
    uni.reLaunch({ url: "/pages/apply/apply" });
  }, 500);
}

function demo() {
  login();
  seedQuizAnswers();
  submitQuiz(86);
  seedDemoWorks();
  submitPortfolio();
  passTrial();
  confirmTerms();
  apply.status = "approved";
  uni.reLaunch({ url: "/pages/pick/pick" });
}
</script>

<style scoped>
.login {
  position: relative;
  display: flex;
  flex-direction: column;
  min-height: 100vh;
  padding: calc(var(--status-bar-height, 0px) + 54rpx) 45rpx calc(54rpx + env(safe-area-inset-bottom));
  background: var(--paper);
  overflow: hidden;
}

.glow {
  position: absolute;
  top: -246rpx;
  right: -202rpx;
  width: 627rpx;
  height: 627rpx;
  border-radius: 50%;
  background: radial-gradient(circle, rgba(154, 106, 47, 0.22), rgba(243, 238, 228, 0) 68%);
  pointer-events: none;
}

.head {
  position: relative;
  display: flex;
  align-items: center;
  gap: 22rpx;
}

.mark {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 85rpx;
  height: 85rpx;
  border-radius: 25rpx;
  background: var(--brand);
  color: var(--card);
  font-size: 38rpx;
  font-weight: 600;
}

.brand {
  display: flex;
  flex-direction: column;
  gap: 7rpx;
}

.brand-name {
  font-size: 31rpx;
  font-weight: 600;
  letter-spacing: 1rpx;
}

.brand-sub {
  font-size: 27rpx;
  letter-spacing: 2rpx;
  color: var(--ink-3);
}

.main {
  flex: 1;
  display: flex;
  flex-direction: column;
  justify-content: center;
}

.hero {
  position: relative;
}

.title {
  display: block;
  margin: 22rpx 0 27rpx;
  font-size: 65rpx;
  line-height: 1.32;
  font-weight: 650;
  letter-spacing: -1rpx;
  white-space: pre-line;
}

.panel {
  margin-top: 63rpx;
}

.wx {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 18rpx;
  width: 100%;
  height: 112rpx;
  border-radius: 1119rpx;
  background: #07c160;
  color: #ffffff;
  font-size: 35rpx;
  font-weight: 600;
}

.wx-mark {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 47rpx;
  height: 47rpx;
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.18);
  font-size: 27rpx;
}

.agree {
  display: flex;
  align-items: flex-start;
  gap: 16rpx;
  margin-top: 27rpx;
  padding: 11rpx 9rpx;
}

.check {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 40rpx;
  height: 40rpx;
  margin-top: 0;
  border-radius: 11rpx;
  border: 1px solid #c9b6a2;
  background: #fffefb;
}

.check.on {
  border-color: var(--brand);
  background: var(--brand);
}

.tick {
  font-size: 27rpx;
  color: var(--card);
}

.agree-text {
  font-size: 27rpx;
  line-height: 1.6;
  color: var(--ink-3);
}

.link {
  color: var(--brand);
}

.note {
  display: block;
  margin-top: 22rpx;
  padding: 0 9rpx;
  font-size: 27rpx;
  line-height: 1.6;
  color: rgba(109, 88, 76, 0.72);
}

.foot {
  margin-top: 0;
  padding-top: 40rpx;
  text-align: center;
}

.demo {
  display: inline-block;
  padding: 11rpx 13rpx;
  font-size: 27rpx;
  color: var(--ink-3);
  text-decoration: underline;
  text-underline-offset: 7rpx;
}
</style>
