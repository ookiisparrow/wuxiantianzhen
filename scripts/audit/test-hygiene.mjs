#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { lineNumberAtOffset, parseJsTsAst, unwrapAstExpr, walkAst } from "./js-lexer.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export const TEST_DIRS = Object.freeze([
  "packages/shared/src/__tests__",
  "packages/cloud/src/__tests__",
  "packages/admin/src/__tests__",
  "packages/workstation/src/__tests__",
  "packages/mp-weaver/src/__tests__",
  "packages/mp-buyer/src/__tests__",
  "packages/mp-weaver/__tests__",
  "packages/mp-buyer/__tests__",
  "scripts/lint/__tests__",
  "scripts/hooks/__tests__",
  "scripts/audit/__tests__",
]);

export const REPRO_DIRS = Object.freeze(TEST_DIRS.map((d) => d.replace(/\/__tests__$/, "/__repro__")));
export const CANONICAL_TEST_DIR_SET = new Set(TEST_DIRS);
export const CANONICAL_REPRO_DIR_SET = new Set(REPRO_DIRS);
export const EXACT_SYNCED_GENERATED_FILES = Object.freeze([
  "packages/admin/src/sharedDoudianRules.js",
  "packages/admin/src/sharedDoudianRules.d.ts",
  "packages/admin/src/sharedDoudianCsvParse.js",
  "packages/admin/src/sharedDoudianCsvParse.d.ts",
  "packages/workstation/src/ego/sharedRulesSnippet.ts",
  "packages/mp-weaver/utils/sharedPrimitives.ts",
  "packages/mp-buyer/utils/sharedPrimitives.ts",
]);
export const EXACT_SYNCED_GENERATED_FILE_SET = new Set(EXACT_SYNCED_GENERATED_FILES);
export const SRC_SCOPED_PACKAGES = Object.freeze(["shared", "cloud", "workstation", "admin"]);
export const SRC_SCOPED_PACKAGE_SET = new Set(SRC_SCOPED_PACKAGES);

const EXACT_SELF_TEST_FILE = "packages/cloud/src/__tests__/architecture-guards.test.ts";

const BAD_STATUS_QUO_PATTERNS = Object.freeze([
  { id: "skipped_marker", re: /\/\/\s*SKIPPED\s*:/, label: "SKIPPED comment marker" },
  { id: "characterization_only", re: /只做当前行为刻画|当前行为刻画|不断言[“"'「]?应当/, label: "characterization-only bad-state test" },
  { id: "characterization_title", re: /\b(?:test|it|describe|suite)\s*\(\s*["'`][^"'`]*characterization\s*:/i, label: "characterization test title" },
  { id: "fixture_status_quo_tag", re: /\[FIXTURE\/现状\]|\[BLOCKED_EXTERNAL\]/, label: "bad-status-quo [FIXTURE/现状] or [BLOCKED_EXTERNAL] marker" },
  { id: "unasserted_observation", re: /未断言拒绝|产品选择[，,]\s*未断言/, label: "observation test explicitly omitting refusal assertion" },
  { id: "observation_title", re: /\b(?:test|it)\s*\(\s*["'`][^"'`]*观察[：:]/, label: "observation-only test title" },
  { id: "partial_fix_title", re: /\b(?:test|it)\s*\(\s*["'`][^"'`]*局部修复验证/, label: "partial-fix-only green test title" },
  { id: "current_broken_title", re: /\b(?:test|it)\s*\(\s*["'`][^"'`]*(?:目前无法|当前\s*checked\s*=\s*0|不被\s*\w+\s*重试|无轨迹订阅\/主动查单)/, label: "broken-status-quo test title in __tests__/" },
  { id: "assert_current_bug", re: /assert\.[A-Za-z]+\([^;\n]*["'`][^"'`]*当前实现(?:把|直接|仍)/, label: "assertion cementing broken current implementation" },
]);

const HELPER_NAME_RE = /^(?:assert[A-Z]\w*|expect[A-Z]\w*|verify[A-Z]\w*|check[A-Z]\w*|run[A-Z]\w*Test\w*|test[A-Z]\w*)$/;
const SKIP_OPT_KEYS = new Set(["skip", "todo", "only"]);
const TRIVIAL_ASSERT_METHODS = new Set([
  "ok", "equal", "strictEqual", "deepEqual", "deepStrictEqual",
  "notEqual", "notStrictEqual", "notDeepEqual", "notDeepStrictEqual",
]);
const NODE_TEST_SKIP_METHODS = new Set(["skip", "todo", "only"]);
const NODE_TEST_MEMBER_FNS = new Set(["test", "it", "describe", "suite"]);

export function walkTestFiles(rootDir = ROOT) {
  const out = [];
  const walk = (absDir) => {
    if (!fs.existsSync(absDir)) return;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
      const full = path.join(absDir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && /\.test\.(?:[cm]?[tj]s|[tj]sx)$/.test(entry.name)) out.push(full);
    }
  };
  for (const relDir of TEST_DIRS) walk(path.join(rootDir, relDir));
  return out.sort();
}

function unwrapExpr(node) {
  let cur = unwrapAstExpr(node).node;
  while (cur?.type === "ChainExpression") cur = unwrapAstExpr(cur.expression).node;
  return cur;
}

function isFnNode(node) {
  return node?.type === "ArrowFunctionExpression" || node?.type === "FunctionExpression" || node?.type === "FunctionDeclaration";
}

function getPropKeyName(prop) {
  if (!prop || prop.type !== "Property") return null;
  if (!prop.computed && prop.key?.type === "Identifier") return prop.key.name;
  if (prop.key?.type === "Literal" && typeof prop.key.value === "string") return prop.key.value;
  return null;
}

function getMemberPropName(member) {
  if (!member || member.type !== "MemberExpression") return null;
  if (!member.computed && member.property?.type === "Identifier") return member.property.name;
  if (member.computed && member.property?.type === "Literal" && typeof member.property.value === "string") return member.property.value;
  return null;
}

function extractNodeTestAliasesAst(program) {
  const leafTestFns = new Set(["test", "it"]);
  const suiteFns = new Set(["describe", "suite"]);
  const forbiddenDirectFns = new Set();
  const namespaceIds = new Set();

  for (const stmt of program.body ?? []) {
    if (stmt.type !== "ImportDeclaration" || stmt.source?.value !== "node:test" || stmt.importKind === "type") continue;
    for (const spec of stmt.specifiers ?? []) {
      if (spec.type === "ImportNamespaceSpecifier" && spec.local?.name) {
        namespaceIds.add(spec.local.name);
      } else if (spec.type === "ImportDefaultSpecifier" && spec.local?.name) {
        leafTestFns.add(spec.local.name);
      } else if (spec.type === "ImportSpecifier" && spec.importKind !== "type") {
        const imported = spec.imported?.type === "Identifier" ? spec.imported.name : spec.imported?.value;
        const local = spec.local?.name ?? imported;
        if (imported === "test" || imported === "it") leafTestFns.add(local);
        else if (imported === "describe" || imported === "suite") suiteFns.add(local);
        else if (NODE_TEST_SKIP_METHODS.has(imported)) forbiddenDirectFns.add(local);
      }
    }
  }
  return { testFns: new Set([...leafTestFns, ...suiteFns]), suiteFns, forbiddenDirectFns, namespaceIds };
}

function isFalsyOptionValue(node) {
  const cur = unwrapExpr(node);
  if (!cur) return false;
  if (cur.type === "Literal") return cur.value === false || cur.value === null || cur.value === 0;
  return cur.type === "Identifier" && cur.name === "undefined";
}

function getTruthySkipOptionKeys(objNode) {
  const hits = [];
  if (!objNode || objNode.type !== "ObjectExpression") return hits;
  for (const prop of objNode.properties ?? []) {
    const key = getPropKeyName(prop);
    if (!key || !SKIP_OPT_KEYS.has(key)) continue;
    if (prop.shorthand || !isFalsyOptionValue(prop.value)) hits.push(key);
  }
  return hits;
}

function findTruthyOptionVarsAst(program) {
  const badVars = new Set();
  walkAst(program, (node) => {
    if (node.type === "VariableDeclarator" && node.id?.type === "Identifier" && node.init) {
      const init = unwrapExpr(node.init);
      if (init?.type === "ObjectExpression" && getTruthySkipOptionKeys(init).length > 0) {
        badVars.add(node.id.name);
      }
    }
  });
  return badVars;
}

function findLocalFunctionDefsAst(program) {
  const defs = new Map();
  const addDef = (name, fnNode) => {
    if (!defs.has(name)) defs.set(name, []);
    defs.get(name).push(fnNode);
  };
  walkAst(program, (node) => {
    if (node.type === "FunctionDeclaration" && node.id?.name) addDef(node.id.name, node);
    else if (node.type === "VariableDeclarator" && node.id?.type === "Identifier" && node.init) {
      const init = unwrapExpr(node.init);
      if (isFnNode(init)) addDef(node.id.name, init);
    }
  });
  return defs;
}

function matchTestCallTarget(callNode, testFns, suiteFns, namespaceIds, extraCtx = null) {
  const callee = unwrapExpr(callNode.callee);
  if (!callee) return null;
  if (callee.type === "Identifier") {
    if (testFns.has(callee.name)) return { label: callee.name, isSuite: suiteFns.has(callee.name) };
    if (extraCtx?.directSubtests.has(callee.name)) return { label: callee.name, isSuite: false };
    return null;
  }
  if (callee.type === "MemberExpression" && callee.object?.type === "Identifier") {
    const prop = getMemberPropName(callee);
    if (!prop || !NODE_TEST_MEMBER_FNS.has(prop)) return null;
    if (namespaceIds.has(callee.object.name) || extraCtx?.ctxNames.has(callee.object.name)) {
      return { label: `${callee.object.name}.${prop}`, isSuite: prop === "describe" || prop === "suite" };
    }
  }
  return null;
}

function fnBodyContainsDirectTestCall(node, matcher) {
  let found = false;
  walkAst(node, (n) => {
    if (found) return false;
    if (n.type === "CallExpression" && matcher(n)) {
      found = true;
      return false;
    }
  });
  return found;
}

function findTestRegisteringHelpersAst(localFnDefs, testFns, suiteFns, namespaceIds) {
  const registering = new Set();
  const baseMatcher = (n) => matchTestCallTarget(n, testFns, suiteFns, namespaceIds) !== null;
  for (const [name, fns] of localFnDefs.entries()) {
    if (fns.some((fn) => fnBodyContainsDirectTestCall(fn.body, baseMatcher))) registering.add(name);
  }
  let changed = true;
  while (changed && registering.size > 0) {
    changed = false;
    const helperMatcher = (n) => {
      const c = unwrapExpr(n.callee);
      return c?.type === "Identifier" && registering.has(c.name);
    };
    for (const [name, fns] of localFnDefs.entries()) {
      if (registering.has(name)) continue;
      if (fns.some((fn) => fnBodyContainsDirectTestCall(fn.body, helperMatcher))) {
        registering.add(name);
        changed = true;
      }
    }
  }
  return registering;
}

function parseConstantLiteralAst(node) {
  const cur = unwrapExpr(node);
  if (!cur) return null;
  if (cur.type === "Literal") {
    if (typeof cur.value === "boolean") return { kind: "boolean", value: cur.value, truthy: cur.value };
    if (cur.value === null) return { kind: "null", value: null, truthy: false };
    if (typeof cur.value === "number") return { kind: "number", value: cur.value, truthy: cur.value !== 0 && !Number.isNaN(cur.value) };
    if (typeof cur.value === "string") return { kind: "string", value: cur.value, truthy: cur.value.length > 0 };
    return null;
  }
  if (cur.type === "Identifier" && cur.name === "undefined") return { kind: "undefined", value: undefined, truthy: false };
  if (cur.type === "UnaryExpression" && cur.operator === "!") {
    const inner = parseConstantLiteralAst(cur.argument);
    return inner ? { kind: "boolean", value: !inner.truthy, truthy: !inner.truthy } : null;
  }
  if (cur.type === "UnaryExpression" && cur.operator === "-") {
    const inner = parseConstantLiteralAst(cur.argument);
    return inner?.kind === "number" ? { kind: "number", value: -inner.value, truthy: -inner.value !== 0 } : null;
  }
  if (cur.type === "TemplateLiteral" && (cur.expressions ?? []).length === 0 && (cur.quasis ?? []).length === 1) {
    const cooked = cur.quasis[0]?.value?.cooked;
    return typeof cooked === "string" ? { kind: "string", value: cooked, truthy: cooked.length > 0 } : null;
  }
  if (cur.type === "ArrayExpression" && (cur.elements ?? []).length === 0) return { kind: "empty_array", value: "[]", truthy: true };
  if (cur.type === "ObjectExpression" && (cur.properties ?? []).length === 0) return { kind: "empty_object", value: "{}", truthy: true };
  return null;
}

function isTriviallyTrueAssertionAst(method, args) {
  if (!args || args.length === 0) return false;
  if (!method || method === "ok") {
    const lit = parseConstantLiteralAst(args[0]);
    if (lit?.truthy) return true;
    const first = unwrapExpr(args[0]);
    if (first?.type === "BinaryExpression" && ["===", "!==", "==", "!="].includes(first.operator)) {
      const l = parseConstantLiteralAst(first.left);
      const r = parseConstantLiteralAst(first.right);
      if (l && r && l.kind === r.kind) {
        const same = Object.is(l.value, r.value);
        if ((first.operator === "===" || first.operator === "==") && same) return true;
        if ((first.operator === "!==" || first.operator === "!=") && !same) return true;
      }
    }
    return false;
  }
  if (args.length < 2) return false;
  const l = parseConstantLiteralAst(args[0]);
  const r = parseConstantLiteralAst(args[1]);
  if (!l || !r || l.kind !== r.kind) return false;
  const isEmptyContainer = l.kind === "empty_array" || l.kind === "empty_object";
  const same = Object.is(l.value, r.value);
  if (method === "equal" || method === "strictEqual") return !isEmptyContainer && same;
  if (method === "deepEqual" || method === "deepStrictEqual") return same;
  if (method === "notEqual" || method === "notStrictEqual") return !isEmptyContainer && !same;
  if (method === "notDeepEqual" || method === "notDeepStrictEqual") return !same;
  return false;
}

function bodyGuaranteesAssertionAst(node, localFnDefs, visited = new Set()) {
  if (!node) return false;
  if (node.type === "IfStatement") {
    if (!node.alternate) return false;
    const branchOk = (b) =>
      bodyGuaranteesThrowOrAssertionAst(b, localFnDefs, new Set(visited));
    return branchOk(node.consequent) && branchOk(node.alternate);
  }
  if (node.type === "CallExpression") {
    const callee = unwrapExpr(node.callee);
    if (callee?.type === "Identifier") {
      if (callee.name === "assert" || callee.name === "expect") return true;
      if (HELPER_NAME_RE.test(callee.name)) {
        const defs = localFnDefs.get(callee.name);
        if (!defs || defs.length === 0) return true;
        if (visited.has(callee.name)) return false;
        visited.add(callee.name);
        if (defs.some((fn) => bodyGuaranteesThrowOrAssertionAst(fn.body, localFnDefs, new Set(visited)))) return true;
      }
    } else if (callee?.type === "MemberExpression") {
      const prop = getMemberPropName(callee);
      if (callee.object?.type === "Identifier" && (callee.object.name === "assert" || callee.object.name === "expect")) return true;
      if (prop === "assert" || prop === "expect") return true;
      if (bodyGuaranteesAssertionAst(callee.object, localFnDefs, visited)) return true;
    }
    return (node.arguments ?? []).some((a) => bodyGuaranteesAssertionAst(a, localFnDefs, visited));
  }
  for (const key of Object.keys(node)) {
    if (key === "start" || key === "end" || key === "loc") continue;
    const val = node[key];
    if (!val || typeof val !== "object") continue;
    if (Array.isArray(val)) {
      if (val.some((item) => item && typeof item.type === "string" && bodyGuaranteesAssertionAst(item, localFnDefs, visited))) return true;
    } else if (typeof val.type === "string" && bodyGuaranteesAssertionAst(val, localFnDefs, visited)) {
      return true;
    }
  }
  return false;
}

function bodyGuaranteesThrowOrAssertionAst(node, localFnDefs, visited) {
  if (!node) return false;
  let hasThrow = false;
  walkAst(node, (n) => {
    if (isFnNode(n)) return false;
    if (n.type === "ThrowStatement") { hasThrow = true; return false; }
  });
  return hasThrow || bodyGuaranteesAssertionAst(node, localFnDefs, visited);
}

function findOwnScopeEarlyReturnAst(bodyNode) {
  let hit = null;
  walkAst(bodyNode, (n) => {
    if (hit) return false;
    if (isFnNode(n)) return false;
    if (n.type === "ReturnStatement") { hit = n; return false; }
  });
  return hit;
}

function findOwnScopeLabeledBlockBreakAst(bodyNode, labels = new Set()) {
  if (!bodyNode || typeof bodyNode !== "object" || isFnNode(bodyNode)) return null;
  if (bodyNode.type === "LabeledStatement" && bodyNode.body?.type === "BlockStatement" && bodyNode.label?.name) {
    const next = new Set(labels);
    next.add(bodyNode.label.name);
    return findOwnScopeLabeledBlockBreakAst(bodyNode.body, next);
  }
  if (bodyNode.type === "BreakStatement" && bodyNode.label?.name && labels.has(bodyNode.label.name)) return bodyNode;
  for (const key of Object.keys(bodyNode)) {
    if (key === "start" || key === "end" || key === "loc") continue;
    const val = bodyNode[key];
    if (!val || typeof val !== "object") continue;
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item.type === "string") {
          const found = findOwnScopeLabeledBlockBreakAst(item, labels);
          if (found) return found;
        }
      }
    } else if (typeof val.type === "string") {
      const found = findOwnScopeLabeledBlockBreakAst(val, labels);
      if (found) return found;
    }
  }
  return null;
}

function findGatedTestRegistrations(scopeNode, isTestLikeCall, rawSrc, relPath, violations) {
  const report = (node, msg) => {
    violations.push(`${relPath}:${lineNumberAtOffset(rawSrc, node.start)}: ${msg}`);
  };
  const checkSubtree = (node, msg) => {
    if (!node) return;
    walkAst(node, (n) => {
      if (n.type === "CallExpression" && isTestLikeCall(n)) report(n, msg);
    });
  };
  walkAst(scopeNode, (node) => {
    if (node.type === "IfStatement") {
      checkSubtree(node.consequent, "forbidden conditional test registration inside if (...) — tests in __tests__/ must run unconditionally");
      if (node.alternate && node.alternate.type !== "IfStatement") {
        checkSubtree(node.alternate, "forbidden conditional test registration inside else branch — tests in __tests__/ must run unconditionally");
      }
    } else if (
      node.type === "ForStatement" || node.type === "ForInStatement" ||
      node.type === "ForOfStatement" || node.type === "WhileStatement" || node.type === "DoWhileStatement"
    ) {
      checkSubtree(node.body, "forbidden loop-wrapped test registration — tests in __tests__/ must be declared unconditionally");
    } else if (node.type === "SwitchStatement") {
      for (const c of node.cases ?? []) {
        for (const s of c.consequent ?? []) {
          checkSubtree(s, "forbidden switch-gated test registration — tests in __tests__/ must be declared unconditionally");
        }
      }
    } else if (node.type === "LogicalExpression") {
      checkSubtree(node.right, "forbidden short-circuit/ternary conditional test registration — tests in __tests__/ must run unconditionally");
    } else if (node.type === "ConditionalExpression") {
      checkSubtree(node.consequent, "forbidden short-circuit/ternary conditional test registration — tests in __tests__/ must run unconditionally");
      checkSubtree(node.alternate, "forbidden short-circuit/ternary conditional test registration — tests in __tests__/ must run unconditionally");
    }
  });
}

const WALL_CLOCK_IDENT_RE = /^(?:elapsed|elapsedMs|durationMs|latencyMs|minAvgMs|avgMs|wallMs|costMs|tookMs)$/i;
const WALL_CLOCK_PROP_RE = /^(?:elapsedMs|durationMs|latencyMs|wallMs)$/i;
const SCOPE_NODE_TYPES = new Set([
  "BlockStatement",
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "CatchClause",
]);

function isNowCallAst(node) {
  const n = unwrapExpr(node);
  if (!n || n.type !== "CallExpression" || (n.arguments?.length ?? 0) !== 0) return false;
  const c = unwrapExpr(n.callee);
  if (!c || c.type !== "MemberExpression") return false;
  const obj = unwrapExpr(c.object);
  const prop = getMemberPropName(c);
  return obj?.type === "Identifier" && (obj.name === "Date" || obj.name === "performance") && prop === "now";
}

function isTimestampExprAst(node, lookupBinding) {
  const n = unwrapExpr(node);
  if (!n) return false;
  if (isNowCallAst(n)) return true;
  return n.type === "Identifier" && lookupBinding?.(n.name) === "timestamp";
}

function isWallClockExprAst(node, lookupBinding) {
  const n = unwrapExpr(node);
  if (!n) return false;
  if (n.type === "BinaryExpression") {
    if (n.operator === "-" && isTimestampExprAst(n.left, lookupBinding)) return true;
    if (n.operator === "/" && isWallClockExprAst(n.left, lookupBinding)) return true;
    return false;
  }
  if (n.type === "Identifier") {
    return WALL_CLOCK_IDENT_RE.test(n.name) || lookupBinding?.(n.name) === "wall_clock";
  }
  if (n.type === "MemberExpression") {
    const prop = getMemberPropName(n);
    return prop !== null && WALL_CLOCK_PROP_RE.test(prop);
  }
  return false;
}

function isProcessEnvCiMemberAst(node) {
  const n = unwrapExpr(node);
  if (!n || n.type !== "MemberExpression") return false;
  if (getMemberPropName(n) !== "CI") return false;
  const env = unwrapExpr(n.object);
  if (!env || env.type !== "MemberExpression" || getMemberPropName(env) !== "env") return false;
  const proc = unwrapExpr(env.object);
  return proc?.type === "Identifier" && proc.name === "process";
}

function exprReferencesProcessEnvCiAst(node) {
  let found = false;
  walkAst(node, (n) => {
    if (found) return;
    if (isProcessEnvCiMemberAst(n)) found = true;
  });
  return found;
}

function isCiGatedExprAst(node) {
  const n = unwrapExpr(node);
  if (!n) return false;
  if (n.type === "ConditionalExpression") return exprReferencesProcessEnvCiAst(n.test);
  if (n.type === "BinaryExpression") return isCiGatedExprAst(n.left) || isCiGatedExprAst(n.right);
  if (n.type === "CallExpression") return (n.arguments ?? []).some((a) => isCiGatedExprAst(a));
  return false;
}

function isBareNumericLiteralAst(node) {
  const n = unwrapExpr(node);
  if (!n) return false;
  if (n.type === "Literal" && typeof n.value === "number") return true;
  if (
    n.type === "UnaryExpression" &&
    (n.operator === "+" || n.operator === "-") &&
    n.argument?.type === "Literal" &&
    typeof n.argument.value === "number"
  ) {
    return true;
  }
  return false;
}

function classifyBindingInitAst(initNode, lookupBinding) {
  if (!initNode) return "other";
  if (isCiGatedExprAst(initNode)) return "ci_gated";
  if (isBareNumericLiteralAst(initNode)) return "bare_number";
  if (isTimestampExprAst(initNode, lookupBinding)) return "timestamp";
  if (isWallClockExprAst(initNode, lookupBinding)) return "wall_clock";
  return "other";
}

function isAssertOkCallAst(callNode) {
  const callee = unwrapExpr(callNode.callee);
  if (!callee) return false;
  if (callee.type === "Identifier") return callee.name === "assert";
  if (callee.type !== "MemberExpression") return false;
  const prop = getMemberPropName(callee);
  if (prop !== "ok") return false;
  const obj = unwrapExpr(callee.object);
  if (obj?.type === "Identifier" && obj.name === "assert") return true;
  if (obj?.type === "MemberExpression" && getMemberPropName(obj) === "strict") {
    const root = unwrapExpr(obj.object);
    return root?.type === "Identifier" && root.name === "assert";
  }
  return false;
}

function extractBareWallClockComparisonsAst(expr, lookupBinding) {
  const n = unwrapExpr(expr);
  if (!n) return [];
  if (n.type === "LogicalExpression" && (n.operator === "&&" || n.operator === "||")) {
    return [
      ...extractBareWallClockComparisonsAst(n.left, lookupBinding),
      ...extractBareWallClockComparisonsAst(n.right, lookupBinding),
    ];
  }
  if (n.type !== "BinaryExpression") return [];
  let measured = null;
  let bound = null;
  if (n.operator === "<" || n.operator === "<=") {
    measured = n.left;
    bound = n.right;
  } else if (n.operator === ">" || n.operator === ">=") {
    measured = n.right;
    bound = n.left;
  } else {
    return [];
  }
  if (!isWallClockExprAst(measured, lookupBinding)) return [];
  const b = unwrapExpr(bound);
  if (!b || isCiGatedExprAst(b)) return [];
  if (isBareNumericLiteralAst(b)) return [n];
  if (b.type === "Identifier" && lookupBinding(b.name) === "bare_number") return [n];
  return [];
}

function findBareWallClockAssertionsAst(program, rawSrc, relPath, violations) {
  const scopes = [new Map()];
  const lookupBinding = (name) => {
    for (let i = scopes.length - 1; i >= 0; i -= 1) {
      if (scopes[i].has(name)) return scopes[i].get(name);
    }
    return undefined;
  };
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (typeof node.type !== "string") return;

    const pushScope = SCOPE_NODE_TYPES.has(node.type);
    if (pushScope) scopes.push(new Map());

    if (node.type === "VariableDeclarator" && node.id?.type === "Identifier" && node.init) {
      scopes[scopes.length - 1].set(node.id.name, classifyBindingInitAst(node.init, lookupBinding));
    } else if (node.type === "CallExpression" && isAssertOkCallAst(node) && (node.arguments?.length ?? 0) >= 1) {
      for (const hit of extractBareWallClockComparisonsAst(node.arguments[0], lookupBinding)) {
        const line = lineNumberAtOffset(rawSrc, hit.start);
        const snippet = rawSrc.slice(hit.start, hit.end).replace(/\s+/g, " ").slice(0, 70);
        violations.push(
          `${relPath}:${line}: bare wall-clock timing assertion (${snippet}) is CI-flaky — gate threshold with \`const maxMs = process.env.CI ? <ciMs> : <localMs>\` (or assert behavior instead of wall-clock ms)`,
        );
      }
    }

    for (const key of Object.keys(node)) {
      if (key === "type" || key === "start" || key === "end" || key === "loc" || key === "range") continue;
      visit(node[key]);
    }

    if (pushScope) scopes.pop();
  };
  visit(program);
}

export function scanTestFileHygiene(rawSrc, relPath = "<memory>") {
  const violations = [];
  const parsed = parseJsTsAst(rawSrc, relPath, { sourceType: "module" });
  const program = parsed.program;
  const { testFns, suiteFns, forbiddenDirectFns, namespaceIds } = extractNodeTestAliasesAst(program);
  const truthyOptVars = findTruthyOptionVarsAst(program);
  const localFnDefs = findLocalFunctionDefsAst(program);
  const testRegHelpers = findTestRegisteringHelpersAst(localFnDefs, testFns, suiteFns, namespaceIds);
  const visitedCallOffsets = new Set();

  const isTopTestOrHelper = (n) => {
    if (matchTestCallTarget(n, testFns, suiteFns, namespaceIds) !== null) return true;
    const c = unwrapExpr(n.callee);
    return c?.type === "Identifier" && testRegHelpers.has(c.name);
  };
  findGatedTestRegistrations(program, isTopTestOrHelper, rawSrc, relPath, violations);

  const inspectTestCall = (callNode, calleeLabel, isSuite) => {
    if (visitedCallOffsets.has(callNode.start)) return;
    visitedCallOffsets.add(callNode.start);
    let callLine;
    const getCallLine = () => (callLine ??= lineNumberAtOffset(rawSrc, callNode.start));
    const args = callNode.arguments ?? [];

    for (let ai = 0; ai < Math.min(args.length, 2); ai += 1) {
      const a = unwrapExpr(args[ai]);
      if (a?.type === "ObjectExpression") {
        for (const key of getTruthySkipOptionKeys(a)) {
          violations.push(`${relPath}:${getCallLine()}: forbidden { ${key} } test option on ${calleeLabel}() — do not skip/todo/only tests in __tests__/`);
        }
      } else if (a?.type === "Identifier" && truthyOptVars.has(a.name)) {
        violations.push(`${relPath}:${getCallLine()}: forbidden options variable '${a.name}' containing skip/todo/only passed to ${calleeLabel}()`);
      }
    }

    const lastArg = unwrapExpr(args[args.length - 1]);
    if (!isFnNode(lastArg)) return;

    const ctxNames = new Set();
    const directSubtests = new Set();
    const directSkipNames = new Set();
    const firstParam = lastArg.params?.[0];
    const paramNode = firstParam?.type === "AssignmentPattern" ? firstParam.left : firstParam;
    if (paramNode?.type === "ObjectPattern") {
      for (const prop of paramNode.properties ?? []) {
        const key = getPropKeyName(prop);
        const local = prop.value?.type === "Identifier" ? prop.value.name : key;
        if ((key === "skip" || key === "todo") && local) directSkipNames.add(local);
        if (key === "test" && local) directSubtests.add(local);
      }
    } else if (paramNode?.type === "Identifier") {
      ctxNames.add(paramNode.name);
    }

    walkAst(lastArg.body, (n) => {
      if (n.type !== "CallExpression") return;
      const c = unwrapExpr(n.callee);
      if (c?.type === "Identifier" && directSkipNames.has(c.name)) {
        violations.push(`${relPath}:${getCallLine()}: forbidden destructured context skip()/todo() inside ${calleeLabel}()`);
      } else if (c?.type === "MemberExpression" && c.object?.type === "Identifier" && ctxNames.has(c.object.name)) {
        const prop = getMemberPropName(c);
        if (prop === "skip" || prop === "todo") {
          violations.push(`${relPath}:${getCallLine()}: forbidden runtime ${c.object.name}.skip()/todo() inside ${calleeLabel}() — do not skip/todo tests in __tests__/`);
        }
      }
    });

    if (!isSuite) {
      if (!bodyGuaranteesAssertionAst(lastArg.body, localFnDefs)) {
        violations.push(`${relPath}:${getCallLine()}: zero-assertion ${calleeLabel}() body — every test in __tests__/ must assert observable behavior`);
      }
      if (lastArg.body?.type === "BlockStatement") {
        const earlyRet = findOwnScopeEarlyReturnAst(lastArg.body);
        if (earlyRet) {
          violations.push(`${relPath}:${lineNumberAtOffset(rawSrc, earlyRet.start)}: forbidden early return inside ${calleeLabel}() body — tests in __tests__/ must not bail out before asserting`);
        }
        const earlyBreak = findOwnScopeLabeledBlockBreakAst(lastArg.body);
        if (earlyBreak) {
          violations.push(`${relPath}:${lineNumberAtOffset(rawSrc, earlyBreak.start)}: forbidden labeled break bailout inside ${calleeLabel}() body — tests in __tests__/ must not bail out before asserting`);
        }
      }
    }

    if (ctxNames.size > 0 || directSubtests.size > 0) {
      const subMatcher = (n) => matchTestCallTarget(n, new Set(), new Set(), new Set(), { ctxNames, directSubtests }) !== null;
      findGatedTestRegistrations(lastArg.body, subMatcher, rawSrc, relPath, violations);
      walkAst(lastArg.body, (n) => {
        if (n.type !== "CallExpression") return;
        const hit = matchTestCallTarget(n, new Set(), new Set(), new Set(), { ctxNames, directSubtests });
        if (hit) inspectTestCall(n, hit.label, hit.isSuite);
      });
    }
  };

  walkAst(program, (node) => {
    if (node.type !== "CallExpression") return;
    const callee = unwrapExpr(node.callee);
    if (!callee) return;
    let line;
    const getLine = () => (line ??= lineNumberAtOffset(rawSrc, node.start));

    if (callee.type === "MemberExpression" && callee.object?.type === "Identifier") {
      const prop = getMemberPropName(callee);
      if (prop && NODE_TEST_SKIP_METHODS.has(prop)) {
        if (testFns.has(callee.object.name)) {
          violations.push(`${relPath}:${getLine()}: forbidden test.skip/todo/only call (${callee.object.name}.${prop}()) — do not skip/todo/only tests in __tests__/; move unfixed bug repros to __repro__/`);
        } else if (namespaceIds.has(callee.object.name)) {
          violations.push(`${relPath}:${getLine()}: forbidden node:test namespace skip/todo/only call (${callee.object.name}.${prop}())`);
        }
      }
      if (callee.object.name === "assert" && (!prop || TRIVIAL_ASSERT_METHODS.has(prop))) {
        if (isTriviallyTrueAssertionAst(prop ?? "", node.arguments)) {
          const snippet = rawSrc.slice(node.start, node.end).replace(/\s+/g, " ").slice(0, 70);
          violations.push(`${relPath}:${getLine()}: trivial always-true assertion (${snippet}) — assert real observable behavior instead`);
        }
      }
    } else if (callee.type === "Identifier") {
      if (forbiddenDirectFns.has(callee.name)) {
        violations.push(`${relPath}:${getLine()}: forbidden node:test direct skip/todo/only call (${callee.name}()) — do not skip/todo/only tests in __tests__/`);
      }
      if (callee.name === "assert" && isTriviallyTrueAssertionAst("", node.arguments)) {
        const snippet = rawSrc.slice(node.start, node.end).replace(/\s+/g, " ").slice(0, 70);
        violations.push(`${relPath}:${getLine()}: trivial always-true assertion (${snippet}) — assert real observable behavior instead`);
      }
    }

    const hit = matchTestCallTarget(node, testFns, suiteFns, namespaceIds);
    if (hit) inspectTestCall(node, hit.label, hit.isSuite);
  });

  findBareWallClockAssertionsAst(program, rawSrc, relPath, violations);

  if (relPath !== EXACT_SELF_TEST_FILE) {
    for (const rule of BAD_STATUS_QUO_PATTERNS) {
      const hit = rawSrc.match(rule.re);
      if (hit && hit.index !== undefined) {
        const line = lineNumberAtOffset(rawSrc, hit.index);
        violations.push(
          `${relPath}:${line}: ${rule.label} (${hit[0].replace(/\s+/g, " ").slice(0, 70)}) — __tests__/ must assert desired behavior, never cement broken/missing behavior as green; put unfixed repros in __repro__/`,
        );
      }
    }
  }

  return violations;
}

export function checkTestHygiene(opts = {}) {
  const rootDir = opts.rootDir ?? ROOT;
  const violations = [];
  const files = walkTestFiles(rootDir);
  for (const abs of files) {
    const rel = path.relative(rootDir, abs).replace(/\\/g, "/");
    violations.push(...scanTestFileHygiene(fs.readFileSync(abs, "utf8"), rel));
  }
  return { ok: violations.length === 0, scannedFiles: files.length, violations };
}

function main() {
  const res = checkTestHygiene();
  if (res.ok) {
    console.log(`[check:test-hygiene] OK — ${res.scannedFiles} test files verified (0 skips, 0 bad-state green tests).`);
    process.exit(0);
  }
  console.error(`[check:test-hygiene] FAILED (${res.violations.length} violation(s) across ${res.scannedFiles} files):`);
  for (const v of res.violations) console.error(`  - ${v}`);
  process.exit(1);
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main();
}
