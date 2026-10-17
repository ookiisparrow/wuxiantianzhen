<template>
  <view class="u-page">
    <view class="head">
      <text class="u-eyebrow">第 2 步 · 作品</text>
      <text class="u-h1">你做过什么？</text>
      <text class="u-lead">
        3–6 张，近半年。拍清楚针脚。
      </text>
    </view>

    <Disclosure title="怎么拍" summary="点开看 4 条">
      <view class="rule">
        <text class="rule-dot" />
        <text class="rule-text">白天拍，背景干净</text>
      </view>
      <view class="rule">
        <text class="rule-dot" />
        <text class="rule-text">一张全图，一张针脚</text>
      </view>
      <view class="rule">
        <text class="rule-dot" />
        <text class="rule-text">半成品也能放</text>
      </view>
      <view class="rule">
        <text class="rule-dot" />
        <text class="rule-text">别用网图，我们会核对</text>
      </view>
      <text class="demo-link" @click="fillDemo">用示例看看</text>
    </Disclosure>

    <view class="gallery-head">
      <text class="u-h3">作品</text>
      <text class="count">{{ items.length }} / 6</text>
    </view>

    <view class="grid">
      <view v-for="(item, i) in items" :key="item.id" class="tile" @click="edit(item)">
        <image v-if="item.src" :src="item.src" mode="aspectFill" class="thumb" />
        <view v-else class="thumb demo" :class="`d${item.demo % 4}`">
          <view class="demo-ring" />
          <view class="demo-stitch" />
        </view>
        <view class="tile-foot">
          <text class="tile-tag">{{ item.tag || "没选" }}</text>
        </view>
      </view>

      <view v-if="!submitted && items.length > 0 && items.length < 6" class="tile add" @click="pick">
        <text class="plus">＋</text>
        <text class="add-text">加作品</text>
      </view>
    </view>

    <view v-if="!items.length" class="empty">
      <text class="empty-text">还没作品。加 3–6 张就行。</text>
      <button class="u-btn" @click="pick">加作品</button>
    </view>

    <view v-if="submitted" class="status" :class="reviewed ? 'ok' : 'wait'" @longpress="approve">
      <text class="status-title">{{ reviewed ? "作品通过了" : "已交，等审核" }}</text>
      <text class="status-text">
        {{
          reviewed
            ? "意见：针脚匀，配色干净。"
            : "1 天内出结果。"
        }}
      </text>
    </view>

    <view v-if="items.length" class="u-foot">
      <button v-if="!submitted" class="u-btn" :class="{ 'is-off': items.length < 3 }" :disabled="items.length < 3" @click="submit">
        {{ items.length < 3 ? `还差 ${3 - items.length} 张` : "提交作品" }}
      </button>
      <button v-else-if="!reviewed" class="u-btn is-off" disabled>等审核</button>
      <button v-else class="u-btn" @click="goTrial">去试做</button>
      <text class="u-foot-hint">{{ reviewed ? "作品这关过了" : submitted ? "1 天内出结果" : "交后还能改" }}</text>
    </view>

    <!-- 作品编辑 -->
    <view v-if="editing" class="mask" @click="closeEditor">
      <view class="sheet" @click.stop>
        <view class="sheet-handle" />
        <view class="sheet-head">
          <text class="u-h3">作品</text>
          <text class="close" @click="closeEditor">关</text>
        </view>

        <view class="preview">
          <image v-if="editing.src" :src="editing.src" mode="aspectFill" class="preview-img" />
          <view v-else class="preview-img demo" :class="`d${editing.demo % 4}`">
            <view class="demo-ring" />
            <view class="demo-stitch" />
          </view>
        </view>

        <text class="u-label">类型</text>
        <view class="u-wrap tags">
          <view
            v-for="tag in tags"
            :key="tag"
            class="u-chip"
            :class="{ 'u-chip-on': editing.tag === tag }"
            @click="setTag(tag)"
          >
            {{ tag }}
          </view>
        </view>

        <text class="u-label">说明（可不写）</text>
        <textarea
          v-model="editing.note"
          class="u-textarea"
          placeholder="比如：小樱桃，做了 20 件。"
          :maxlength="60"
          auto-height
        />

        <view class="sheet-actions">
          <button class="del" @click="remove(editing.id)">删除</button>
          <button class="u-btn save" @click="saveEdit">保存</button>
        </view>
      </view>
    </view>
  </view>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { onShow } from "@dcloudio/uni-app";
import {
  apply,
  approvePortfolio,
  DEMO_TAGS,
  removeWork,
  requireLogin,
  seedDemoWorks,
  submitPortfolio,
  updateWork,
  addWork,
  type Work,
} from "@/apply-store";
import Disclosure from "@/components/Disclosure.vue";

const tags = DEMO_TAGS;
const editing = ref<Work | null>(null);
const submitted = computed(() => Boolean(apply.portfolio.submittedAt));
const reviewed = computed(() => Boolean(apply.portfolio.reviewedAt));
const items = computed(() => apply.portfolio.items);

onShow(() => {
  requireLogin();
});

function pick() {
  if (submitted.value) {
    uni.showToast({ title: "已提交，等审核结果", icon: "none" });
    return;
  }
  uni.chooseImage({
    count: Math.max(1, 6 - items.value.length),
    sizeType: ["compressed"],
    sourceType: ["album", "camera"],
    success: (res) => {
      const paths = (res.tempFilePaths as string[]) ?? [];
      paths.forEach((src, i) => {
        addWork({
          id: `w-${Date.now()}-${i}`,
          src,
          demo: items.value.length + i,
          tag: "",
          note: "",
        });
      });
      const last = items.value[items.value.length - 1];
      if (last) editing.value = { ...last };
    },
  });
}

function edit(item: Work) {
  editing.value = { ...item };
}

function closeEditor() {
  editing.value = null;
}

function setTag(tag: string) {
  if (editing.value) editing.value.tag = tag;
}

function saveEdit() {
  if (!editing.value) return;
  updateWork(editing.value.id, {
    tag: editing.value.tag,
    note: editing.value.note,
  });
  editing.value = null;
}

function remove(id: string) {
  removeWork(id);
  editing.value = null;
}

function fillDemo() {
  seedDemoWorks();
}

function submit() {
  if (items.value.length < 3) return;
  submitPortfolio();
  uni.showToast({ title: "交了，1 天内出结果", icon: "none" });
  setTimeout(() => uni.pageScrollTo({ scrollTop: 99999, duration: 260 }), 120);
}

function approve() {
  approvePortfolio();
  uni.showToast({ title: "演示：审核通过", icon: "none" });
}

function goTrial() {
  uni.redirectTo({ url: "/pages/apply/trial" });
}
</script>

<style scoped>
.head {
  margin-top: 9rpx;
}

.head .u-h1 {
  margin-top: 20rpx;
  white-space: pre-line;
}

.head .u-lead {
  margin-top: 22rpx;
}

.rules {
  display: flex;
  flex-direction: column;
  gap: 16rpx;
  margin-top: 40rpx;
  padding: 31rpx;
}

.rule {
  display: flex;
  align-items: flex-start;
  gap: 16rpx;
}

.rule-dot {
  flex: none;
  width: 9rpx;
  height: 9rpx;
  margin-top: 16rpx;
  border-radius: 50%;
  background: var(--brand);
}

.rule-text {
  font-size: 27rpx;
  line-height: 1.6;
  color: var(--ink-2);
}

.gallery-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  margin: 49rpx 4rpx 22rpx;
}

.count {
  font-size: 27rpx;
  color: var(--ink-3);
}

.grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 16rpx;
}

.tile {
  position: relative;
  aspect-ratio: 1;
  border-radius: 22rpx;
  overflow: hidden;
  background: #e9ddcc;
}

.thumb {
  width: 100%;
  height: 100%;
}

.demo {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
}

.d0 {
  background: radial-gradient(circle at 30% 30%, #c25b48 0 22%, #a8432f 22% 46%, #8c3e2f 46% 100%);
}

.d1 {
  background: radial-gradient(circle at 50% 40%, #e8d3b6 0 26%, #d9b98f 26% 52%, #c49b6a 52% 100%);
}

.d2 {
  background: radial-gradient(circle at 50% 60%, #d8a2a0 0 24%, #c07f7b 24% 50%, #9d625f 50% 100%);
}

.d3 {
  background: radial-gradient(circle at 40% 40%, #9fb08f 0 24%, #7e9370 24% 52%, #5f7352 52% 100%);
}

.demo-ring {
  width: 54%;
  height: 54%;
  border-radius: 50%;
  border: 7rpx solid rgba(255, 253, 248, 0.55);
}

.demo-stitch {
  position: absolute;
  inset: 18%;
  border-radius: 50%;
  border: 2rpx dashed rgba(255, 253, 248, 0.55);
}

.tile-foot {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 11rpx 16rpx;
  background: linear-gradient(to top, rgba(46, 33, 27, 0.55), rgba(46, 33, 27, 0));
}

.tile-tag {
  font-size: 27rpx;
  color: #fffdf8;
}

.tile-idx {
  font-size: 27rpx;
  color: rgba(255, 253, 248, 0.72);
}

.add {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 9rpx;
  border: 1px dashed #cbb6a0;
  background: rgba(255, 253, 248, 0.6);
}

.plus {
  font-size: 49rpx;
  color: var(--brand);
  line-height: 1;
}

.add-text {
  font-size: 27rpx;
  color: var(--ink-3);
}

.empty {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 18rpx;
  margin-top: 27rpx;
  padding: 31rpx;
  border-radius: 27rpx;
  background: rgba(255, 253, 248, 0.7);
}

.empty-text {
  font-size: 27rpx;
  line-height: 1.65;
  color: var(--ink-2);
}

.status {
  margin-top: 40rpx;
  padding: 31rpx;
  border-radius: 27rpx;
}

.status.ok {
  background: var(--sage-soft);
}

.status.wait {
  background: var(--amber-soft);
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
  margin-top: 18rpx;
  font-size: 27rpx;
  color: var(--amber);
  text-decoration: underline;
  text-underline-offset: 7rpx;
}

.mask {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: flex-end;
  background: rgba(46, 33, 27, 0.42);
}

.sheet {
  width: 100%;
  max-height: 88vh;
  overflow-y: auto;
  padding: 20rpx 36rpx calc(36rpx + env(safe-area-inset-bottom));
  border-radius: 36rpx 36rpx 0 0;
  background: var(--paper);
}

.sheet-handle {
  width: 72rpx;
  height: 9rpx;
  margin: 0 auto 22rpx;
  border-radius: 1119rpx;
  background: #d8c7b2;
}

.sheet-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 25rpx;
}

.close {
  font-size: 27rpx;
  color: var(--ink-3);
}

.preview {
  height: 336rpx;
  margin-bottom: 31rpx;
  border-radius: 27rpx;
  overflow: hidden;
}

.preview-img {
  width: 100%;
  height: 100%;
}

.tags {
  margin-bottom: 13rpx;
}

.sheet-actions {
  display: flex;
  gap: 18rpx;
  margin-top: 31rpx;
}

.del {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 202rpx;
  height: 108rpx;
  border-radius: 1119rpx;
  border: 1px solid #e2c9c2;
  color: var(--danger);
  font-size: 31rpx;
  background: #fff8f6;
}

.save {
  flex: 1;
}

.rule {
  display: flex;
  align-items: flex-start;
  gap: 16rpx;
  padding: 13rpx 0;
}

.rule:first-child {
  padding-top: 0;
}

.empty .u-btn {
  margin-top: 27rpx;
}

.empty .demo-link {
  margin-top: 20rpx;
}
</style>
