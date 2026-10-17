<template>
  <view class="u-page">
    <view class="top">
      <text class="u-h1">试做一件</text>
      <text class="u-badge" :class="badge.tone">{{ badge.label }}</text>
    </view>

    <view class="u-lead lead">不是考试。用我们的材料，72 小时寄回。</view>

    <view class="u-card brief">
      <view class="brief-head">
        <view class="brief-thumb">
          <view class="brief-ring" />
        </view>
        <view class="brief-title">
          <text class="name">小樱桃胸针</text>
          <text class="meta">图解 v1 · 常用款</text>
        </view>
      </view>
      <view class="u-hr" />
      <view class="facts">
        <view class="fact">
          <text class="fact-label">件数</text>
          <text class="fact-value">1 件</text>
        </view>
        <view class="fact">
          <text class="fact-label">工钱</text>
          <text class="fact-value">¥18</text>
        </view>
        <view class="fact">
          <text class="fact-label">时间</text>
          <text class="fact-value">72 小时</text>
        </view>
        <view class="fact">
          <text class="fact-label">寄回</text>
          <text class="fact-value">我们付</text>
        </view>
      </view>
      <text class="brief-note">不合格不用赔。</text>
    </view>

    <view v-if="status === 'working'" class="u-card countdown">
      <view class="u-between">
        <text class="countdown-label">还剩</text>
        <text class="countdown-value">{{ hoursLeft }} 小时</text>
      </view>
      <view class="countdown-track">
        <view class="countdown-fill" :style="{ width: `${Math.min(100, (hoursLeft / 72) * 100)}%` }" />
      </view>
      <text class="countdown-note">{{ deadlineLabel }} 前寄到</text>
    </view>

    <Disclosure title="材料和工具" summary="线、钩针、别针">
      <view class="plain-lines">
        <view class="line">
          <text class="line-k">材料包</text>
          <text class="line-v">正红 8g，叶绿 4g</text>
        </view>
        <view class="line">
          <text class="line-k">工具</text>
          <text class="line-v">2.0mm 钩针</text>
        </view>
        <view class="line">
          <text class="line-k">配件</text>
          <text class="line-v">别针 2 个</text>
        </view>
        <view class="line">
          <text class="line-k">寄出</text>
          <text class="line-v">24 小时内寄出</text>
        </view>
      </view>
    </Disclosure>

    <Disclosure title="图解" :summary="unlocked ? '12 步，3 段视频' : '领取后看'">
      <view v-if="unlocked" class="plain-lines">
        <view v-for="(step, i) in diagramSteps" :key="step" class="d-step">
          <text class="d-idx">{{ String(i + 1).padStart(2, "0") }}</text>
          <text class="d-text">{{ step }}</text>
        </view>
        <button class="u-btn-quiet video">看第 1 段视频</button>
      </view>
      <view v-else class="locked-plain">
        <text class="lock-title">领取后看完整图解</text>
        <text class="lock-text">12 步针法，3 段视频。</text>
      </view>
    </Disclosure>

    <Disclosure title="检查标准" summary="5 条">
      <view class="plain-lines">
        <view v-for="item in qc" :key="item" class="qc-line">
          <text class="qc-dot" />
          <text class="qc-text">{{ item }}</text>
        </view>
      </view>
    </Disclosure>

    <view v-if="status === 'submitted'" class="u-card status wait" @longpress="pass">
      <text class="status-title">已交，等检查</text>
      <text class="status-text">
        照片收到。1 天内出结果。
      </text>
    </view>

    <view v-if="status === 'passed'" class="u-card status ok">
      <text class="status-title">试做通过</text>
      <text class="status-text">做得很好。下一步谈合作。</text>
    </view>

    <!-- 交作品 -->
    <view v-if="form" class="u-card form">
      <view class="u-between form-head">
        <text class="u-h3">交作品</text>
        <text class="form-cancel" @click="form = false">取消</text>
      </view>
      <text class="form-hint">3 张照片：正面、背面、针脚。别美颜。</text>

      <view class="shots">
        <view v-for="(photo, i) in photos" :key="photo" class="shot">
          <image :src="photo" mode="aspectFill" class="shot-img" />
          <text class="shot-del" @click="removePhoto(i)">×</text>
        </view>
        <view v-if="photos.length < 3" class="shot add" @click="addPhoto">
          <text class="plus">＋</text>
        </view>
      </view>

      <view class="fields">
        <view class="field">
          <text class="u-label">成品大小</text>
          <input v-model="size" class="u-input" placeholder="比如 4.5 × 3.2 cm" />
        </view>
        <view class="field">
          <text class="u-label">做了多久</text>
          <input v-model="hours" class="u-input" type="digit" placeholder="比如 1.5 小时" />
        </view>
        <view class="field">
          <text class="u-label">备注（可不写）</text>
          <textarea v-model="note" class="u-textarea" placeholder="哪里卡住了" auto-height />
        </view>
      </view>

      <button class="u-btn submit" :class="{ 'is-off': photos.length < 3 }" :disabled="photos.length < 3" @click="submitTrialForm">
        {{ photos.length < 3 ? `还差 ${3 - photos.length} 张` : "交上去" }}
      </button>
    </view>

    <view v-if="!form" class="u-foot">
      <button v-if="status === 'locked'" class="u-btn is-off" disabled>作品通过后开放</button>
      <button v-else-if="status === 'ready'" class="u-btn" @click="accept">领试做</button>
      <button v-else-if="status === 'working'" class="u-btn" @click="openForm">交作品</button>
      <button v-else-if="status === 'submitted'" class="u-btn is-off" disabled>等检查</button>
      <button v-else class="u-btn" @click="goChat">去谈合作</button>
      <text class="u-foot-hint">{{ footHint }}</text>
    </view>
  </view>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { onShow } from "@dcloudio/uni-app";
import { apply, acceptTrial, passTrial, requireLogin, submitTrial } from "@/apply-store";
import Disclosure from "@/components/Disclosure.vue";

const form = ref(false);
const photos = ref<string[]>([]);
const size = ref("");
const hours = ref("");
const note = ref("");

const status = computed(() => apply.trial.status);
const unlocked = computed(() => ["working", "submitted", "passed"].includes(status.value));
const hoursLeft = computed(() => {
  if (!apply.trial.startedAt) return 72;
  const deadline = apply.trial.startedAt + 72 * 3600 * 1000;
  return Math.max(0, Math.ceil((deadline - Date.now()) / 3600000));
});

const deadlineLabel = computed(() => {
  const base = apply.trial.startedAt || Date.now();
  const date = new Date(base + 72 * 3600 * 1000);
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
});

const badge = computed(() => {
  const map: Record<string, { label: string; tone: string }> = {
    locked: { label: "没解锁", tone: "" },
    ready: { label: "可领取", tone: "u-badge-brand" },
    working: { label: "在做", tone: "u-badge-amber" },
    submitted: { label: "等检查", tone: "u-badge-amber" },
    passed: { label: "通过", tone: "u-badge-sage" },
  };
  return map[status.value] ?? map.locked;
});

const footHint = computed(() => {
  if (status.value === "ready") return "领取后开始计时";
  if (status.value === "working") return "超时会换人";
  if (status.value === "submitted") return "通过后去谈合作";
  if (status.value === "passed") return "谈好就能接活";
  return "先等作品审核";
});

const diagramSteps = [
  "圈起 6 针，收紧",
  "第 2 圈加 6 针，共 12 针",
  "换绿线，钩 5 片叶子",
  "两个果缝一起，别针缝死",
];

const qc = [
  "两个果一样高，差不超过 2 毫米",
  "叶子不卷边，左右对称",
  "线头藏好，不超 2 毫米",
  "别针缝死，不用胶水",
  "包装完好，吊牌朝外",
];

onShow(() => {
  requireLogin();
  photos.value = [...apply.trial.photos];
  size.value = apply.trial.size;
  hours.value = apply.trial.hours;
  note.value = apply.trial.note;
});

function accept() {
  acceptTrial();
  uni.showToast({ title: "领到了，明天寄出", icon: "none" });
}

function openForm() {
  form.value = true;
  setTimeout(() => {
    uni.pageScrollTo({ scrollTop: 99999, duration: 260 });
  }, 80);
}

function addPhoto() {
  uni.chooseImage({
    count: 3 - photos.value.length,
    sizeType: ["compressed"],
    sourceType: ["album", "camera"],
    success: (res) => {
      const paths = (res.tempFilePaths as string[]) ?? [];
      photos.value = [...photos.value, ...paths].slice(0, 3);
    },
  });
}

function removePhoto(index: number) {
  photos.value = photos.value.filter((_, i) => i !== index);
}

function submitTrialForm() {
  if (photos.value.length < 3) return;
  submitTrial({
    photos: [...photos.value],
    size: size.value.trim(),
    hours: hours.value.trim(),
    note: note.value.trim(),
  });
  form.value = false;
  uni.showToast({ title: "交了，等检查", icon: "none" });
  setTimeout(() => uni.pageScrollTo({ scrollTop: 99999, duration: 260 }), 120);
}

function pass() {
  passTrial();
  uni.showToast({ title: "演示：通过", icon: "none" });
}

function goChat() {
  uni.redirectTo({ url: "/pages/apply/chat" });
}
</script>

<style scoped>
.top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 22rpx;
  padding-top: 9rpx;
}

.top .u-h1 {
  margin-top: 20rpx;
  white-space: pre-line;
}

.lead {
  margin-top: 27rpx;
}

.brief {
  margin-top: 36rpx;
  padding: 31rpx;
}

.brief-head {
  display: flex;
  align-items: center;
  gap: 25rpx;
  padding-bottom: 27rpx;
}

.brief-thumb {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 121rpx;
  height: 121rpx;
  border-radius: 27rpx;
  background: radial-gradient(circle at 35% 35%, #c25b48 0 30%, #8c3e2f 30% 100%);
}

.brief-ring {
  width: 52rpx;
  height: 52rpx;
  border-radius: 50%;
  border: 4rpx solid rgba(255, 253, 248, 0.6);
}

.brief-title {
  display: flex;
  flex-direction: column;
  gap: 9rpx;
}

.name {
  font-size: 38rpx;
  font-weight: 650;
}

.meta {
  font-size: 27rpx;
  color: var(--ink-3);
}

.facts {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 9rpx;
  padding-top: 27rpx;
}

.fact {
  display: flex;
  flex-direction: column;
  gap: 9rpx;
}

.fact-label {
  font-size: 27rpx;
  color: var(--ink-3);
}

.fact-value {
  font-size: 30rpx;
  font-weight: 600;
}

.block {
  margin-top: 45rpx;
}

.block-head {
  margin-bottom: 18rpx;
}

.small {
  font-size: 27rpx;
}

.list {
  margin-top: 18rpx;
  padding: 9rpx 31rpx;
}

.line {
  display: flex;
  gap: 22rpx;
  padding: 20rpx 0;
  border-bottom: 1px solid var(--line);
}

.line:last-child {
  border-bottom: none;
}

.line-k {
  flex: none;
  width: 116rpx;
  font-size: 27rpx;
  color: var(--ink-3);
}

.line-v {
  flex: 1;
  font-size: 28rpx;
  line-height: 1.55;
  color: var(--ink);
}

.diagram {
  margin-top: 18rpx;
  padding: 13rpx 31rpx 27rpx;
}

.d-step {
  display: flex;
  gap: 20rpx;
  padding: 20rpx 0;
  border-bottom: 1px solid var(--line);
}

.d-idx {
  flex: none;
  font-size: 27rpx;
  color: var(--brand);
  padding-top: 2rpx;
}

.d-text {
  flex: 1;
  font-size: 28rpx;
  line-height: 1.55;
}

.video {
  margin-top: 22rpx;
  width: 100%;
}

.locked {
  margin-top: 18rpx;
  padding: 40rpx 31rpx;
  text-align: center;
}

.lock-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 72rpx;
  height: 72rpx;
  border-radius: 50%;
  background: #efe6d8;
  color: var(--ink-3);
  font-size: 27rpx;
}

.lock-title {
  display: block;
  margin-top: 20rpx;
  font-size: 31rpx;
  font-weight: 600;
}

.lock-text {
  display: block;
  margin-top: 11rpx;
  font-size: 27rpx;
  line-height: 1.6;
  color: var(--ink-3);
}

.lock-steps {
  display: flex;
  flex-direction: column;
  gap: 13rpx;
  margin-top: 29rpx;
}

.lock-step {
  height: 20rpx;
  border-radius: 1119rpx;
  background: #eee3d4;
}

.lock-step.short {
  width: 60%;
}

.qc-line {
  display: flex;
  gap: 16rpx;
  padding: 18rpx 0;
}

.qc-dot {
  flex: none;
  width: 9rpx;
  height: 9rpx;
  margin-top: 16rpx;
  border-radius: 50%;
  background: var(--brand);
}

.qc-text {
  flex: 1;
  font-size: 27rpx;
  line-height: 1.65;
  color: var(--ink-2);
}

.note {
  margin-top: 40rpx;
  background: var(--brand-soft);
  border-color: rgba(140, 62, 47, 0.12);
}

.note-title {
  display: block;
  font-size: 29rpx;
  font-weight: 600;
  color: var(--brand);
}

.note-text {
  display: block;
  margin-top: 11rpx;
  font-size: 27rpx;
  line-height: 1.7;
  color: #6d4638;
}

.countdown {
  margin-top: 36rpx;
}

.countdown-label {
  font-size: 27rpx;
  color: var(--ink-3);
}

.countdown-value {
  font-size: 36rpx;
  font-weight: 650;
  color: var(--brand);
}

.countdown-track {
  height: 9rpx;
  margin-top: 20rpx;
  border-radius: 1119rpx;
  background: #eee3d4;
  overflow: hidden;
}

.countdown-fill {
  height: 100%;
  border-radius: 1119rpx;
  background: var(--brand);
}

.countdown-note {
  display: block;
  margin-top: 18rpx;
  font-size: 27rpx;
  line-height: 1.6;
  color: var(--ink-3);
}

.status {
  margin-top: 36rpx;
}

.status.ok {
  background: var(--sage-soft);
  border-color: transparent;
}

.status.wait {
  background: var(--amber-soft);
  border-color: transparent;
}

.status-title {
  display: block;
  font-size: 31rpx;
  font-weight: 600;
}

.status-text {
  display: block;
  margin-top: 11rpx;
  font-size: 27rpx;
  line-height: 1.65;
  color: var(--ink-2);
}

.demo-link {
  display: block;
  margin-top: 16rpx;
  font-size: 27rpx;
  color: var(--amber);
  text-decoration: underline;
  text-underline-offset: 7rpx;
}

.form {
  margin-top: 36rpx;
}

.form-head {
  margin-bottom: 7rpx;
}

.form-cancel {
  font-size: 27rpx;
  color: var(--ink-3);
}

.form-hint {
  display: block;
  margin-top: 11rpx;
  font-size: 27rpx;
  line-height: 1.6;
  color: var(--ink-3);
}

.shots {
  display: flex;
  gap: 16rpx;
  margin-top: 27rpx;
}

.shot {
  position: relative;
  width: 213rpx;
  height: 213rpx;
  border-radius: 20rpx;
  overflow: hidden;
  background: #e9ddcc;
}

.shot-img {
  width: 100%;
  height: 100%;
}

.shot-del {
  position: absolute;
  top: 7rpx;
  right: 11rpx;
  width: 45rpx;
  height: 45rpx;
  line-height: 40rpx;
  text-align: center;
  border-radius: 50%;
  background: rgba(46, 33, 27, 0.55);
  color: #fffdf8;
  font-size: 27rpx;
}

.shot.add {
  display: flex;
  align-items: center;
  justify-content: center;
  border: 1px dashed #cbb6a0;
  background: rgba(255, 253, 248, 0.6);
}

.plus {
  font-size: 45rpx;
  color: var(--brand);
}

.fields {
  display: flex;
  flex-direction: column;
  gap: 25rpx;
  margin-top: 29rpx;
}

.field {
  display: flex;
  flex-direction: column;
}

.submit {
  margin-top: 31rpx;
}

.brief-note {
  display: block;
  margin-top: 16rpx;
  font-size: 27rpx;
  color: var(--ink-3);
}

.plain-lines .line:first-child {
  padding-top: 0;
}

.plain-lines .qc-line:first-child {
  padding-top: 0;
}

.locked-plain {
  padding: 9rpx 0;
  text-align: center;
}

.locked-plain .lock-title {
  display: block;
}

.locked-plain .lock-text {
  display: block;
  margin-top: 9rpx;
}

.video {
  margin-top: 20rpx;
}
</style>
