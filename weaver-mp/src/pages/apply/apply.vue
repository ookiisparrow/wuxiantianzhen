<template>
  <view class="u-page">
    <view class="hello">
      <view class="avatar" @longpress="demoAdvance">南</view>
      <view class="hello-text">
        <text class="name">
          {{ apply.status === "approved" ? `${apply.nickname}，都办好了` : `${apply.nickname}，还差 ${leftCount} 步` }}
        </text>
        <text class="sub">{{ apply.status === "approved" ? "可以去接活了" : "一次只做一步" }}</text>
      </view>
      <text class="u-badge" :class="apply.status === 'approved' ? 'u-badge-sage' : 'u-badge-brand'">
        {{ apply.status === "approved" ? "通过" : "报名中" }}
      </text>
    </view>

    <view class="rail">
      <view
        v-for="(step, i) in steps"
        :key="step.key"
        class="rail-item"
        :class="{ done: step.done, now: step.current }"
      >
        <view class="rail-dot">
          <text v-if="step.done">✓</text>
          <text v-else>{{ i + 1 }}</text>
        </view>
        <text class="rail-label">{{ step.short }}</text>
      </view>
    </view>

    <view class="now-card" :class="{ done: apply.status === 'approved' }">
      <template v-if="apply.status === 'approved'">
        <text class="now-title">可以接活了</text>
        <text class="now-desc">活按你的时间排，不催。</text>
      </template>
      <template v-else-if="currentStep">
        <view class="u-between">
          <text class="now-step">第 {{ currentStep.index }} 步</text>
          <text class="now-time">{{ currentStep.time }}</text>
        </view>
        <text class="now-title">{{ currentStep.title }}</text>
        <text class="now-desc">{{ currentStep.desc }}</text>
      </template>
    </view>

    <view v-if="doneCount && apply.status !== 'approved'" class="done-line">
      <text class="done-check">✓</text>
      <text class="done-text">已完成 {{ doneCount }} 步{{ doneLabels ? `：${doneLabels}` : "" }}</text>
    </view>


    <view class="u-foot">
      <button class="u-btn" @click="primary">{{ primaryLabel }}</button>
      <text class="u-foot-hint">{{ apply.status === "approved" ? "活放在「接活」里" : "随时能停，自动保存" }}</text>
    </view>
  </view>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { onShow } from "@dcloudio/uni-app";
import {
  apply,
  approvePortfolio,
  confirmTerms,
  passTrial,
  requireLogin,
  seedDemoWorks,
  seedQuizAnswers,
  stageDone,
  submitPortfolio,
  submitQuiz,
} from "@/apply-store";

onShow(() => {
  requireLogin();
});

const done = computed(() => stageDone());
const reviewed = computed(() => Boolean(apply.portfolio.reviewedAt));

const doneCount = computed(
  () =>
    (done.value.quiz ? 1 : 0) +
    (apply.portfolio.submittedAt ? 1 : 0) +
    (done.value.trial ? 1 : 0) +
    (done.value.chat ? 1 : 0),
);

const steps = computed(() => {
  const trial = apply.trial.status;
  return [
    {
      key: "quiz",
      index: 1,
      title: "答题",
      short: "答题",
      desc: "8 道题，看你会做什么。",
      time: "3 分钟",
      meta: "8 道题 · 3 分钟",
      done: done.value.quiz,
      locked: false,
      current: !done.value.quiz,
      status: done.value.quiz ? "做完" : "没开始",
      tone: done.value.quiz ? "ok" : "brand",
      note: done.value.quiz ? "" : "看你会做哪些款",
      route: "/pages/apply/quiz",
    },
    {
      key: "portfolio",
      index: 2,
      title: "作品",
      short: "作品",
      desc: "传 3–6 张照片。",
      time: "5 分钟",
      meta: "3–6 张 · 5 分钟",
      done: reviewed.value,
      locked: !done.value.quiz,
      current: done.value.quiz && !reviewed.value,
      status: reviewed.value ? "通过" : apply.portfolio.submittedAt ? "等审核" : "要上传",
      tone: reviewed.value ? "ok" : apply.portfolio.submittedAt ? "warn" : "brand",
      note: reviewed.value ? "" : "近半年，拍清楚",
      route: "/pages/apply/portfolio",
    },
    {
      key: "trial",
      index: 3,
      title: "试做",
      short: "试做",
      desc: "做 1 件小樱桃，72 小时寄回。",
      time: "3 天",
      meta: "1 件 · 72 小时寄回",
      done: trial === "passed",
      locked: !reviewed.value,
      current: reviewed.value && trial !== "passed",
      status:
        trial === "passed"
          ? "通过"
          : trial === "submitted"
            ? "等检查"
            : trial === "working"
              ? "在做"
              : trial === "ready"
                ? "可领取"
                : "没解锁",
      tone: trial === "passed" ? "ok" : trial === "submitted" ? "warn" : "brand",
      note: reviewed.value ? "" : "作品通过后开放",
      route: "/pages/apply/trial",
    },
    {
      key: "chat",
      index: 4,
      title: "谈合作",
      short: "谈合作",
      desc: "工钱和时间，谈好就接活。",
      time: "5 分钟",
      meta: "谈工钱和时间",
      done: done.value.chat,
      locked: trial !== "passed",
      current: trial === "passed" && !done.value.chat,
      status: done.value.chat ? "谈好了" : "没谈",
      tone: done.value.chat ? "ok" : "brand",
      note: trial === "passed" ? "" : "试做通过后开放",
      route: "/pages/apply/chat",
    },
  ];
});

const focus = computed(() => {
  if (!done.value.quiz) return { key: "quiz", label: "开始答题" };
  if (!reviewed.value) return { key: "portfolio", label: apply.portfolio.submittedAt ? "看审核" : "传作品" };
  if (!done.value.trial) {
    const trial = apply.trial.status;
    const label = trial === "ready" ? "领试做" : trial === "working" ? "继续试做" : trial === "submitted" ? "看检查" : "去试做";
    return { key: "trial", label };
  }
  if (!done.value.chat) return { key: "chat", label: "去谈" };
  return { key: "done", label: "开始接活" };
});

const focusLabel = computed(() => {
  const map: Record<string, string> = {
    quiz: "下一步：答题",
    portfolio: "下一步：作品",
    trial: "下一步：试做",
    chat: "下一步：谈合作",
    done: "都做完了",
  };
  return map[focus.value.key];
});

const primaryLabel = computed(() => (apply.status === "approved" ? "开始接活" : focus.value.label));
const currentStep = computed(() => steps.value.find((step) => step.current) ?? steps.value.find((step) => !step.done));
const leftCount = computed(() => steps.value.filter((step) => !step.done).length);
const doneLabels = computed(() =>
  steps.value
    .filter((step) => step.done)
    .map((step) => step.short)
    .join("、"),
);

function primary() {
  if (apply.status === "approved") {
    uni.reLaunch({ url: "/pages/pick/pick" });
    return;
  }
  if (focus.value.key === "done") {
    uni.reLaunch({ url: "/pages/pick/pick" });
    return;
  }
  uni.navigateTo({ url: `/pages/apply/${focus.value.key}` });
}

function open(step: { locked: boolean; route: string; title: string }) {
  if (step.locked) {
    uni.showToast({ title: "先完成上一步", icon: "none" });
    return;
  }
  uni.navigateTo({ url: step.route });
}

function demoAdvance() {
  if (!apply.quiz.submittedAt) {
    seedQuizAnswers();
    submitQuiz(86);
    uni.showToast({ title: "演示：答题完成", icon: "none" });
    return;
  }
  if (!apply.portfolio.items.length) {
    seedDemoWorks();
    submitPortfolio();
    uni.showToast({ title: "演示：已提交 4 张作品", icon: "none" });
    return;
  }
  if (!apply.portfolio.reviewedAt) {
    approvePortfolio();
    uni.showToast({ title: "演示：作品通过", icon: "none" });
    return;
  }
  if (apply.trial.status !== "passed") {
    passTrial();
    uni.showToast({ title: "演示：试做通过", icon: "none" });
    return;
  }
  if (!apply.chat.agreedAt) {
    confirmTerms();
    uni.showToast({ title: "演示：合作谈好", icon: "none" });
    return;
  }
  uni.reLaunch({ url: "/pages/pick/pick" });
}
</script>

<style scoped>
.hello {
  display: flex;
  align-items: center;
  gap: 22rpx;
  padding-top: 9rpx;
}

.avatar {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 99rpx;
  height: 99rpx;
  border-radius: 50%;
  background: #e5d3bf;
  color: #6b4634;
  font-size: 38rpx;
  font-weight: 600;
}

.hello-text {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 7rpx;
}

.name {
  font-size: 38rpx;
  font-weight: 650;
}

.sub {
  font-size: 27rpx;
  color: var(--ink-3);
}

.progress-card {
  margin-top: 36rpx;
  padding: 34rpx;
  border-radius: 31rpx;
  background: var(--brand);
  color: var(--card);
}

.progress-title {
  font-size: 34rpx;
  font-weight: 650;
}

.progress-meta {
  font-size: 27rpx;
  color: rgba(255, 253, 248, 0.72);
}

.track {
  height: 9rpx;
  margin-top: 25rpx;
  border-radius: 1119rpx;
  background: rgba(255, 253, 248, 0.24);
  overflow: hidden;
}

.fill {
  height: 100%;
  border-radius: 1119rpx;
  background: var(--card);
  transition: width 0.3s ease;
}

.progress-note {
  display: block;
  margin-top: 22rpx;
  font-size: 27rpx;
  line-height: 1.65;
  color: rgba(255, 253, 248, 0.8);
}

.section-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  margin: 49rpx 4rpx 22rpx;
}

.section-hint {
  font-size: 27rpx;
}

.steps {
  display: flex;
  flex-direction: column;
  gap: 16rpx;
}

.step {
  display: flex;
  align-items: flex-start;
  gap: 25rpx;
  padding: 31rpx 27rpx;
  border-radius: 29rpx;
  background: var(--card);
  border: 1px solid transparent;
}

.step.current {
  border-color: rgba(140, 62, 47, 0.32);
  box-shadow: 0 11rpx 29rpx rgba(86, 52, 38, 0.07);
}

.step.locked {
  opacity: 0.74;
}

.step-index {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 63rpx;
  height: 63rpx;
  margin-top: -8rpx;
  border-radius: 50%;
  background: #efe6d8;
  color: var(--ink-3);
}

.step-index.current {
  background: var(--brand);
  color: var(--card);
}

.step-index.done {
  background: var(--sage-soft);
  color: var(--sage);
}

.num {
  font-size: 27rpx;
  font-weight: 600;
}

.tick {
  font-size: 27rpx;
}

.step-body {
  flex: 1;
  min-width: 0;
}

.step-line {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 13rpx;
}

.step-title {
  font-size: 34rpx;
  font-weight: 600;
}

.step-status {
  font-size: 27rpx;
  white-space: nowrap;
}

.step-status.brand {
  color: var(--brand);
}

.step-status.ok {
  color: var(--sage);
}

.step-status.warn {
  color: var(--amber);
}

.step-meta {
  display: block;
  margin-top: 9rpx;
  font-size: 27rpx;
  color: var(--ink-3);
}

.step-note {
  display: block;
  margin-top: 7rpx;
  font-size: 27rpx;
  color: var(--brand);
}

.chev {
  align-self: center;
  font-size: 38rpx;
  color: var(--ink-3);
}

.chev.dim {
  color: #cbb9a6;
}

.why {
  margin-top: 36rpx;
  padding: 27rpx 29rpx;
  border-radius: 25rpx;
  background: rgba(255, 253, 248, 0.62);
  border: 1px solid var(--line);
}

.why-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 18rpx;
}

.why-copy {
  flex: 1;
  min-width: 0;
}

.why-title {
  display: block;
  font-size: 29rpx;
  font-weight: 600;
}

.why-summary {
  display: block;
  margin-top: 7rpx;
  font-size: 27rpx;
  line-height: 1.5;
  color: var(--ink-3);
}

.why-toggle {
  flex: none;
  font-size: 27rpx;
  color: var(--brand);
}

.why-mask {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: flex-end;
  background: rgba(46, 33, 27, 0.44);
}

.why-sheet {
  width: 100%;
  padding: 20rpx 36rpx calc(36rpx + env(safe-area-inset-bottom));
  border-radius: 36rpx 36rpx 0 0;
  background: var(--paper);
}

.sheet-handle {
  width: 72rpx;
  height: 9rpx;
  margin: 0 auto 27rpx;
  border-radius: 1119rpx;
  background: #d8c7b2;
}

.sheet-title {
  display: block;
  font-size: 40rpx;
  font-weight: 650;
}

.sheet-text {
  display: block;
  margin-top: 18rpx;
  font-size: 28rpx;
  line-height: 1.72;
  color: var(--ink-2);
}

.sheet-points {
  display: flex;
  flex-direction: column;
  gap: 11rpx;
  margin-top: 22rpx;
  padding: 22rpx 25rpx;
  border-radius: 20rpx;
  background: rgba(255, 253, 248, 0.7);
}

.sheet-ok {
  margin-top: 31rpx;
}

.point {
  font-size: 27rpx;
  color: var(--ink-2);
}

.demo {
  display: block;
  margin: 45rpx 0 18rpx;
  text-align: center;
  font-size: 27rpx;
  color: var(--ink-3);
  text-decoration: underline;
  text-underline-offset: 7rpx;
}

.rail {
  display: flex;
  gap: 7rpx;
  margin-top: 34rpx;
}

.rail-item {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 9rpx;
}

.rail-dot {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 49rpx;
  height: 49rpx;
  border-radius: 50%;
  background: #efe6d8;
  color: var(--ink-3);
  font-size: 27rpx;
  font-weight: 600;
}

.rail-item.done .rail-dot {
  background: #e7efe4;
  color: var(--sage);
}

.rail-item.now .rail-dot {
  background: var(--brand);
  color: var(--card);
}

.rail-label {
  font-size: 27rpx;
  color: var(--ink-3);
}

.rail-item.now .rail-label {
  color: var(--ink);
  font-weight: 600;
}

.rail-item.done .rail-label {
  color: var(--ink-2);
}

.now-card {
  margin-top: 31rpx;
  padding: 36rpx;
  border-radius: 31rpx;
  background: var(--card);
  border: 2rpx solid rgba(140, 62, 47, 0.22);
  box-shadow: 0 13rpx 34rpx rgba(58, 42, 34, 0.05);
}

.now-card.done {
  border-color: rgba(79, 107, 82, 0.25);
}

.now-step {
  font-size: 27rpx;
  font-weight: 600;
  color: var(--brand);
}

.now-time {
  font-size: 27rpx;
  color: var(--ink-3);
}

.now-title {
  display: block;
  margin-top: 18rpx;
  font-size: 45rpx;
  font-weight: 650;
  line-height: 1.3;
}

.now-desc {
  display: block;
  margin-top: 11rpx;
  font-size: 29rpx;
  line-height: 1.6;
  color: var(--ink-2);
}

.done-line {
  display: flex;
  align-items: center;
  gap: 11rpx;
  margin-top: 27rpx;
  font-size: 27rpx;
  color: var(--ink-3);
}

.done-check {
  color: var(--sage);
  font-weight: 700;
}

.done-text {
  flex: 1;
}

.why-link {
  display: block;
  margin-top: 34rpx;
  text-align: center;
  font-size: 29rpx;
  color: var(--ink-3);
  text-decoration: underline;
  text-underline-offset: 7rpx;
}
</style>
