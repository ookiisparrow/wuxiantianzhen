<template>
  <view class="guide" :style="{ height: `calc(100vh - ${windowTop}px)` }">
    <view class="topbar">
      <view class="host-avatar" @longpress="demoAdvance">青</view>
      <view class="host-info">
        <text class="host-name">合作社 · 阿青</text>
        <text class="host-sub">报名助手</text>
      </view>
      <view class="progress">
        <text class="step">{{ step }}/4</text>
        <view class="dots">
          <view v-for="n in 4" :key="n" class="dot" :class="{ on: n <= step }" />
        </view>
        <text v-if="canUndo" class="undo" @click="undo">改答案</text>
      </view>
    </view>

    <view class="thread-wrap">
    <scroll-view
      class="thread"
      scroll-y
      :scroll-into-view="anchor"
      :scroll-with-animation="true"
    >
      <text class="day">今天</text>

      <view class="msg host">
        <view class="avatar">青</view>
        <view class="bubble">阿南，我是合作社的阿青。报名就四步，在这里聊完就行。</view>
      </view>

      <template v-for="q in questions" :key="q.id">
        <view v-if="isAnswered(q) || (current && current.id === q.id)" class="msg host">
          <view class="avatar">青</view>
          <view class="bubble">{{ q.ask }}</view>
        </view>
        <view v-if="isAnswered(q)" class="msg me">
          <view class="bubble me-bubble">{{ answerLabel(q) }}</view>
        </view>
      </template>

      <template v-if="quizDone">
        <view class="msg host">
          <view class="avatar">青</view>
          <view class="bubble">行，先看作品。发 3 张最近的成品，拍清楚针脚。</view>
        </view>

        <view class="card">
          <view class="card-head">
            <text class="card-title">作品照片</text>
            <text class="card-hint">{{ works.length }}/3</text>
          </view>
          <view class="photo-grid">
            <view v-for="(item, i) in works" :key="item.id" class="photo">
              <image v-if="item.src" :src="item.src" mode="aspectFill" class="photo-img" />
              <view v-else class="photo-demo" :class="`d${item.demo % 4}`">
                <view class="ring" />
              </view>
              <text v-if="!portfolioDone" class="photo-del" @click.stop="removePhoto(item.id)">×</text>
            </view>
            <view
              v-if="!portfolioDone && works.length < 3"
              class="photo add"
              @click="pickPhotos"
              @longpress="fillDemo"
            >
              <text class="add-plus">+</text>
            </view>
          </view>
          <text v-if="!portfolioDone && !works.length" class="demo-link" @click="fillDemo">用示例看看</text>
          <text v-else-if="!portfolioDone && works.length < 3" class="card-hint">再拍 {{ 3 - works.length }} 张</text>
        </view>

        <view v-if="portfolioDone" class="msg me">
          <view class="bubble me-bubble">发了 {{ works.length }} 张</view>
        </view>
        <view v-if="portfolioDone" class="msg host">
          <view class="avatar">青</view>
          <view class="bubble">收到，我看看。</view>
        </view>
      </template>

      <template v-if="portfolioReviewed">
        <view class="msg host">
          <view class="avatar">青</view>
          <view class="bubble">看了，针脚可以。试做一件小樱桃。</view>
        </view>

        <view class="card">
          <text class="card-title">试做一件小樱桃</text>
          <view class="rule">
            <text class="rule-dot" />
            <text class="rule-text">材料我们寄</text>
          </view>
          <view class="rule">
            <text class="rule-dot" />
            <text class="rule-text">72 小时内寄回</text>
          </view>
          <view class="rule">
            <text class="rule-dot" />
            <text class="rule-text">不合格不用赔</text>
          </view>
        </view>

        <view v-if="trialStatus === 'working'" class="msg host">
          <view class="avatar">青</view>
          <view class="bubble">材料寄出了。做完寄回，点下面。</view>
        </view>
        <view v-if="trialStatus === 'submitted'" class="msg me">
          <view class="bubble me-bubble">我寄回了</view>
        </view>
        <view v-if="trialStatus === 'submitted'" class="msg host">
          <view class="avatar">青</view>
          <view class="bubble">收到，等检查。</view>
        </view>
      </template>

      <template v-if="trialDone">
        <view class="msg host">
          <view class="avatar">青</view>
          <view class="bubble">检查过了，针脚匀。条件说清楚：</view>
        </view>

        <view class="card">
          <text class="card-title">合作条件</text>
          <view class="term">
            <text class="term-k">款式</text>
            <text class="term-v">{{ terms.styles }}</text>
          </view>
          <view class="term">
            <text class="term-k">工钱</text>
            <text class="term-v">{{ terms.pieceRate }}</text>
          </view>
          <view class="term">
            <text class="term-k">发钱</text>
            <text class="term-v">{{ terms.cycle }}</text>
          </view>
          <view class="term">
            <text class="term-k">检查</text>
            <text class="term-v">{{ terms.qc }}</text>
          </view>
          <view class="term">
            <text class="term-k">首批</text>
            <text class="term-v">{{ terms.firstBatch }}</text>
          </view>
        </view>
      </template>

      <template v-if="approved">
        <view class="msg host">
          <view class="avatar">青</view>
          <view class="bubble">合作成了。以后在「接活」里看单。</view>
        </view>
        <view class="card final">
          <text class="final-line">接活 → 做完寄回 → 到日子发钱</text>
        </view>
      </template>

      <view id="chat-end" class="end" />
    </scroll-view>
    <view class="thread-fade" />
    </view>

    <view class="tray">
      <template v-if="approved">
        <button class="u-btn" @click="goWork">去接活</button>
      </template>

      <template v-else-if="trialDone">
        <button class="u-btn" @click="agree">同意合作</button>
        <text class="tray-hint">{{ terms.firstBatch }}</text>
      </template>

      <template v-else-if="trialStatus === 'ready'">
        <button class="u-btn" @click="takeTrial">愿意试做</button>
      </template>

      <template v-else-if="trialStatus === 'working'">
        <button class="u-btn" @click="sendTrial">我寄回了</button>
      </template>

      <template v-else-if="trialStatus === 'submitted' || (portfolioDone && !portfolioReviewed)">
        <view class="wait">{{ trialStatus === "submitted" ? "等检查" : "等我看一下" }}</view>
        <text v-if="inWorkbench" class="demo-advance" @click="demoAdvance">
          演示：{{ trialStatus === "submitted" ? "试做通过" : "作品通过" }}
        </text>
      </template>

      <template v-else-if="quizDone">
        <button class="u-btn" @click="onPhotoAction">
          {{ works.length >= 3 ? "发这些" : `加照片 ${works.length}/3` }}
        </button>
      </template>

      <template v-else-if="current">
        <text class="tray-title">选一个</text>
        <view class="replies">
          <button
            v-for="option in current.options"
            :key="option.value"
            class="reply"
            @click="choose(option.value)"
          >
            {{ option.label }}
          </button>
        </view>
      </template>
    </view>
  </view>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { onLoad, onReady, onShow } from "@dcloudio/uni-app";
import {
  addWork,
  apply,
  approvePortfolio,
  confirmTerms,
  passTrial,
  removeWork,
  saveApply,
  setAnswer,
  submitPortfolio,
  submitQuiz,
  submitTrial,
  acceptTrial,
  requireLogin,
} from "@/apply-store";

interface Option {
  value: string;
  label: string;
  weight: number;
}

interface Question {
  id: string;
  ask: string;
  options: Option[];
}

const questions: Question[] = [
  {
    id: "q1",
    ask: "钩织多久了？",
    options: [
      { value: "under-half", label: "不到半年", weight: 1 },
      { value: "half-one", label: "半年到一年", weight: 2 },
      { value: "1-3", label: "一到三年", weight: 3 },
      { value: "3plus", label: "三年以上", weight: 4 },
    ],
  },
  {
    id: "q2",
    ask: "最难的针法，你会哪个？",
    options: [
      { value: "short", label: "短针", weight: 1 },
      { value: "long", label: "长针", weight: 2 },
      { value: "inc-ring", label: "加减针、圈起针", weight: 3 },
      { value: "bobble-lace", label: "爆米花针、细线", weight: 4 },
    ],
  },
  {
    id: "q3",
    ask: "能照图解自己做吗？",
    options: [
      { value: "solo", label: "能，看图就会", weight: 4 },
      { value: "explain", label: "要人讲一遍", weight: 3 },
      { value: "video", label: "看视频多", weight: 2 },
      { value: "no", label: "不会看图", weight: 1 },
    ],
  },
  {
    id: "q4",
    ask: "每周能做多久？",
    options: [
      { value: "lt5", label: "5 小时以内", weight: 1 },
      { value: "5-10", label: "5–10 小时", weight: 2 },
      { value: "10-20", label: "10–20 小时", weight: 3 },
      { value: "20plus", label: "20 小时以上", weight: 4 },
    ],
  },
];

const anchor = ref("");
const windowTop = ref(0);
const inWorkbench = (() => {
  try {
    return typeof location !== "undefined" && new URLSearchParams(location.search).has("wb");
  } catch {
    return false;
  }
})();
const works = computed(() => apply.portfolio.items.slice(0, 3));
const terms = computed(() => apply.chat.terms);

const answeredCount = computed(
  () => questions.filter((q) => (apply.quiz.answers[q.id] || []).length > 0).length,
);
const current = computed(() =>
  questions.find((q) => !(apply.quiz.answers[q.id] || []).length),
);
const quizDone = computed(() => answeredCount.value === questions.length);
const portfolioDone = computed(() => Boolean(apply.portfolio.submittedAt));
const portfolioReviewed = computed(() => Boolean(apply.portfolio.reviewedAt));
const trialStatus = computed(() => apply.trial.status);
const trialDone = computed(() => trialStatus.value === "passed");
const approved = computed(() => apply.status === "approved" || Boolean(apply.chat.agreedAt));
const canUndo = computed(() => answeredCount.value > 0 && !portfolioDone.value);

const step = computed(() => {
  if (approved.value || trialDone.value) return 4;
  if (portfolioDone.value || trialStatus.value !== "locked") return 3;
  if (quizDone.value) return 2;
  return 1;
});

function isAnswered(q: Question) {
  return (apply.quiz.answers[q.id] || []).length > 0;
}

function answerLabel(q: Question) {
  const value = (apply.quiz.answers[q.id] || [])[0];
  return q.options.find((option) => option.value === value)?.label || "";
}

function scrollToEnd() {
  anchor.value = "";
  nextTick(() => {
    setTimeout(() => {
      anchor.value = "chat-end";
    }, 30);
  });
}

function choose(value: string) {
  const q = current.value;
  if (!q) return;
  setAnswer(q.id, [value]);
  if (answeredCount.value === questions.length) {
    let total = 0;
    let max = 0;
    questions.forEach((question) => {
      const selected = (apply.quiz.answers[question.id] || [])[0];
      const option = question.options.find((item) => item.value === selected);
      total += option?.weight || 0;
      max += Math.max(...question.options.map((item) => item.weight));
    });
    submitQuiz(Math.min(100, Math.round((total / Math.max(1, max)) * 100)));
  }
  scrollToEnd();
}

function undo() {
  const q = [...questions].reverse().find((question) => isAnswered(question));
  if (!q) return;
  const answers = { ...apply.quiz.answers };
  delete answers[q.id];
  apply.quiz.answers = answers;
  apply.quiz.submittedAt = 0;
  apply.quiz.score = 0;
  saveApply();
  scrollToEnd();
}

function pickPhotos() {
  const left = 3 - works.value.length;
  if (left <= 0) return;
  uni.chooseImage({
    count: left,
    sizeType: ["compressed"],
    sourceType: ["album", "camera"],
    success: (res) => {
      const paths = (res.tempFilePaths as string[]) || [];
      paths.slice(0, left).forEach((src, index) => {
        addWork({
          id: `g-${Date.now()}-${index}`,
          src,
          demo: 0,
          tag: "作品",
          note: "",
        });
      });
      scrollToEnd();
    },
  });
}

function fillDemo() {
  if (works.value.length) return;
  const demos = [
    { id: `g-demo-1-${Date.now()}`, src: "", demo: 0, tag: "胸针", note: "小樱桃，做了 20 多件。" },
    { id: `g-demo-2-${Date.now()}`, src: "", demo: 1, tag: "玩偶", note: "兔子玩偶，第一次做立体减针。" },
    { id: `g-demo-3-${Date.now()}`, src: "", demo: 3, tag: "发饰", note: "发夹，用剩线拼的配色。" },
  ];
  demos.forEach((work) => addWork(work));
  scrollToEnd();
}

function removePhoto(id: string) {
  removeWork(id);
}

function onPhotoAction() {
  if (works.value.length >= 3) {
    submitPortfolio();
    scrollToEnd();
    return;
  }
  pickPhotos();
}

function takeTrial() {
  acceptTrial();
  scrollToEnd();
}

function sendTrial() {
  submitTrial({ photos: [], size: "", hours: "", note: "" });
  scrollToEnd();
}

function demoAdvance() {
  if (portfolioDone.value && !portfolioReviewed.value) {
    approvePortfolio();
    uni.showToast({ title: "演示：作品通过", icon: "none" });
    scrollToEnd();
    return;
  }
  if (trialStatus.value === "submitted") {
    passTrial();
    uni.showToast({ title: "演示：试做通过", icon: "none" });
    scrollToEnd();
  }
}

function agree() {
  confirmTerms();
  scrollToEnd();
}

function goWork() {
  uni.reLaunch({ url: "/pages/pick/pick" });
}

const phaseKey = computed(
  () =>
    `${answeredCount.value}|${portfolioDone.value}|${portfolioReviewed.value}|${trialStatus.value}|${approved.value}`,
);

watch(phaseKey, () => scrollToEnd());

onLoad(() => {
  try {
    windowTop.value = uni.getSystemInfoSync().windowTop || 0;
  } catch {
    windowTop.value = 0;
  }
});

onShow(() => {
  requireLogin();
  scrollToEnd();
});

onReady(() => {
  scrollToEnd();
});
</script>

<style scoped>
.guide {
  display: flex;
  flex-direction: column;
  min-height: 0;
  background: var(--paper);
}

.topbar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 18rpx;
  padding: 20rpx 28rpx;
  background: var(--card);
  border-bottom: 1px solid var(--line);
}

.host-avatar {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 76rpx;
  height: 76rpx;
  border-radius: 50%;
  background: var(--brand);
  color: var(--card);
  font-size: 32rpx;
  font-weight: 650;
}

.host-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4rpx;
}

.host-name {
  font-size: 31rpx;
  font-weight: 650;
  line-height: 1.3;
}

.host-sub {
  font-size: 27rpx;
  color: var(--ink-3);
}

.progress {
  flex: none;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 7rpx;
}

.step {
  font-size: 27rpx;
  font-weight: 600;
  color: var(--brand);
}

.dots {
  display: flex;
  gap: 6rpx;
}

.dot {
  width: 11rpx;
  height: 11rpx;
  border-radius: 50%;
  background: #d8c9b6;
}

.dot.on {
  background: var(--brand);
}

.undo {
  font-size: 27rpx;
  color: var(--ink-3);
  text-decoration: underline;
  text-underline-offset: 3rpx;
}

.thread-wrap {
  position: relative;
  flex: 1;
  min-height: 0;
}

.thread {
  height: 100%;
  padding: 24rpx 28rpx 34rpx;
}

.thread-fade {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 48rpx;
  background: linear-gradient(to bottom, var(--paper), rgba(243, 238, 228, 0));
  pointer-events: none;
  z-index: 3;
}

.day {
  display: block;
  margin: 4rpx 0 24rpx;
  text-align: center;
  font-size: 27rpx;
  color: var(--ink-3);
}

.msg {
  display: flex;
  align-items: flex-start;
  gap: 16rpx;
  margin-bottom: 22rpx;
}

.msg.me {
  justify-content: flex-end;
}

.avatar {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 60rpx;
  height: 60rpx;
  border-radius: 50%;
  background: var(--brand);
  color: var(--card);
  font-size: 27rpx;
  font-weight: 600;
}

.bubble {
  max-width: 76%;
  padding: 22rpx 26rpx;
  border-radius: 0 24rpx 24rpx 24rpx;
  background: var(--card);
  border: 1px solid var(--line);
  font-size: 31rpx;
  line-height: 1.55;
  color: var(--ink);
  word-break: break-word;
}

.me-bubble {
  border-radius: 24rpx 0 24rpx 24rpx;
  background: var(--brand);
  border-color: var(--brand);
  color: var(--card);
}

.card {
  margin: 6rpx 0 26rpx 76rpx;
  padding: 26rpx;
  border-radius: 26rpx;
  background: var(--card);
  border: 1px solid var(--line);
}

.card-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 16rpx;
}

.card-title {
  display: block;
  font-size: 34rpx;
  font-weight: 650;
  line-height: 1.35;
}

.card-hint {
  display: block;
  margin-top: 8rpx;
  font-size: 27rpx;
  color: var(--ink-3);
}

.photo-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 12rpx;
  margin-top: 20rpx;
}

.photo {
  position: relative;
  height: 180rpx;
  border-radius: 18rpx;
  overflow: hidden;
  background: #f3e9da;
}

.photo-img {
  width: 100%;
  height: 100%;
}

.photo-demo {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
}

.photo-demo.d0 { background: #e6c3b2; }
.photo-demo.d1 { background: #d8c9a8; }
.photo-demo.d2 { background: #c9d2bd; }
.photo-demo.d3 { background: #d9c2c0; }

.ring {
  width: 46%;
  height: 46%;
  border: 6rpx solid rgba(255, 255, 255, 0.55);
  border-radius: 50%;
}

.photo.add {
  display: flex;
  align-items: center;
  justify-content: center;
  border: 1px dashed #cbb69f;
  background: transparent;
}

.add-plus {
  font-size: 48rpx;
  line-height: 1;
  color: var(--ink-3);
}

.photo-del {
  position: absolute;
  top: 0;
  right: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 40rpx;
  height: 40rpx;
  border-radius: 0 0 0 18rpx;
  background: rgba(46, 35, 29, 0.55);
  color: #fffdf8;
  font-size: 27rpx;
  line-height: 1;
}

.demo-link {
  display: inline-block;
  margin-top: 16rpx;
  font-size: 27rpx;
  color: var(--brand);
  text-decoration: underline;
  text-underline-offset: 3rpx;
}

.rule {
  display: flex;
  align-items: flex-start;
  gap: 14rpx;
  margin-top: 16rpx;
}

.rule-dot {
  flex: none;
  width: 10rpx;
  height: 10rpx;
  margin-top: 14rpx;
  border-radius: 50%;
  background: var(--brand);
}

.rule-text {
  font-size: 29rpx;
  line-height: 1.55;
  color: var(--ink-2);
}

.term {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 22rpx;
  padding: 18rpx 0;
  border-bottom: 1px solid var(--line);
}

.term:last-child {
  border-bottom: 0;
  padding-bottom: 0;
}

.term-k {
  flex: none;
  font-size: 27rpx;
  color: var(--ink-3);
}

.term-v {
  font-size: 29rpx;
  font-weight: 600;
  line-height: 1.5;
  text-align: right;
  color: var(--ink);
}

.final-line {
  display: block;
  font-size: 29rpx;
  line-height: 1.6;
  color: var(--ink-2);
}

.tray {
  flex: none;
  padding: 20rpx 28rpx calc(20rpx + env(safe-area-inset-bottom));
  background: var(--card);
  border-top: 1px solid var(--line);
  box-shadow: 0 -10rpx 30rpx rgba(86, 52, 38, 0.06);
}

.tray-title {
  display: block;
  margin-bottom: 14rpx;
  font-size: 27rpx;
  color: var(--ink-3);
}

.replies {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 14rpx;
}

.reply {
  min-height: 104rpx;
  padding: 12rpx 16rpx;
  border: 1px solid var(--line);
  border-radius: 22rpx;
  background: #fffefb;
  color: var(--ink);
  font-size: 32rpx;
  line-height: 1.35;
  text-align: center;
}

.reply:active {
  border-color: var(--brand);
  background: var(--brand-soft);
}

.tray-hint {
  display: block;
  margin-top: 12rpx;
  text-align: center;
  font-size: 27rpx;
  color: var(--ink-3);
}

.demo-advance {
  display: block;
  margin-top: 10rpx;
  text-align: center;
  font-size: 27rpx;
  color: var(--ink-3);
  text-decoration: underline;
  text-underline-offset: 3rpx;
}

.wait {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 108rpx;
  border-radius: 1119rpx;
  background: #e7dccd;
  color: var(--ink-2);
  font-size: 32rpx;
}

.end {
  height: 2rpx;
}
</style>
