<template>
  <view class="u-page quiz" :class="{ 'has-foot': current.multi }">
    <view class="top">
      <text class="progress-label">第 {{ index + 1 }} / {{ questions.length }} 题</text>
      <view class="top-actions">
        <text v-if="current.multi" class="multi">可多选</text>
        <text v-if="index > 0" class="back-link" @click="back">上一题</text>
      </view>
    </view>

    <view class="track">
      <view class="fill" :style="{ width: `${((index + 1) / questions.length) * 100}%` }" />
    </view>

    <view class="q-head">
      <text class="q-title">{{ current.title }}</text>
    </view>

    <view class="options">
      <view
        v-for="option in current.options"
        :key="option.value"
        class="option"
        :class="{ on: picked.includes(option.value) }"
        @click="choose(option.value)"
      >
        <view class="mark" :class="{ on: picked.includes(option.value), square: current.multi }">
          <text v-if="picked.includes(option.value)" class="tick">✓</text>
        </view>
        <view class="option-body">
          <text class="option-label">{{ option.label }}</text>
          <text v-if="option.note" class="option-note">{{ option.note }}</text>
        </view>
      </view>
    </view>

    <view v-if="current.multi" class="u-foot">
      <button class="u-btn" :class="{ 'is-off': !picked.length }" :disabled="!picked.length" @click="next">选好了</button>
      <text class="u-foot-hint">选完点这里</text>
    </view>
  </view>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { onLoad } from "@dcloudio/uni-app";
import { apply, setAnswer, submitQuiz } from "@/apply-store";

interface Option {
  value: string;
  label: string;
  note?: string;
  weight: number;
}

interface Question {
  id: string;
  title: string;
  hint: string;
  multi: boolean;
  options: Option[];
}

const questions: Question[] = [
  {
    id: "q1",
    title: "钩织多久了？",
    hint: "看你会做什么款。",
    multi: false,
    options: [
      { value: "under-half", label: "不到半年", weight: 1 },
      { value: "half-one", label: "半年到一年", weight: 2 },
      { value: "1-3", label: "一到三年", weight: 3 },
      { value: "3plus", label: "三年以上", weight: 4 },
    ],
  },
  {
    id: "q2",
    title: "你会哪些针法？",
    hint: "决定给你什么图解。",
    multi: true,
    options: [
      { value: "short", label: "短针", weight: 1 },
      { value: "long", label: "长针", weight: 1 },
      { value: "inc", label: "加减针", weight: 1 },
      { value: "ring", label: "圈起针", weight: 1 },
      { value: "slip", label: "引拔针", weight: 1 },
      { value: "bobble", label: "爆米花针", weight: 2 },
      { value: "lace", label: "细线", weight: 2 },
    ],
  },
  {
    id: "q3",
    title: "能照图解自己做吗？",
    hint: "会看图，才能做。",
    multi: false,
    options: [
      { value: "solo", label: "能，看图就会", weight: 4 },
      { value: "explain", label: "要人讲一遍", weight: 3 },
      { value: "video", label: "看视频多", weight: 2 },
      { value: "no", label: "不会看图", weight: 1 },
    ],
  },
  {
    id: "q4",
    title: "做过哪些？",
    hint: "看给你推什么活。",
    multi: true,
    options: [
      { value: "pin", label: "胸针、发饰", weight: 1 },
      { value: "doll", label: "玩偶", weight: 1 },
      { value: "flower", label: "花", weight: 1 },
      { value: "bag", label: "包", weight: 1 },
      { value: "home", label: "家里用的", weight: 1 },
      { value: "none", label: "没卖过", weight: 0 },
    ],
  },
  {
    id: "q5",
    title: "每周能做多久？",
    hint: "按这个排活，别多报。",
    multi: false,
    options: [
      { value: "lt5", label: "5 小时以内", weight: 1, note: "约 2–3 件" },
      { value: "5-10", label: "5–10 小时", weight: 2, note: "约 4–6 件" },
      { value: "10-20", label: "10–20 小时", weight: 3, note: "约 8–12 件" },
      { value: "20plus", label: "20 小时以上", weight: 4 },
    ],
  },
  {
    id: "q6",
    title: "一次能做多久？",
    hint: "做久了手会松。",
    multi: false,
    options: [
      { value: "lt30", label: "半小时内", weight: 1 },
      { value: "30-60", label: "半小时到 1 小时", weight: 2 },
      { value: "1-2", label: "1–2 小时", weight: 3 },
      { value: "2plus", label: "2 小时以上", weight: 4 },
    ],
  },
  {
    id: "q7",
    title: "尺寸不对，怎么办？",
    hint: "照实选，不扣分。",
    multi: false,
    options: [
      { value: "redo", label: "拆了重做", weight: 4 },
      { value: "adjust", label: "先调，再问", weight: 3 },
      { value: "submit", label: "先交，等检查", weight: 2 },
      { value: "unsure", label: "看情况", weight: 1 },
    ],
  },
  {
    id: "q8",
    title: "你想怎么合作？",
    hint: "以后能改。",
    multi: false,
    options: [
      { value: "long", label: "长期做几款", weight: 3 },
      { value: "order", label: "有单就接", weight: 2 },
      { value: "new", label: "只做新款", weight: 2 },
      { value: "any", label: "都行", weight: 3 },
    ],
  },
];

const index = ref(0);
const picked = ref<string[]>([]);
const current = computed(() => questions[index.value]);

onLoad(() => {
  const saved = apply.quiz.answers[questions[0].id];
  if (saved) picked.value = [...saved];
});

function loadPicked() {
  picked.value = [...(apply.quiz.answers[current.value.id] ?? [])];
}

function choose(value: string) {
  if (current.value.multi) {
    picked.value = picked.value.includes(value)
      ? picked.value.filter((item) => item !== value)
      : [...picked.value, value];
    setAnswer(current.value.id, picked.value);
    return;
  }
  picked.value = [value];
  setAnswer(current.value.id, picked.value);
  if (index.value < questions.length - 1) {
    setTimeout(() => {
      index.value += 1;
      loadPicked();
    }, 380);
    return;
  }
  setTimeout(() => submit(), 450);
}

function next() {
  if (!picked.value.length) {
    uni.showToast({ title: "先选一个", icon: "none" });
    return;
  }
  setAnswer(current.value.id, picked.value);
  if (index.value < questions.length - 1) {
    index.value += 1;
    loadPicked();
    return;
  }
  submit();
}

function back() {
  if (index.value === 0) {
    uni.navigateBack();
    return;
  }
  index.value -= 1;
  loadPicked();
}

function submit() {
  let total = 0;
  let max = 0;
  for (const question of questions) {
    const values = apply.quiz.answers[question.id] ?? [];
    const weights = question.options
      .filter((option) => values.includes(option.value))
      .map((option) => option.weight);
    total += question.multi ? weights.reduce((sum, item) => sum + item, 0) : Math.max(0, ...weights);
    max += question.multi
      ? question.options.reduce((sum, option) => sum + option.weight, 0)
      : Math.max(...question.options.map((option) => option.weight));
  }
  const score = Math.min(100, Math.round((total / Math.max(1, max)) * 100));
  apply.quiz.answers = { ...apply.quiz.answers };
  submitQuiz(score);
  uni.showToast({ title: "答完了", icon: "none" });
  setTimeout(() => {
    uni.redirectTo({ url: "/pages/apply/portfolio" });
  }, 600);
}
</script>

<style scoped>
.quiz {
  padding-bottom: calc(291rpx + env(safe-area-inset-bottom));
}

.top {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
}

.count {
  display: flex;
  align-items: baseline;
  gap: 4rpx;
}

.count-now {
  font-size: 45rpx;
  font-weight: 650;
  color: var(--brand);
}

.count-all {
  font-size: 27rpx;
  color: var(--ink-3);
}

.track {
  height: 7rpx;
  margin-top: 22rpx;
  border-radius: 1119rpx;
  background: #e6d8c6;
  overflow: hidden;
}

.fill {
  height: 100%;
  background: var(--brand);
  border-radius: 1119rpx;
  transition: width 0.25s ease;
}

.q-head {
  margin-top: 58rpx;
}

.q-index {
  display: block;
  font-size: 27rpx;
  letter-spacing: 3rpx;
  color: var(--ink-3);
}

.q-title {
  display: block;
  margin-top: 20rpx;
  font-size: 52rpx;
  line-height: 1.34;
  font-weight: 650;
}

.q-hint {
  display: block;
  margin-top: 16rpx;
  font-size: 27rpx;
  line-height: 1.6;
  color: var(--ink-2);
}

.options {
  display: flex;
  flex-direction: column;
  gap: 16rpx;
  margin-top: 49rpx;
}

.option {
  display: flex;
  align-items: flex-start;
  gap: 22rpx;
  padding: 31rpx 27rpx;
  border-radius: 27rpx;
  background: var(--card);
  border: 1px solid transparent;
}

.option.on {
  border-color: var(--brand);
  background: #fff9f2;
}

.mark {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 43rpx;
  height: 43rpx;
  margin-top: 2rpx;
  border-radius: 50%;
  border: 1px solid #cdbba7;
  background: #fffefb;
}

.mark.square {
  border-radius: 11rpx;
}

.mark.on {
  border-color: var(--brand);
  background: var(--brand);
}

.tick {
  font-size: 27rpx;
  color: var(--card);
}

.option-body {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 7rpx;
}

.option-label {
  font-size: 32rpx;
  line-height: 1.5;
}

.option-note {
  font-size: 27rpx;
  color: var(--ink-3);
}

.tip {
  display: block;
  margin-top: 31rpx;
  text-align: center;
  font-size: 27rpx;
  color: var(--ink-3);
}

.foot-row {
  display: flex;
  gap: 18rpx;
}

.back {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 202rpx;
  height: 108rpx;
  line-height: 1;
  border-radius: 1119rpx;
  border: 1px solid var(--line);
  background: var(--card);
  color: var(--ink-2);
  font-size: 31rpx;
}

.next {
  flex: 1;
}

.quiz {
  padding-bottom: 90rpx;
}

.quiz.has-foot {
  padding-bottom: calc(269rpx + env(safe-area-inset-bottom));
}

.progress-label {
  font-size: 29rpx;
  font-weight: 600;
  color: var(--ink-2);
}

.top-actions {
  display: flex;
  align-items: center;
  gap: 20rpx;
}

.multi {
  padding: 4rpx 16rpx;
  border-radius: 1119rpx;
  background: #f3e2d9;
  color: var(--brand);
  font-size: 27rpx;
}

.back-link {
  font-size: 27rpx;
  color: var(--ink-3);
}

.q-head {
  margin-top: 49rpx;
}

.q-title {
  font-size: 54rpx;
  line-height: 1.4;
  font-weight: 650;
}

.option {
  min-height: 112rpx;
}

.option-label {
  font-size: 34rpx;
}
</style>
