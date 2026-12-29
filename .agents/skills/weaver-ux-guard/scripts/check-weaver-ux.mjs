#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as parse5 from "parse5";
import postcss from "postcss";

export const FORBIDDEN_WEAVER_COPY = [
  { term: "织女入驻", replace: "报名接单" },
  { term: "毛线周转保证金", replace: "押金（或新手免押金）" },
  { term: "周转保证金", replace: "押金（或新手免押金）" },
  { term: "派单进度", replace: "进度通知" },
  { term: "派单", replace: "接单 / 进度通知" },
  { term: "正式开单", replace: "开始接单" },
  { term: "收线地址", replace: "收货地址" },
  { term: "防损专户", replace: "（删除内部财务词）" },
  { term: "质检组", replace: "无限天真收件处" },
  { term: "起步毛线", replace: "12 团毛线" },
  { term: "纳入织女库", replace: "（删除内部库词）" },
  { term: "织女库", replace: "（删除内部库词）" },
  { term: "已入档", replace: "（删除内部词）" },
  { term: "排期评估", replace: "（删除内部词）" },
  { term: "开单排期", replace: "（删除内部词）" },
  { term: "在途订单", replace: "手里的单" },
  { term: "防盗图", replace: "（删除风控意图词）" },
  { term: "拉起", replace: "打开" },
  { term: "自动绑定", replace: "（删除技术实现词）" },
  { term: "回报完成", replace: "算完了 / 做好了" },
  { term: "袋码", replace: "每袋贴码" },
  { term: "兜底", replace: "平台承担 / 补发" },
  { term: "封签", replace: "封条" },
  { term: "识别码号", replace: "编号" },
  { term: "用现货发", replace: "有现货直接寄" },
  { term: "核对余线", replace: "看看家里剩的线" },
  { term: "免拍身份证", replace: "（删除已取消功能的说明）" },
  { term: "不用拍身份证", replace: "（删除已取消功能的说明）" },
  { term: "无需拍身份证", replace: "（删除已取消功能的说明）" },
  { term: "无须拍身份证", replace: "（删除已取消功能的说明）" },
  { term: "不需要拍身份证", replace: "（删除已取消功能的说明）" },
  { term: "仓库扫码", replace: "（删除内部流程词）" },
  { term: "无需写纸条", replace: "（删除已取消功能的说明）" },
  { term: "不用写纸条", replace: "（删除已取消功能的说明）" },
  { term: "不需要写纸条", replace: "（删除已取消功能的说明）" },
  { term: "免纸条", replace: "（删除已取消功能的说明）" },
  { term: "不设门槛", replace: "（删除令人起疑的表述）" },
  { term: "无门槛", replace: "（删除令人起疑的表述）" },
  { term: "手艺人档案", replace: "（删除内部词）" },
  { term: "不计入平台收费", replace: "（删除冗余解释）" },
  { term: "证明本人作品", replace: "（删除风控意图词）" },
  { term: "防重号", replace: "（删除内部词）" },
  { term: "绝不丢件", replace: "（删除自夸式表述）" },
  { term: "挺括", replace: "有型 / 立体" },
  { term: "茜红", replace: "大红" },
  { term: "免费配线", replace: "免费领毛线" },
  { term: "随时退押", replace: "原路退回" },
  { term: "新名额", replace: "（删除名额池词）" },
  { term: "比对卡", replace: "色卡" },
  { term: "不扣分", replace: "（删除后台评分词）" },
  { term: "保持常亮中", replace: "屏幕常亮" },
  { term: "期望上门", replace: "想要快递员哪天来" },
  { term: "充棉圆润度", replace: "圆圆鼓鼓的" },
  { term: "色彩柔和度", replace: "颜色顺眼" },
  { term: "交期", replace: "最晚寄出时间" },
  { term: "垫付", replace: "自己先出" },
  { term: "户名", replace: "姓名" },
  { term: "线材库", replace: "毛线颜色 / 领毛线" },
  { term: "准入认证", replace: "报名接单 / 试钩" },
  { term: "听一遍", replace: "（不设语音播报按钮，保持简明直白文字）" },
];

export function findWeaverCopyLeaks(text) {
  return FORBIDDEN_WEAVER_COPY.filter(({ term }) => text.includes(term));
}

const WEAVER_LOGIC_CONTRADICTION_RULES = [
  {
    id: "UNBOUND_CARD_DIRECT_PAYOUT",
    pattern: /(?:未绑卡|没绑卡|尚未绑卡)[^。\n；;，,]{0,24}?(?:打款到银行卡|打款到卡|打到银行卡|打到卡|汇入银行卡|转到银行卡|发到银行卡|自动打到卡)/g,
    allowIf: (matchText) =>
      /绑卡后|(?:不会|不能|无法|没法|没办法|不给|不)(?:直接|自动)?(?:打款到银行卡|打款到卡|打到银行卡|打到卡|汇入银行卡|转到银行卡|发到银行卡|自动打到卡)/.test(matchText),
    message: "未绑卡时不得描述为直接打款到银行卡；应写「先记在待领工钱，绑卡后再打款」。",
  },
];

export function findWeaverLogicContradictions(text) {
  const src = String(text ?? "");
  const hits = [];
  for (const rule of WEAVER_LOGIC_CONTRADICTION_RULES) {
    for (const match of src.matchAll(rule.pattern)) {
      if (rule.allowIf && rule.allowIf(match[0])) continue;
      hits.push({ id: rule.id, match: match[0], message: rule.message });
    }
  }
  return hits;
}

export function findWeaverMetricUnitLeaks(text) {
  const withoutStyle = String(text || "").replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "");
  return [
    ...withoutStyle.matchAll(/[\u4e00-\u9fff]\s*(\d+(?:\.\d+)?\s*(?:cm|mm))\b|(\d+(?:\.\d+)?\s*(?:cm|mm))(?=\s*[\u4e00-\u9fff，。、；！？」）])/gi),
  ].map((m) => m[1] || m[2]);
}

function getAttr(node, name) {
  const lower = name.toLowerCase();
  return (node.attrs ?? []).find((a) => a.name.toLowerCase() === lower)?.value ?? null;
}

function hasClass(node, classRe) {
  const cls = getAttr(node, "class");
  return cls !== null && classRe.test(cls);
}

function isInsideMediaParam(node, paramRe) {
  let cur = node.parent;
  while (cur) {
    if (cur.type === "atrule" && cur.name.toLowerCase() === "media" && paramRe.test(cur.params)) return true;
    cur = cur.parent;
  }
  return false;
}

export function parseHtmlAndStyles(src) {
  const document = parse5.parse(String(src ?? ""));
  const metaNodes = [];
  const styleTexts = [];
  const weaverScriptTexts = [];
  const weaverTextParts = [];
  let hasPhoneShellDom = false;
  let hasWeaverSelect = false;
  let nonCommentHtmlText = "";

  const walk = (node, inReviewer) => {
    if (!node || node.nodeName === "#comment") return;
    if (node.nodeName === "#text") {
      const val = node.value ?? "";
      nonCommentHtmlText += val;
      if (!inReviewer) weaverTextParts.push(val);
      return;
    }
    const tag = node.tagName ? node.tagName.toLowerCase() : "";
    const nextReviewer = inReviewer || (tag === "aside" && hasClass(node, /\breviewer\b/i));
    if (tag === "meta") metaNodes.push(node);
    if (tag === "style") {
      const txt = (node.childNodes ?? []).map((c) => c.value ?? "").join("");
      styleTexts.push(txt);
      return;
    }
    if (tag === "script") {
      if (!nextReviewer) {
        weaverScriptTexts.push((node.childNodes ?? []).map((c) => c.value ?? "").join(""));
      }
      return;
    }
    if (tag === "select" && !nextReviewer) hasWeaverSelect = true;
    if (getAttr(node, "id") === "phoneRoot" || hasClass(node, /\b(?:phone|device-frame)\b/)) {
      hasPhoneShellDom = true;
    }
    for (const attr of node.attrs ?? []) {
      const val = attr.value ?? "";
      nonCommentHtmlText += ` ${val}`;
      if (!nextReviewer && /^(?:placeholder|aria-label|title|alt|value|label)$/i.test(attr.name)) {
        weaverTextParts.push(val);
      }
    }
    for (const child of node.childNodes ?? []) walk(child, nextReviewer);
  };
  walk(document, false);

  const hasViewportFitCover = metaNodes.some((m) => {
    const name = getAttr(m, "name");
    const content = getAttr(m, "content");
    return name?.toLowerCase() === "viewport" && content !== null && /viewport-fit\s*=\s*cover/i.test(content);
  });

  const cssRoots = [];
  for (const css of styleTexts) {
    try {
      cssRoots.push(postcss.parse(css));
    } catch {
      cssRoots.push(postcss.parse(css.replace(/\/\*[\s\S]*?\*\//g, "")));
    }
  }

  let hasTouchActionManipulation = false;
  let hasReducedMotion = false;
  let hasMobile460Media = false;
  let hasPhoneShellCss = false;
  let hasEaseIn = false;
  let hasScaleZero = false;
  let hasUnprotectedHover = false;
  let smallInputFontSize = null;
  let hasFontBody17 = false;
  let hasFontH122 = false;
  let hasScreenCtaRule = false;
  let screenCtaHasFlexShrinkZero = false;
  let hasPhoneRule = false;
  let phoneHasOverflowClip = false;
  let hasTranslate100 = false;

  for (const root of cssRoots) {
    root.walkAtRules("media", (at) => {
      if (/prefers-reduced-motion\s*:\s*reduce/i.test(at.params)) hasReducedMotion = true;
      if (/max-width\s*:\s*460px/i.test(at.params)) hasMobile460Media = true;
    });
    root.walkRules((rule) => {
      const sel = rule.selector ?? "";
      if (/\.(?:phone|device-frame)\b|#phoneRoot\b/.test(sel)) hasPhoneShellCss = true;
      if (/:hover\b/i.test(sel) && !isInsideMediaParam(rule, /hover\s*:\s*hover/i)) {
        hasUnprotectedHover = true;
      }
      const targetsInput = rule.selectors?.some((s) => /\binput\b/i.test(s)) ?? false;
      const targetsCta = rule.selectors?.some((s) => s.trim() === ".screen-cta") ?? false;
      const targetsPhone = rule.selectors?.some((s) => s.trim() === ".phone") ?? false;
      if (targetsCta) hasScreenCtaRule = true;
      if (targetsPhone) hasPhoneRule = true;

      rule.walkDecls((decl) => {
        const prop = decl.prop.toLowerCase();
        const val = decl.value ?? "";
        if (prop === "touch-action" && /\bmanipulation\b/i.test(val)) hasTouchActionManipulation = true;
        if (/\bease-in\b(?![-a-z])/i.test(val)) hasEaseIn = true;
        if (/\bscale\(\s*0(?:\.0+)?\s*\)/i.test(val)) hasScaleZero = true;
        if (/translate(?:Y|3d)\([^)]*100%/i.test(val)) hasTranslate100 = true;
        if (prop === "--font-body" && /^\s*17px\s*$/i.test(val)) hasFontBody17 = true;
        if (prop === "--font-h1" && /^\s*22px\s*$/i.test(val)) hasFontH122 = true;
        if (targetsCta && prop === "flex-shrink" && /^\s*0\s*$/.test(val)) screenCtaHasFlexShrinkZero = true;
        if (targetsPhone && prop === "overflow" && /\bclip\b/i.test(val)) phoneHasOverflowClip = true;
        if (targetsInput && prop === "font-size" && smallInputFontSize === null) {
          const fsMatch = val.match(/^(\d+(?:\.\d+)?)px$/i);
          if (fsMatch && parseFloat(fsMatch[1]) < 16) smallInputFontSize = fsMatch[1];
        }
      });
    });
  }

  return {
    hasViewportFitCover,
    hasTouchActionManipulation,
    hasReducedMotion,
    hasMobile460Media,
    hasPhoneShell: hasPhoneShellDom || hasPhoneShellCss,
    hasEaseIn,
    hasScaleZero,
    hasUnprotectedHover,
    smallInputFontSize,
    hasFontBody17,
    hasFontH122,
    hasScreenCtaRule,
    screenCtaHasFlexShrinkZero,
    hasPhoneRule,
    phoneHasOverflowClip,
    hasTranslate100,
    hasWeaverSelect,
    nonCommentHtmlText,
    styleText: styleTexts.join("\n"),
    weaverText: weaverTextParts.join("\n"),
    weaverScriptText: weaverScriptTexts.join("\n"),
  };
}

export function checkWeaverUxStaticSource(src) {
  const failures = [];
  const parsed = parseHtmlAndStyles(src);

  if (parsed.hasEaseIn) {
    failures.push("STATIC_EASE_IN: Found forbidden 'ease-in' timing function; use custom ease-out (<300ms).");
  }
  if (parsed.hasScaleZero) {
    failures.push("STATIC_SCALE_ZERO: Found forbidden 'scale(0)'; start from scale(0.92..0.96) instead.");
  }
  if (parsed.hasUnprotectedHover) {
    failures.push("STATIC_UNPROTECTED_HOVER: Found ':hover' outside '@media (hover: hover)', which sticks on touch screens.");
  }
  if (!parsed.hasReducedMotion) {
    failures.push("STATIC_REDUCED_MOTION: Missing '@media (prefers-reduced-motion: reduce)' rule.");
  }
  if (!parsed.hasViewportFitCover) {
    failures.push(
      "STATIC_VIEWPORT_FIT_COVER: Missing viewport-fit=cover; add <meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0, viewport-fit=cover\" />."
    );
  }
  if (parsed.hasPhoneShell && !parsed.hasMobile460Media) {
    failures.push(
      "STATIC_MOBILE_FULLSCREEN_SHELL: Phone-frame prototype missing '@media (max-width: 460px)' full-screen rule (hide desktop phone border & reviewer sidebar on real phones)."
    );
  }
  if (!parsed.hasTouchActionManipulation) {
    failures.push("STATIC_TOUCH_ACTION: Missing 'touch-action: manipulation' on interactive controls.");
  }
  if (parsed.smallInputFontSize !== null) {
    failures.push(
      `STATIC_INPUT_FONT_SIZE: Found <input> font-size ${parsed.smallInputFontSize}px (<16px triggers iOS auto-zoom); set font-size: 17px (var(--font-body)).`
    );
  }
  if (/[\u{1F300}-\u{1FAFF}]/u.test(`${parsed.nonCommentHtmlText}\n${parsed.styleText}\n${parsed.weaverScriptText}`)) {
    failures.push("STATIC_EMOJI_BAN: Found pictographic emoji in UI source; use clean SVG strokes instead.");
  }
  if (!parsed.hasFontBody17 || !parsed.hasFontH122) {
    failures.push("STATIC_WEUI_TOKENS: Missing WeUI font scale tokens (--font-h1: 22px, --font-body: 17px).");
  }
  if (parsed.hasScreenCtaRule && !parsed.screenCtaHasFlexShrinkZero) {
    failures.push(
      "STATIC_FLEX_SHRINK_CTA: '.screen-cta' must declare 'flex-shrink: 0' so short viewports never crush primary buttons below 48px."
    );
  }
  if (parsed.hasPhoneRule && parsed.hasTranslate100 && !parsed.phoneHasOverflowClip) {
    failures.push(
      "STATIC_PHONE_OVERFLOW_CLIP: '.phone' with off-screen bottom sheets (translateY(100%)) must declare 'overflow: clip' so programmatic focus() never scrolls #phoneRoot.scrollTop and clips the top half of the screen."
    );
  }

  const weaverScriptClean = parsed.weaverScriptText
    .replace(/\/\*\s*Reviewer Simulators[\s\S]*$/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/function\s+renderReviewer\s*\([\s\S]*?(?=\nfunction\s+(?!renderReviewer))/g, "")
    .replace(/function\s+switchScreenFromRev\s*\([\s\S]*?(?=\nfunction\s+(?!switchScreenFromRev))/g, "")
    .replace(/const\s+SCREENS\s*=\s*\[[\s\S]*?\];/g, "")
    .replace(/const\s+POOL_MODES\s*=\s*\[[\s\S]*?\];/g, "");
  const weaverFacingSrc = `${parsed.weaverText}\n${weaverScriptClean}`;

  const simLeakMatch = weaverScriptClean.match(/\bsim[A-Z]\w*\s*\(/g);
  if (simLeakMatch) {
    failures.push(
      `STATIC_SIM_LEAK_IN_UI: Found reviewer simulator call(s) leaked into weaver-facing UI: ${[...new Set(simLeakMatch)].join(", ")}`
    );
  }
  if (/Escape[\s\S]{0,180}?document\.querySelector\(\s*["'][^"']*\.open/.test(weaverScriptClean)) {
    failures.push(
      "STATIC_OVERLAY_TOP_CLOSE: Escape handler uses document.querySelector('.open') which closes the first DOM overlay instead of the topmost open layer; use an explicit stack or [...document.querySelectorAll(...)].pop()."
    );
  }
  const screensDeclMatch = parsed.weaverScriptText.match(/const\s+SCREENS\s*=\s*\[([\s\S]*?)\];/);
  if (screensDeclMatch) {
    const declaredIds = [...screensDeclMatch[1].matchAll(/\bid\s*:\s*["']([^"']+)["']/g)].map((m) => m[1]);
    const entryIds = new Set();
    if (declaredIds[0]) entryIds.add(declaredIds[0]);
    const initViewMatch = weaverScriptClean.match(/\bview\s*:\s*["']([^"']+)["']/);
    if (initViewMatch) entryIds.add(initViewMatch[1]);
    const rootTabsMatch = weaverScriptClean.match(/const\s+ROOT_TABS\s*=\s*new\s+Set\(\[([\s\S]*?)\]\)/);
    if (rootTabsMatch) {
      for (const m of rootTabsMatch[1].matchAll(/["']([^"']+)["']/g)) entryIds.add(m[1]);
    }
    let reachableSrc = weaverScriptClean.replace(
      /\nfunction\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{[\s\S]*?\n\}/g,
      (block, fnName) => {
        const calls = weaverScriptClean.match(new RegExp(`\\b${fnName}\\s*\\(`, "g")) || [];
        return calls.length <= 1 ? "\n" : block;
      }
    );
    reachableSrc = reachableSrc
      .replace(/const\s+titles\s*=\s*\{[\s\S]*?\};/g, "")
      .replace(/const\s+prev\s*=\s*\{[\s\S]*?\}\s*\[[^\]]+\];/g, "")
      .replace(/(?:state\.view|\bv)\s*[!=]==\s*["'][^"']+["']/g, "");
    const deadScreens = declaredIds.filter((id) => {
      if (entryIds.has(id)) return false;
      return !new RegExp(`["']${id}["']`).test(reachableSrc);
    });
    if (deadScreens.length > 0) {
      failures.push(
        `STATIC_DEAD_SCREEN_ROUTE: Declared screen(s) unreachable from weaver UI (only accessible via reviewer): ${deadScreens.join(", ")}`
      );
    }
  }
  if (parsed.hasWeaverSelect || /<select\b/i.test(weaverScriptClean)) {
    failures.push(
      "STATIC_SELECT_BANNED: Found '<select>' dropdown in weaver-facing UI; replace with flat radio cards or buttons (<=6 options)."
    );
  }
  const leakedEntries = findWeaverCopyLeaks(weaverFacingSrc);
  if (leakedEntries.length > 0) {
    const details = leakedEntries.map(({ term, replace }) => `「${term}」→ ${replace}`).join("；");
    failures.push(`STATIC_WEAVER_COPY_LEAK: Found forbidden weaver copy: ${details}`);
  }
  const logicContradictions = findWeaverLogicContradictions(weaverFacingSrc);
  if (logicContradictions.length > 0) {
    const details = logicContradictions.map(({ id, match, message }) => `${id}「${match}」：${message}`).join("；");
    failures.push(`STATIC_WEAVER_LOGIC_CONTRADICTION: ${details}`);
  }
  const metricUnitMatches = findWeaverMetricUnitLeaks(weaverFacingSrc);
  if (metricUnitMatches.length > 0) {
    failures.push(
      `STATIC_METRIC_ABBR_UNIT: Found English length unit(s) in weaver copy (${[...new Set(metricUnitMatches)].join(", ")}); replace with 中文「厘米 / 毫米」.`
    );
  }
  return failures;
}

function runCli() {
const args = process.argv.slice(2);
const runBrowser = args.includes("--browser");
const targetArg = args.find((a) => !a.startsWith("--")) || "design/weaver-funnel-prototype-v2.html";
const absTarget = path.resolve(process.cwd(), targetArg);

if (!fs.existsSync(absTarget)) {
  console.error(`[weaver-ux-guard] File not found: ${absTarget}`);
  process.exit(1);
}

const src = fs.readFileSync(absTarget, "utf8");
const failures = checkWeaverUxStaticSource(src);

console.log(`[weaver-ux-guard] Static check scanned ${path.relative(process.cwd(), absTarget)} (${failures.length} issue(s))`);

/* ===== 2. Optional Live Chromium Multi-Width & Touch Target Audit ===== */
if (runBrowser) {
  const defaultEgoBin = path.join(os.homedir(), ".local/bin/ego-browser");
  const egoBin = process.env.EGO_BROWSER_BIN?.trim() || (fs.existsSync(defaultEgoBin) ? defaultEgoBin : "ego-browser");
  const fileUrl = `file://${absTarget}`;
  const spaceName = `weaver-ux-guard-${Date.now()}`;
  const browserScript = `
const task = await taskSpace(${JSON.stringify(spaceName)});
const page = task.page("p1");
await page.goto(${JSON.stringify(fileUrl)});

await page.cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });

const allowedFonts = new Set([12, 14, 15, 17, 22, 34]);
const viewports = [
  { width: 375, height: 667, label: "375x667" },
  { width: 320, height: 620, label: "320x620" }
];

const report = { overflows: [], offRampFonts: [], smallTargets: [], btnDrift: [], lowContrast: [] };

for (const vp of viewports) {
  await page.cdp("Emulation.setDeviceMetricsOverride", {
    width: vp.width,
    height: vp.height,
    deviceScaleFactor: 2,
    mobile: true
  });

  const vpRes = await page.evaluate((vpLabel) => {
    let noAnim = document.getElementById("__ux_guard_no_anim");
    if (!noAnim) {
      noAnim = document.createElement("style");
      noAnim.id = "__ux_guard_no_anim";
      noAnim.textContent = "*, *::before, *::after { transition: none !important; animation: none !important; }";
      document.head.appendChild(noAnim);
    }
    const cv = document.createElement("canvas");
    cv.width = 1; cv.height = 1;
    const ctx = cv.getContext("2d", { willReadFrequently: true });
    const parseRgba = (c) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "rgba(0,0,0,0)";
      ctx.fillStyle = c;
      ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      return [d[0], d[1], d[2], d[3] / 255];
    };
    const composite = (fg, bg) => {
      const a = fg[3];
      return [
        Math.round(fg[0] * a + bg[0] * (1 - a)),
        Math.round(fg[1] * a + bg[1] * (1 - a)),
        Math.round(fg[2] * a + bg[2] * (1 - a))
      ];
    };
    const lum = ([r, g, b]) => {
      const f = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const ratioRgb = (rgb1, rgb2) => {
      const l1 = lum(rgb1), l2 = lum(rgb2);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const resolveBgRgb = (el) => {
      const layers = [];
      let cur = el;
      while (cur && cur !== document.documentElement) {
        const bg = parseRgba(getComputedStyle(cur).backgroundColor);
        if (bg[3] > 0) {
          layers.push(bg);
          if (bg[3] >= 0.999) break;
        }
        cur = cur.parentElement;
      }
      let base = [245, 246, 248];
      for (let i = layers.length - 1; i >= 0; i--) base = composite(layers[i], base);
      return base;
    };
    const effectiveOpacity = (el, root) => {
      let op = 1;
      let cur = el;
      while (cur && cur !== root.parentElement) {
        op *= parseFloat(getComputedStyle(cur).opacity || "1");
        cur = cur.parentElement;
      }
      return op;
    };

    const overflows = [];
    const fonts = new Set();
    const smallTargets = [];
    const lowContrast = [];
    const btnTops = new Set();
    const hasFixedNextBtn = Boolean(document.getElementById("nextBtn"));

    for (const s of SCREENS) {
      if (typeof jump === "function") jump(s.id, "instant");
      else if (typeof switchScreenFromRev === "function") switchScreenFromRev(s.id);
      const phone = document.getElementById("phoneRoot");
      if (phone) {
        const pOv = Math.round(phone.scrollHeight - phone.clientHeight);
        if (pOv > 0 || phone.scrollTop !== 0) {
          overflows.push(\`\${vpLabel}:\${s.id}:phoneRoot(v=\${pOv},scrollTop=\${Math.round(phone.scrollTop)})\`);
        }
      }
      const scr = document.getElementById("screen");
      const vOv = Math.round(scr.scrollHeight - scr.clientHeight);
      const hOv = Math.round(scr.scrollWidth - scr.clientWidth);
      if (vOv > 0 || hOv > 0) overflows.push(\`\${vpLabel}:\${s.id}(v=\${vOv},h=\${hOv})\`);

      const btnEl = document.getElementById("nextBtn");
      if (btnEl) {
        btnTops.add(Math.round(btnEl.getBoundingClientRect().top));
        if (!btnEl.disabled) {
          const cs = getComputedStyle(btnEl);
          const fg = parseRgba(cs.color);
          const bg = resolveBgRgb(btnEl);
          const cVal = Math.round(ratioRgb(composite(fg, bg), bg) * 100) / 100;
          if (cVal < 4.5) lowContrast.push(\`\${vpLabel}:\${s.id}:#nextBtn(\${cVal}:1)\`);
        }
      }

      [...scr.querySelectorAll("*")].forEach((el) => {
        if (el.closest('[aria-hidden="true"]')) return;
        const hasText = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
        if (!hasText) return;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return;
        const cs = getComputedStyle(el);
        const fs = Math.round(parseFloat(cs.fontSize));
        fonts.add(fs);
        if (el.closest(":disabled, [disabled]")) return;
        const bgRgb = resolveBgRgb(el);
        const fgRaw = parseRgba(cs.color);
        const effOp = effectiveOpacity(el, scr);
        const fgRgb = composite([fgRaw[0], fgRaw[1], fgRaw[2], fgRaw[3] * effOp], bgRgb);
        const cRatio = Math.round(ratioRgb(fgRgb, bgRgb) * 100) / 100;
        const minRatio = fs >= 22 ? 3.0 : 4.5;
        if (cRatio < minRatio) {
          lowContrast.push(\`\${vpLabel}:\${s.id}:\${el.className || el.tagName}(\${cRatio}:1)\`);
        }
      });

      [...scr.querySelectorAll("button, input, .upload-area, .check-card, .scan-card, .addr-tap, .stitch-row")].forEach((el) => {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return;
        const afterCs = getComputedStyle(el, "::after");
        let hitH = r.height;
        if (afterCs && afterCs.content && afterCs.content !== "none") {
          const top = parseFloat(afterCs.top) || 0;
          const bottom = parseFloat(afterCs.bottom) || 0;
          if (top < 0 || bottom < 0) hitH = r.height - top - bottom;
        }
        const isPrimaryCta = el.classList.contains("screen-cta") || el.classList.contains("next-round-btn");
        const minH = isPrimaryCta ? 46 : 40;
        if (hitH < minH) {
          smallTargets.push(\`\${vpLabel}:\${s.id}:\${el.className || el.tagName}(\${Math.round(hitH)}px<\${minH}px)\`);
        }
      });
    }
    return {
      overflows,
      fonts: [...fonts],
      smallTargets,
      btnTopCount: hasFixedNextBtn ? btnTops.size : 0,
      lowContrast
    };
  }, vp.label);

  report.overflows.push(...vpRes.overflows);
  vpRes.fonts.forEach((f) => { if (!allowedFonts.has(f)) report.offRampFonts.push(\`\${vp.label}:\${f}px\`); });
  report.smallTargets.push(...vpRes.smallTargets);
  if (vpRes.btnTopCount > 1) report.btnDrift.push(\`\${vp.label}:buttonTopPositions=\${vpRes.btnTopCount}\`);
  report.lowContrast.push(...vpRes.lowContrast);
}

await page.cdp("Emulation.clearDeviceMetricsOverride");
await page.cdp("Emulation.setTouchEmulationEnabled", { enabled: false });
console.log("AUDIT_JSON:" + JSON.stringify({ spaceId: task.spaceId, report }));
`;

  const proc = spawnSync(egoBin, ["nodejs", "-e", browserScript], { encoding: "utf8" });
  const combined = `${proc.stdout || ""}\n${proc.stderr || ""}`;
  const line = combined.split("\n").find((l) => l.includes("AUDIT_JSON:"));
  if (!line) {
    failures.push(`BROWSER_AUDIT_NO_OUTPUT: Failed to parse ego-browser output. ${combined.trim().slice(0, 240)}`);
  } else {
    const jsonStr = line.slice(line.indexOf("AUDIT_JSON:") + "AUDIT_JSON:".length).trim();
    const { spaceId, report } = JSON.parse(jsonStr);
    spawnSync(egoBin, ["nodejs", "-e", `const t = await taskSpace(${spaceId}); await t.finish({ keep: [] });`], {
      encoding: "utf8"
    });
    if (report.overflows.length) failures.push(`VIEWPORT_OVERFLOW: ${report.overflows.join(", ")}`);
    if (report.offRampFonts.length) failures.push(`NON_WEUI_FONT: ${[...new Set(report.offRampFonts)].join(", ")}`);
    if (report.smallTargets.length) failures.push(`SMALL_TOUCH_TARGET: ${[...new Set(report.smallTargets)].join(", ")}`);
    if (report.btnDrift.length) failures.push(`NEXT_BTN_DRIFT: ${report.btnDrift.join(", ")}`);
    if (report.lowContrast.length) failures.push(`LOW_CONTRAST(<4.5:1): ${[...new Set(report.lowContrast)].join(", ")}`);
    console.log(`[weaver-ux-guard] Browser check complete across 375x667 & 320x620 (${SCREENS_INFO(report)})`);
  }
}

function SCREENS_INFO(r) {
  return `overflows=${r.overflows.length}, nonWeuiFonts=${r.offRampFonts.length}, smallTargets=${r.smallTargets.length}, lowContrast=${r.lowContrast.length}`;
}

if (failures.length > 0) {
  console.error("[weaver-ux-guard] FAILED:");
  for (const f of failures) console.error("  - " + f);
  process.exit(1);
}

console.log("[weaver-ux-guard] OK — all low-literacy, older-adult, WeUI, and Emil motion guards passed.");
}

const isCli = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  runCli();
}
