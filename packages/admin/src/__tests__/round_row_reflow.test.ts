import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import * as parse5 from "parse5";
import postcss from "postcss";
import { FAKE_ADMIN_JWT, createMockDom } from "./_domHarness.ts";

const [coreMod, viewsMod] = await Promise.all([
  import(new URL("../f3b3Core.js", import.meta.url).href),
  import(new URL("../f3b3Views.js", import.meta.url).href),
]);

const { STATE, defaultProdDraft } = coreMod;
const { renderAll } = viewsMod;

interface HtmlAttr {
  name: string;
  value: string;
}

interface HtmlNode {
  nodeName: string;
  tagName?: string;
  attrs?: HtmlAttr[];
  childNodes?: HtmlNode[];
}

function getAttr(node: HtmlNode, name: string): string | null {
  return node.attrs?.find((a) => a.name === name)?.value ?? null;
}

function getClasses(node: HtmlNode): Set<string> {
  return new Set((getAttr(node, "class") ?? "").split(/\s+/).filter(Boolean));
}

function collectElements(node: HtmlNode, predicate: (el: HtmlNode) => boolean, out: HtmlNode[] = []): HtmlNode[] {
  if (node.tagName && predicate(node)) out.push(node);
  for (const child of node.childNodes ?? []) collectElements(child, predicate, out);
  return out;
}

function elementChildren(node: HtmlNode): HtmlNode[] {
  return (node.childNodes ?? []).filter((c) => Boolean(c.tagName));
}

function renderProductsHtml(rounds: Array<{ text: string; videoId?: string }>): string {
  const dom = createMockDom(["appRoot"]);
  const prevEndpoint = STATE.endpointUrl;
  const prevAdminToken = STATE.adminToken;
  const prevTab = STATE.tab;
  const prevProd = STATE.prod;
  const prevAssets = STATE.studioAssets;
  try {
    STATE.endpointUrl = "http://127.0.0.1:3880/api";
    STATE.adminToken = FAKE_ADMIN_JWT;
    STATE.tab = "product";
    STATE.studioAssets = { styles: [], products: [] };
    const draft = defaultProdDraft();
    draft.parts = [{ name: "主体", rounds }];
    draft.activePartIdx = 0;
    STATE.prod = draft;
    renderAll();
    return String(dom.els.get("appRoot")?.innerHTML ?? "");
  } finally {
    STATE.endpointUrl = prevEndpoint;
    STATE.adminToken = prevAdminToken;
    STATE.tab = prevTab;
    STATE.prod = prevProd;
    STATE.studioAssets = prevAssets;
    dom.restore();
  }
}

test("round-simple-row wraps video and delete actions in .round-simple-actions and preserves DOM order and attributes", () => {
  const html = renderProductsHtml([
    { text: "R1: 环形起针 6X", videoId: "" },
    { text: "R2: 6V (12)", videoId: "" },
  ]);
  const frag = parse5.parseFragment(html) as unknown as HtmlNode;
  const rows = collectElements(frag, (el) => getClasses(el).has("round-simple-row"));
  assert.equal(rows.length, 2);

  rows.forEach((row, i) => {
    const children = elementChildren(row);
    assert.equal(children.length, 3, `row ${i} should have label, input, and .round-simple-actions`);

    const [label, input, actions] = children;
    assert.equal(label?.tagName, "span");
    assert.ok(getClasses(label).has("round-simple-label"));

    assert.equal(input?.tagName, "input");
    const inputClasses = getClasses(input);
    assert.ok(inputClasses.has("grouped-input"));
    assert.ok(inputClasses.has("f1"));
    assert.ok(inputClasses.has("min0"), "round input must include .min0 utility class");
    assert.equal(getAttr(input, "data-rd-f"), `${i}:text`);
    assert.equal(getAttr(input, "aria-label"), `第 ${i + 1} 圈钩法`);

    assert.equal(actions?.tagName, "div");
    assert.ok(getClasses(actions).has("round-simple-actions"));

    const actionButtons = elementChildren(actions);
    assert.equal(actionButtons.length, 2, "multi-round part should render video and delete buttons inside .round-simple-actions");
    const [vidBtn, delBtn] = actionButtons;
    assert.equal(vidBtn?.tagName, "button");
    assert.equal(getAttr(vidBtn, "data-open-vid-pick"), String(i));
    assert.equal(delBtn?.tagName, "button");
    assert.equal(getAttr(delBtn, "data-rd-op"), `del:${i}`);
    assert.equal(getAttr(delBtn, "aria-label"), `删除第 ${i + 1} 圈`);
  });
});

test("round-simple-row omits delete button for single-round parts while keeping .round-simple-actions wrapper", () => {
  const html = renderProductsHtml([{ text: "R1: 环形起针 6X", videoId: "" }]);
  const frag = parse5.parseFragment(html) as unknown as HtmlNode;
  const rows = collectElements(frag, (el) => getClasses(el).has("round-simple-row"));
  assert.equal(rows.length, 1);
  const firstRow = rows[0];
  assert.ok(firstRow);

  const actions = collectElements(firstRow, (el) => getClasses(el).has("round-simple-actions"));
  assert.equal(actions.length, 1);
  const firstActions = actions[0];
  assert.ok(firstActions);

  const actionButtons = elementChildren(firstActions);
  assert.equal(actionButtons.length, 1);
  const vidBtn = actionButtons[0];
  assert.ok(vidBtn);
  assert.equal(getAttr(vidBtn, "data-open-vid-pick"), "0");
  assert.equal(collectElements(firstRow, (el) => getAttr(el, "data-rd-op") !== null).length, 0);
});

test("styles.css configures responsive flexbox reflow and mobile touch targets for pattern round rows", () => {
  const cssPath = new URL("../styles.css", import.meta.url);
  const root = postcss.parse(fs.readFileSync(cssPath, "utf8"));

  const getDecls = (selector: string): Map<string, string> => {
    const map = new Map<string, string>();
    root.walkRules((rule) => {
      if (rule.parent?.type === "root" && rule.selector === selector) {
        rule.walkDecls((d) => { map.set(d.prop, d.value); });
      }
    });
    return map;
  };

  const groupedInput = getDecls(".grouped-input, .grouped-select");
  assert.equal(groupedInput.get("min-width"), "0");
  assert.equal(groupedInput.get("max-width"), "100%");

  const roundRow = getDecls(".round-simple-row");
  assert.equal(roundRow.get("flex-wrap"), "wrap");

  const roundInput = getDecls(".round-simple-row .grouped-input");
  assert.equal(roundInput.get("flex"), "1 1 160px");
  assert.equal(roundInput.get("min-width"), "0");

  const roundActions = getDecls(".round-simple-actions");
  assert.equal(roundActions.get("display"), "inline-flex");
  assert.equal(roundActions.get("align-items"), "center");
  assert.equal(roundActions.get("gap"), "8px");
  assert.equal(roundActions.get("flex-shrink"), "0");

  let mobileActionsAligned = false;
  let mobileBtnXsMinHeight = "";
  root.walkAtRules("media", (atRule) => {
    if (atRule.params.replace(/\s+/g, " ").trim() !== "(max-width: 460px)") return;
    atRule.walkRules((rule) => {
      if (rule.selector === ".round-simple-actions") {
        rule.walkDecls((d) => {
          if (d.prop === "margin-left" && d.value === "auto") mobileActionsAligned = true;
        });
      }
      if (rule.selector.split(",").map((s) => s.trim()).includes(".btn-xs")) {
        rule.walkDecls("min-height", (d) => {
          mobileBtnXsMinHeight = d.value;
        });
      }
    });
  });

  assert.equal(mobileActionsAligned, true, "@media (max-width: 460px) should align .round-simple-actions");
  assert.equal(mobileBtnXsMinHeight, "44px", "@media (max-width: 460px) should maintain 44px min-height for .btn-xs");
});
