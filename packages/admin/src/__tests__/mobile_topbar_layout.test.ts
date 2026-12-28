import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import postcss from "postcss";
import type { AtRule, Root, Rule } from "postcss";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STYLES_PATH = path.resolve(__dirname, "../styles.css");

function parseStyles(): Root {
  const css = fs.readFileSync(STYLES_PATH, "utf8");
  return postcss.parse(css, { from: STYLES_PATH });
}

function getDeclarations(container: Root | AtRule, selector: string, directOnly = false): Map<string, string> {
  const decls = new Map<string, string>();
  const visitRule = (rule: Rule) => {
    if (rule.selector.trim() !== selector) return;
    rule.walkDecls((decl) => {
      decls.set(decl.prop.trim().toLowerCase(), decl.value.trim());
    });
  };
  if (directOnly) {
    for (const node of container.nodes ?? []) {
      if (node.type === "rule") visitRule(node);
    }
  } else {
    container.walkRules(visitRule);
  }
  return decls;
}

function findMediaRule(root: Root, params: string): AtRule | undefined {
  let found: AtRule | undefined;
  root.walkAtRules("media", (atRule) => {
    if (atRule.params.replace(/\s+/g, " ").trim() === params) {
      found = atRule;
    }
  });
  return found;
}

test("desktop topbar and environment capsule base rules constrain width without clipping popover", () => {
  const root = parseStyles();

  const topbarInner = getDeclarations(root, ".glass-topbar-inner", true);
  assert.equal(topbarInner.get("grid-template-columns"), "1fr auto 1fr");
  assert.equal(topbarInner.get("height"), "56px");

  const brandGroup = getDeclarations(root, ".topbar-brand-group", true);
  assert.equal(brandGroup.get("min-width"), "0");
  assert.equal(brandGroup.get("max-width"), "100%");
  assert.notEqual(brandGroup.get("display"), "contents");

  const capsuleWrap = getDeclarations(root, ".env-capsule-wrap", true);
  assert.equal(capsuleWrap.get("min-width"), "0");
  assert.equal(capsuleWrap.get("max-width"), "100%");
  assert.equal(capsuleWrap.get("flex"), "0 1 auto");
  assert.notEqual(
    capsuleWrap.get("overflow"),
    "hidden",
    ".env-capsule-wrap must not set overflow: hidden so #envCapsulePopover remains visible",
  );

  const capsule = getDeclarations(root, ".env-capsule", true);
  assert.equal(capsule.get("max-width"), "100%");
  assert.equal(capsule.get("min-width"), "24px");
  assert.equal(capsule.get("min-height"), "30px");
  assert.equal(capsule.get("overflow"), "hidden");

  const capsuleLbl = getDeclarations(root, ".env-capsule-lbl", true);
  assert.equal(capsuleLbl.get("min-width"), "0");
  assert.equal(capsuleLbl.get("overflow"), "hidden");
  assert.equal(capsuleLbl.get("text-overflow"), "ellipsis");
  assert.equal(capsuleLbl.get("white-space"), "nowrap");
});

test("@media (max-width: 760px) uses minmax(0, 1fr) auto for .glass-topbar-inner", () => {
  const root = parseStyles();
  const mq760 = findMediaRule(root, "(max-width: 760px)");
  assert.ok(mq760, "expected @media (max-width: 760px) block in styles.css");

  const topbarInner = getDeclarations(mq760, ".glass-topbar-inner");
  assert.equal(topbarInner.get("grid-template-columns"), "minmax(0, 1fr) auto");
});

test("@media (max-width: 460px) reflows topbar to two rows, anchors popover, and updates scroll-padding-block-start", () => {
  const root = parseStyles();
  const mq460 = findMediaRule(root, "(max-width: 460px)");
  assert.ok(mq460, "expected @media (max-width: 460px) block in styles.css");

  const htmlDecls = getDeclarations(mq460, "html");
  assert.equal(htmlDecls.get("scroll-padding-block-start"), "152px");

  const topbarInner = getDeclarations(mq460, ".glass-topbar-inner");
  assert.equal(topbarInner.get("grid-template-columns"), "minmax(0, 1fr)");
  assert.equal(topbarInner.get("height"), "auto");
  assert.equal(topbarInner.get("min-height"), "56px");
  assert.equal(topbarInner.get("padding"), "8px 0");
  assert.equal(topbarInner.get("row-gap"), "8px");

  const brandGroup = getDeclarations(mq460, ".topbar-brand-group");
  assert.equal(brandGroup.get("width"), "100%");
  assert.equal(brandGroup.get("gap"), "6px");
  assert.notEqual(brandGroup.get("display"), "contents");

  const actionsGroup = getDeclarations(mq460, ".topbar-actions-group");
  assert.equal(actionsGroup.get("justify-self"), "end");

  const capsule = getDeclarations(mq460, ".env-capsule");
  assert.notEqual(capsule.get("max-width"), "172px", "fixed 172px cap must be removed at max-width: 460px");
  assert.equal(capsule.get("max-width"), "100%");

  const popover = getDeclarations(mq460, ".env-popover.glass-popover");
  assert.equal(popover.get("left"), "auto");
  assert.equal(popover.get("right"), "0");
  assert.ok(
    popover.get("width")?.includes("calc(100vw - 20px)"),
    `expected popover width constrained to calc(100vw - 20px), got ${popover.get("width")}`,
  );
});
