import assert from "node:assert/strict";
import test from "node:test";
import { html, renderSafeHtml, setHtml } from "../safeHtml.js";

test("T07-1 (RT-05 runtime): html() rejects forged TemplateStringsArray objects (enumerable raw, strings === strings.raw alias, mismatched arity, non-frozen/non-string arrays)", () => {
  const untrusted = "<img src=x onerror=alert(1)>";
  const callHtmlRaw = html as unknown as (...args: unknown[]) => unknown;

  const enumerableRawForgery = Object.freeze(
    Object.assign([untrusted], { raw: Object.freeze([untrusted]) }),
  );
  assert.throws(
    () => callHtmlRaw(enumerableRawForgery),
    TypeError,
    "html() must reject forged array with enumerable .raw property",
  );

  const selfAliasArr = [untrusted];
  Object.defineProperty(selfAliasArr, "raw", {
    value: selfAliasArr,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  Object.freeze(selfAliasArr);
  assert.throws(
    () => callHtmlRaw(selfAliasArr),
    TypeError,
    "html() must reject self-aliased strings === strings.raw",
  );

  const makeNonEnumTsa = (cooked: readonly unknown[], rawArr: readonly unknown[], freezeCooked = true, freezeRaw = true) => {
    const base = [...cooked];
    const r = freezeRaw ? Object.freeze([...rawArr]) : [...rawArr];
    Object.defineProperty(base, "raw", {
      value: r,
      enumerable: false,
      writable: false,
      configurable: false,
    });
    return freezeCooked ? Object.freeze(base) : base;
  };

  assert.throws(
    () => callHtmlRaw(makeNonEnumTsa([untrusted], [untrusted], false, true)),
    TypeError,
    "html() must reject non-frozen strings array",
  );
  assert.throws(
    () => callHtmlRaw(makeNonEnumTsa([untrusted], [untrusted], true, false)),
    TypeError,
    "html() must reject non-frozen strings.raw array",
  );
  assert.throws(
    () => callHtmlRaw(makeNonEnumTsa([untrusted, ""], [untrusted])),
    TypeError,
    "html() must reject mismatched strings.length !== strings.raw.length",
  );
  assert.throws(
    () => callHtmlRaw(makeNonEnumTsa([], [])),
    TypeError,
    "html() must reject empty strings array (length 0)",
  );
  assert.throws(
    () => callHtmlRaw(makeNonEnumTsa(["<a>", "</a>"], ["<a>", "</a>"])),
    TypeError,
    "html() must reject strings.length !== values.length + 1 (missing interpolant)",
  );
  assert.throws(
    () => callHtmlRaw(makeNonEnumTsa(["<a></a>"], ["<a></a>"]), "extra"),
    TypeError,
    "html() must reject strings.length !== values.length + 1 (extra interpolant)",
  );
  assert.throws(
    () => callHtmlRaw(makeNonEnumTsa([123], ["123"])),
    TypeError,
    "html() must reject non-string elements in strings/raw",
  );
});

test("T07-2: legitimate tagged template html`...` escapes untrusted interpolants and preserves nested SafeHtml", () => {
  const payload = '<script>alert("xss")</script>';
  const badge = html`<span>${"ok & safe"}</span>`;
  const rendered = html`<div class="card">${payload}${badge}${null}${false}${undefined}${["a", "<b&>"]}</div>`;
  const out = renderSafeHtml(rendered);
  assert.equal(
    out,
    '<div class="card">&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;<span>ok &amp; safe</span>a&lt;b&amp;&gt;</div>',
  );

  const sink = { innerHTML: "" };
  setHtml(sink, rendered);
  assert.equal(sink.innerHTML, out);
});
