import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../..");
const WEAVER_COMP_DIR = path.join(ROOT, "packages/mp-weaver/components/form-field");
const BUYER_COMP_DIR = path.join(ROOT, "packages/mp-buyer/components/form-field");

interface CapturedComponentDef {
  options?: Record<string, unknown>;
  properties?: Record<string, { type: unknown; value?: unknown }>;
  data?: Record<string, unknown>;
  lifetimes?: { attached?: () => void };
  observers?: Record<string, (...args: unknown[]) => void>;
  methods?: Record<string, (...args: unknown[]) => void>;
}

async function loadFormFieldComponentDef(): Promise<CapturedComponentDef> {
  const g = globalThis as Record<string, unknown>;
  const prevComponent = g.Component;
  let captured: CapturedComponentDef | null = null;
  g.Component = (def: CapturedComponentDef) => {
    captured = def;
  };
  try {
    const modUrl = `${pathToFileURL(path.join(WEAVER_COMP_DIR, "index.ts")).href}?t=${Date.now()}`;
    await import(modUrl);
  } finally {
    if (prevComponent === undefined) delete g.Component;
    else g.Component = prevComponent;
  }
  assert.ok(captured, "form-field/index.ts must register via Component()");
  return captured;
}

function mountFormField(def: CapturedComponentDef, initialProps: Record<string, unknown> = {}) {
  const props: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(def.properties ?? {})) {
    props[key] = Array.isArray(spec.value) ? [...spec.value] : spec.value;
  }
  Object.assign(props, initialProps);

  const data: Record<string, unknown> = { ...(def.data ?? {}), ...props };
  const events: Array<{ name: string; detail: Record<string, unknown> }> = [];
  const methods = def.methods ?? {};

  const inst: Record<string, unknown> = {
    properties: props,
    data,
    setData(patch: Record<string, unknown>) {
      Object.assign(data, patch);
    },
    triggerEvent(name: string, detail: Record<string, unknown> = {}) {
      events.push({ name, detail });
    },
  };
  for (const [mName, fn] of Object.entries(methods)) {
    inst[mName] = fn.bind(inst);
  }

  def.lifetimes?.attached?.call(inst);

  const updateProps = (patch: Record<string, unknown>) => {
    Object.assign(props, patch);
    Object.assign(data, patch);
    for (const [keyList, obsFn] of Object.entries(def.observers ?? {})) {
      const watched = keyList.split(",").map((s) => s.trim());
      if (watched.some((k) => Object.prototype.hasOwnProperty.call(patch, k))) {
        obsFn.call(inst);
      }
    }
  };

  return { inst, data, props, events, updateProps };
}

test("form-field runtime: computes accessible IDs, dynamic aria-label, aria-describedby, status classes, and forwards events", async () => {
  const def = await loadFormFieldComponentDef();
  assert.equal(def.options?.styleIsolation, "apply-shared");

  // 1. Single-line input with hint + error reactivity (bankCardNo scenario)
  const bankField = mountFormField(def, {
    controlId: "bankCardNo",
    field: "bankCardNo",
    label: "本人储蓄卡卡号",
    inputType: "number",
  });
  assert.equal(bankField.data.resolvedControlId, "bankCardNo");
  assert.equal(bankField.data.labelId, "bankCardNo-label");
  assert.equal(bankField.data.resolvedAriaLabel, "本人储蓄卡卡号");
  assert.equal(bankField.data.describedBy, "");

  bankField.updateProps({ hint: "已识别：中国农业银行储蓄卡" });
  assert.equal(bankField.data.describedBy, "bankCardNo-hint");

  bankField.updateProps({ error: "请填写完整的储蓄卡卡号（16 到 19 位数字）" });
  assert.equal(bankField.data.describedBy, "bankCardNo-hint bankCardNo-error");

  (bankField.inst.onNativeInput as (e: unknown) => void)({ detail: { value: "6228480400123456789" } });
  assert.deepEqual(bankField.events.at(-1), {
    name: "input",
    detail: { value: "6228480400123456789", field: "bankCardNo" },
  });

  (bankField.inst.onNativeConfirm as (e: unknown) => void)({ detail: { value: "6228480400123456789" } });
  assert.deepEqual(bankField.events.at(-1), {
    name: "confirm",
    detail: { value: "6228480400123456789", field: "bankCardNo" },
  });

  // 2. Region picker combines label and selection summary and forwards change payload
  const regionField = mountFormField(def, {
    mode: "region",
    controlId: "region",
    field: "region",
    label: "所在省市区",
    regionDisplay: "浙江省 杭州市 西湖区",
  });
  assert.equal(regionField.data.resolvedAriaLabel, "所在省市区，当前选择 浙江省 杭州市 西湖区");

  regionField.updateProps({ regionDisplay: "江苏省 苏州市 工业园区" });
  assert.equal(regionField.data.resolvedAriaLabel, "所在省市区，当前选择 江苏省 苏州市 工业园区");

  (regionField.inst.onNativeChange as (e: unknown) => void)({ detail: { value: ["江苏省", "苏州市", "工业园区"] } });
  assert.deepEqual(regionField.events.at(-1), {
    name: "change",
    detail: { value: ["江苏省", "苏州市", "工业园区"], field: "region" },
  });

  // 3. Dynamic label updates (funnel nameLabel & tickets voiceAvailable)
  const dynamicField = mountFormField(def, {
    controlId: "content",
    field: "content",
    label: "或打字补充（选填）",
  });
  assert.equal(dynamicField.data.resolvedAriaLabel, "或打字补充（选填）");
  dynamicField.updateProps({ label: "写下遇到的问题" });
  assert.equal(dynamicField.data.resolvedAriaLabel, "写下遇到的问题");

  // 4. Status banner mode resolves alert/ok classes
  const errBanner = mountFormField(def, { mode: "status", statusTone: "error", statusText: "请填写姓名" });
  assert.equal(errBanner.data.resolvedStatusClass, "inline-err");

  const okBanner = mountFormField(def, { mode: "status", statusTone: "ok", statusText: "地址已保存" });
  assert.equal(okBanner.data.resolvedStatusClass, "inline-ok");

  const buyerBanner = mountFormField(def, { mode: "status", statusTone: "error", statusClass: "err-note", statusText: "编号无效" });
  assert.equal(buyerBanner.data.resolvedStatusClass, "err-note");
});

test("form-field mirror parity & template accessibility contract across mp-weaver and mp-buyer", () => {
  const files = ["index.json", "index.wxml", "index.wxss", "index.ts"];
  for (const file of files) {
    const weaverContent = fs.readFileSync(path.join(WEAVER_COMP_DIR, file), "utf8");
    const buyerContent = fs.readFileSync(path.join(BUYER_COMP_DIR, file), "utf8");
    assert.equal(buyerContent, weaverContent, `mp-buyer/components/form-field/${file} must stay identical to mp-weaver`);
  }

  const json = JSON.parse(fs.readFileSync(path.join(WEAVER_COMP_DIR, "index.json"), "utf8")) as Record<string, unknown>;
  assert.equal(json.component, true);
  assert.equal(json.styleIsolation, "apply-shared");

  const wxml = fs.readFileSync(path.join(WEAVER_COMP_DIR, "index.wxml"), "utf8");
  assert.doesNotMatch(wxml, /<slot\b/, "form-field must keep native controls in the same shadow tree as <label>, not in <slot>");
  assert.match(wxml, /<label\s+id="\{\{labelId\}\}"\s+for="\{\{resolvedControlId\}\}"/);

  for (const tag of ["input", "textarea", "picker"]) {
    const match = wxml.match(new RegExp(`<${tag}\\b[\\s\\S]*?(?:/>|>)`));
    assert.ok(match, `form-field/index.wxml must render <${tag}>`);
    const tagMarkup = match[0];
    assert.match(tagMarkup, /id="\{\{resolvedControlId\}\}"/, `<${tag}> must bind id="{{resolvedControlId}}"`);
    assert.match(tagMarkup, /aria-label="\{\{resolvedAriaLabel\}\}"/, `<${tag}> must bind aria-label`);
    assert.match(tagMarkup, /aria-labelledby="\{\{labelId\}\}"/, `<${tag}> must bind aria-labelledby`);
    assert.match(tagMarkup, /aria-describedby="\{\{describedBy\}\}"/, `<${tag}> must bind aria-describedby`);
  }

  assert.match(wxml, /aria-role="\{\{statusTone === 'ok' \? 'status' : 'alert'\}\}"/);
  assert.match(wxml, /aria-role="alert"/);
  assert.match(wxml, /aria-live="polite"/);
});

test("all 7 mini program pages replace all 20 form controls with form-field and expose live regions for status/errors", () => {
  const pages: ReadonlyArray<{ rel: string; expectedControls: number }> = [
    { rel: "packages/mp-weaver/pages/address/index", expectedControls: 4 },
    { rel: "packages/mp-weaver/pages/bank-card/index", expectedControls: 3 },
    { rel: "packages/mp-weaver/pages/funnel/index", expectedControls: 6 },
    { rel: "packages/mp-weaver/pages/reviewer-login/index", expectedControls: 2 },
    { rel: "packages/mp-weaver/pages/submit/index", expectedControls: 3 },
    { rel: "packages/mp-weaver/pages/tickets/index", expectedControls: 1 },
    { rel: "packages/mp-buyer/pages/passport/index", expectedControls: 1 },
  ];

  let totalControls = 0;
  for (const page of pages) {
    const jsonPath = path.join(ROOT, `${page.rel}.json`);
    const wxmlPath = path.join(ROOT, `${page.rel}.wxml`);
    const pageJson = JSON.parse(fs.readFileSync(jsonPath, "utf8")) as { usingComponents?: Record<string, string> };
    assert.equal(
      pageJson.usingComponents?.["form-field"],
      "/components/form-field/index",
      `${page.rel}.json must register form-field in usingComponents`,
    );

    const wxml = fs.readFileSync(wxmlPath, "utf8");
    assert.doesNotMatch(wxml, /<(?:input|textarea|picker)\b/, `${page.rel}.wxml must not contain raw unlabeled input/textarea/picker controls`);
    assert.doesNotMatch(
      wxml,
      /<view[^>]*class="[^"]*\b(?:inline-err|inline-ok|err-note)\b[^"]*"(?![^>]*aria-live="polite")/,
      `${page.rel}.wxml must not contain raw inline-err/inline-ok/err-note banners without live-region semantics`,
    );

    const formFieldTags = [...wxml.matchAll(/<form-field\b([\s\S]*?)\/>/g)].map((m) => m[1] ?? "");
    const controlTags = formFieldTags.filter((attrs) => !/\bmode="status"/.test(attrs));
    assert.equal(
      controlTags.length,
      page.expectedControls,
      `${page.rel}.wxml expected ${page.expectedControls} form-field controls, found ${controlTags.length}`,
    );

    for (const attrs of controlTags) {
      assert.match(attrs, /\bcontrol-id="[^"]+"/, `${page.rel}.wxml form-field control must specify non-empty control-id`);
      assert.match(attrs, /\blabel="[^"]+"/, `${page.rel}.wxml form-field control must specify non-empty label`);
    }
    totalControls += controlTags.length;
  }

  assert.equal(totalControls, 20, "All 20 form controls across the 7 pages must be covered");
});
