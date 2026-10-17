<script setup lang="ts">
import { onLaunch, onShow, onHide } from "@dcloudio/uni-app";
onLaunch(() => {
  // 正式版本在这里恢复登录态、拉取审核进度。
  console.log("App Launch");
});
onShow(() => {
  console.log("App Show");
});
onHide(() => {
  console.log("App Hide");
});
</script>

<style>
page {
  --paper: #f3eee4;
  --card: #fffdf8;
  --ink: #3a2a22;
  --ink-2: #6d584c;
  --ink-3: #7c675a;
  --line: #e6d8c6;
  --brand: #8c3e2f;
  --brand-soft: #f6e7df;
  --sage: #4f6b52;
  --sage-soft: #e8eee6;
  --amber: #9a6a2f;
  --amber-soft: #f7ebd9;
  --danger: #9a3412;
  background: var(--paper);
  color: var(--ink);
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB",
    "Helvetica Neue", sans-serif;
  -webkit-font-smoothing: antialiased;
  font-size: 31rpx;
}

view,
text,
button,
input,
textarea,
scroll-view {
  box-sizing: border-box;
}

button {
  display: flex;
  align-items: center;
  justify-content: center;
  margin: 0;
  padding: 0;
  background: transparent;
  color: inherit;
  font-size: inherit;
  line-height: inherit;
  border-radius: 0;
}

button::after {
  border: none;
}

image {
  display: block;
}

/* ---------- 通用排版 ---------- */

.u-page {
  min-height: 100vh;
  padding: 40rpx 36rpx calc(246rpx + env(safe-area-inset-bottom));
}

.u-eyebrow {
  display: block;
  font-size: 27rpx;
  letter-spacing: 4rpx;
  color: var(--brand);
}

.u-h1 {
  display: block;
  font-size: 58rpx;
  line-height: 1.28;
  font-weight: 650;
  letter-spacing: -1rpx;
}

.u-h2 {
  display: block;
  font-size: 43rpx;
  line-height: 1.35;
  font-weight: 650;
}

.u-h3 {
  display: block;
  font-size: 34rpx;
  line-height: 1.45;
  font-weight: 600;
}

.u-lead {
  display: block;
  font-size: 30rpx;
  line-height: 1.75;
  color: var(--ink-2);
}

.u-muted {
  color: var(--ink-3);
}

.u-card {
  background: var(--card);
  border: 1px solid rgba(140, 62, 47, 0.07);
  border-radius: 31rpx;
  padding: 36rpx;
}

.u-row {
  display: flex;
  align-items: center;
}

.u-between {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.u-wrap {
  display: flex;
  flex-wrap: wrap;
}

.u-hr {
  height: 1px;
  background: var(--line);
}

.u-badge {
  display: inline-block;
  padding: 7rpx 18rpx;
  border-radius: 1119rpx;
  font-size: 27rpx;
  line-height: 1.4;
  color: var(--ink-2);
  background: #efe6d8;
}

.u-badge-sage {
  color: var(--sage);
  background: var(--sage-soft);
}

.u-badge-amber {
  color: var(--amber);
  background: var(--amber-soft);
}

.u-badge-brand {
  color: var(--brand);
  background: var(--brand-soft);
}

/* ---------- 按钮 ---------- */

.u-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 108rpx;
  border-radius: 1119rpx;
  background: var(--brand);
  color: var(--card);
  font-size: 34rpx;
  font-weight: 600;
  letter-spacing: 1rpx;
}

.u-btn[disabled],
.u-btn.is-off {
  background: #d9c9b6;
  color: #fbf6ec;
}

.u-btn-ghost {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 108rpx;
  border-radius: 1119rpx;
  border: 1px solid var(--brand);
  color: var(--brand);
  background: transparent;
  font-size: 34rpx;
  font-weight: 600;
}

.u-btn-quiet {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 16rpx 31rpx;
  border-radius: 1119rpx;
  border: 1px solid var(--line);
  background: var(--card);
  color: var(--ink-2);
  font-size: 28rpx;
}

/* ---------- 表单 ---------- */

.u-label {
  display: block;
  font-size: 27rpx;
  color: var(--ink-3);
  margin-bottom: 13rpx;
}

.u-input {
  width: 100%;
  height: 103rpx;
  padding: 0 31rpx;
  border-radius: 22rpx;
  border: 1px solid var(--line);
  background: #fffefb;
  font-size: 31rpx;
  color: var(--ink);
}

.u-textarea {
  width: 100%;
  min-height: 179rpx;
  padding: 27rpx 31rpx;
  border-radius: 22rpx;
  border: 1px solid var(--line);
  background: #fffefb;
  font-size: 31rpx;
  line-height: 1.6;
  color: var(--ink);
}

/* ---------- 固定底栏 ---------- */

.u-foot {
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 30;
  padding: 22rpx 36rpx calc(22rpx + env(safe-area-inset-bottom));
  background: linear-gradient(to bottom, rgba(243, 238, 228, 0), var(--paper) 28%);
}

.u-foot .u-btn,
.u-foot .u-btn-ghost {
  box-shadow: 0 13rpx 31rpx rgba(86, 52, 38, 0.16);
}

.u-foot-hint {
  display: block;
  margin-top: 13rpx;
  text-align: center;
  font-size: 27rpx;
  color: var(--ink-3);
}

.u-chip {
  display: inline-flex;
  align-items: center;
  padding: 13rpx 27rpx;
  margin: 0 16rpx 16rpx 0;
  border-radius: 1119rpx;
  border: 1px solid var(--line);
  background: var(--card);
  font-size: 28rpx;
  color: var(--ink-2);
}

.u-chip-on {
  border-color: var(--brand);
  background: var(--brand);
  color: var(--card);
}

.u-dot {
  width: 11rpx;
  height: 11rpx;
  border-radius: 50%;
  background: var(--brand);
}
</style>
