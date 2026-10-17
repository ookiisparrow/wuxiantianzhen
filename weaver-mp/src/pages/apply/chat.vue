<template>
  <view class="chat-page">
    <view class="host-bar">
      <view class="host-avatar">岚</view>
      <view class="host-info">
        <text class="host-name">负责人 阿岚</text>
        <view class="host-status">
          <text class="online" />
          <text class="online-text">在线，1 小时内回</text>
        </view>
      </view>
    </view>

    <view class="thread">
      <view v-for="message in messages" :key="message.id" class="msg" :class="message.from">
        <view v-if="message.from !== 'system'" class="bubble" :class="message.from">
          <text class="bubble-text">{{ message.text }}</text>
        </view>
        <text v-else class="system">{{ message.text }}</text>
      </view>

      <view v-if="showTerms" class="terms">
        <view class="terms-head">
          <text class="terms-title">合作条件</text>
        </view>
        <view class="terms-rows">
          <view class="terms-row">
            <text class="terms-k">款式</text>
            <text class="terms-v">{{ apply.chat.terms.styles }}</text>
          </view>
          <view class="terms-row">
            <text class="terms-k">工钱</text>
            <text class="terms-v">{{ apply.chat.terms.pieceRate }}</text>
          </view>
          <view class="terms-row">
            <text class="terms-k">发钱</text>
            <text class="terms-v">{{ apply.chat.terms.cycle }}</text>
          </view>
          <view class="terms-row">
            <text class="terms-k">检查</text>
            <text class="terms-v">{{ apply.chat.terms.qc }}</text>
          </view>
          <view class="terms-row">
            <text class="terms-k">首批</text>
            <text class="terms-v">{{ apply.chat.terms.firstBatch }}</text>
          </view>
        </view>
        <button v-if="!agreed" class="u-btn terms-btn" @click="askConfirm">同意合作</button>
        <text v-else class="terms-note">同意了。可在「我的」里看。</text>
      </view>
    </view>

    <view v-if="!agreed && quickReplies.length" class="quick">
      <scroll-view scroll-x class="quick-scroll">
        <view class="quick-inner">
          <view v-for="item in quickReplies" :key="item" class="quick-chip" @click="send(item)">
            {{ item }}
          </view>
        </view>
      </scroll-view>
    </view>

    <view v-if="confirmOpen" class="mask" @click="confirmOpen = false">
      <view class="dialog" @click.stop>
        <text class="dialog-title">同意合作条件</text>
        <text class="dialog-text">
          同意后就有活。工钱按件算，两周发一次。
        </text>
        <view class="dialog-actions">
          <button class="dialog-cancel" @click="confirmOpen = false">再想想</button>
          <button class="dialog-ok" @click="doConfirm">同意</button>
        </view>
        <text class="dialog-alt" @click="negotiate">想少做点，先做 4 件</text>
      </view>
    </view>

    <view class="composer">
      <input
        v-model="draft"
        class="composer-input"
        placeholder="打字…"
        confirm-type="send"
        :adjust-position="true"
        :cursor-spacing="20"
        @confirm="send()"
      />
      <button class="composer-send" :class="{ 'is-off': !draft.trim() }" :disabled="!draft.trim()" @click="send()">发</button>
    </view>
  </view>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { onLoad, onShow } from "@dcloudio/uni-app";
import { addMessage, apply, confirmTerms, requireLogin } from "@/apply-store";

const draft = ref("");
const usedQuick = ref(false);
const confirmOpen = ref(false);

const messages = computed(() => apply.chat.messages);
const agreed = computed(() => Boolean(apply.chat.agreedAt));
const meCount = computed(() => messages.value.filter((item) => item.from === "me").length);
const showTerms = computed(() => meCount.value >= 1 || agreed.value);
const quickReplies = computed(() =>
  usedQuick.value || showTerms.value
    ? []
    : ["每周做 6 件", "只能周末做", "先做 4 件"],
);

let replyIndex = 0;

const replies = [
  "好，先做 6 件。条件在下面。",
  "有不懂的针法就问我，别猜。",
  "材料我们出。7 天交就行。",
];

onLoad(() => {
  if (!requireLogin()) return;
  if (!apply.chat.messages.length) {
    addMessage("system", "试做通过，来谈合作");
    addMessage(
      "host",
      "针脚很匀。每周能做几件？",
    );
  }
});

onShow(() => {
  requireLogin();
});

function scrollDown() {
  setTimeout(() => {
    uni.pageScrollTo({ scrollTop: 99999, duration: 200 });
  }, 60);
}

function send(preset?: string) {
  const text = (preset ?? draft.value).trim();
  if (!text) return;
  addMessage("me", text);
  draft.value = "";
  usedQuick.value = true;
  scrollDown();

  setTimeout(() => {
    addMessage("host", replies[replyIndex % replies.length]);
    replyIndex += 1;
    scrollDown();
  }, 760);
}

function askConfirm() {
  confirmOpen.value = true;
}

function doConfirm() {
  confirmOpen.value = false;
  confirmTerms();
  uni.reLaunch({ url: "/pages/apply/done" });
}

function negotiate() {
  confirmOpen.value = false;
  addMessage("me", "先做 4 件行吗？");
  scrollDown();
  setTimeout(() => {
    apply.chat.terms = {
      ...apply.chat.terms,
      firstBatch: "先做 4 件，10 天交",
    };
    addMessage("host", "行，先做 4 件，10 天交。");
    scrollDown();
  }, 800);
}
</script>

<style scoped>
.chat-page {
  min-height: 100vh;
  padding: 0 36rpx calc(300rpx + env(safe-area-inset-bottom));
}

.host-bar {
  position: sticky;
  top: 0;
  z-index: 20;
  display: flex;
  align-items: center;
  gap: 20rpx;
  padding: 22rpx 0;
  background: var(--paper);
  border-bottom: 1px solid rgba(230, 216, 198, 0.7);
}

.host-avatar {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 85rpx;
  height: 85rpx;
  border-radius: 50%;
  background: #d9c3a8;
  color: #5c3a2a;
  font-size: 34rpx;
  font-weight: 600;
}

.host-info {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 7rpx;
}

.host-name {
  font-size: 31rpx;
  font-weight: 600;
}

.host-status {
  display: flex;
  align-items: center;
  gap: 9rpx;
}

.online {
  width: 11rpx;
  height: 11rpx;
  border-radius: 50%;
  background: #4f8a5b;
}

.online-text {
  font-size: 27rpx;
  color: var(--ink-3);
}

.thread {
  display: flex;
  flex-direction: column;
  gap: 20rpx;
  padding-top: 31rpx;
}

.msg {
  display: flex;
}

.msg.me {
  justify-content: flex-end;
}

.msg.system {
  justify-content: center;
}

.bubble {
  max-width: 78%;
  padding: 25rpx 29rpx;
  border-radius: 27rpx;
  background: var(--card);
  border: 1px solid rgba(140, 62, 47, 0.06);
}

.bubble.me {
  background: var(--brand);
  border-color: var(--brand);
}

.bubble-text {
  font-size: 30rpx;
  line-height: 1.65;
  color: var(--ink);
  white-space: pre-wrap;
}

.bubble.me .bubble-text {
  color: var(--card);
}

.system {
  margin: 7rpx 0;
  padding: 9rpx 25rpx;
  border-radius: 1119rpx;
  background: rgba(230, 216, 198, 0.5);
  font-size: 27rpx;
  color: var(--ink-3);
}

.terms {
  margin-top: 11rpx;
  padding: 27rpx 29rpx;
  border-radius: 29rpx;
  background: var(--card);
  border: 1px solid rgba(140, 62, 47, 0.22);
  box-shadow: 0 13rpx 34rpx rgba(86, 52, 38, 0.08);
}

.terms-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.terms-title {
  font-size: 34rpx;
  font-weight: 650;
}

.terms-rows {
  margin-top: 20rpx;
}

.terms-row {
  display: flex;
  gap: 22rpx;
  padding: 13rpx 0;
  border-bottom: 1px solid rgba(230, 216, 198, 0.6);
}

.terms-row:last-child {
  border-bottom: none;
}

.terms-k {
  flex: none;
  width: 134rpx;
  font-size: 27rpx;
  color: var(--ink-3);
}

.terms-v {
  flex: 1;
  font-size: 28rpx;
  line-height: 1.55;
}

.terms-btn {
  margin-top: 20rpx;
}

.terms-note {
  display: block;
  margin-top: 16rpx;
  font-size: 27rpx;
  line-height: 1.6;
  color: var(--ink-3);
}

.terms-adjust {
  display: block;
  margin-top: 18rpx;
  padding: 11rpx 0;
  text-align: center;
  font-size: 27rpx;
  color: var(--brand);
  text-decoration: underline;
  text-underline-offset: 7rpx;
}

.quick {
  position: fixed;
  left: 0;
  right: 0;
  bottom: calc(143rpx + env(safe-area-inset-bottom));
  z-index: 25;
  padding: 0 36rpx 9rpx;
  background: linear-gradient(to bottom, rgba(243, 238, 228, 0), var(--paper) 40%);
}

.quick-scroll {
  width: 100%;
  white-space: nowrap;
}

.quick-inner {
  display: inline-flex;
  gap: 16rpx;
}

.quick-chip {
  flex: none;
  padding: 16rpx 27rpx;
  border-radius: 1119rpx;
  border: 1px solid var(--line);
  background: var(--card);
  font-size: 27rpx;
  color: var(--ink-2);
}

.mask {
  position: fixed;
  inset: 0;
  z-index: 70;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0 54rpx;
  background: rgba(46, 33, 27, 0.46);
}

.dialog {
  width: 100%;
  padding: 40rpx 36rpx 31rpx;
  border-radius: 31rpx;
  background: var(--card);
}

.dialog-title {
  display: block;
  font-size: 36rpx;
  font-weight: 650;
  text-align: center;
}

.dialog-text {
  display: block;
  margin-top: 18rpx;
  font-size: 27rpx;
  line-height: 1.7;
  color: var(--ink-2);
  text-align: center;
}

.dialog-actions {
  display: flex;
  gap: 18rpx;
  margin-top: 34rpx;
}

.dialog-cancel,
.dialog-ok {
  flex: 1;
  height: 99rpx;
  border-radius: 1119rpx;
  font-size: 31rpx;
  display: flex;
  align-items: center;
  justify-content: center;
}

.dialog-cancel {
  border: 1px solid var(--line);
  background: transparent;
  color: var(--ink-2);
}

.dialog-ok {
  background: var(--brand);
  color: var(--card);
  font-weight: 600;
}

.composer {
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 30;
  display: flex;
  align-items: center;
  gap: 18rpx;
  padding: 20rpx 36rpx calc(20rpx + env(safe-area-inset-bottom));
  background: var(--paper);
  border-top: 1px solid rgba(230, 216, 198, 0.7);
}

.composer-input {
  flex: 1;
  height: 94rpx;
  padding: 0 31rpx;
  border-radius: 1119rpx;
  background: var(--card);
  border: 1px solid var(--line);
  font-size: 30rpx;
}

.composer-send {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 157rpx;
  height: 94rpx;
  border-radius: 1119rpx;
  background: var(--brand);
  color: var(--card);
  font-size: 30rpx;
  font-weight: 600;
}

.composer-send[disabled],
.composer-send.is-off {
  background: #d9c9b6;
}

.dialog-alt {
  display: block;
  margin-top: 20rpx;
  text-align: center;
  font-size: 27rpx;
  color: var(--ink-3);
  text-decoration: underline;
  text-underline-offset: 7rpx;
}
</style>
