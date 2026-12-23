import assert from "node:assert/strict";
import test from "node:test";
import { DOUDIAN_FORBIDDEN_TITLE_WORDS } from "@wxtz/shared";

const [coreMod, consoleMod] = await Promise.all([
  "../f3b3Core.js",
  "../console.js",
].map((u) => import(new URL(u, import.meta.url).href)));

const {
  FORBIDDEN_TITLE_WORDS,
  STATE,
  defaultProdDraft,
  resetSensitiveAdminState,
} = coreMod;
const { handleGlobalInput } = consoleMod;

class MockHTMLInputElement {
  id = "";
  value = "";
  checked = false;
  type = "text";
  tagName = "INPUT";
  private attrs = new Map<string, string>();
  constructor(init: Partial<Pick<MockHTMLInputElement, "id" | "value" | "checked" | "type">> = {}) {
    Object.assign(this, init);
  }
  hasAttribute(k: string) { return this.attrs.has(k); }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); }
  removeAttribute(k: string) { this.attrs.delete(k); }
}

class MockHTMLTextAreaElement extends MockHTMLInputElement {
  override tagName = "TEXTAREA";
}

class MockHTMLSelectElement extends MockHTMLInputElement {
  override tagName = "SELECT";
}

interface MockDomElement {
  id: string;
  innerHTML: string;
  textContent: string;
  value: string;
  hidden: boolean;
  disabled: boolean;
  className: string;
  open: boolean;
  setAttribute(k: string, v: string): void;
  getAttribute(k: string): string | null;
  hasAttribute(k: string): boolean;
  removeAttribute(k: string): void;
  remove(): void;
}

function installDom() {
  const els = new Map<string, MockDomElement>();
  const makeEl = (id: string): MockDomElement => {
    const attrs = new Map<string, string>();
    const el: MockDomElement = {
      id,
      innerHTML: "",
      textContent: "",
      value: "",
      hidden: false,
      disabled: false,
      className: "",
      open: false,
      setAttribute(k: string, v: string) { attrs.set(k, String(v)); },
      getAttribute(k: string) { return attrs.get(k) ?? null; },
      hasAttribute(k: string) { return attrs.has(k); },
      removeAttribute(k: string) { attrs.delete(k); },
      remove() { els.delete(id); },
    };
    els.set(id, el);
    return el;
  };
  for (const id of [
    "titleByteBadge",
    "yarnCostBadge",
    "yarnPoolGuardMount",
    "marginBarMount",
    "prodNameError",
    "btnProdPubMini",
    "btnProdPubAll",
    "btnProdDownloadXlsx",
  ]) {
    makeEl(id);
  }
  const g = globalThis as Record<string, unknown>;
  const prevDoc = g.document;
  const prevInput = g.HTMLInputElement;
  const prevTa = g.HTMLTextAreaElement;
  const prevSel = g.HTMLSelectElement;
  g.HTMLInputElement = MockHTMLInputElement;
  g.HTMLTextAreaElement = MockHTMLTextAreaElement;
  g.HTMLSelectElement = MockHTMLSelectElement;
  g.document = {
    body: makeEl("body"),
    getElementById: (id: string) => els.get(id) ?? null,
  };
  return {
    els,
    restore() {
      g.document = prevDoc;
      if (prevInput === undefined) delete g.HTMLInputElement; else g.HTMLInputElement = prevInput;
      if (prevTa === undefined) delete g.HTMLTextAreaElement; else g.HTMLTextAreaElement = prevTa;
      if (prevSel === undefined) delete g.HTMLSelectElement; else g.HTMLSelectElement = prevSel;
    },
  };
}

test("[Issue #11] FORBIDDEN_TITLE_WORDS matches shared DOUDIAN_FORBIDDEN_TITLE_WORDS including 零抽佣", () => {
  assert.deepEqual([...FORBIDDEN_TITLE_WORDS], [...DOUDIAN_FORBIDDEN_TITLE_WORDS]);
  assert.ok(FORBIDDEN_TITLE_WORDS.includes("零抽佣"));
});

test("[Issue #11] typing 零抽佣 in #inpProdTitle marks #titleByteBadge b-err and disables publish/xlsx buttons", () => {
  const dom = installDom();
  try {
    resetSensitiveAdminState();
    STATE.prod = defaultProdDraft();
    STATE.studioAssets = {
      patterns: [],
      styles: [],
      products: [],
      yarns: [{ _id: "YARN-WHITE-01", name: "奶白", unitWeightG: 50, unitCostFen: 400, status: "active" }],
    };
    STATE.prod.selectedYarns = { "YARN-WHITE-01": 20 };
    STATE.prod.yarnPoolYuan = 6;

    const inp = new MockHTMLInputElement({ id: "inpProdTitle", value: "手工钩织零抽佣泡泡花毛线挂件" });
    handleGlobalInput({ target: inp });

    const badge = dom.els.get("titleByteBadge")!;
    const pubMini = dom.els.get("btnProdPubMini")!;
    const pubAll = dom.els.get("btnProdPubAll")!;
    const dlXlsx = dom.els.get("btnProdDownloadXlsx")!;

    assert.match(badge.className, /\bb-err\b/);
    assert.equal(badge.textContent, "含禁用词：零抽佣");
    assert.equal(pubMini.disabled, true);
    assert.equal(pubAll.disabled, true);
    assert.equal(dlXlsx.disabled, true);

    inp.value = "手工钩织泡泡花毛线钥匙扣挂件";
    handleGlobalInput({ target: inp });

    assert.match(badge.className, /\bb-ok\b/);
    assert.equal(pubMini.disabled, false);
    assert.equal(pubAll.disabled, false);
    assert.equal(dlXlsx.disabled, false);
  } finally {
    dom.restore();
    resetSensitiveAdminState();
    STATE.prod = defaultProdDraft();
  }
});
