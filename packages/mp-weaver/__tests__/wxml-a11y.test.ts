import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

type ParsedTag = {
  name: string;
  attrs: Record<string, string>;
  line: number;
};

function collectWxmlFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectWxmlFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".wxml")) out.push(full);
  }
  return out.sort();
}

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  let i = 0;
  const n = raw.length;
  while (i < n) {
    while (i < n && /\s/.test(raw[i]!)) i++;
    if (i >= n || raw[i] === "/") break;
    const nameStart = i;
    while (i < n && !/[\s=/>]/.test(raw[i]!)) i++;
    const name = raw.slice(nameStart, i);
    if (!name) {
      i++;
      continue;
    }
    while (i < n && /\s/.test(raw[i]!)) i++;
    if (raw[i] !== "=") {
      attrs[name] = "";
      continue;
    }
    i++;
    while (i < n && /\s/.test(raw[i]!)) i++;
    const quote = raw[i];
    if (quote === '"' || quote === "'") {
      i++;
      const valStart = i;
      while (i < n && raw[i] !== quote) i++;
      attrs[name] = raw.slice(valStart, i);
      if (i < n) i++;
    } else {
      const valStart = i;
      while (i < n && !/\s/.test(raw[i]!)) i++;
      attrs[name] = raw.slice(valStart, i);
    }
  }
  return attrs;
}

function parseOpeningTags(source: string): ParsedTag[] {
  const tags: ParsedTag[] = [];
  let line = 1;
  let i = 0;
  const n = source.length;
  while (i < n) {
    if (source.startsWith("<!--", i)) {
      const end = source.indexOf("-->", i + 4);
      const stop = end === -1 ? n : end + 3;
      for (let k = i; k < stop; k++) if (source[k] === "\n") line++;
      i = stop;
      continue;
    }
    if (source[i] === "<" && /[A-Za-z]/.test(source[i + 1] || "")) {
      const startLine = line;
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_-]/.test(source[j]!)) j++;
      const name = source.slice(i + 1, j);
      const attrStart = j;
      let quote: string | null = null;
      while (j < n) {
        const ch = source[j]!;
        if (ch === "\n") line++;
        if (quote) {
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === ">") {
          break;
        }
        j++;
      }
      const attrRaw = source.slice(attrStart, j);
      tags.push({ name, attrs: parseAttributes(attrRaw), line: startLine });
      i = j + 1;
      continue;
    }
    if (source[i] === "\n") line++;
    i++;
  }
  return tags;
}

test("mp-weaver WXML a11y: no <view> or <text> tap handlers without aria-role and accessible name", () => {
  const files = [
    ...collectWxmlFiles(path.join(PKG_ROOT, "pages")),
    ...collectWxmlFiles(path.join(PKG_ROOT, "components")),
  ];
  assert.ok(files.length > 0, "Expected WXML files in packages/mp-weaver");

  const violations: string[] = [];
  const tapAttrs = ["bindtap", "catchtap", "bind:tap", "catch:tap"];

  for (const file of files) {
    const rel = path.relative(PKG_ROOT, file);
    const tags = parseOpeningTags(fs.readFileSync(file, "utf8"));
    for (const tag of tags) {
      if (tag.name !== "view" && tag.name !== "text") continue;
      const boundTap = tapAttrs.find((attr) => attr in tag.attrs);
      if (!boundTap) continue;
      const hasRole = Boolean((tag.attrs["aria-role"] || "").trim());
      const hasName = Boolean((tag.attrs["aria-label"] || "").trim() || (tag.attrs["aria-labelledby"] || "").trim());
      if (!hasRole || !hasName) {
        violations.push(`${rel}:${tag.line} <${tag.name} ${boundTap}="${tag.attrs[boundTap]}"> missing ${!hasRole ? "aria-role" : ""}${!hasRole && !hasName ? " and " : ""}${!hasName ? "aria-label/aria-labelledby" : ""}`);
      }
    }
  }

  assert.deepEqual(violations, [], `Found inaccessible tap elements:\n${violations.join("\n")}`);
});

test("mp-weaver WXML a11y: shared components registered in app.json with virtualHost, apply-shared, and 48rpx touch target", () => {
  const appJson = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "app.json"), "utf8")) as {
    usingComponents?: Record<string, string>;
  };
  const expected = ["a11y-action", "a11y-tabs", "a11y-stepper", "a11y-switch", "a11y-choice", "a11y-sheet"];
  for (const name of expected) {
    const compPath = appJson.usingComponents?.[name];
    assert.ok(compPath, `app.json usingComponents must register ${name}`);
    const dir = path.join(PKG_ROOT, compPath.replace(/^\//, ""), "..");
    const jsonCfg = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8")) as { component?: boolean };
    assert.equal(jsonCfg.component, true, `${name}/index.json must set component: true`);
    const tsSource = fs.readFileSync(path.join(dir, "index.ts"), "utf8");
    assert.match(tsSource, /virtualHost:\s*true/, `${name}/index.ts must set virtualHost: true`);
    assert.match(tsSource, /styleIsolation:\s*["']apply-shared["']/, `${name}/index.ts must set styleIsolation: "apply-shared"`);
    assert.ok(fs.existsSync(path.join(dir, "index.wxml")), `${name}/index.wxml must exist`);
    assert.ok(fs.existsSync(path.join(dir, "index.wxss")), `${name}/index.wxss must exist`);
  }

  const actionWxss = fs.readFileSync(path.join(PKG_ROOT, "components/a11y-action/index.wxss"), "utf8");
  assert.match(actionWxss, /min-height:\s*48rpx/, "a11y-action must enforce min-height: 48rpx");
  assert.match(actionWxss, /min-width:\s*48rpx/, "a11y-action must enforce min-width: 48rpx");

  const sheetWxml = fs.readFileSync(path.join(PKG_ROOT, "components/a11y-sheet/index.wxml"), "utf8");
  assert.match(sheetWxml, /aria-role="dialog"/, "a11y-sheet must expose aria-role=\"dialog\"");
  assert.match(sheetWxml, /aria-modal="true"/, "a11y-sheet must expose aria-modal=\"true\"");
});

test("mp-weaver WXML a11y: all 7 modal/popover pages use a11y-sheet and hide background content with aria-hidden", () => {
  const modalPages = [
    "pages/workbench/index.wxml",
    "pages/work/index.wxml",
    "pages/yarn/index.wxml",
    "pages/offer-detail/index.wxml",
    "pages/pattern/index.wxml",
    "pages/funnel/index.wxml",
    "pages/about/index.wxml",
  ];
  for (const rel of modalPages) {
    const src = fs.readFileSync(path.join(PKG_ROOT, rel), "utf8");
    assert.match(src, /<a11y-sheet\b/, `${rel} must use <a11y-sheet>`);
    assert.match(
      src,
      /aria-hidden=["']\{\{[^}]+\}\}["']/,
      `${rel} must bind dynamic aria-hidden="{{...}}" on background content while sheet is open`,
    );
  }
});

test("mp-weaver WXML a11y: all <a11y-*> custom component attributes use kebab-case (no uppercase letters)", () => {
  const files = [
    ...collectWxmlFiles(path.join(PKG_ROOT, "pages")),
    ...collectWxmlFiles(path.join(PKG_ROOT, "components")),
  ];
  assert.ok(files.length > 0, "Expected WXML files in packages/mp-weaver");

  const violations: string[] = [];
  for (const file of files) {
    const rel = path.relative(PKG_ROOT, file);
    const tags = parseOpeningTags(fs.readFileSync(file, "utf8"));
    for (const tag of tags) {
      if (!tag.name.startsWith("a11y-")) continue;
      for (const attrName of Object.keys(tag.attrs)) {
        if (/[A-Z]/.test(attrName)) {
          violations.push(`${rel}:${tag.line} <${tag.name}> uses non-kebab-case attribute "${attrName}"`);
        }
      }
    }
  }

  assert.deepEqual(violations, [], `Found camelCase attributes on <a11y-*> tags:\n${violations.join("\n")}`);
});
