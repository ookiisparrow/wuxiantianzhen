import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractRequiredTemplateSections, validatePrMetadata } from "../../check-pr-metadata.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const TEMPLATE_TEXT = fs.readFileSync(path.join(ROOT, ".github/PULL_REQUEST_TEMPLATE.md"), "utf8");

test("check-pr-metadata derives required sections directly from .github/PULL_REQUEST_TEMPLATE.md", () => {
  const sections = extractRequiredTemplateSections(TEMPLATE_TEXT);
  assert.deepEqual(sections, ["Why", "What changed", "Scope", "Blast Radius", "Verification"]);
});

test("check-pr-metadata rejects real past PR #28, #29, and #30 bodies that skipped template sections", () => {
  const realPr28 = {
    title: "feat(cloud,scripts): Blueprint 3.1 (PR-00, PR-01a~01d)",
    body: "## Summary\n\nImplements Section 3.1.\n\n### Verification\n- npm run verify passed.",
  };
  const realPr29 = {
    title: "fix(cloud,scripts): address PR #28 review:ai blockers and warnings",
    body: "## Summary\n\nFollow-up hardening addressing 2 blockers and 3 warnings.",
  };
  const realPr30 = {
    title: "fix(cloud,scripts): close all 4 PR #29 adversarial review gaps",
    body: "## Summary\n\nFixes all 4 concrete findings from the post-PR #29 adversarial audit.",
  };

  for (const [label, pr] of [
    ["PR #28", realPr28],
    ["PR #29", realPr29],
    ["PR #30", realPr30],
  ]) {
    const res = validatePrMetadata({ ...pr, templateText: TEMPLATE_TEXT });
    assert.equal(res.ok, false, `${label} must fail metadata gate`);
    assert.ok(
      res.errors.some((e) => e.includes(".github/PULL_REQUEST_TEMPLATE.md") && e.includes("## Why")),
      `${label} error must cite .github/PULL_REQUEST_TEMPLATE.md and missing ## Why, got: ${res.errors.join("; ")}`,
    );
  }
});

test("check-pr-metadata rejects verbatim unfilled template and non-Conventional titles", () => {
  const blankRes = validatePrMetadata({
    title: "fix(scripts): valid title",
    body: TEMPLATE_TEXT,
    templateText: TEMPLATE_TEXT,
  });
  assert.equal(blankRes.ok, false);
  assert.ok(
    blankRes.errors.some((e) => e.includes("empty/unfilled") && e.includes("## Why") && e.includes("## Verification")),
    `Expected empty/unfilled errors, got: ${blankRes.errors.join("; ")}`,
  );

  const badTitle = validatePrMetadata({
    title: "Update build-cloud pruner",
    body: [
      "## Why",
      "Fix escaped specifier bypass.",
      "## What changed",
      "- Switch scanner to lexJsTs codeOnly.",
      "## Scope",
      "- scripts/build-cloud.mjs",
      "## Blast Radius",
      "- Risk level & affected callers/contracts/schemas: low",
      "- Rollback: git revert <sha>",
      "## Verification",
      "- [x] `./scripts/with-node.sh npm run verify` (all 12 gates green)",
    ].join("\n"),
    templateText: TEMPLATE_TEXT,
  });
  assert.equal(badTitle.ok, false);
  assert.ok(badTitle.errors.some((e) => e.includes("Conventional Commits")));
});

test("check-pr-metadata passes on compliant Conventional PR title and filled template body", () => {
  const res = validatePrMetadata({
    title: "fix(scripts): fail closed on backslash-escaped import specifiers in build-cloud",
    body: [
      "## Why",
      "PR #30 left an edge gap on escaped specifiers.",
      "",
      "## What changed",
      "- Replaced ad-hoc regexes with lexJsTs codeOnly scanner.",
      "",
      "## Scope",
      "- scripts/build-cloud.mjs and tests only.",
      "",
      "## Blast Radius",
      "- Risk level & affected callers/contracts/schemas: low, build-time only.",
      "- Rollback: `git revert 154d867`.",
      "",
      "## Verification",
      "- [x] `./scripts/with-node.sh npm run verify` (all 12 gates green)",
      "- [x] Evidence / logs: 12/12 gates passed in 116.4s",
    ].join("\n"),
    templateText: TEMPLATE_TEXT,
  });
  assert.deepEqual(res.errors, []);
  assert.equal(res.ok, true);
});

test("CI workflow runs scripts/check-pr-metadata.mjs on pull_request events", () => {
  const workflow = fs.readFileSync(path.join(ROOT, ".github/workflows/verify.yml"), "utf8");
  assert.match(workflow, /if:\s*github\.event_name\s*==\s*'pull_request'/);
  assert.match(workflow, /node scripts\/check-pr-metadata\.mjs/);
});
