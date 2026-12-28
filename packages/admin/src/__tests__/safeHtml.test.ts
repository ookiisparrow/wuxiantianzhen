import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as safeHtmlMod from "../safeHtml.js";
import {
  escHtml,
  html,
  isSafeHtml,
  renderSafeHtml,
  setDictEntry,
  setHtml,
  setOuterHtml,
} from "../safeHtml.js";
import type { InnerHtmlSink, OuterHtmlSink, SafeHtml } from "../safeHtml.d.ts";

interface BuildAdminDistResult {
  ok: boolean;
  outDir: string;
  releaseId: string;
  releaseDir: string;
  version: string;
  gitSha: string;
  contractEpoch: number;
  entryPath: string;
  entryBytes: number;
  keptReleases: string[];
  prunedReleases: string[];
  files: number;
  totalBytes: number;
  totalKb: number;
}

interface BuildAdminDistModule {
  buildAdminDist: (
    outDir?:
      | string
      | { outDir: string; version?: string; gitSha?: string; releaseId?: string; keepReleases?: number; builtAt?: string },
  ) => BuildAdminDistResult;
}

test("html auto-escapes untrusted XSS payloads in text and attribute interpolations", () => {
  const payload = `<script>alert(1)</script>`;
  const attrPayload = `" onmouseover="x`;
  const singleQuote = `' onclick='y&z`;

  const rendered = html`<div data-x="${attrPayload}" title="${singleQuote}">${payload}</div>`;
  assert.equal(isSafeHtml(rendered), true);
  assert.equal(
    renderSafeHtml(rendered),
    `<div data-x="&quot; onmouseover=&quot;x" title="&#39; onclick=&#39;y&amp;z">&lt;script&gt;alert(1)&lt;/script&gt;</div>`,
  );
  assert.equal(String(rendered), renderSafeHtml(rendered));
  assert.equal(escHtml(`<img src=x onerror="1">`), "&lt;img src=x onerror=&quot;1&quot;&gt;");
});

test("nested html, SafeHtml[] arrays, and null/undefined/false compose without double-escaping", () => {
  const items: SafeHtml[] = ["<a>", "b & c"].map((label) => html`<li>${label}</li>`);
  const mixed = [html`<span>ok</span>`, `<bad>`, null, undefined, false, 0, [html`<em>deep</em>`]];
  const doc = html`<ul>${items}</ul><div>${null}${undefined}${false}${0}${mixed}</div>`;

  assert.equal(
    renderSafeHtml(doc),
    "<ul><li>&lt;a&gt;</li><li>b &amp; c</li></ul><div>0<span>ok</span>&lt;bad&gt;0<em>deep</em></div>",
  );

  assert.equal("trustedHtml" in safeHtmlMod, false);
  assert.equal(Object.hasOwn(safeHtmlMod, "trustedHtml"), false);
  assert.equal(renderSafeHtml(html`<p>${html`<span class="badge">OK</span>`}</p>`), '<p><span class="badge">OK</span></p>');
});

test("setDictEntry allows dict/object/array writes and rejects DOM nodes, primitives, and dangerous keys", () => {
  const dict: Record<string, number> = {};
  setDictEntry(dict, "alpha", 42);
  assert.equal(dict.alpha, 42);

  const typedObj = { count: 1, label: "ok" };
  setDictEntry(typedObj, "count", 2);
  assert.equal(typedObj.count, 2);

  const arr: string[] = ["a"];
  setDictEntry(arr, 1, "b");
  assert.deepEqual(arr, ["a", "b"]);

  assert.throws(() => {
    setDictEntry(null as unknown as Record<string, unknown>, "a", 1);
  }, TypeError);
  assert.throws(() => {
    setDictEntry("str" as unknown as Record<string, unknown>, "a", 1);
  }, TypeError);

  for (const dangerousKey of ["__proto__", "constructor", "prototype", "innerHTML", "outerHTML", "srcdoc"]) {
    assert.throws(() => {
      setDictEntry(dict, dangerousKey, 1);
    }, TypeError);
  }

  const prevNode = (globalThis as Record<string, unknown>).Node;
  const prevElement = (globalThis as Record<string, unknown>).Element;
  class FakeNode {}
  class FakeElement extends FakeNode {}
  (globalThis as Record<string, unknown>).Node = FakeNode;
  (globalThis as Record<string, unknown>).Element = FakeElement;
  try {
    assert.throws(() => {
      setDictEntry(new FakeNode() as unknown as Record<string, unknown>, "foo", "bar");
    }, /DOM nodes/);
    assert.throws(() => {
      setDictEntry(new FakeElement() as unknown as Record<string, unknown>, "foo", "bar");
    }, /DOM nodes/);
  } finally {
    if (prevNode === undefined) delete (globalThis as Record<string, unknown>).Node;
    else (globalThis as Record<string, unknown>).Node = prevNode;
    if (prevElement === undefined) delete (globalThis as Record<string, unknown>).Element;
    else (globalThis as Record<string, unknown>).Element = prevElement;
  }
});

test("setHtml and setOuterHtml no-op on null elements, write SafeHtml, and reject raw strings at compile-time and runtime", () => {
  const innerEl: InnerHtmlSink = { innerHTML: "" };
  const outerEl: OuterHtmlSink = { outerHTML: "" };

  assert.doesNotThrow(() => setHtml(null, html`<span>ignored</span>`));
  assert.doesNotThrow(() => setHtml(undefined, html`<span>ignored</span>`));
  assert.doesNotThrow(() => setOuterHtml(null, html`<span>ignored</span>`));

  setHtml(innerEl, html`<strong>${"a < b"}</strong>`);
  assert.equal(innerEl.innerHTML, "<strong>a &lt; b</strong>");

  setOuterHtml(outerEl, html`<section>${"x > y"}</section>`);
  assert.equal(outerEl.outerHTML, "<section>x &gt; y</section>");

  // Compile-time proof: passing a raw string to setHtml / setOuterHtml must fail tsc,
  // and at runtime both sinks also fail closed with TypeError.
  assert.throws(() => {
    // @ts-expect-error raw string is not assignable to SafeHtml
    setHtml(innerEl, "raw string");
  }, TypeError);

  assert.throws(() => {
    // @ts-expect-error raw string is not assignable to SafeHtml
    setOuterHtml(outerEl, "raw string");
  }, TypeError);

  assert.throws(() => {
    // @ts-expect-error raw string is not assignable to SafeHtml
    renderSafeHtml("raw string");
  }, TypeError);

  assert.equal(innerEl.innerHTML, "<strong>a &lt; b</strong>");
  assert.equal(outerEl.outerHTML, "<section>x &gt; y</section>");
});

test("buildAdminDist outputs versioned immutable release dir, <=2KiB entry, release.json, and prunes beyond 5 releases", async () => {
  const scriptPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../scripts/build-admin-dist.mjs");
  const { buildAdminDist } = (await import(pathToFileURL(scriptPath).href)) as BuildAdminDistModule;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-admin-dist-safehtml-"));
  try {
    const res = buildAdminDist({ outDir: tmpDir, version: "1.1.0", gitSha: "abc1234def5678" });
    assert.equal(res.ok, true);
    assert.equal(res.releaseId, "1.1.0-abc1234");
    assert.ok(res.entryBytes > 0 && res.entryBytes <= 2048, `top entry must be <= 2048B, got ${res.entryBytes}`);
    assert.equal(fs.existsSync(path.join(tmpDir, "src")), false, "top-level src/ must not exist");

    const topIndex = fs.readFileSync(path.join(tmpDir, "index.html"), "utf8");
    assert.match(topIndex, /\.\/releases\/1\.1\.0-abc1234\/index\.html/);
    assert.match(topIndex, /no-cache/);
    const relMeta = JSON.parse(fs.readFileSync(path.join(tmpDir, "release.json"), "utf8")) as Record<string, unknown>;
    assert.equal(relMeta.version, "1.1.0");
    assert.equal(relMeta.gitSha, "abc1234def5678");
    assert.equal(typeof relMeta.contractEpoch, "number");
    assert.equal(relMeta.releaseId, "1.1.0-abc1234");

    const copiedSafeHtml = path.join(res.releaseDir, "src/safeHtml.js");
    assert.equal(fs.existsSync(copiedSafeHtml), true, "versioned dist must include src/safeHtml.js");
    assert.equal(fs.existsSync(path.join(res.releaseDir, "src/safeHtml.d.ts")), false, "dist must exclude .d.ts");
    assert.equal(fs.existsSync(path.join(res.releaseDir, "src/adminTypes.d.ts")), false, "dist must exclude .d.ts");
    assert.equal(fs.existsSync(path.join(res.releaseDir, "index.html")), true, "versioned dist must include index.html");
    const copiedMod = (await import(pathToFileURL(copiedSafeHtml).href)) as Record<string, unknown>;
    assert.equal(typeof copiedMod.setHtml, "function");
    assert.equal(typeof copiedMod.html, "function");
    assert.equal(typeof copiedMod.setDictEntry, "function");
    assert.equal("trustedHtml" in copiedMod, false);

    // Build 5 more releases to verify pruning keeps at most 5 historical dirs
    for (let i = 1; i <= 5; i += 1) {
      const sha = `000000${i}`;
      const r = buildAdminDist({ outDir: tmpDir, version: "1.1.0", gitSha: sha, keepReleases: 5 });
      const dirTime = new Date(Date.now() + i * 2000);
      fs.utimesSync(r.releaseDir, dirTime, dirTime);
    }
    const remaining = fs.readdirSync(path.join(tmpDir, "releases")).filter((n) => !n.startsWith("."));
    assert.equal(remaining.length, 5);
    assert.equal(remaining.includes("1.1.0-abc1234"), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
