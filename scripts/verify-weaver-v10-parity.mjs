#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = path.join(ROOT, ".verify-artifacts", "v10-parity");
const BASELINE_DIR = path.join(OUT_DIR, "baseline");
const ACTUAL_DIR = path.join(OUT_DIR, "actual");
const COMPARE_DIR = path.join(OUT_DIR, "compare");

const EGO_BROWSER = process.env.EGO_BROWSER || path.join(os.homedir(), ".local/bin/ego-browser");
const WX_CLI = "/Applications/wechatwebdevtools.app/Contents/MacOS/cli";
const AUTO_PORT = Number(process.env.WXTZ_WX_AUTO_PORT || 9421);
const DEV_ORIGIN = process.env.WXTZ_DEV_ORIGIN || "http://127.0.0.1:3880";

const TARGET_W = 375;
const TARGET_H = 812;
const PNG_BIT_DEPTH_8 = 8;
const PNG_COLOR_TYPE_RGBA = 6;
const OS_NAV_BAR_PX = 88;
const NATIVE_TAB_BAR_PX = 76;
const HOME_INDICATOR_PX = 22;
const DIFF_DELTA_THRESHOLD = 20;

export const V10_SCREENS = [
  { id: "tab_offers",     file: "01-tab_offers",     isTab: true,  mpRoute: "/pages/workbench/index", mpType: "tab" },
  { id: "tab_work",       file: "02-tab_work",       isTab: true,  mpRoute: "/pages/work/index", mpType: "tab" },
  { id: "offer_detail",   file: "03-offer_detail",   isTab: false, mpRoute: "/pages/offer-detail/index?packageId=pkg_offer_demo_01", mpType: "nav" },
  { id: "pattern",        file: "04-pattern",        isTab: false, mpRoute: "/pages/pattern/index?packageId=pkg_making_demo_01&stepIdx=1", mpType: "nav" },
  { id: "photo_1",        file: "05-photo_1",        isTab: false, mpRoute: "/pages/submit/index?packageId=pkg_making_demo_01&status=making&step=front", mpType: "nav" },
  { id: "photo_2",        file: "06-photo_2",        isTab: false, mpRoute: "/pages/submit/index?packageId=pkg_making_demo_01&status=making&step=side", mpType: "nav" },
  { id: "photo_wait",     file: "07-photo_wait",     isTab: false, mpRoute: "/pages/submit/index?packageId=pkg_making_demo_01&status=photo_review&step=photo_wait", mpType: "nav" },
  { id: "pack_scan",      file: "08-pack_scan",      isTab: false, mpRoute: "/pages/submit/index?packageId=pkg_making_demo_01&status=awaiting_seal&step=seal", mpType: "nav" },
  { id: "pack_pickup",    file: "09-pack_pickup",    isTab: false, mpRoute: "/pages/submit/index?packageId=pkg_making_demo_01&status=awaiting_seal&step=pickup", mpType: "nav" },
  { id: "pack_self_ship", file: "10-pack_self_ship", isTab: false, mpRoute: "/pages/submit/index?packageId=pkg_making_demo_01&status=awaiting_seal&step=self_ship", mpType: "nav" },
  { id: "pack_done",      file: "11-pack_done",      isTab: false, mpRoute: "/pages/submit/index?packageId=pkg_making_demo_01&status=ready_to_ship&step=done", mpType: "nav" },
  { id: "tab_yarn",       file: "12-tab_yarn",       isTab: true,  mpRoute: "/pages/yarn/index", mpType: "tab" },
  { id: "tab_income",     file: "13-tab_income",     isTab: true,  mpRoute: "/pages/income/index", mpType: "tab" },
  { id: "bank_card",      file: "14-bank_card",      isTab: false, mpRoute: "/pages/bank-card/index", mpType: "nav" },
  { id: "help_ticket",    file: "15-help_ticket",    isTab: false, mpRoute: "/pages/tickets/index", mpType: "nav" },
];

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[n] = c >>> 0;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function makeChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function decodePng(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error(`Not a PNG: ${filePath}`);
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let palette = null;
  const idatChunks = [];
  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === "PLTE") {
      palette = data;
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "IEND") {
      break;
    }
  }
  if (bitDepth !== PNG_BIT_DEPTH_8) throw new Error(`Unsupported bitDepth ${bitDepth} in ${filePath}`);
  const bpp = colorType === PNG_COLOR_TYPE_RGBA ? 4 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 0 ? 1 : 0;
  if (!bpp) throw new Error(`Unsupported colorType ${colorType} in ${filePath}`);

  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const stride = width * bpp;
  const recon = new Uint8Array(height * stride);
  let src = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[src++];
    const rowStart = y * stride;
    for (let x = 0; x < stride; x++) {
      const byte = raw[src++];
      const a = x >= bpp ? recon[rowStart + x - bpp] : 0;
      const b = y > 0 ? recon[rowStart - stride + x] : 0;
      const c = x >= bpp && y > 0 ? recon[rowStart - stride + x - bpp] : 0;
      let val = byte;
      if (filter === 1) val = (byte + a) & 0xff;
      else if (filter === 2) val = (byte + b) & 0xff;
      else if (filter === 3) val = (byte + ((a + b) >>> 1)) & 0xff;
      else if (filter === 4) val = (byte + paeth(a, b, c)) & 0xff;
      recon[rowStart + x] = val;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const o = i * 4;
    if (colorType === PNG_COLOR_TYPE_RGBA) {
      rgba[o] = recon[o];
      rgba[o + 1] = recon[o + 1];
      rgba[o + 2] = recon[o + 2];
      rgba[o + 3] = recon[o + 3];
    } else if (colorType === 2) {
      const s = i * 3;
      rgba[o] = recon[s];
      rgba[o + 1] = recon[s + 1];
      rgba[o + 2] = recon[s + 2];
      rgba[o + 3] = 255;
    } else if (colorType === 3 && palette) {
      const idx = recon[i] * 3;
      rgba[o] = palette[idx];
      rgba[o + 1] = palette[idx + 1];
      rgba[o + 2] = palette[idx + 2];
      rgba[o + 3] = 255;
    } else {
      const g = recon[i];
      rgba[o] = g;
      rgba[o + 1] = g;
      rgba[o + 2] = g;
      rgba[o + 3] = 255;
    }
  }
  return { width, height, rgba };
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = PNG_BIT_DEPTH_8;
  ihdr[9] = PNG_COLOR_TYPE_RGBA;
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const rowOff = y * (1 + width * 4);
    raw[rowOff] = 0;
    const srcOff = y * width * 4;
    raw.set(rgba.subarray(srcOff, srcOff + width * 4), rowOff + 1);
  }
  const idat = zlib.deflateSync(raw, { level: 1 });
  return Buffer.concat([
    sig,
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", idat),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

function resizeRgba(img, dstW, dstH) {
  if (img.width === dstW && img.height === dstH) return img;
  const out = new Uint8Array(dstW * dstH * 4);
  const src = img.rgba;
  const srcW = img.width;
  const srcH = img.height;
  const sx = srcW / dstW;
  const sy = srcH / dstH;
  // Precompute horizontal sampling indices & weights once (O(W) instead of O(W*H))
  const x0Lut = new Int32Array(dstW);
  const x1Lut = new Int32Array(dstW);
  const wxLut = new Float32Array(dstW);
  for (let x = 0; x < dstW; x++) {
    const fx = (x + 0.5) * sx - 0.5;
    const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(fx)));
    x0Lut[x] = x0;
    x1Lut[x] = Math.min(srcW - 1, x0 + 1);
    wxLut[x] = Math.max(0, Math.min(1, fx - x0));
  }
  for (let y = 0; y < dstH; y++) {
    const fy = (y + 0.5) * sy - 0.5;
    const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(fy)));
    const y1 = Math.min(srcH - 1, y0 + 1);
    const wy = Math.max(0, Math.min(1, fy - y0));
    const oneMinusWy = 1 - wy;
    const row0 = y0 * srcW;
    const row1 = y1 * srcW;
    const dstRow = y * dstW;
    for (let x = 0; x < dstW; x++) {
      const x0 = x0Lut[x];
      const x1 = x1Lut[x];
      const wx = wxLut[x];
      const oneMinusWx = 1 - wx;
      const i00 = (row0 + x0) * 4;
      const i10 = (row0 + x1) * 4;
      const i01 = (row1 + x0) * 4;
      const i11 = (row1 + x1) * 4;
      const o = (dstRow + x) * 4;
      for (let c = 0; c < 4; c++) {
        const top = src[i00 + c] * oneMinusWx + src[i10 + c] * wx;
        const bot = src[i01 + c] * oneMinusWx + src[i11 + c] * wx;
        out[o + c] = Math.round(top * oneMinusWy + bot * wy);
      }
    }
  }
  return { width: dstW, height: dstH, rgba: out };
}

function cropRgba(img, x0, y0, cw, ch) {
  const out = new Uint8Array(cw * ch * 4);
  for (let y = 0; y < ch; y++) {
    const sy = Math.max(0, Math.min(img.height - 1, y0 + y));
    const srcOff = (sy * img.width + x0) * 4;
    const dstOff = y * cw * 4;
    out.set(img.rgba.subarray(srcOff, srcOff + cw * 4), dstOff);
  }
  return { width: cw, height: ch, rgba: out };
}

function captureBaseline(screens) {
  fs.mkdirSync(BASELINE_DIR, { recursive: true });
  const screenListJson = JSON.stringify(screens.map((s) => ({ id: s.id, file: s.file })));
  const script = `
const fs = await import("node:fs");
const path = await import("node:path");
const screens = ${screenListJson};
const outDir = ${JSON.stringify(BASELINE_DIR)};
const urlBase = ${JSON.stringify(`${DEV_ORIGIN}/design/weaver-workbench-v10.html`)};

const task = await taskSpace("v10 visual parity baseline capture");
const page = task.page("p1");
await page.goto(urlBase + "?s=tab_offers");
await page.waitForSelector("#phoneRoot");
await new Promise((r) => setTimeout(r, 350));

const metrics = await page.evaluate(() => {
  const el = document.getElementById("phoneRoot");
  const r = el.getBoundingClientRect();
  return { iw: window.innerWidth, ih: window.innerHeight, x: r.x, y: r.y, w: r.width, h: r.height };
});
fs.writeFileSync(path.join(outDir, "_metrics.json"), JSON.stringify(metrics));
console.log("PHONE_METRICS", JSON.stringify(metrics));

for (const s of screens) {
  await page.evaluate((id) => {
    window.switchScreenFromRev(id);
  }, s.id);
  await new Promise((r) => setTimeout(r, 260));
  const shot = await page.cdp("Page.captureScreenshot", { format: "png" });
  const outPath = path.join(outDir, s.file + ".full.png");
  fs.writeFileSync(outPath, Buffer.from(shot.data, "base64"));
  console.log("BASELINE_OK", s.file);
}
await task.finish({ keep: [] });
`;
  const out = execFileSync(EGO_BROWSER, ["nodejs", "-e", script], { encoding: "utf8", maxBuffer: 20 * 1024 * 1024 });
  process.stdout.write(out);

  const metrics = JSON.parse(fs.readFileSync(path.join(BASELINE_DIR, "_metrics.json"), "utf8"));
  for (const s of screens) {
    const fullPath = path.join(BASELINE_DIR, `${s.file}.full.png`);
    const img = decodePng(fullPath);
    fs.unlinkSync(fullPath);
    const scaleX = img.width / metrics.iw;
    const scaleY = img.height / metrics.ih;
    const cx = Math.max(0, Math.round(metrics.x * scaleX));
    const cy = Math.max(0, Math.round(metrics.y * scaleY));
    const cw = Math.min(img.width - cx, Math.round(metrics.w * scaleX));
    const ch = Math.min(img.height - cy, Math.round(metrics.h * scaleY));
    const cropped = cropRgba(img, cx, cy, cw, ch);
    const resized = resizeRgba(cropped, TARGET_W, TARGET_H);
    fs.writeFileSync(path.join(BASELINE_DIR, `${s.file}.png`), encodePng(TARGET_W, TARGET_H, resized.rgba));
  }
}

async function connectWxAuto() {
  async function tryOpen() {
    return await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${AUTO_PORT}`);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error("WebSocket timeout"));
      }, 4000);
      ws.onopen = () => {
        clearTimeout(timer);
        resolve(ws);
      };
      ws.onerror = (err) => {
        clearTimeout(timer);
        reject(err);
      };
    });
  }

  try {
    return await tryOpen();
  } catch {
    console.log(`[parity] Starting WeChat DevTools automation on port ${AUTO_PORT}...`);
    execFileSync(WX_CLI, ["auto", "--project", path.join(ROOT, "packages/mp-weaver"), "--auto-port", String(AUTO_PORT)], {
      stdio: "inherit",
    });
    await new Promise((r) => setTimeout(r, 1500));
    return await tryOpen();
  }
}

async function captureActual(screens) {
  fs.mkdirSync(ACTUAL_DIR, { recursive: true });
  const ws = await connectWxAuto();
  let seq = 1;
  const pending = new Map();
  const rejectAllPending = (reason) => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.rej(reason);
      pending.delete(id);
    }
  };
  ws.onmessage = (e) => {
    const msg = JSON.parse(String(e.data));
    if (msg.id && pending.has(msg.id)) {
      const { res, rej, timer } = pending.get(msg.id);
      clearTimeout(timer);
      pending.delete(msg.id);
      if (msg.error) rej(new Error(JSON.stringify(msg.error)));
      else res(msg.result);
    }
  };
  ws.onerror = () => rejectAllPending(new Error("WeChat DevTools WebSocket error"));
  ws.onclose = () => rejectAllPending(new Error("WeChat DevTools WebSocket closed unexpectedly"));
  const send = (method, params = {}) =>
    new Promise((res, rej) => {
      const id = String(seq++);
      const timer = setTimeout(() => {
        pending.delete(id);
        rej(new Error(`WeChat DevTools WS timeout for ${method}`));
      }, 20_000);
      pending.set(id, { res, rej, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });

  try {
    await send("App.callWxMethod", { method: "reLaunch", args: [{ url: "/pages/workbench/index" }] });
    await new Promise((r) => setTimeout(r, 700));

    for (const s of screens) {
      if (s.mpType === "tab") {
        await send("App.callWxMethod", { method: "switchTab", args: [{ url: s.mpRoute }] });
      } else {
        // Navigate cleanly from a root tab so back button is present and stack depth stays 2
        await send("App.callWxMethod", { method: "reLaunch", args: [{ url: "/pages/workbench/index" }] });
        await new Promise((r) => setTimeout(r, 350));
        await send("App.callWxMethod", { method: "navigateTo", args: [{ url: s.mpRoute }] });
      }
      await new Promise((r) => setTimeout(r, 750));
      const shot = await send("App.captureScreenshot", {});
      const tmpPath = path.join(ACTUAL_DIR, `${s.file}.raw.png`);
      fs.writeFileSync(tmpPath, Buffer.from(shot.data, "base64"));
      const decoded = decodePng(tmpPath);
      fs.unlinkSync(tmpPath);
      const resized = resizeRgba(decoded, TARGET_W, TARGET_H);
      fs.writeFileSync(path.join(ACTUAL_DIR, `${s.file}.png`), encodePng(TARGET_W, TARGET_H, resized.rgba));
      console.log(`ACTUAL_OK ${s.file} (raw ${decoded.width}x${decoded.height} -> ${TARGET_W}x${TARGET_H})`);
    }
  } finally {
    ws.close();
  }
}

function runDiff(screens) {
  fs.mkdirSync(COMPARE_DIR, { recursive: true });
  const results = [];
  const gap = 8;
  const compW = TARGET_W * 3 + gap * 2;

  for (const s of screens) {
    const basePath = path.join(BASELINE_DIR, `${s.file}.png`);
    const actPath = path.join(ACTUAL_DIR, `${s.file}.png`);
    if (!fs.existsSync(basePath) || !fs.existsSync(actPath)) {
      console.log(`SKIP_DIFF ${s.file} (missing baseline or actual)`);
      continue;
    }
    const base = resizeRgba(decodePng(basePath), TARGET_W, TARGET_H);
    const act = resizeRgba(decodePng(actPath), TARGET_W, TARGET_H);

    const roiTop = OS_NAV_BAR_PX;
    const roiBot = s.isTab ? TARGET_H - NATIVE_TAB_BAR_PX : TARGET_H - HOME_INDICATOR_PX;

    let roiPixels = 0;
    let roiChanged = 0;
    let roiAbsErr = 0;
    const comp = new Uint8Array(compW * TARGET_H * 4);
    for (let i = 0; i < compW * TARGET_H; i++) {
      comp[i * 4] = 228;
      comp[i * 4 + 1] = 232;
      comp[i * 4 + 2] = 240;
      comp[i * 4 + 3] = 255;
    }

    for (let y = 0; y < TARGET_H; y++) {
      const inRoi = y >= roiTop && y < roiBot;
      for (let x = 0; x < TARGET_W; x++) {
        const si = (y * TARGET_W + x) * 4;
        const br = base.rgba[si], bg = base.rgba[si + 1], bb = base.rgba[si + 2];
        const ar = act.rgba[si], ag = act.rgba[si + 1], ab = act.rgba[si + 2];
        const dr = Math.abs(br - ar);
        const dg = Math.abs(bg - ag);
        const db = Math.abs(bb - ab);
        const maxD = Math.max(dr, dg, db);
        const meanD = (dr + dg + db) / 3;

        if (inRoi) {
          roiPixels++;
          roiAbsErr += meanD;
          if (maxD > DIFF_DELTA_THRESHOLD) roiChanged++;
        }

        const baselineOffset = (y * compW + x) * 4;
        comp[baselineOffset] = br;
        comp[baselineOffset + 1] = bg;
        comp[baselineOffset + 2] = bb;
        comp[baselineOffset + 3] = 255;

        const actualOffset = (y * compW + (TARGET_W + gap) + x) * 4;
        comp[actualOffset] = ar;
        comp[actualOffset + 1] = ag;
        comp[actualOffset + 2] = ab;
        comp[actualOffset + 3] = 255;

        const heatmapOffset = (y * compW + (TARGET_W + gap) * 2 + x) * 4;
        if (maxD > DIFF_DELTA_THRESHOLD) {
          const alpha = Math.min(0.9, 0.35 + (maxD / 255) * 0.65);
          comp[heatmapOffset] = Math.round(ar * (1 - alpha) + 230 * alpha);
          comp[heatmapOffset + 1] = Math.round(ag * (1 - alpha) + 32 * alpha);
          comp[heatmapOffset + 2] = Math.round(ab * (1 - alpha) + 70 * alpha);
          comp[heatmapOffset + 3] = 255;
        } else {
          comp[heatmapOffset] = Math.round(ar * 0.35 + 245 * 0.65);
          comp[heatmapOffset + 1] = Math.round(ag * 0.35 + 246 * 0.65);
          comp[heatmapOffset + 2] = Math.round(ab * 0.35 + 248 * 0.65);
          comp[heatmapOffset + 3] = 255;
        }
      }
    }

    const diffPath = path.join(COMPARE_DIR, `${s.file}.png`);
    fs.writeFileSync(diffPath, encodePng(compW, TARGET_H, comp));
    const mae = Number((roiAbsErr / Math.max(1, roiPixels)).toFixed(2));
    const changedPct = Number(((roiChanged / Math.max(1, roiPixels)) * 100).toFixed(2));
    results.push({ id: s.id, file: s.file, mae, changedPct, comparePng: path.relative(ROOT, diffPath) });
  }

  const report = {
    generatedAt: new Date().toISOString(),
    screenCount: results.length,
    avgMae: Number((results.reduce((s, r) => s + r.mae, 0) / Math.max(1, results.length)).toFixed(2)),
    avgChangedPct: Number((results.reduce((s, r) => s + r.changedPct, 0) / Math.max(1, results.length)).toFixed(2)),
    results,
  };
  fs.writeFileSync(path.join(OUT_DIR, "report.json"), JSON.stringify(report, null, 2));

  console.log("\n=== v10 Visual Parity Report ===");
  for (const r of results) {
    console.log(`${r.file.padEnd(20)}  MAE=${String(r.mae).padStart(6)}  diff=${String(r.changedPct).padStart(6)}%  ${r.comparePng}`);
  }
  console.log(`AVG                   MAE=${String(report.avgMae).padStart(6)}  diff=${String(report.avgChangedPct).padStart(6)}%`);
}

const args = new Set(process.argv.slice(2));
if (args.has("--help") || args.has("-h")) {
  console.log("Usage: node scripts/verify-weaver-v10-parity.mjs [--baseline] [--actual] [--diff] [--all] [--only id1,id2]");
  process.exit(0);
}
const onlyArg = process.argv.find((a) => a.startsWith("--only="))?.slice(7) ||
  (process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1] : "");
const selected = onlyArg
  ? V10_SCREENS.filter((s) => onlyArg.split(",").includes(s.id))
  : V10_SCREENS;

const runAll = args.has("--all") || (!args.has("--baseline") && !args.has("--actual") && !args.has("--diff"));
if (runAll || args.has("--baseline")) {
  captureBaseline(selected);
}
if (runAll || args.has("--actual")) {
  await captureActual(selected);
}
if (runAll || args.has("--diff")) {
  runDiff(selected);
}
