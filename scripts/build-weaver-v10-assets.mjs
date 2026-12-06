#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ASSETS_DIR = path.join(ROOT, "packages/mp-weaver/assets");
const EGO_BROWSER = process.env.EGO_BROWSER || path.join(os.homedir(), ".local/bin/ego-browser");

const WECHAT_TABBAR_ICON_PX = 81;
const PHOTO_GUIDE_W = 320;
const PHOTO_GUIDE_H = 224;

const BRAND = "#293B63";
const BRAND_SOFT = "#F0F3F9";
const MUTED = "#5B6475";
const INK = "#111827";
const OK = "#177245";
const WARN = "#945610";
const WX_GREEN = "#07C160";
const WHITE = "#FFFFFF";
const DARK_INK = "#E6ECF8";

const TAB_BAR_ICONS = [
  {
    out: "tabs/offers.png", w: WECHAT_TABBAR_ICON_PX, h: WECHAT_TABBAR_ICON_PX,
    svg: `<svg width="${WECHAT_TABBAR_ICON_PX}" height="${WECHAT_TABBAR_ICON_PX}" viewBox="-5 -5 34 34" fill="none" stroke="${MUTED}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7a2 2 0 012-2h12a2 2 0 012 2v10a2 2 0 01-2 2H6a2 2 0 01-2-2V7z"/><path d="M4 13h4l2 2h4l2-2h4"/></svg>`,
  },
  {
    out: "tabs/offers-active.png", w: WECHAT_TABBAR_ICON_PX, h: WECHAT_TABBAR_ICON_PX,
    svg: `<svg width="${WECHAT_TABBAR_ICON_PX}" height="${WECHAT_TABBAR_ICON_PX}" viewBox="-5 -5 34 34" fill="none" stroke="${BRAND}" stroke-width="2.0" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7a2 2 0 012-2h12a2 2 0 012 2v10a2 2 0 01-2 2H6a2 2 0 01-2-2V7z"/><path d="M4 13h4l2 2h4l2-2h4"/></svg>`,
  },
  {
    out: "tabs/work.png", w: WECHAT_TABBAR_ICON_PX, h: WECHAT_TABBAR_ICON_PX,
    svg: `<svg width="${WECHAT_TABBAR_ICON_PX}" height="${WECHAT_TABBAR_ICON_PX}" viewBox="-5 -5 34 34" fill="none" stroke="${MUTED}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M8 10h8M8 14h5"/></svg>`,
  },
  {
    out: "tabs/work-active.png", w: WECHAT_TABBAR_ICON_PX, h: WECHAT_TABBAR_ICON_PX,
    svg: `<svg width="${WECHAT_TABBAR_ICON_PX}" height="${WECHAT_TABBAR_ICON_PX}" viewBox="-5 -5 34 34" fill="none" stroke="${BRAND}" stroke-width="2.0" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M8 10h8M8 14h5"/></svg>`,
  },
  {
    out: "tabs/yarn.png", w: WECHAT_TABBAR_ICON_PX, h: WECHAT_TABBAR_ICON_PX,
    svg: `<svg width="${WECHAT_TABBAR_ICON_PX}" height="${WECHAT_TABBAR_ICON_PX}" viewBox="-5 -5 34 34" fill="none" stroke="${MUTED}" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M5.5 9.5c4.2-2 8.8-2 13 0M5 14c5-1.2 9.5-.5 14 1.5M8.5 19c3.5-3 6.8-6 9-11"/></svg>`,
  },
  {
    out: "tabs/yarn-active.png", w: WECHAT_TABBAR_ICON_PX, h: WECHAT_TABBAR_ICON_PX,
    svg: `<svg width="${WECHAT_TABBAR_ICON_PX}" height="${WECHAT_TABBAR_ICON_PX}" viewBox="-5 -5 34 34" fill="none" stroke="${BRAND}" stroke-width="2.0" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M5.5 9.5c4.2-2 8.8-2 13 0M5 14c5-1.2 9.5-.5 14 1.5M8.5 19c3.5-3 6.8-6 9-11"/></svg>`,
  },
  {
    out: "tabs/income.png", w: WECHAT_TABBAR_ICON_PX, h: WECHAT_TABBAR_ICON_PX,
    svg: `<svg width="${WECHAT_TABBAR_ICON_PX}" height="${WECHAT_TABBAR_ICON_PX}" viewBox="-5 -5 34 34" fill="none" stroke="${MUTED}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M9 8.5l3 3 3-3M9 12.5h6M9 15.5h6M12 11.5v6"/></svg>`,
  },
  {
    out: "tabs/income-active.png", w: WECHAT_TABBAR_ICON_PX, h: WECHAT_TABBAR_ICON_PX,
    svg: `<svg width="${WECHAT_TABBAR_ICON_PX}" height="${WECHAT_TABBAR_ICON_PX}" viewBox="-5 -5 34 34" fill="none" stroke="${BRAND}" stroke-width="2.0" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M9 8.5l3 3 3-3M9 12.5h6M9 15.5h6M12 11.5v6"/></svg>`,
  },
];

const PHOTO_GUIDES = [
  {
    out: "guides/front-ok.png", w: PHOTO_GUIDE_W, h: PHOTO_GUIDE_H,
    svg: `<svg width="${PHOTO_GUIDE_W}" height="${PHOTO_GUIDE_H}" viewBox="0 0 160 112"><rect width="160" height="112" fill="#F9FAFB"/><rect x="18" y="14" width="124" height="84" rx="6" fill="#FFF" stroke="#CBD5E1" stroke-width="1.4"/><line x1="26" y1="84" x2="134" y2="84" stroke="#334155" stroke-width="1.6"/><path d="M32 84v-6M56 84v-6M80 84v-6M104 84v-6M128 84v-6" stroke="#334155" stroke-width="1.4"/><path d="M52 54c0-24 56-24 56 0z" fill="#B85542"/><rect x="67" y="54" width="26" height="22" rx="8" fill="#F4EDE2" stroke="#8C7B6B" stroke-width="1.2"/></svg>`,
  },
  {
    out: "guides/front-bad.png", w: PHOTO_GUIDE_W, h: PHOTO_GUIDE_H,
    svg: `<svg width="${PHOTO_GUIDE_W}" height="${PHOTO_GUIDE_H}" viewBox="0 0 160 112"><rect width="160" height="112" fill="#D5B278"/><g transform="translate(8,6) rotate(-14 80 56)"><path d="M54 54c0-22 52-22 52 0z" fill="#8C4227"/><rect x="68" y="54" width="24" height="20" rx="7" fill="#C2A370"/></g><rect x="26" y="88" width="108" height="19" rx="9.5" fill="rgba(17,24,39,0.76)"/><text x="80" y="101" text-anchor="middle" font-family="-apple-system,PingFang SC,sans-serif" font-size="11" fill="#FFF">没放纸卡 / 太暗</text></svg>`,
  },
  {
    out: "guides/side-ok.png", w: PHOTO_GUIDE_W, h: PHOTO_GUIDE_H,
    svg: `<svg width="${PHOTO_GUIDE_W}" height="${PHOTO_GUIDE_H}" viewBox="0 0 160 112"><rect width="160" height="112" fill="#F9FAFB"/><path d="M50 56c0-28 60-28 60 0z" fill="#B85542"/><rect x="66" y="56" width="28" height="24" rx="9" fill="#F4EDE2" stroke="#8C7B6B" stroke-width="1.3"/><path d="M26 48h18m-4-4l4 4-4 4M134 48h-18m4-4l-4 4 4 4" stroke="${OK}" stroke-width="1.8" fill="none" stroke-linecap="round"/></svg>`,
  },
  {
    out: "guides/side-bad.png", w: PHOTO_GUIDE_W, h: PHOTO_GUIDE_H,
    svg: `<svg width="${PHOTO_GUIDE_W}" height="${PHOTO_GUIDE_H}" viewBox="0 0 160 112"><rect width="160" height="112" fill="#F9FAFB"/><path d="M48 58c9-14 23-3 34-15 11 14 21 3 32 15z" fill="#B85542"/><path d="M68 58l-5 24 34-2-6-22z" fill="#F4EDE2" stroke="#8C7B6B" stroke-width="1.3"/></svg>`,
  },
];

const UI_ICONS = [
  { out: "icons/lock.png", w: 54, h: 54, svg: `<svg width="54" height="54" viewBox="0 0 24 24" fill="none" stroke="${BRAND}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="10" rx="2.5"/><path d="M8 11V7a4 4 0 018 0v4"/></svg>` },
  { out: "icons/clock-brand.png", w: 72, h: 72, svg: `<svg width="72" height="72" viewBox="0 0 24 24" fill="none" stroke="${BRAND}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/></svg>` },
  { out: "icons/clock-warn.png", w: 72, h: 72, svg: `<svg width="72" height="72" viewBox="0 0 24 24" fill="none" stroke="${WARN}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/></svg>` },
  { out: "icons/check-ok.png", w: 72, h: 72, svg: `<svg width="72" height="72" viewBox="0 0 24 24" fill="none" stroke="${OK}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>` },
  { out: "icons/check-brand.png", w: 48, h: 48, svg: `<svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="${BRAND}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>` },
  { out: "icons/check-white.png", w: 48, h: 48, svg: `<svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="${WHITE}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>` },
  { out: "icons/cross-white.png", w: 48, h: 48, svg: `<svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="${WHITE}" stroke-width="2.6" stroke-linecap="round"><path d="M7 7l10 10M17 7L7 17"/></svg>` },
  { out: "icons/camera.png", w: 96, h: 96, svg: `<svg width="96" height="96" viewBox="0 0 36 36" fill="none"><rect x="4.5" y="9.5" width="27" height="20" rx="4.5" stroke="${BRAND}" stroke-width="1.7"/><path d="M12.5 9.5l2-3.5h7l2 3.5" stroke="${BRAND}" stroke-width="1.7" stroke-linejoin="round"/><circle cx="18" cy="19.5" r="5.2" fill="${BRAND_SOFT}" stroke="${BRAND}" stroke-width="1.7"/><circle cx="26.5" cy="14" r="1.2" fill="${BRAND}"/></svg>` },
  { out: "icons/scan.png", w: 84, h: 84, svg: `<svg width="84" height="84" viewBox="0 0 36 36" fill="none"><path d="M6 12V7.5A1.5 1.5 0 017.5 6H12M30 12V7.5A1.5 1.5 0 0028.5 6H24M6 24v4.5A1.5 1.5 0 007.5 30H12M30 24v4.5a1.5 1.5 0 01-1.5 1.5H24" stroke="${WX_GREEN}" stroke-width="2" stroke-linecap="round"/><rect x="12" y="12" width="12" height="12" rx="2" stroke="${BRAND}" stroke-width="1.6"/></svg>` },
  { out: "icons/pin.png", w: 48, h: 48, svg: `<svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="${BRAND}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21s7-5.6 7-11a7 7 0 10-14 0c0 5.4 7 11 7 11z"/><circle cx="12" cy="10" r="2.5"/></svg>` },
  { out: "icons/copy.png", w: 48, h: 48, svg: `<svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="${BRAND}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/></svg>` },
  { out: "icons/moon-dark.png", w: 45, h: 45, svg: `<svg width="45" height="45" viewBox="0 0 24 24" fill="none" stroke="${DARK_INK}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 14.5A8 8 0 019.5 4 8.5 8.5 0 1020 14.5z"/></svg>` },
  { out: "icons/moon-light.png", w: 45, h: 45, svg: `<svg width="45" height="45" viewBox="0 0 24 24" fill="none" stroke="${MUTED}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 14.5A8 8 0 019.5 4 8.5 8.5 0 1020 14.5z"/></svg>` },
  { out: "icons/sliders-dark.png", w: 45, h: 45, svg: `<svg width="45" height="45" viewBox="0 0 24 24" fill="none" stroke="${DARK_INK}" stroke-width="1.9" stroke-linecap="round"><path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="2.5" fill="#1E2430"/><circle cx="15" cy="17" r="2.5" fill="#1E2430"/></svg>` },
  { out: "icons/sliders-light.png", w: 45, h: 45, svg: `<svg width="45" height="45" viewBox="0 0 24 24" fill="none" stroke="${MUTED}" stroke-width="1.9" stroke-linecap="round"><path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="2.5" fill="#FFFFFF"/><circle cx="15" cy="17" r="2.5" fill="#FFFFFF"/></svg>` },
  { out: "icons/mic.png", w: 60, h: 60, svg: `<svg width="60" height="60" viewBox="0 0 24 24" fill="none" stroke="${BRAND}" stroke-width="2" stroke-linecap="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3M9 21h6"/></svg>` },
  { out: "icons/wx-bubble.png", w: 54, h: 54, svg: `<svg width="54" height="54" viewBox="0 0 24 24" fill="${WHITE}"><path d="M9.5 4C5.3 4 2 6.8 2 10.3c0 2 1.1 3.7 2.8 4.9l-.7 2.2 2.4-1.2c.9.3 2 .4 3 .4h.5c-.2-.5-.3-1.1-.3-1.7 0-3 2.9-5.4 6.5-5.4h.7C16.2 6.4 13.1 4 9.5 4z"/><path d="M16.2 10.5c-3.1 0-5.6 2.1-5.6 4.7s2.5 4.7 5.6 4.7c.7 0 1.4-.1 2-.3l1.9 1-.5-1.8c1.3-.9 2-2.2 2-3.6 0-2.6-2.4-4.7-5.4-4.7z"/></svg>` },
  { out: "icons/play-blue.png", w: 36, h: 36, svg: `<svg width="36" height="36" viewBox="0 0 16 16" fill="#9BB6F0"><path d="M4 3l9 5-9 5z"/></svg>` },
  { out: "icons/chev-down.png", w: 36, h: 36, svg: `<svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="${MUTED}" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>` },
  { out: "icons/chev-up.png", w: 39, h: 39, svg: `<svg width="39" height="39" viewBox="0 0 24 24" fill="none" stroke="${BRAND}" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M18 15l-6-6-6 6"/></svg>` },
  { out: "icons/plus-brand.png", w: 51, h: 51, svg: `<svg width="51" height="51" viewBox="0 0 24 24" fill="none" stroke="${BRAND}" stroke-width="2.3" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>` },
  { out: "icons/plus-white.png", w: 51, h: 51, svg: `<svg width="51" height="51" viewBox="0 0 24 24" fill="none" stroke="${WHITE}" stroke-width="2.3" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>` },
  { out: "icons/plus-muted.png", w: 51, h: 51, svg: `<svg width="51" height="51" viewBox="0 0 24 24" fill="none" stroke="#556078" stroke-width="2.3" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>` },
  { out: "icons/minus-ink.png", w: 51, h: 51, svg: `<svg width="51" height="51" viewBox="0 0 24 24" fill="none" stroke="${INK}" stroke-width="2.3" stroke-linecap="round"><path d="M5 12h14"/></svg>` },
];

const ITEMS = [...TAB_BAR_ICONS, ...PHOTO_GUIDES, ...UI_ICONS];

for (const dir of ["tabs", "guides", "icons"]) {
  fs.mkdirSync(path.join(ASSETS_DIR, dir), { recursive: true });
}

const script = `
const fs = await import("node:fs");
const path = await import("node:path");
const items = ${JSON.stringify(ITEMS)};
const outBase = ${JSON.stringify(ASSETS_DIR)};

const task = await taskSpace("rasterize v10 svg assets");
const page = task.page("p1");
await page.cdp("Emulation.setDeviceMetricsOverride", { width: 400, height: 300, deviceScaleFactor: 1, mobile: false });
await page.cdp("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
await page.goto("about:blank");

for (const item of items) {
  await page.evaluate(({ svg, w, h }) => {
    document.documentElement.style.margin = "0";
    document.documentElement.style.padding = "0";
    document.body.style.margin = "0";
    document.body.style.padding = "0";
    document.body.style.background = "transparent";
    document.body.innerHTML = '<div id="box" style="width:' + w + 'px;height:' + h + 'px;display:flex;align-items:center;justify-content:center;">' + svg + '</div>';
  }, { svg: item.svg, w: item.w, h: item.h });
  const shot = await page.cdp("Page.captureScreenshot", {
    format: "png",
    clip: { x: 0, y: 0, width: item.w, height: item.h, scale: 1 },
  });
  fs.writeFileSync(path.join(outBase, item.out), Buffer.from(shot.data, "base64"));
  console.log("ASSET_OK", item.out, item.w + "x" + item.h);
}
await task.finish({ keep: [] });
`;

const out = execFileSync(EGO_BROWSER, ["nodejs", "-e", script], { encoding: "utf8", maxBuffer: 20 * 1024 * 1024 });
process.stdout.write(out);
console.log(`[v10-assets] Generated ${ITEMS.length} exact PNG assets from v10 SVGs.`);
