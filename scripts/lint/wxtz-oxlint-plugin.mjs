import fs from "node:fs";
import path from "node:path";
import { lexJsTs } from "../audit/js-lexer.mjs";

const ALL_PACKAGES = new Set(["shared", "cloud", "workstation", "admin", "mp-weaver", "mp-buyer"]);
const CLIENT_PACKAGES = new Set(["admin", "mp-weaver", "mp-buyer"]);

const IN_PAGE_FORBIDDEN_NODE_BUILTINS = new Set([
  "fs",
  "path",
  "crypto",
  "child_process",
  "http",
  "https",
  "os",
  "url",
  "net",
  "tls",
]);
const IN_PAGE_FORBIDDEN_HOST_MODULES = new Set([
  "browsersession",
  "egodriver",
  "autopilotengine",
  "egocdpdriver",
]);

const KERNEL_FORBIDDEN_NODE_BUILTINS = new Set([
  "fs",
  "path",
  "os",
  "net",
  "crypto",
  "dns",
  "dgram",
  "http",
  "https",
  "http2",
  "tls",
  "worker_threads",
  "cluster",
  "child_process",
  "process",
  "vm",
  "inspector",
  "v8",
  "module",
  "readline",
  "stream",
  "zlib",
  "timers",
  "perf_hooks",
  "url",
  "async_hooks",
  "diagnostics_channel",
  "wasi",
  "tty",
  "repl",
]);
const KERNEL_FORBIDDEN_HOST_MODULES = new Set(["browsersession", "egodriver", "egocdpdriver"]);

const PURE_KERNEL_FORBIDDEN_GLOBALS = new Set(["setTimeout", "setInterval", "fetch", "queueMicrotask"]);
const GLOBAL_SCOPE_NAMES = new Set(["globalThis", "window", "self"]);
const CAS_FN_NAMES = new Set(["transitionDoc", "transitionStatus", "transitionOrderStatus", "casPatchDoc", "atomicUpdate", "atomicPatchStateDoc", "atomicTransitionStateDoc"]);
const CAS_EXCLUDED_BASENAMES = new Set(["db.ts", "wxCloudAdapter.ts", "transition.ts", "orderLifecycle.ts"]);
const CAS_RESULT_FIELDS = new Set(["moved", "updated", "doc"]);
const PROMISE_AGGREGATOR_METHODS = new Set(["all", "allSettled", "race", "any"]);
const ARRAY_INSPECT_METHODS = new Set(["every", "some", "map", "filter", "find", "findIndex", "flatMap", "reduce", "reduceRight"]);

const SUPPRESSION_RE =
  /\b(?:oxlint-disable(?:-next-line|-line)?|eslint-disable(?:-next-line|-line)?)\b|@ts-(?:ignore|expect-error|nocheck)\b/;
const REASON_FIELD_RE = /\breason="[^"\r\n]+"/;
const EXPIRES_FIELD_RE = /\bexpires="\d{4}-\d{2}-\d{2}"/;
const APPROVED_BY_FIELD_RE = /\bapprovedBy="[^"\r\n]+"/;
const WORKAROUND_MARKER_RE = /\b(?:TODO|FIXME|HACK|XXX)\b/;
const RAW_HTML_WRITE_PROPS = new Set(["innerHTML", "outerHTML", "srcdoc"]);
const JSDOC_ANY_TAG_RE =
  /(?:^|[^\w$])@(type|param|returns|return|typedef|property|prop|satisfies|augments|implements|template)\b/g;
const JSDOC_JSON_PARSE_RETURN_RE = /\bReturnType\s*<\s*typeof\s+JSON\s*\.\s*parse\s*>/;
const PAGE_EVALUATE_SNIPPET_RE = /\bpage\s*\.\s*evaluate\s*\(/;
const PAGE_COMMON_REL_PATH = "packages/workstation/src/ego/in-page/pageCommon.ts";

function normalizeFilename(filename) {
  return String(filename || "").replace(/\\/g, "/");
}

function extractPackagesRelPath(normFilename) {
  const match = normFilename.match(/(?:^|\/)(packages\/.+)$/);
  return match ? match[1] : null;
}

function findRepoRootFromFilename(normFilename, relPath) {
  if (!relPath) return null;
  const suffix = `/${relPath}`;
  if (normFilename.endsWith(suffix)) {
    return normFilename.slice(0, normFilename.length - suffix.length) || "/";
  }
  if (normFilename === relPath) return normalizeFilename(process.cwd());
  return null;
}

function isTestOrReproPath(normFilename) {
  return /(?:^|\/)(?:__tests__|__repro__)\//.test(normFilename);
}

function getMemberPropertyName(memberExpr) {
  if (!memberExpr || memberExpr.type !== "MemberExpression") return null;
  if (!memberExpr.computed && memberExpr.property?.type === "Identifier") {
    return memberExpr.property.name;
  }
  if (
    memberExpr.computed &&
    memberExpr.property?.type === "Literal" &&
    typeof memberExpr.property.value === "string"
  ) {
    return memberExpr.property.value;
  }
  return null;
}

function getImportedName(specifier) {
  if (!specifier || specifier.type !== "ImportSpecifier") return null;
  if (specifier.imported?.type === "Identifier") return specifier.imported.name;
  if (specifier.imported?.type === "Literal" && typeof specifier.imported.value === "string") {
    return specifier.imported.value;
  }
  return null;
}

function getExportedLocalName(specifier) {
  if (!specifier || specifier.type !== "ExportSpecifier") return null;
  if (specifier.local?.type === "Identifier") return specifier.local.name;
  if (specifier.local?.type === "Literal" && typeof specifier.local.value === "string") {
    return specifier.local.value;
  }
  return null;
}

function getPropertyKeyName(prop) {
  if (!prop || prop.type !== "Property" || prop.computed) {
    if (prop?.computed && prop.key?.type === "Literal" && typeof prop.key.value === "string") {
      return prop.key.value;
    }
    return null;
  }
  if (prop.key?.type === "Identifier") return prop.key.name;
  if (prop.key?.type === "Literal" && typeof prop.key.value === "string") return prop.key.value;
  return null;
}

function unwrapCalleeDown(expr) {
  let cur = expr;
  while (cur) {
    switch (cur.type) {
      case "ParenthesizedExpression":
      case "ChainExpression":
      case "TSAsExpression":
      case "TSSatisfiesExpression":
      case "TSNonNullExpression":
      case "TSTypeAssertion":
      case "TSInstantiationExpression":
        cur = cur.expression;
        break;
      case "SequenceExpression":
        cur = cur.expressions[cur.expressions.length - 1];
        break;
      default:
        return cur;
    }
  }
  return cur;
}

function stripModuleExt(segment) {
  return segment.replace(/\.(?:[cm]?[jt]sx?|json)$/i, "");
}

function getSpecifierLeafName(spec) {
  const clean = spec.split(/[?#]/, 1)[0];
  const parts = clean.split("/").filter(Boolean);
  if (parts.length === 0) return "";
  return stripModuleExt(parts[parts.length - 1]);
}

function extractNodeBuiltinRoot(spec) {
  if (spec.startsWith("node:")) {
    return spec.slice("node:".length).split("/", 1)[0];
  }
  if (!spec.startsWith(".") && !spec.startsWith("/") && !spec.startsWith("@")) {
    return spec.split("/", 1)[0];
  }
  return null;
}

function isForbiddenKernelSpecifier(spec) {
  const builtinRoot = extractNodeBuiltinRoot(spec);
  const leafName = getSpecifierLeafName(spec).toLowerCase();
  const isForbiddenKernelBuiltin =
    spec.startsWith("node:") ||
    (builtinRoot !== null && KERNEL_FORBIDDEN_NODE_BUILTINS.has(builtinRoot));
  return isForbiddenKernelBuiltin || KERNEL_FORBIDDEN_HOST_MODULES.has(leafName);
}

function resolveTargetPackage(relPath, spec) {
  const scoped = spec.match(/^@wxtz\/([^/]+)/);
  if (scoped) {
    return { kind: "scoped", pkg: scoped[1] };
  }
  if (relPath && (spec.startsWith(".") || spec.startsWith("/"))) {
    const resolved = spec.startsWith(".")
      ? path.posix.normalize(path.posix.join(path.posix.dirname(relPath), spec))
      : path.posix.normalize(spec);
    const pkgMatch = resolved.match(/(?:^|\/)packages\/([^/]+)(?:\/|$)/);
    if (pkgMatch && ALL_PACKAGES.has(pkgMatch[1])) {
      return { kind: "relative", pkg: pkgMatch[1] };
    }
  }
  return null;
}

function resolveLocalFile(fromAbs, spec) {
  const base = path.resolve(path.dirname(fromAbs), spec);
  const candidates = [base];
  if (/\.[cm]?js$/.test(base)) {
    candidates.push(
      base.replace(/\.js$/, ".ts"),
      base.replace(/\.js$/, ".tsx"),
      base.replace(/\.mjs$/, ".mts"),
      base.replace(/\.cjs$/, ".cts"),
    );
  }
  candidates.push(
    `${base}.ts`,
    `${base}.mts`,
    `${base}.cts`,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.cjs`,
    path.join(base, "index.ts"),
    path.join(base, "index.mts"),
    path.join(base, "index.js"),
  );
  return candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile()) ?? null;
}

function resolveModuleOnDisk(fromAbs, spec, repoRoot) {
  if (spec.startsWith(".")) {
    return resolveLocalFile(fromAbs, spec);
  }
  const scoped = spec.match(/^@wxtz\/([^/]+)(?:\/(.*))?$/);
  if (scoped && repoRoot) {
    const pkg = scoped[1];
    const sub = scoped[2];
    const pkgSrcDir = path.join(repoRoot, "packages", pkg, "src");
    if (!sub) {
      return resolveLocalFile(path.join(pkgSrcDir, "_anchor.ts"), "./index.ts");
    }
    return (
      resolveLocalFile(path.join(pkgSrcDir, "_anchor.ts"), `./${sub}`) ??
      resolveLocalFile(path.join(repoRoot, "packages", pkg, "_anchor.ts"), `./${sub}`)
    );
  }
  return null;
}

function readQuotedLiteralAt(codeNoComments, quoteIdx) {
  const quote = codeNoComments[quoteIdx];
  if (quote !== "'" && quote !== '"') return null;
  let i = quoteIdx + 1;
  let out = "";
  while (i < codeNoComments.length) {
    const ch = codeNoComments[i];
    if (ch === "\\" && i + 1 < codeNoComments.length) {
      out += codeNoComments[i + 1];
      i += 2;
      continue;
    }
    if (ch === quote) return out;
    out += ch;
    i += 1;
  }
  return null;
}

function isAllTypeClause(clause) {
  const trimmed = clause.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return false;
  const items = trimmed
    .slice(1, -1)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 && items.every((item) => /^type\s+/.test(item));
}

function extractRuntimeModuleSpecifiers(rawSrc) {
  const { codeOnly, codeNoComments } = lexJsTs(rawSrc);
  const specs = [];

  const importFromRe = /(?:^|[;\n}])\s*import\s+(?!type\b(?:\s*[{*A-Za-z_$]))([^;=()]*?)\bfrom\s*(["'])/g;
  for (const m of codeOnly.matchAll(importFromRe)) {
    if (isAllTypeClause(m[1] ?? "")) continue;
    const spec = readQuotedLiteralAt(codeNoComments, m.index + m[0].length - 1);
    if (spec) specs.push(spec);
  }

  const exportFromRe =
    /(?:^|[;\n}])\s*export\s+(?!type\b(?:\s*[{*]))(\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^;=()]*?\})\s*from\s*(["'])/g;
  for (const m of codeOnly.matchAll(exportFromRe)) {
    if (isAllTypeClause(m[1] ?? "")) continue;
    const spec = readQuotedLiteralAt(codeNoComments, m.index + m[0].length - 1);
    if (spec) specs.push(spec);
  }

  const sideEffectRe = /(?:^|[;\n}])\s*import\s*(["'])/g;
  for (const m of codeOnly.matchAll(sideEffectRe)) {
    const spec = readQuotedLiteralAt(codeNoComments, m.index + m[0].length - 1);
    if (spec) specs.push(spec);
  }

  const dynamicOrRequireRe = /(?:^|[^.\w$])(?:import|require)\s*\(\s*(["'])/g;
  for (const m of codeOnly.matchAll(dynamicOrRequireRe)) {
    const spec = readQuotedLiteralAt(codeNoComments, m.index + m[0].length - 1);
    if (spec) specs.push(spec);
  }

  return specs;
}

function isTypeOnlyImportDeclaration(node) {
  if (node.importKind === "type") return true;
  if (node.specifiers && node.specifiers.length > 0) {
    return node.specifiers.every((s) => s.type === "ImportSpecifier" && s.importKind === "type");
  }
  return false;
}

function isTypeOnlyExportNamedDeclaration(node) {
  if (node.exportKind === "type") return true;
  if (node.specifiers && node.specifiers.length > 0) {
    return node.specifiers.every((s) => s.exportKind === "type");
  }
  return false;
}

function containsSwitchExit(node) {
  if (!node || typeof node !== "object") return false;
  switch (node.type) {
    case "BreakStatement":
    case "ContinueStatement":
      return true;
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ArrowFunctionExpression":
    case "ClassDeclaration":
    case "ClassExpression":
    case "SwitchStatement":
    case "ForStatement":
    case "ForInStatement":
    case "ForOfStatement":
    case "WhileStatement":
    case "DoWhileStatement":
      return false;
    case "BlockStatement":
      return Array.isArray(node.body) && node.body.some(containsSwitchExit);
    case "IfStatement":
      return containsSwitchExit(node.consequent) || containsSwitchExit(node.alternate);
    case "TryStatement":
      return (
        containsSwitchExit(node.block) ||
        containsSwitchExit(node.handler) ||
        containsSwitchExit(node.finalizer)
      );
    case "CatchClause":
      return containsSwitchExit(node.body);
    case "LabeledStatement":
      return containsSwitchExit(node.body);
    default:
      return false;
  }
}

function allPathsTerminateStatements(stmts, inSwitchCase = false) {
  if (!Array.isArray(stmts)) return false;
  for (const stmt of stmts) {
    if (allPathsTerminate(stmt, inSwitchCase)) return true;
    if (inSwitchCase && containsSwitchExit(stmt)) return false;
  }
  return false;
}

function allPathsTerminate(node, inSwitchCase = false) {
  if (!node || typeof node !== "object") return false;
  switch (node.type) {
    case "ThrowStatement":
    case "ReturnStatement":
      return true;
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ArrowFunctionExpression":
    case "ClassDeclaration":
    case "ClassExpression":
      return false;
    case "BlockStatement":
      return allPathsTerminateStatements(node.body, inSwitchCase);
    case "IfStatement":
      return (
        Boolean(node.alternate) &&
        allPathsTerminate(node.consequent, inSwitchCase) &&
        allPathsTerminate(node.alternate, inSwitchCase)
      );
    case "SwitchStatement": {
      const cases = node.cases;
      if (!Array.isArray(cases) || !cases.some((c) => c.test === null)) return false;
      for (let i = 0; i < cases.length; i += 1) {
        const c = cases[i];
        const terminates = allPathsTerminateStatements(c.consequent, true);
        if (terminates) continue;
        if (Array.isArray(c.consequent) && c.consequent.some(containsSwitchExit)) return false;
        if (i === cases.length - 1) return false;
      }
      return true;
    }
    case "TryStatement":
      if (node.finalizer && allPathsTerminate(node.finalizer, inSwitchCase)) return true;
      return (
        allPathsTerminate(node.block, inSwitchCase) &&
        (!node.handler || allPathsTerminate(node.handler, inSwitchCase))
      );
    case "CatchClause":
      return allPathsTerminate(node.body, inSwitchCase);
    case "ForStatement":
    case "ForInStatement":
    case "ForOfStatement":
    case "WhileStatement":
    case "DoWhileStatement":
    case "LabeledStatement":
    case "WithStatement":
      return false;
    default:
      return false;
  }
}

function isVariableMutated(variable) {
  let writeCount = 0;
  for (const ref of variable.references ?? []) {
    if (ref.isWrite?.()) writeCount += 1;
  }
  return writeCount > 1;
}

function resolveStaticStringExpr(context, expr, visitedVars = new Set()) {
  const cur = unwrapCalleeDown(expr);
  if (!cur) return null;
  if (cur.type === "Literal" && typeof cur.value === "string") return cur.value;
  if (cur.type === "TemplateLiteral" && cur.expressions.length === 0 && cur.quasis.length === 1) {
    return cur.quasis[0].value?.cooked ?? null;
  }
  if (cur.type !== "Identifier") return null;
  const variable = resolveIdentifierVariable(context, cur);
  if (!variable || visitedVars.has(variable)) return null;
  if (isVariableMutated(variable)) return null;
  visitedVars.add(variable);
  for (const def of variable.defs ?? []) {
    if (def.type === "Variable" && def.node?.type === "VariableDeclarator" && def.node.id?.type === "Identifier" && def.node.init) {
      return resolveStaticStringExpr(context, def.node.init, visitedVars);
    }
  }
  return null;
}

function getResolvedMemberPropertyName(context, memberExpr, visitedVars = new Set()) {
  const direct = getMemberPropertyName(memberExpr);
  if (direct !== null) return direct;
  if (memberExpr?.type === "MemberExpression" && memberExpr.computed) {
    return resolveStaticStringExpr(context, memberExpr.property, visitedVars);
  }
  return null;
}

function resolveGlobalMemberChain(context, expr, visitedVars = new Set()) {
  const cur = unwrapCalleeDown(expr);
  if (!cur) return null;
  let parts = null;
  if (cur.type === "Identifier") {
    const variable = resolveIdentifierVariable(context, cur);
    if (!variable || (variable.defs?.length ?? 0) === 0) {
      parts = [cur.name];
    } else if (visitedVars.has(variable)) {
      return null;
    } else {
      visitedVars.add(variable);
      for (const def of variable.defs ?? []) {
        if (def.type !== "Variable" || def.node?.type !== "VariableDeclarator") return null;
        if (def.node.id?.type === "Identifier" && def.node.init) {
          parts = resolveGlobalMemberChain(context, def.node.init, visitedVars);
        } else if (def.node.id?.type === "ObjectPattern" && def.node.init) {
          const base = resolveGlobalMemberChain(context, def.node.init, visitedVars);
          const keyName = getObjectPatternKeyForVar(def.node.id, variable.name);
          if (base && keyName) parts = [...base, keyName];
        } else if (!def.node.init) {
          continue;
        } else {
          return null;
        }
        if (parts) break;
      }
      if (!parts) {
        for (const ref of variable.references ?? []) {
          if (!ref.isWrite?.()) continue;
          const parent = ref.identifier?.parent;
          if (parent?.type === "AssignmentExpression" && parent.left === ref.identifier) {
            const rhs = resolveGlobalMemberChain(context, parent.right, visitedVars);
            if (rhs) {
              parts = rhs;
              break;
            }
          }
        }
      }
    }
  } else if (cur.type === "MemberExpression") {
    const base = resolveGlobalMemberChain(context, cur.object, new Set(visitedVars));
    const prop = getResolvedMemberPropertyName(context, cur, new Set(visitedVars));
    if (!base || prop === null) return null;
    parts = [...base, prop];
  } else {
    return null;
  }
  if (!parts) return null;
  while (parts.length > 1 && GLOBAL_SCOPE_NAMES.has(parts[0])) {
    parts = parts.slice(1);
  }
  return parts;
}

function isGlobalTargetExpr(context, expr, targetName) {
  const parts = resolveGlobalMemberChain(context, expr);
  return Boolean(parts && parts.length === 1 && parts[0] === targetName);
}

function resolveLocalFunctionNode(context, expr, visitedVars = new Set()) {
  const cur = unwrapCalleeDown(expr);
  if (!cur) return null;
  if (cur.type === "FunctionExpression" || cur.type === "ArrowFunctionExpression" || cur.type === "FunctionDeclaration") {
    return cur;
  }
  if (cur.type !== "Identifier") return null;
  const variable = resolveIdentifierVariable(context, cur);
  if (!variable || visitedVars.has(variable)) return null;
  visitedVars.add(variable);
  for (const def of variable.defs ?? []) {
    if (def.type === "FunctionName" && def.node?.type === "FunctionDeclaration") {
      return def.node;
    }
    if (def.type === "Variable" && def.node?.type === "VariableDeclarator" && def.node.id?.type === "Identifier" && def.node.init) {
      return resolveLocalFunctionNode(context, def.node.init, visitedVars);
    }
  }
  return null;
}

function collectReturnedExprs(node, out = []) {
  if (!node || typeof node !== "object") return out;
  switch (node.type) {
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ArrowFunctionExpression":
    case "ClassDeclaration":
    case "ClassExpression":
      return out;
    case "ReturnStatement":
      if (node.argument) out.push(node.argument);
      return out;
    case "BlockStatement":
      for (const stmt of node.body ?? []) collectReturnedExprs(stmt, out);
      return out;
    case "IfStatement":
      collectReturnedExprs(node.consequent, out);
      collectReturnedExprs(node.alternate, out);
      return out;
    case "SwitchStatement":
      for (const c of node.cases ?? []) {
        for (const stmt of c.consequent ?? []) collectReturnedExprs(stmt, out);
      }
      return out;
    case "TryStatement":
      collectReturnedExprs(node.block, out);
      collectReturnedExprs(node.handler, out);
      collectReturnedExprs(node.finalizer, out);
      return out;
    case "CatchClause":
    case "LabeledStatement":
    case "ForStatement":
    case "ForInStatement":
    case "ForOfStatement":
    case "WhileStatement":
    case "DoWhileStatement":
      collectReturnedExprs(node.body, out);
      return out;
    default:
      return out;
  }
}

const packageBoundaryRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Enforce the 6-package dependency DAG and browser/kernel sub-layer import boundaries.",
    },
    schema: [],
  },
  create(context) {
    const normFilename = normalizeFilename(context.filename);
    if (isTestOrReproPath(normFilename)) return {};

    const relPath = extractPackagesRelPath(normFilename);
    const isKernelFile = normFilename.endsWith(".kernel.ts");
    if (!relPath && !isKernelFile) return {};

    const sourcePkg = relPath ? relPath.split("/")[1] : null;
    const isProdPackage = Boolean(sourcePkg && ALL_PACKAGES.has(sourcePkg));
    const isInPageFile =
      relPath !== null && relPath.startsWith("packages/workstation/src/ego/in-page/");
    const isCloudServicesFile =
      relPath !== null && relPath.startsWith("packages/cloud/src/services/");
    const isWorkstationWritersFile =
      relPath !== null && relPath.startsWith("packages/workstation/src/writers/");
    const isPageCommonFile = relPath === PAGE_COMMON_REL_PATH;
    const repoRoot = findRepoRootFromFilename(normFilename, relPath);
    const createRequireAliases = new Set();
    const getBuiltinModuleAliases = new Set();
    const cloudDbKitNamespaces = new Set();

    function checkPageEvaluateSnippet(node, text) {
      if (!isProdPackage || isPageCommonFile || typeof text !== "string") return;
      if (PAGE_EVALUATE_SNIPPET_RE.test(text)) {
        context.report({
          node,
          message:
            "Sub-layer boundary violation: page.evaluate( is restricted to packages/workstation/src/ego/in-page/pageCommon.ts. Route DOM scripts through evalInPage().",
        });
      }
    }

    function checkSpecifier(sourceNode) {
      if (!sourceNode || sourceNode.type !== "Literal" || typeof sourceNode.value !== "string") {
        return;
      }
      const spec = sourceNode.value;

      if (sourcePkg && ALL_PACKAGES.has(sourcePkg)) {
        const target = resolveTargetPackage(relPath, spec);
        if (sourcePkg === "shared") {
          if (spec.startsWith("@wxtz/") || (target && target.pkg !== "shared")) {
            context.report({
              node: sourceNode,
              message: `Package boundary violation: packages/shared cannot import "${spec}". Keep packages/shared at the bottom of the DAG and define shared interfaces/types inside @wxtz/shared.`,
            });
            return;
          }
        } else if (sourcePkg === "cloud") {
          if (target && target.pkg !== "shared" && target.pkg !== "cloud") {
            context.report({
              node: sourceNode,
              message: `Package boundary violation: packages/cloud cannot import "${spec}" (${target.pkg}). Move shared types/utilities to @wxtz/shared.`,
            });
            return;
          }
        } else if (sourcePkg === "workstation") {
          if (target && target.pkg !== "shared" && target.pkg !== "workstation") {
            context.report({
              node: sourceNode,
              message: `Package boundary violation: packages/workstation cannot import "${spec}" (${target.pkg}). Move shared types/utilities to @wxtz/shared or communicate via HTTP API.`,
            });
            return;
          }
        } else if (CLIENT_PACKAGES.has(sourcePkg)) {
          if (target && target.pkg !== "shared" && target.pkg !== sourcePkg) {
            context.report({
              node: sourceNode,
              message: `Package boundary violation: packages/${sourcePkg} cannot import "${spec}" (${target.pkg}). Move shared types/utilities to @wxtz/shared and talk to cloud via RPC/HTTP.`,
            });
            return;
          }
        }
      }

      const builtinRoot = extractNodeBuiltinRoot(spec);
      const leafName = getSpecifierLeafName(spec).toLowerCase();

      if (isInPageFile) {
        const isForbiddenBuiltin =
          spec.startsWith("node:") ||
          (builtinRoot !== null && IN_PAGE_FORBIDDEN_NODE_BUILTINS.has(builtinRoot));
        const normalizedRelTarget =
          relPath && spec.startsWith(".")
            ? path.posix.normalize(path.posix.join(path.posix.dirname(relPath), spec))
            : spec;
        const isKernelTarget =
          /(?:^|\/)kernel(?:\/|$)/.test(normalizedRelTarget) ||
          /\.kernel(?:\.[cm]?[jt]s)?$/i.test(normalizedRelTarget);
        if (isForbiddenBuiltin || IN_PAGE_FORBIDDEN_HOST_MODULES.has(leafName) || isKernelTarget) {
          context.report({
            node: sourceNode,
            message: `Sub-layer boundary violation: packages/workstation/src/ego/in-page/** cannot import "${spec}". Keep in-page scripts browser-pure and pass host data as explicit arguments.`,
          });
          return;
        }
      }

      if (isKernelFile && isForbiddenKernelSpecifier(spec)) {
        context.report({
          node: sourceNode,
          message: `Sub-layer boundary violation: *.kernel.ts cannot import "${spec}". Pass host I/O results as explicit parameters into *.kernel.ts.`,
        });
      }
    }

    function checkKernelTransitiveImports(sourceNode) {
      if (!isKernelFile || !sourceNode || sourceNode.type !== "Literal" || typeof sourceNode.value !== "string") {
        return;
      }
      const rootSpec = sourceNode.value;
      if (isForbiddenKernelSpecifier(rootSpec)) return;

      const entryAbs = resolveModuleOnDisk(normFilename, rootSpec, repoRoot);
      if (!entryAbs) return;

      const visited = new Set([normFilename]);
      const queue = [{ abs: entryAbs, via: rootSpec }];

      while (queue.length > 0) {
        const current = queue.shift();
        if (visited.has(current.abs)) continue;
        visited.add(current.abs);

        let raw;
        try {
          raw = fs.readFileSync(current.abs, "utf8");
        } catch {
          continue;
        }

        const childSpecs = extractRuntimeModuleSpecifiers(raw);
        for (const childSpec of childSpecs) {
          if (isForbiddenKernelSpecifier(childSpec)) {
            context.report({
              node: sourceNode,
              message: `Sub-layer boundary violation: *.kernel.ts transitively imports "${childSpec}" via "${current.via}". Pass host I/O results as explicit parameters into *.kernel.ts.`,
            });
            return;
          }
          const nextAbs = resolveModuleOnDisk(current.abs, childSpec, repoRoot);
          if (nextAbs && !visited.has(nextAbs)) {
            queue.push({ abs: nextAbs, via: `${current.via} -> ${childSpec}` });
          }
        }
      }
    }

    return {
      ImportDeclaration(node) {
        const srcVal = node.source?.type === "Literal" && typeof node.source.value === "string" ? node.source.value : null;
        if (isCloudServicesFile && !isTypeOnlyImportDeclaration(node)) {
          const isKitDbSource = srcVal !== null && /(?:^|\/)kit\/db(?:\.[cm]?[jt]s)?$/.test(srcVal);
          for (const spec of node.specifiers ?? []) {
            if (isKitDbSource && spec.type === "ImportNamespaceSpecifier" && spec.local?.type === "Identifier") {
              cloudDbKitNamespaces.add(spec.local.name);
              continue;
            }
            if (
              spec.type === "ImportSpecifier" &&
              spec.importKind !== "type" &&
              getImportedName(spec) === "atomicTransitionStateDoc"
            ) {
              context.report({
                node: spec,
                message:
                  'Sub-layer boundary violation: packages/cloud/src/services/** cannot import "atomicTransitionStateDoc". Use kit/transition.ts or kit/funnelTransition.ts helpers instead.',
              });
            }
          }
        }
        if (isWorkstationWritersFile && !isTypeOnlyImportDeclaration(node)) {
          const isBrowserSessionSource =
            srcVal !== null && /(?:^|\/)browserSession(?:\.[cm]?[jt]s)?$/.test(srcVal);
          for (const spec of node.specifiers ?? []) {
            if (
              isBrowserSessionSource &&
              (spec.type === "ImportDefaultSpecifier" || spec.type === "ImportNamespaceSpecifier")
            ) {
              context.report({
                node: spec,
                message:
                  'Sub-layer boundary violation: packages/workstation/src/writers/** cannot import BrowserSession as a value/namespace. Use `import type { BrowserSession }` or `assertBrowserLockToken` + `type BrowserLockToken`.',
              });
              continue;
            }
            if (
              spec.type === "ImportSpecifier" &&
              spec.importKind !== "type" &&
              getImportedName(spec) === "BrowserSession"
            ) {
              context.report({
                node: spec,
                message:
                  'Sub-layer boundary violation: packages/workstation/src/writers/** cannot value-import "BrowserSession". Use `import type { BrowserSession }` instead.',
              });
            }
          }
        }
        if (
          isProdPackage &&
          !isTypeOnlyImportDeclaration(node) &&
          node.source?.type === "Literal" &&
          (node.source.value === "node:module" || node.source.value === "module")
        ) {
          for (const spec of node.specifiers ?? []) {
            if (spec.type === "ImportNamespaceSpecifier" || spec.type === "ImportDefaultSpecifier") {
              context.report({
                node: spec,
                message: `Package boundary violation: namespace/default import from "${node.source.value}" is forbidden in production packages.`,
              });
              continue;
            }
            if (getImportedName(spec) === "createRequire") {
              if (spec.local?.type === "Identifier") {
                createRequireAliases.add(spec.local.name);
              }
              context.report({
                node: spec,
                message: `Package boundary violation: importing createRequire from "${node.source.value}" is forbidden in production packages.`,
              });
            }
          }
        }
        checkSpecifier(node.source);
        if (isKernelFile && !isTypeOnlyImportDeclaration(node)) {
          checkKernelTransitiveImports(node.source);
        }
      },
      VariableDeclarator(node) {
        if (!isProdPackage) return;
        if (node.id?.type === "ObjectPattern") {
          const initTarget = node.init ? unwrapCalleeDown(node.init) : null;
          const isFromCloudDbKitNs =
            isCloudServicesFile &&
            initTarget?.type === "Identifier" &&
            cloudDbKitNamespaces.has(initTarget.name);
          for (const prop of node.id.properties ?? []) {
            if (prop.type !== "Property") continue;
            const keyName = getPropertyKeyName(prop);
            if (isFromCloudDbKitNs && keyName === "atomicTransitionStateDoc") {
              context.report({
                node: prop,
                message:
                  'Sub-layer boundary violation: packages/cloud/src/services/** cannot destructure "atomicTransitionStateDoc" from kit/db. Use kit/transition.ts or kit/funnelTransition.ts helpers instead.',
              });
            }
            const localName =
              prop.value?.type === "Identifier"
                ? prop.value.name
                : prop.value?.type === "AssignmentPattern" && prop.value.left?.type === "Identifier"
                  ? prop.value.left.name
                  : null;
            if (!localName) continue;
            if (keyName === "createRequire") {
              createRequireAliases.add(localName);
            } else if (keyName === "getBuiltinModule") {
              getBuiltinModuleAliases.add(localName);
            }
          }
        } else if (node.id?.type === "Identifier" && node.init) {
          const initParts = resolveGlobalMemberChain(context, node.init);
          if (initParts && initParts[initParts.length - 1] === "createRequire") {
            createRequireAliases.add(node.id.name);
          } else if (initParts && initParts[initParts.length - 1] === "getBuiltinModule") {
            getBuiltinModuleAliases.add(node.id.name);
          }
        }
      },
      ExportNamedDeclaration(node) {
        if (!node.source) return;
        const srcVal = node.source.type === "Literal" && typeof node.source.value === "string" ? node.source.value : null;
        if (isCloudServicesFile && !isTypeOnlyExportNamedDeclaration(node)) {
          for (const spec of node.specifiers ?? []) {
            if (spec.exportKind !== "type" && getExportedLocalName(spec) === "atomicTransitionStateDoc") {
              context.report({
                node: spec,
                message:
                  'Sub-layer boundary violation: packages/cloud/src/services/** cannot re-export "atomicTransitionStateDoc".',
              });
            }
          }
        }
        if (
          isWorkstationWritersFile &&
          !isTypeOnlyExportNamedDeclaration(node) &&
          srcVal !== null &&
          /(?:^|\/)browserSession(?:\.[cm]?[jt]s)?$/.test(srcVal)
        ) {
          for (const spec of node.specifiers ?? []) {
            if (spec.exportKind !== "type" && getExportedLocalName(spec) === "BrowserSession") {
              context.report({
                node: spec,
                message:
                  'Sub-layer boundary violation: packages/workstation/src/writers/** cannot value re-export "BrowserSession".',
              });
            }
          }
        }
        if (
          isProdPackage &&
          node.source.type === "Literal" &&
          (node.source.value === "node:module" || node.source.value === "module")
        ) {
          for (const spec of node.specifiers ?? []) {
            if (getExportedLocalName(spec) === "createRequire") {
              context.report({
                node: spec,
                message: `Package boundary violation: re-exporting createRequire from "${node.source.value}" is forbidden in production packages.`,
              });
            }
          }
        }
        checkSpecifier(node.source);
        if (isKernelFile && !isTypeOnlyExportNamedDeclaration(node)) {
          checkKernelTransitiveImports(node.source);
        }
      },
      ExportAllDeclaration(node) {
        if (
          isProdPackage &&
          node.exportKind !== "type" &&
          node.source?.type === "Literal" &&
          (node.source.value === "node:module" || node.source.value === "module")
        ) {
          context.report({
            node,
            message: `Package boundary violation: re-exporting from "${node.source.value}" is forbidden in production packages.`,
          });
        }
        checkSpecifier(node.source);
        if (isKernelFile && node.exportKind !== "type") {
          checkKernelTransitiveImports(node.source);
        }
      },
      ImportExpression(node) {
        if (isProdPackage && (!node.source || node.source.type !== "Literal" || typeof node.source.value !== "string")) {
          context.report({
            node,
            message: "Package boundary violation: dynamic import(...) must use a static string literal.",
          });
          return;
        }
        checkSpecifier(node.source);
        if (isKernelFile) {
          checkKernelTransitiveImports(node.source);
        }
      },
      Literal(node) {
        if (typeof node.value === "string") checkPageEvaluateSnippet(node, node.value);
      },
      TemplateElement(node) {
        checkPageEvaluateSnippet(node, node.value?.cooked ?? node.value?.raw);
      },
      MemberExpression(node) {
        if (!isCloudServicesFile) return;
        const objTarget = unwrapCalleeDown(node.object);
        if (
          objTarget?.type === "Identifier" &&
          cloudDbKitNamespaces.has(objTarget.name) &&
          getResolvedMemberPropertyName(context, node) === "atomicTransitionStateDoc"
        ) {
          context.report({
            node,
            message:
              'Sub-layer boundary violation: packages/cloud/src/services/** cannot access "atomicTransitionStateDoc" from kit/db namespace.',
          });
        }
      },
      CallExpression(node) {
        if (!isProdPackage) return;
        const callee = unwrapCalleeDown(node.callee);
        if (!callee) return;
        if (!isPageCommonFile && callee.type === "MemberExpression") {
          const evalProp = getResolvedMemberPropertyName(context, callee);
          const evalObj = unwrapCalleeDown(callee.object);
          const isPageObj =
            (evalObj?.type === "Identifier" && evalObj.name === "page") ||
            (evalObj?.type === "MemberExpression" && getResolvedMemberPropertyName(context, evalObj) === "page");
          if (evalProp === "evaluate" && isPageObj) {
            context.report({
              node,
              message:
                "Sub-layer boundary violation: page.evaluate() is restricted to packages/workstation/src/ego/in-page/pageCommon.ts. Route DOM scripts through evalInPage().",
            });
            return;
          }
        }
        const resolvedParts = resolveGlobalMemberChain(context, callee);
        if (callee.type === "Identifier" && callee.name === "require") {
          context.report({
            node,
            message: "Package boundary violation: calling require() is forbidden in production packages.",
          });
          return;
        }
        if (
          callee.type === "MemberExpression" &&
          getResolvedMemberPropertyName(context, callee) === "require" &&
          callee.object?.type === "Identifier" &&
          (GLOBAL_SCOPE_NAMES.has(callee.object.name) || callee.object.name === "module")
        ) {
          context.report({
            node,
            message: "Package boundary violation: calling require() is forbidden in production packages.",
          });
          return;
        }
        const isCreateRequireCall =
          (callee.type === "Identifier" && (callee.name === "createRequire" || createRequireAliases.has(callee.name))) ||
          (callee.type === "MemberExpression" && getResolvedMemberPropertyName(context, callee) === "createRequire") ||
          Boolean(resolvedParts && resolvedParts[resolvedParts.length - 1] === "createRequire");
        if (isCreateRequireCall) {
          context.report({
            node,
            message: "Package boundary violation: calling createRequire() is forbidden in production packages.",
          });
          return;
        }
        const isGetBuiltinModuleCall =
          (callee.type === "Identifier" && (callee.name === "getBuiltinModule" || getBuiltinModuleAliases.has(callee.name))) ||
          (callee.type === "MemberExpression" && getResolvedMemberPropertyName(context, callee) === "getBuiltinModule") ||
          Boolean(resolvedParts && resolvedParts[resolvedParts.length - 1] === "getBuiltinModule");
        if (isGetBuiltinModuleCall) {
          context.report({
            node,
            message: "Package boundary violation: calling process.getBuiltinModule() is forbidden in production packages.",
          });
          return;
        }
        if (
          callee.type === "MemberExpression" &&
          callee.computed &&
          isGlobalTargetExpr(context, callee.object, "process") &&
          getResolvedMemberPropertyName(context, callee) === null
        ) {
          context.report({
            node,
            message:
              "Package boundary violation: computed dynamic call process[expr]() is forbidden in production packages.",
          });
        }
      },
    };
  },
};

const pureKernelRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Keep *.kernel.ts deterministic and free of wall-clock, randomness, timers, fetch, and error-swallowing catches.",
    },
    schema: [],
  },
  create(context) {
    const normFilename = normalizeFilename(context.filename);
    if (!normFilename.endsWith(".kernel.ts")) return {};

    return {
      CallExpression(node) {
        const parts = resolveGlobalMemberChain(context, node.callee);
        if (!parts || parts.length === 0) return;

        if (parts.length === 2 && parts[0] === "Date" && parts[1] === "now") {
          context.report({
            node,
            message:
              "Pure kernel violation: Date.now() is forbidden in *.kernel.ts. Pass nowUtcMs as an explicit parameter.",
          });
          return;
        }
        if (parts.length === 1 && parts[0] === "Date") {
          context.report({
            node,
            message:
              "Pure kernel violation: Date() is forbidden in *.kernel.ts. Pass an explicit timestamp parameter instead.",
          });
          return;
        }
        if (parts.length === 2 && parts[0] === "Math" && parts[1] === "random") {
          context.report({
            node,
            message:
              "Pure kernel violation: Math.random() is forbidden in *.kernel.ts. Pass deterministic inputs or a seed as explicit parameters.",
          });
          return;
        }
        if (parts.length === 2 && parts[0] === "performance" && parts[1] === "now") {
          context.report({
            node,
            message:
              "Pure kernel violation: performance.now() is forbidden in *.kernel.ts. Pass nowUtcMs as an explicit parameter.",
          });
          return;
        }
        if (
          parts.length === 2 &&
          parts[0] === "crypto" &&
          (parts[1] === "randomUUID" || parts[1] === "getRandomValues")
        ) {
          context.report({
            node,
            message: `Pure kernel violation: crypto.${parts[1]}() is forbidden in *.kernel.ts. Pass deterministic inputs or a seed as explicit parameters.`,
          });
          return;
        }
        if (parts.length === 2 && parts[0] === "Reflect" && parts[1] === "construct") {
          const targetParts = resolveGlobalMemberChain(context, node.arguments?.[0]);
          if (targetParts && targetParts.length === 1 && targetParts[0] === "Date") {
            context.report({
              node,
              message:
                "Pure kernel violation: Reflect.construct(Date, ...) is forbidden in *.kernel.ts. Pass an explicit timestamp parameter instead.",
            });
            return;
          }
        }
        if (parts.length === 1 && PURE_KERNEL_FORBIDDEN_GLOBALS.has(parts[0])) {
          context.report({
            node,
            message: `Pure kernel violation: ${parts[0]}() is forbidden in *.kernel.ts. Keep timers and network I/O outside the kernel.`,
          });
        }
      },
      MemberExpression(node) {
        if (node.parent?.type === "CallExpression" && node.parent.callee === node) return;
        const parts = resolveGlobalMemberChain(context, node);
        if (!parts || parts.length !== 2) return;
        if (parts[0] === "Date" && parts[1] === "now") {
          context.report({
            node,
            message:
              "Pure kernel violation: referencing Date.now is forbidden in *.kernel.ts. Pass nowUtcMs as an explicit parameter.",
          });
        } else if (parts[0] === "Math" && parts[1] === "random") {
          context.report({
            node,
            message:
              "Pure kernel violation: referencing Math.random is forbidden in *.kernel.ts. Pass deterministic inputs or a seed as explicit parameters.",
          });
        } else if (parts[0] === "performance" && parts[1] === "now") {
          context.report({
            node,
            message:
              "Pure kernel violation: referencing performance.now is forbidden in *.kernel.ts. Pass nowUtcMs as an explicit parameter.",
          });
        } else if (parts[0] === "crypto" && (parts[1] === "randomUUID" || parts[1] === "getRandomValues")) {
          context.report({
            node,
            message: `Pure kernel violation: referencing crypto.${parts[1]} is forbidden in *.kernel.ts. Pass deterministic inputs or a seed as explicit parameters.`,
          });
        }
      },
      VariableDeclarator(node) {
        if (node.id?.type !== "ObjectPattern" || !node.init) return;
        const initParts = resolveGlobalMemberChain(context, node.init);
        if (!initParts || initParts.length !== 1) return;
        for (const prop of node.id.properties ?? []) {
          if (prop.type !== "Property") continue;
          const keyName = getPropertyKeyName(prop);
          if (
            (initParts[0] === "Date" && keyName === "now") ||
            (initParts[0] === "Math" && keyName === "random") ||
            (initParts[0] === "performance" && keyName === "now") ||
            (initParts[0] === "crypto" && (keyName === "randomUUID" || keyName === "getRandomValues"))
          ) {
            context.report({
              node: prop,
              message: `Pure kernel violation: destructuring ${initParts[0]}.${keyName} is forbidden in *.kernel.ts.`,
            });
          }
        }
      },
      NewExpression(node) {
        const parts = resolveGlobalMemberChain(context, node.callee);
        const hasSpread = node.arguments.some((a) => a?.type === "SpreadElement");
        if (parts && parts.length === 1 && parts[0] === "Date" && (node.arguments.length === 0 || hasSpread)) {
          context.report({
            node,
            message: hasSpread
              ? "Pure kernel violation: spread new Date(...) is forbidden in *.kernel.ts. Pass an explicit timestamp parameter instead."
              : "Pure kernel violation: zero-arg new Date() is forbidden in *.kernel.ts. Pass an explicit timestamp parameter instead.",
          });
        }
      },
      CatchClause(node) {
        if (!allPathsTerminate(node.body)) {
          context.report({
            node,
            message:
              "Pure kernel violation: catch block in *.kernel.ts must throw or return explicitly instead of swallowing errors.",
          });
        }
      },
    };
  },
};

function resolveIdentifierVariable(context, identNode) {
  if (!identNode || identNode.type !== "Identifier") return null;
  const scope = context.sourceCode.getScope(identNode);
  const directRef = scope.references?.find((r) => r.identifier === identNode);
  if (directRef?.resolved) return directRef.resolved;
  let cur = scope;
  while (cur) {
    const found = cur.set?.get(identNode.name) ?? cur.variables?.find((v) => v.name === identNode.name);
    if (found) return found;
    cur = cur.upper;
  }
  return null;
}

function getObjectPatternKeyForVar(pattern, targetName) {
  if (!pattern || pattern.type !== "ObjectPattern") return null;
  for (const prop of pattern.properties ?? []) {
    if (prop.type !== "Property") continue;
    const keyName = getPropertyKeyName(prop);
    if (!keyName) continue;
    if (prop.value?.type === "Identifier" && prop.value.name === targetName) {
      return keyName;
    }
  }
  return null;
}

function resolveContainerExpr(context, expr, visitedVars = new Set()) {
  const cur = unwrapCalleeDown(expr);
  if (!cur) return null;
  if (cur.type === "ArrayExpression" || cur.type === "ObjectExpression") return cur;
  if (cur.type !== "Identifier") return null;
  const variable = resolveIdentifierVariable(context, cur);
  if (!variable || visitedVars.has(variable)) return null;
  visitedVars.add(variable);
  for (const def of variable.defs ?? []) {
    if (def.type === "Variable" && def.node?.type === "VariableDeclarator" && def.node.id?.type === "Identifier" && def.node.init) {
      const resolved = resolveContainerExpr(context, def.node.init, visitedVars);
      if (resolved) return resolved;
    }
  }
  return null;
}

function isCasReference(context, expr, visitedVars = new Set()) {
  const cur = unwrapCalleeDown(expr);
  if (!cur) return false;

  if (cur.type === "MemberExpression") {
    const prop = getMemberPropertyName(cur);
    if (prop !== null && CAS_FN_NAMES.has(prop)) return true;
    const container = resolveContainerExpr(context, cur.object, new Set(visitedVars));
    if (container?.type === "ArrayExpression") {
      if (cur.computed && cur.property?.type === "Literal" && typeof cur.property.value === "number") {
        const elem = container.elements?.[cur.property.value];
        return Boolean(elem && isCasReference(context, elem, visitedVars));
      }
      if (cur.computed) {
        return (container.elements ?? []).some((elem) => elem && isCasReference(context, elem, visitedVars));
      }
    }
    if (container?.type === "ObjectExpression") {
      if (prop !== null) {
        for (const p of container.properties ?? []) {
          if (p.type === "Property" && getPropertyKeyName(p) === prop) {
            if (isCasReference(context, p.value, visitedVars)) return true;
          }
        }
      } else if (cur.computed) {
        return (container.properties ?? []).some(
          (p) => p.type === "Property" && isCasReference(context, p.value, visitedVars),
        );
      }
    }
    return false;
  }

  if (
    cur.type === "CallExpression" &&
    cur.callee?.type === "MemberExpression" &&
    getMemberPropertyName(cur.callee) === "bind"
  ) {
    return isCasReference(context, cur.callee.object, visitedVars);
  }

  if (cur.type !== "Identifier") return false;

  const variable = resolveIdentifierVariable(context, cur);
  if (!variable) return CAS_FN_NAMES.has(cur.name);
  if (visitedVars.has(variable)) return false;
  visitedVars.add(variable);

  for (const def of variable.defs ?? []) {
    if (def.type === "ImportBinding" && def.node?.type === "ImportSpecifier") {
      const impName = getImportedName(def.node);
      if (impName && CAS_FN_NAMES.has(impName)) return true;
    }
    if (def.type === "FunctionName" && def.node?.type === "TSDeclareFunction") {
      if (CAS_FN_NAMES.has(cur.name)) return true;
    }
    if (def.type === "Parameter" && CAS_FN_NAMES.has(cur.name)) return true;
    if (def.type === "Variable" && def.node?.type === "VariableDeclarator") {
      if (def.node.id?.type === "Identifier") {
        if (def.node.init) {
          if (isCasReference(context, def.node.init, visitedVars)) return true;
        } else if (
          CAS_FN_NAMES.has(cur.name) &&
          !(variable.references ?? []).some((r) => r.isWrite?.() && r.identifier?.parent?.type === "AssignmentExpression")
        ) {
          return true;
        }
      } else if (def.node.id?.type === "ObjectPattern") {
        const keyName = getObjectPatternKeyForVar(def.node.id, variable.name);
        if (keyName && CAS_FN_NAMES.has(keyName)) return true;
        if (keyName && def.node.init) {
          const container = resolveContainerExpr(context, def.node.init, new Set(visitedVars));
          if (container?.type === "ObjectExpression") {
            for (const p of container.properties ?? []) {
              if (p.type === "Property" && getPropertyKeyName(p) === keyName && isCasReference(context, p.value, visitedVars)) {
                return true;
              }
            }
          }
        }
      } else if (def.node.id?.type === "ArrayPattern" && def.node.init) {
        const container = resolveContainerExpr(context, def.node.init, new Set(visitedVars));
        if (container?.type === "ArrayExpression") {
          const idx = (def.node.id.elements ?? []).findIndex((el) => el?.type === "Identifier" && el.name === variable.name);
          if (idx >= 0 && container.elements?.[idx] && isCasReference(context, container.elements[idx], visitedVars)) {
            return true;
          }
        }
      }
    }
  }

  for (const ref of variable.references ?? []) {
    if (!ref.isWrite?.()) continue;
    const parent = ref.identifier?.parent;
    if (parent?.type === "AssignmentExpression" && parent.left === ref.identifier) {
      if (isCasReference(context, parent.right, visitedVars)) return true;
    }
  }

  return (variable.defs?.length ?? 0) === 0 && CAS_FN_NAMES.has(cur.name);
}

function walkUpTransparentExpr(node) {
  let cur = node;
  while (cur && cur.parent) {
    const p = cur.parent;
    if (
      p.type === "ParenthesizedExpression" ||
      p.type === "ChainExpression" ||
      p.type === "TSAsExpression" ||
      p.type === "TSSatisfiesExpression" ||
      p.type === "TSNonNullExpression" ||
      p.type === "TSTypeAssertion" ||
      p.type === "AwaitExpression"
    ) {
      cur = p;
      continue;
    }
    if (p.type === "SequenceExpression") {
      if (p.expressions[p.expressions.length - 1] === cur) {
        cur = p;
        continue;
      }
      return { node: cur, parent: p, truncatedInSequence: true };
    }
    if (p.type === "ConditionalExpression" && (p.consequent === cur || p.alternate === cur)) {
      cur = p;
      continue;
    }
    if (p.type === "LogicalExpression" && p.right === cur) {
      cur = p;
      continue;
    }
    return { node: cur, parent: p, truncatedInSequence: false };
  }
  return { node: cur, parent: null, truncatedInSequence: false };
}

function isSimpleValueConsumed(context, expr, visitedVars = new Set()) {
  const { node: cur, parent, truncatedInSequence } = walkUpTransparentExpr(expr);
  if (truncatedInSequence || !parent) return false;

  if (parent.type === "ExpressionStatement") return false;
  if (parent.type === "UnaryExpression" && parent.operator === "void") return false;

  if (parent.type === "VariableDeclarator" && parent.init === cur) {
    return isBindingNodeConsumed(context, parent.id, parent, "projected", visitedVars);
  }
  if (parent.type === "AssignmentExpression" && parent.right === cur) {
    if (parent.parent?.type === "ExpressionStatement") {
      return isAssignmentTargetConsumed(context, parent.left, "projected", visitedVars);
    }
    return isSimpleValueConsumed(context, parent, visitedVars);
  }
  return true;
}

function isProjectedVarConsumed(context, variable, visitedVars = new Set()) {
  if (!variable || visitedVars.has(variable)) return false;
  visitedVars.add(variable);

  for (const ref of variable.references ?? []) {
    if (!ref.isRead?.()) continue;
    const { node: cur, parent, truncatedInSequence } = walkUpTransparentExpr(ref.identifier);
    if (truncatedInSequence || !parent) continue;
    if (parent.type === "ExpressionStatement") continue;
    if (parent.type === "UnaryExpression" && parent.operator === "void") continue;
    if (parent.type === "VariableDeclarator" && parent.init === cur) {
      if (isBindingNodeConsumed(context, parent.id, parent, "projected", visitedVars)) return true;
      continue;
    }
    return true;
  }
  return false;
}

function isWholeCasVarConsumed(context, variable, visitedVars = new Set()) {
  if (!variable || visitedVars.has(variable)) return false;
  visitedVars.add(variable);

  for (const ref of variable.references ?? []) {
    if (!ref.isRead?.()) continue;
    if (isCasExprConsumed(context, ref.identifier, "cas", visitedVars)) return true;
  }
  return false;
}

function isArrayVarConsumed(context, variable, elemIdx, visitedVars = new Set()) {
  if (!variable || visitedVars.has(variable)) return false;
  visitedVars.add(variable);

  for (const ref of variable.references ?? []) {
    if (!ref.isRead?.()) continue;
    const { node: cur, parent, truncatedInSequence } = walkUpTransparentExpr(ref.identifier);
    if (truncatedInSequence || !parent) continue;
    if (parent.type === "ExpressionStatement") continue;
    if (parent.type === "UnaryExpression" && parent.operator === "void") continue;

    if (parent.type === "CallExpression" && parent.arguments.includes(cur)) {
      if (
        parent.callee?.type === "MemberExpression" &&
        parent.callee.object?.type === "Identifier" &&
        parent.callee.object.name === "Promise" &&
        PROMISE_AGGREGATOR_METHODS.has(getMemberPropertyName(parent.callee) ?? "")
      ) {
        if (isPromiseCollectionConsumed(context, parent, elemIdx, visitedVars)) return true;
        continue;
      }
      return true;
    }
    if (parent.type === "MemberExpression" && parent.object === cur) {
      const prop = getMemberPropertyName(parent);
      if (parent.parent?.type === "CallExpression" && parent.parent.callee === parent && prop && ARRAY_INSPECT_METHODS.has(prop)) {
        if (isArrayIterMethodConsumed(context, parent.parent, visitedVars)) return true;
        continue;
      }
      if (parent.computed && parent.property?.type === "Literal" && typeof parent.property.value === "number") {
        if (isCasExprConsumed(context, parent, "cas", visitedVars)) return true;
        continue;
      }
      if (prop === "length") continue;
    }
    if (parent.type === "ForOfStatement" && parent.right === cur) {
      if (isBindingNodeConsumed(context, parent.left, parent, "cas", visitedVars)) return true;
      continue;
    }
    if (parent.type === "ReturnStatement") return true;
    if (parent.type === "ArrowFunctionExpression" && parent.expression && parent.body === cur) return true;
    if (parent.type === "SpreadElement" && parent.parent?.type === "ArrayExpression") {
      const arr = parent.parent;
      const idx = arr.elements.indexOf(parent);
      if (isArrayLiteralConsumed(context, arr, idx, visitedVars)) return true;
    }
  }
  return false;
}

function isSettledResultVarConsumed(context, variable, visitedVars = new Set()) {
  if (!variable || visitedVars.has(variable)) return false;
  visitedVars.add(variable);

  for (const ref of variable.references ?? []) {
    if (!ref.isRead?.()) continue;
    const { node: cur, parent, truncatedInSequence } = walkUpTransparentExpr(ref.identifier);
    if (truncatedInSequence || !parent) continue;
    if (parent.type === "ExpressionStatement") continue;
    if (parent.type === "UnaryExpression" && parent.operator === "void") continue;
    if (parent.type === "MemberExpression" && parent.object === cur) {
      const prop = getMemberPropertyName(parent);
      if (prop === "status") return true;
      if (prop === "value") {
        if (isCasExprConsumed(context, parent, "cas", visitedVars)) return true;
        continue;
      }
    }
    if (parent.type === "ReturnStatement") return true;
    if (parent.type === "CallExpression" && parent.arguments.includes(cur)) return true;
  }
  return false;
}

function isBindingNodeConsumed(context, pattern, declNode, mode, visitedVars = new Set()) {
  if (!pattern) return false;
  const declaredVars = context.sourceCode.getDeclaredVariables(declNode) ?? [];
  const findVar = (name) => declaredVars.find((v) => v.name === name) ?? null;

  if (pattern.type === "Identifier") {
    const v = findVar(pattern.name);
    if (mode === "cas") return isWholeCasVarConsumed(context, v, visitedVars);
    if (mode === "settled") return isSettledResultVarConsumed(context, v, visitedVars);
    if (mode === "array") return isArrayVarConsumed(context, v, null, visitedVars);
    return isProjectedVarConsumed(context, v, visitedVars);
  }

  if (pattern.type === "ObjectPattern") {
    if (!pattern.properties || pattern.properties.length === 0) return false;
    for (const prop of pattern.properties) {
      if (prop.type === "RestElement") {
        if (isBindingNodeConsumed(context, prop.argument, declNode, mode, visitedVars)) return true;
        continue;
      }
      if (prop.type === "Property") {
        const keyName = getPropertyKeyName(prop);
        if (mode === "cas" && !CAS_RESULT_FIELDS.has(keyName ?? "")) continue;
        const childMode = mode === "cas" ? "projected" : mode;
        if (isBindingNodeConsumed(context, prop.value, declNode, childMode, visitedVars)) return true;
      }
    }
    return false;
  }

  if (pattern.type === "ArrayPattern") {
    return false;
  }

  return false;
}

function isAssignmentTargetConsumed(context, target, mode, visitedVars = new Set()) {
  if (!target) return false;
  if (target.type === "Identifier") {
    const v = resolveIdentifierVariable(context, target);
    if (mode === "cas") return isWholeCasVarConsumed(context, v, visitedVars);
    if (mode === "settled") return isSettledResultVarConsumed(context, v, visitedVars);
    return isProjectedVarConsumed(context, v, visitedVars);
  }
  if (target.type === "ObjectPattern") {
    if (!target.properties || target.properties.length === 0) return false;
    for (const prop of target.properties) {
      if (prop.type === "RestElement") {
        if (isAssignmentTargetConsumed(context, prop.argument, mode, visitedVars)) return true;
      } else if (prop.type === "Property") {
        const keyName = getPropertyKeyName(prop);
        const childMode = mode === "cas" && CAS_RESULT_FIELDS.has(keyName ?? "") ? "projected" : mode;
        if (isAssignmentTargetConsumed(context, prop.value, childMode, visitedVars)) return true;
      }
    }
    return false;
  }
  if (target.type === "ArrayPattern") return false;
  return false;
}

function isFunctionParamConsumedInBody(context, fnNode, paramPattern, mode, visitedVars = new Set()) {
  const declaredVars = context.sourceCode.getDeclaredVariables(fnNode) ?? [];
  const checkPattern = (pat, curMode) => {
    if (!pat) return { used: false, returnedOnly: false };
    if (pat.type === "Identifier") {
      const v = declaredVars.find((dv) => dv.name === pat.name);
      if (!v || visitedVars.has(v)) return { used: false, returnedOnly: false };
      visitedVars.add(v);
      let hasDirectInspect = false;
      let hasReturnForward = false;
      for (const ref of v.references ?? []) {
        if (!ref.isRead?.()) continue;
        const { node: cur, parent, truncatedInSequence } = walkUpTransparentExpr(ref.identifier);
        if (truncatedInSequence || !parent) continue;
        if (parent.type === "ExpressionStatement") continue;
        if (parent.type === "UnaryExpression" && parent.operator === "void") continue;
        if (parent.type === "ReturnStatement") {
          hasReturnForward = true;
          continue;
        }
        if (parent.type === "ArrowFunctionExpression" && parent.expression && parent.body === cur) {
          hasReturnForward = true;
          continue;
        }
        if (curMode === "cas") {
          if (parent.type === "MemberExpression" && parent.object === cur) {
            const prop = getMemberPropertyName(parent);
            if (!CAS_RESULT_FIELDS.has(prop ?? "")) continue;
            const memWalk = walkUpTransparentExpr(parent);
            if (memWalk.truncatedInSequence || !memWalk.parent) continue;
            if (memWalk.parent.type === "ExpressionStatement") continue;
            if (memWalk.parent.type === "UnaryExpression" && memWalk.parent.operator === "void") continue;
            if (
              memWalk.parent.type === "ReturnStatement" ||
              (memWalk.parent.type === "ArrowFunctionExpression" && memWalk.parent.expression && memWalk.parent.body === memWalk.node)
            ) {
              hasReturnForward = true;
              continue;
            }
            hasDirectInspect = true;
            continue;
          }
          if (parent.type === "CallExpression" && parent.arguments.includes(cur)) {
            hasDirectInspect = true;
            continue;
          }
          if (parent.type === "VariableDeclarator" && parent.init === cur) {
            if (isBindingNodeConsumed(context, parent.id, parent, "cas", visitedVars)) {
              hasDirectInspect = true;
            }
            continue;
          }
        } else {
          hasDirectInspect = true;
        }
      }
      return { used: hasDirectInspect || hasReturnForward, returnedOnly: !hasDirectInspect && hasReturnForward };
    }
    if (pat.type === "ObjectPattern") {
      if (!pat.properties || pat.properties.length === 0) return { used: false, returnedOnly: false };
      let anyUsed = false;
      let anyDirect = false;
      for (const prop of pat.properties) {
        if (prop.type === "RestElement") {
          const r = checkPattern(prop.argument, curMode);
          if (r.used) anyUsed = true;
          if (r.used && !r.returnedOnly) anyDirect = true;
        } else if (prop.type === "Property") {
          const keyName = getPropertyKeyName(prop);
          const childMode = curMode === "cas" && CAS_RESULT_FIELDS.has(keyName ?? "") ? "projected" : curMode;
          const r = checkPattern(prop.value, childMode);
          if (r.used) anyUsed = true;
          if (r.used && !r.returnedOnly) anyDirect = true;
        }
      }
      return { used: anyUsed, returnedOnly: anyUsed && !anyDirect };
    }
    return { used: false, returnedOnly: false };
  };

  return checkPattern(paramPattern, mode);
}

function isArrayIterMethodConsumed(context, callExpr, visitedVars = new Set()) {
  const prop = getMemberPropertyName(callExpr.callee);
  const cb = callExpr.arguments?.[0];
  if (cb && (cb.type === "ArrowFunctionExpression" || cb.type === "FunctionExpression")) {
    const paramIdx = prop === "reduce" || prop === "reduceRight" ? 1 : 0;
    const param = cb.params?.[paramIdx];
    if (!param) return false;
    const analysis = isFunctionParamConsumedInBody(context, cb, param, "cas", visitedVars);
    if (!analysis.used) return false;
    if (analysis.returnedOnly) {
      return isSimpleValueConsumed(context, callExpr, visitedVars);
    }
    return true;
  }
  return isSimpleValueConsumed(context, callExpr, visitedVars);
}

function isPromiseCollectionConsumed(context, promiseCall, elemIdx, visitedVars = new Set()) {
  const method = getMemberPropertyName(promiseCall.callee);
  const isSettled = method === "allSettled";
  const { node: cur, parent, truncatedInSequence } = walkUpTransparentExpr(promiseCall);
  if (truncatedInSequence || !parent) return false;

  if (parent.type === "ExpressionStatement") return false;
  if (parent.type === "UnaryExpression" && parent.operator === "void") return false;

  if (parent.type === "ReturnStatement") return true;
  if (parent.type === "ArrowFunctionExpression" && parent.expression && parent.body === cur) return true;

  if (parent.type === "MemberExpression" && parent.object === cur) {
    const prop = getMemberPropertyName(parent);
    if (parent.parent?.type === "CallExpression" && parent.parent.callee === parent) {
      const chainCall = parent.parent;
      if (prop && ARRAY_INSPECT_METHODS.has(prop)) {
        return isArrayIterMethodConsumed(context, chainCall, visitedVars);
      }
      if (prop === "forEach") {
        const cb = chainCall.arguments?.[0];
        if (!cb || (cb.type !== "ArrowFunctionExpression" && cb.type !== "FunctionExpression")) return false;
        const param = cb.params?.[0];
        if (!param) return false;
        return isFunctionParamConsumedInBody(context, cb, param, isSettled ? "settled" : "cas", visitedVars).used;
      }
      if (prop === "then") {
        const cb = chainCall.arguments?.[0];
        if (cb && (cb.type === "ArrowFunctionExpression" || cb.type === "FunctionExpression")) {
          const param = cb.params?.[0];
          if (!param) return false;
          const analysis = isFunctionParamConsumedInBody(context, cb, param, "array", visitedVars);
          if (!analysis.used) return false;
          if (analysis.returnedOnly) return isSimpleValueConsumed(context, chainCall, visitedVars);
          return true;
        }
        return isSimpleValueConsumed(context, chainCall, visitedVars);
      }
      if (prop === "catch" || prop === "finally") {
        return isPromiseCollectionConsumed(context, chainCall, elemIdx, visitedVars);
      }
    }
    if (parent.computed && parent.property?.type === "Literal" && typeof parent.property.value === "number") {
      if (elemIdx === null || parent.property.value === elemIdx) {
        return isCasExprConsumed(context, parent, isSettled ? "settled" : "cas", visitedVars);
      }
    }
    return false;
  }

  if (parent.type === "VariableDeclarator" && parent.init === cur) {
    const id = parent.id;
    const declaredVars = context.sourceCode.getDeclaredVariables(parent) ?? [];
    if (id.type === "ArrayPattern") {
      if (elemIdx === null) return false;
      const elems = id.elements ?? [];
      if (elemIdx < elems.length) {
        const targetElem = elems[elemIdx];
        if (!targetElem) return false;
        if (targetElem.type === "RestElement") {
          const rv = declaredVars.find((v) => v.name === targetElem.argument?.name);
          return isArrayVarConsumed(context, rv, 0, visitedVars);
        }
        return isBindingNodeConsumed(context, targetElem, parent, isSettled ? "settled" : "cas", visitedVars);
      }
      const last = elems[elems.length - 1];
      if (last?.type === "RestElement" && last.argument?.type === "Identifier") {
        const rv = declaredVars.find((v) => v.name === last.argument.name);
        return isArrayVarConsumed(context, rv, elemIdx - (elems.length - 1), visitedVars);
      }
      return false;
    }
    if (id.type === "Identifier") {
      const arrVar = declaredVars.find((v) => v.name === id.name);
      return isArrayVarConsumed(context, arrVar, elemIdx, visitedVars);
    }
    return false;
  }

  if (parent.type === "CallExpression" && parent.arguments.includes(cur)) return true;
  return false;
}

function isArrayLiteralConsumed(context, arrExpr, elemIdx, visitedVars = new Set()) {
  const { node: cur, parent, truncatedInSequence } = walkUpTransparentExpr(arrExpr);
  if (truncatedInSequence || !parent) return false;
  if (parent.type === "ExpressionStatement") return false;
  if (parent.type === "UnaryExpression" && parent.operator === "void") return false;

  if (parent.type === "CallExpression" && parent.arguments.includes(cur)) {
    if (
      parent.callee?.type === "MemberExpression" &&
      parent.callee.object?.type === "Identifier" &&
      parent.callee.object.name === "Promise" &&
      PROMISE_AGGREGATOR_METHODS.has(getMemberPropertyName(parent.callee) ?? "")
    ) {
      return isPromiseCollectionConsumed(context, parent, elemIdx, visitedVars);
    }
    return true;
  }
  if (parent.type === "VariableDeclarator" && parent.init === cur && parent.id?.type === "Identifier") {
    const arrVar = (context.sourceCode.getDeclaredVariables(parent) ?? []).find((v) => v.name === parent.id.name);
    return isArrayVarConsumed(context, arrVar, elemIdx, visitedVars);
  }
  if (parent.type === "ReturnStatement") return true;
  if (parent.type === "ArrowFunctionExpression" && parent.expression && parent.body === cur) return true;
  return false;
}

function isCasExprConsumed(context, expr, mode = "cas", visitedVars = new Set()) {
  const { node: cur, parent, truncatedInSequence } = walkUpTransparentExpr(expr);
  if (truncatedInSequence || !parent) return false;

  if (parent.type === "ExpressionStatement") return false;
  if (parent.type === "UnaryExpression" && (parent.operator === "void" || parent.operator === "!")) {
    return false;
  }
  if (parent.type === "ConditionalExpression" && parent.test === cur) return false;
  if (parent.type === "LogicalExpression" && parent.left === cur) return false;

  if (parent.type === "ReturnStatement") return true;
  if (parent.type === "ArrowFunctionExpression" && parent.expression && parent.body === cur) return true;

  if (parent.type === "MemberExpression" && parent.object === cur) {
    const prop = getMemberPropertyName(parent);
    if (parent.parent?.type === "CallExpression" && parent.parent.callee === parent) {
      const chainCall = parent.parent;
      if (prop === "then") {
        const onFulfilled = chainCall.arguments?.[0];
        if (
          !onFulfilled ||
          (onFulfilled.type === "Identifier" && onFulfilled.name === "undefined") ||
          (onFulfilled.type === "Literal" && onFulfilled.value === null)
        ) {
          return isCasExprConsumed(context, chainCall, mode, visitedVars);
        }
        if (onFulfilled.type === "ArrowFunctionExpression" || onFulfilled.type === "FunctionExpression") {
          const param = onFulfilled.params?.[0];
          if (!param) return false;
          const analysis = isFunctionParamConsumedInBody(context, onFulfilled, param, mode, visitedVars);
          if (!analysis.used) return false;
          if (analysis.returnedOnly) {
            return isSimpleValueConsumed(context, chainCall, visitedVars);
          }
          return true;
        }
        return isSimpleValueConsumed(context, chainCall, visitedVars);
      }
      if (prop === "catch" || prop === "finally") {
        return isCasExprConsumed(context, chainCall, mode, visitedVars);
      }
      return false;
    }

    if (mode === "cas") {
      if (!CAS_RESULT_FIELDS.has(prop ?? "")) return false;
      return isSimpleValueConsumed(context, parent, visitedVars);
    }
    if (mode === "settled") {
      if (prop === "status") return isSimpleValueConsumed(context, parent, visitedVars);
      if (prop === "value") return isCasExprConsumed(context, parent, "cas", visitedVars);
      return false;
    }
    return isSimpleValueConsumed(context, parent, visitedVars);
  }

  if (parent.type === "ArrayExpression") {
    const elemIdx = parent.elements.indexOf(cur);
    return isArrayLiteralConsumed(context, parent, elemIdx, visitedVars);
  }

  if (parent.type === "VariableDeclarator" && parent.init === cur) {
    return isBindingNodeConsumed(context, parent.id, parent, mode, visitedVars);
  }

  if (parent.type === "AssignmentExpression" && parent.right === cur) {
    if (parent.parent?.type === "ExpressionStatement") {
      return isAssignmentTargetConsumed(context, parent.left, mode, visitedVars);
    }
    return isCasExprConsumed(context, parent, mode, visitedVars);
  }

  if (parent.type === "CallExpression" && parent.arguments.includes(cur)) {
    const parentCalleeParts = resolveGlobalMemberChain(context, parent.callee);
    if (parentCalleeParts) {
      if (parentCalleeParts.length === 2 && parentCalleeParts[0] === "Promise" && parentCalleeParts[1] === "resolve") {
        return isCasExprConsumed(context, parent, mode, visitedVars);
      }
      if (
        (parentCalleeParts.length === 1 &&
          (parentCalleeParts[0] === "Boolean" ||
            parentCalleeParts[0] === "String" ||
            parentCalleeParts[0] === "Number" ||
            parentCalleeParts[0] === "Object")) ||
        (parentCalleeParts.length === 2 &&
          ((parentCalleeParts[0] === "JSON" && parentCalleeParts[1] === "stringify") ||
            (parentCalleeParts[0] === "Object" &&
              (parentCalleeParts[1] === "freeze" ||
                parentCalleeParts[1] === "keys" ||
                parentCalleeParts[1] === "values" ||
                parentCalleeParts[1] === "entries"))))
      ) {
        return isSimpleValueConsumed(context, parent, visitedVars);
      }
    }
    const localFn = resolveLocalFunctionNode(context, parent.callee);
    if (localFn) {
      const argIdx = parent.arguments.indexOf(cur);
      const param = localFn.params?.[argIdx];
      if (!param) return false;
      const analysis = isFunctionParamConsumedInBody(context, localFn, param, mode, visitedVars);
      if (!analysis.used) return false;
      if (analysis.returnedOnly) return isCasExprConsumed(context, parent, mode, visitedVars);
      return true;
    }
    return true;
  }

  if (parent.type === "Property" && parent.value === cur && parent.parent?.type === "ObjectExpression") {
    return isSimpleValueConsumed(context, parent.parent, visitedVars);
  }

  return false;
}

const noDiscardedCasRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Require checking the return value of CAS helper calls in packages/cloud/src.",
    },
    schema: [],
  },
  create(context) {
    const normFilename = normalizeFilename(context.filename);
    if (!/(?:^|\/)packages\/cloud\/src\//.test(normFilename)) return {};
    if (isTestOrReproPath(normFilename)) return {};
    const base = path.posix.basename(normFilename);
    if (CAS_EXCLUDED_BASENAMES.has(base)) return {};

    return {
      CallExpression(node) {
        const callee = unwrapCalleeDown(node.callee);
        let isCasCall = isCasReference(context, node.callee);
        if (!isCasCall && callee?.type === "MemberExpression") {
          const prop = getResolvedMemberPropertyName(context, callee);
          if ((prop === "call" || prop === "apply") && isCasReference(context, callee.object)) {
            isCasCall = true;
          }
        }
        if (!isCasCall) {
          const parts = resolveGlobalMemberChain(context, node.callee);
          if (
            parts &&
            parts.length === 2 &&
            parts[0] === "Reflect" &&
            parts[1] === "apply" &&
            node.arguments?.[0] &&
            isCasReference(context, node.arguments[0])
          ) {
            isCasCall = true;
          }
        }
        if (!isCasCall) return;
        if (!isCasExprConsumed(context, node, "cas")) {
          context.report({
            node,
            message:
              "Do not discard CAS result; use mustTransitionDoc / mustCasPatchDoc or inspect .moved / .updated",
          });
        }
      },
    };
  },
};

const noUnapprovedSuppressionRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Forbid unapproved lint/TypeScript suppression comments and TODO/FIXME/HACK/XXX markers in production packages.",
    },
    schema: [],
  },
  create(context) {
    const normFilename = normalizeFilename(context.filename);
    if (!/(?:^|\/)packages\//.test(normFilename)) return {};
    if (isTestOrReproPath(normFilename)) return {};
    const base = path.posix.basename(normFilename);
    if (base === "sharedRulesSnippet.ts" || base === "sharedDoudianRules.js") return {};

    return {
      Program() {
        const comments = context.sourceCode.getAllComments();
        for (const comment of comments) {
          if (comment.type === "Shebang") continue;
          const text = comment.value || "";

          if (SUPPRESSION_RE.test(text)) {
            const hasApprovedMeta =
              REASON_FIELD_RE.test(text) &&
              EXPIRES_FIELD_RE.test(text) &&
              APPROVED_BY_FIELD_RE.test(text);
            if (!hasApprovedMeta) {
              context.report({
                loc: comment.loc,
                message:
                  'Unapproved lint/TypeScript suppression comment. Fix the underlying issue, or include reason="...", expires="YYYY-MM-DD", and approvedBy="...".',
              });
            }
          }

          if (WORKAROUND_MARKER_RE.test(text)) {
            context.report({
              loc: comment.loc,
              message:
                "Unresolved TODO/FIXME/HACK/XXX comment in production code. Resolve it or move tracking out of production files.",
            });
          }
        }
      },
    };
  },
};

function collectAssignmentWriteTargets(pattern, out = []) {
  const cur = unwrapCalleeDown(pattern);
  if (!cur) return out;
  if (cur.type === "ArrayPattern") {
    for (const elem of cur.elements ?? []) {
      if (elem) collectAssignmentWriteTargets(elem, out);
    }
    return out;
  }
  if (cur.type === "ObjectPattern") {
    for (const prop of cur.properties ?? []) {
      if (prop.type === "Property") {
        collectAssignmentWriteTargets(prop.value, out);
      } else if (prop.type === "RestElement") {
        collectAssignmentWriteTargets(prop.argument, out);
      }
    }
    return out;
  }
  if (cur.type === "AssignmentPattern") {
    collectAssignmentWriteTargets(cur.left, out);
    return out;
  }
  if (cur.type === "RestElement") {
    collectAssignmentWriteTargets(cur.argument, out);
    return out;
  }
  out.push(cur);
  return out;
}

function checkAdminMemberWriteTarget(context, target, reportNode, verb) {
  if (!target || target.type !== "MemberExpression") return;
  const prop = getMemberPropertyName(target);
  if (prop && RAW_HTML_WRITE_PROPS.has(prop)) {
    context.report({
      node: reportNode,
      message: `Raw .${prop} ${verb} is forbidden in packages/admin/src. Use setHtml(el, html\`...\`) from packages/admin/src/safeHtml.js instead.`,
    });
    return;
  }
  if (target.computed) {
    context.report({
      node: reportNode,
      message: `Computed property ${verb} (obj[expr]) is forbidden in packages/admin/src to prevent dynamic .innerHTML/.outerHTML/.srcdoc sinks. Use a Map or static property with setHtml(el, html\`...\`) instead.`,
    });
  }
}

const noRawInnerHtmlRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Forbid raw DOM HTML sinks (.innerHTML, .outerHTML, .srcdoc, .insertAdjacentHTML, .createContextualFragment, document.write/writeln), computed property writes, and Reflect.set / Object.defineProperty(ies) in packages/admin/src.",
    },
    schema: [],
  },
  create(context) {
    const normFilename = normalizeFilename(context.filename);
    if (!/(?:^|\/)packages\/admin\/src\/.*\.js$/.test(normFilename)) return {};
    if (isTestOrReproPath(normFilename)) return {};
    if (/(?:^|\/)packages\/admin\/src\/safeHtml\.js$/.test(normFilename)) return {};
    if (path.posix.basename(normFilename) === "sharedDoudianRules.js") return {};

    const htmlAliases = new Set();
    const safeHtmlNamespaces = new Set();

    function isSafeHtmlFnExpr(expr, visitedVars = new Set()) {
      const cur = unwrapCalleeDown(expr);
      if (!cur) return false;
      if (cur.type === "Identifier") {
        if (htmlAliases.has(cur.name)) return true;
        const variable = resolveIdentifierVariable(context, cur);
        if (!variable) return cur.name === "html";
        if (visitedVars.has(variable)) return false;
        visitedVars.add(variable);
        for (const def of variable.defs ?? []) {
          if (def.type === "Variable" && def.node?.type === "VariableDeclarator" && def.node.id?.type === "Identifier" && def.node.init) {
            if (isSafeHtmlFnExpr(def.node.init, visitedVars)) return true;
          }
        }
        return (variable.defs?.length ?? 0) === 0 && cur.name === "html";
      }
      if (cur.type === "MemberExpression") {
        const obj = unwrapCalleeDown(cur.object);
        return (
          obj?.type === "Identifier" &&
          safeHtmlNamespaces.has(obj.name) &&
          getResolvedMemberPropertyName(context, cur) === "html"
        );
      }
      return false;
    }

    const checkWritePattern = (left, reportNode, verb) => {
      for (const target of collectAssignmentWriteTargets(left)) {
        checkAdminMemberWriteTarget(context, target, reportNode, verb);
      }
    };

    return {
      ImportDeclaration(node) {
        const srcVal = node.source?.type === "Literal" && typeof node.source.value === "string" ? node.source.value : null;
        if (!srcVal || !/(?:^|\/)safeHtml(?:\.[cm]?[jt]s)?$/.test(srcVal)) return;
        for (const spec of node.specifiers ?? []) {
          if (spec.type === "ImportSpecifier" && getImportedName(spec) === "html" && spec.local?.type === "Identifier") {
            htmlAliases.add(spec.local.name);
          } else if (spec.type === "ImportNamespaceSpecifier" && spec.local?.type === "Identifier") {
            safeHtmlNamespaces.add(spec.local.name);
          }
        }
      },
      AssignmentExpression(node) {
        checkWritePattern(node.left, node, "assignment");
      },
      UpdateExpression(node) {
        checkAdminMemberWriteTarget(context, unwrapCalleeDown(node.argument), node, "update");
      },
      ForInStatement(node) {
        if (node.left?.type !== "VariableDeclaration") {
          checkWritePattern(node.left, node, "assignment");
        }
      },
      ForOfStatement(node) {
        if (node.left?.type !== "VariableDeclaration") {
          checkWritePattern(node.left, node, "assignment");
        }
      },
      NewExpression(node) {
        const parts = resolveGlobalMemberChain(context, node.callee);
        if (parts && parts.length === 1 && parts[0] === "DOMParser") {
          context.report({
            node,
            message:
              "DOMParser is forbidden in packages/admin/src to prevent raw HTML parsing sinks. Use setHtml(el, html`...`) from packages/admin/src/safeHtml.js instead.",
          });
        }
      },
      CallExpression(node) {
        const callee = unwrapCalleeDown(node.callee);
        if (!callee) return;
        if (isSafeHtmlFnExpr(callee)) {
          context.report({
            node,
            message:
              "Calling html(...) as a regular function is forbidden in packages/admin/src. Always invoke it as a tagged template `html\\`...\\``.",
          });
          return;
        }
        const resolvedParts = resolveGlobalMemberChain(context, callee);
        if (resolvedParts && resolvedParts.length === 2) {
          const [root, member] = resolvedParts;
          if ((member === "write" || member === "writeln") && root === "document") {
            context.report({
              node,
              message: `Raw document.${member}() call is forbidden in packages/admin/src. Use setHtml(el, html\`...\`) from packages/admin/src/safeHtml.js instead.`,
            });
            return;
          }
          if (member === "set" && root === "Reflect") {
            context.report({
              node,
              message:
                "Reflect.set() call is forbidden in packages/admin/src to prevent dynamic DOM sink bypasses. Use setHtml(el, html`...`) from packages/admin/src/safeHtml.js instead.",
            });
            return;
          }
          if (member === "apply" && root === "Reflect" && node.arguments?.[0] && isSafeHtmlFnExpr(node.arguments[0])) {
            context.report({
              node,
              message:
                "Reflect.apply(html, ...) is forbidden in packages/admin/src. Always invoke html as a tagged template `html\\`...\\``.",
            });
            return;
          }
          if ((member === "defineProperty" || member === "defineProperties") && root === "Object") {
            context.report({
              node,
              message: `Object.${member}() call is forbidden in packages/admin/src to prevent dynamic DOM sink bypasses. Use setHtml(el, html\`...\`) from packages/admin/src/safeHtml.js instead.`,
            });
            return;
          }
          if (member === "getOwnPropertyDescriptors" && (root === "Object" || root === "Reflect")) {
            context.report({
              node,
              message: `${root}.getOwnPropertyDescriptors() call is forbidden in packages/admin/src to prevent dynamic DOM sink bypasses. Use setHtml(el, html\`...\`) from packages/admin/src/safeHtml.js instead.`,
            });
            return;
          }
          if (member === "getOwnPropertyDescriptor" && (root === "Object" || root === "Reflect")) {
            const propArg = node.arguments?.[1];
            const resolvedProp = resolveStaticStringExpr(context, propArg);
            const isStaticSafeProp = resolvedProp !== null && !RAW_HTML_WRITE_PROPS.has(resolvedProp);
            if (!isStaticSafeProp) {
              context.report({
                node,
                message: `${member}() on raw HTML sink or dynamic property is forbidden in packages/admin/src. Use setHtml(el, html\`...\`) from packages/admin/src/safeHtml.js instead.`,
              });
            }
            return;
          }
          if (member === "assign" && root === "Object") {
            for (const arg of node.arguments?.slice(1) ?? []) {
              if (arg?.type !== "ObjectExpression") {
                context.report({
                  node,
                  message:
                    "Object.assign() with non-literal source object is forbidden in packages/admin/src to prevent dynamic DOM sink bypasses. Copy known fields explicitly or use setHtml(el, html`...`).",
                });
                return;
              }
              for (const p of arg.properties ?? []) {
                if (p.type === "SpreadElement") {
                  context.report({
                    node,
                    message:
                      "Object.assign() with spread source property is forbidden in packages/admin/src to prevent dynamic DOM sink bypasses.",
                  });
                  return;
                }
                if (p.type !== "Property") continue;
                const keyName =
                  getPropertyKeyName(p) ?? (p.computed ? resolveStaticStringExpr(context, p.key) : null);
                if ((keyName && RAW_HTML_WRITE_PROPS.has(keyName)) || (p.computed && keyName === null)) {
                  context.report({
                    node,
                    message: `Object.assign() with ${keyName ? `.${keyName}` : "computed property"} is forbidden in packages/admin/src. Use setHtml(el, html\`...\`) from packages/admin/src/safeHtml.js instead.`,
                  });
                  return;
                }
              }
            }
            return;
          }
        }
        if (callee.type !== "MemberExpression") return;
        const prop = getResolvedMemberPropertyName(context, callee);
        if ((prop === "call" || prop === "apply") && isSafeHtmlFnExpr(callee.object)) {
          context.report({
            node,
            message:
              "Calling html via .call()/.apply() is forbidden in packages/admin/src. Always invoke it as a tagged template `html\\`...\\``.",
          });
          return;
        }
        if (
          prop === "insertAdjacentHTML" ||
          prop === "createContextualFragment" ||
          prop === "parseFromString" ||
          prop === "setHTMLUnsafe" ||
          prop === "parseHTMLUnsafe"
        ) {
          context.report({
            node,
            message: `Raw .${prop}() call is forbidden in packages/admin/src. Use setHtml(el, html\`...\`) from packages/admin/src/safeHtml.js instead.`,
          });
        }
      },
    };
  },
};

function readBalancedBraces(src, openIdx) {
  if (src[openIdx] !== "{") return null;
  let depth = 0;
  let quote = "";
  for (let i = openIdx; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === "\\" && i + 1 < src.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return { body: src.slice(openIdx + 1, i), endIdx: i };
    }
  }
  return null;
}

function offsetToBlockCommentLoc(comment, charOffset) {
  const prefix = (comment.value || "").slice(0, charOffset);
  const lines = prefix.split(/\r?\n/);
  const line = comment.loc.start.line + lines.length - 1;
  const col =
    lines.length === 1
      ? comment.loc.start.column + 2 + lines[0].length
      : lines[lines.length - 1].length;
  return {
    start: { line, column: col },
    end: { line, column: col + 1 },
  };
}

const noJsdocAnyRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Forbid explicit `any` inside JSDoc type annotations across production packages and scripts.",
    },
    schema: [],
  },
  create(context) {
    const normFilename = normalizeFilename(context.filename);
    const inScope = /(?:^|\/)(?:packages|scripts)\//.test(normFilename);
    if (!inScope) return {};
    if (isTestOrReproPath(normFilename)) return {};
    const base = path.posix.basename(normFilename);
    if (base === "sharedRulesSnippet.ts" || base === "sharedDoudianRules.js") return {};

    return {
      Program() {
        const comments = context.sourceCode.getAllComments();
        for (const comment of comments) {
          if (comment.type !== "Block") continue;
          const text = comment.value || "";
          JSDOC_ANY_TAG_RE.lastIndex = 0;
          let m;
          while ((m = JSDOC_ANY_TAG_RE.exec(text)) !== null) {
            const tag = m[1];
            let idx = m.index + m[0].length;
            const wsMatch = text.slice(idx).match(/^(?:[ \t]*\r?\n[ \t]*\*|[ \t])*/);
            if (wsMatch) idx += wsMatch[0].length;
            const hasUnsafeTypeText = (rawType) => {
              const typeText = rawType
                .replace(/\r?\n[ \t]*\*(?=[ \t]|$)/g, " ")
                .replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, "");
              return (
                /\bany\b/.test(typeText) ||
                /\*/.test(typeText) ||
                JSDOC_JSON_PARSE_RETURN_RE.test(typeText)
              );
            };
            if (text[idx] === "{") {
              const bal = readBalancedBraces(text, idx);
              if (!bal) continue;
              if (hasUnsafeTypeText(bal.body)) {
                const atOffset = text.indexOf("@", m.index);
                context.report({
                  loc: offsetToBlockCommentLoc(comment, atOffset >= 0 ? atOffset : m.index),
                  message: `JSDoc @${tag} type must not use \`any\`, wildcard \`*\`, or \`ReturnType<typeof JSON.parse>\`. Replace with a concrete type or \`unknown\`.`,
                });
                continue;
              }
              idx = bal.endIdx + 1;
            }
            if (tag === "template") {
              const cleanedRest = text
                .slice(idx)
                .replace(/\r?\n[ \t]*\*?(?=[ \t]|$)/g, "\n")
                .replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, "");
              const clause = cleanedRest.split(/\n|[ \t]@[A-Za-z]/, 1)[0] ?? "";
              for (const defMatch of clause.matchAll(/=\s*([^,\]\r\n]+)/g)) {
                const defType = defMatch[1] ?? "";
                if (/\bany\b/.test(defType) || JSDOC_JSON_PARSE_RETURN_RE.test(defType)) {
                  const atOffset = text.indexOf("@", m.index);
                  context.report({
                    loc: offsetToBlockCommentLoc(comment, atOffset >= 0 ? atOffset : m.index),
                    message:
                      "JSDoc @template default type must not use `any` or `ReturnType<typeof JSON.parse>`. Replace with a concrete type or `unknown`.",
                  });
                  break;
                }
              }
            }
          }
        }
      },
    };
  },
};

const noEmptyCatchRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Forbid empty catch blocks in production packages.",
    },
    schema: [],
  },
  create(context) {
    const normFilename = normalizeFilename(context.filename);
    if (!/(?:^|\/)packages\//.test(normFilename)) return {};
    if (isTestOrReproPath(normFilename)) return {};
    const base = path.posix.basename(normFilename);
    if (base === "sharedRulesSnippet.ts" || base === "sharedDoudianRules.js") return {};

    return {
      CatchClause(node) {
        if (node.body?.type === "BlockStatement" && node.body.body.length === 0) {
          context.report({
            node,
            message:
              "Empty catch block is forbidden in production packages. Log, rethrow, or explicitly handle the error.",
          });
        }
      },
    };
  },
};

const ROUTE_FILE_RE = /(?:^|\/)packages\/cloud\/src\/runtime\/routes\/.+\.ts$/;
const FORBIDDEN_ROUTE_DB_METHODS = new Set([
  "get",
  "find",
  "findWhere",
  "insert",
  "put",
  "remove",
  "atomicUpdate",
  "atomicUpdateWhere",
  "delete",
  "transaction",
]);
const FORBIDDEN_ROUTE_DB_HELPERS = new Set([
  "findFirst",
  "findWhereChunked",
  "getManyByIds",
  "casPatchDoc",
  "mustCasPatchDoc",
  "transitionDoc",
  "transitionStatus",
  "transitionOrderStatus",
  "atomicPatchStateDoc",
  "atomicTransitionStateDoc",
  "mergeSystemConfig",
]);

function unwrapTransparentNode(node) {
  let cur = node;
  while (cur) {
    if (
      cur.type === "ChainExpression" ||
      cur.type === "ParenthesizedExpression" ||
      cur.type === "TSAsExpression" ||
      cur.type === "TSSatisfiesExpression" ||
      cur.type === "TSNonNullExpression" ||
      cur.type === "TSTypeAssertion"
    ) {
      cur = cur.expression;
    } else {
      return cur;
    }
  }
  return cur;
}

function isDbReceiver(context, expr, visitedVars = new Set(), paramBindings = new Map(), visitedFns = new Set()) {
  const target = unwrapTransparentNode(expr);
  if (!target) return false;
  if (target.type === "Identifier") {
    const variable = resolveIdentifierVariable(context, target);
    if (variable && paramBindings.has(variable)) {
      return isDbReceiver(context, paramBindings.get(variable), visitedVars, new Map(), visitedFns);
    }
    if (target.name === "db") return true;
    if (!variable || visitedVars.has(variable)) return false;
    visitedVars.add(variable);
    for (const def of variable.defs ?? []) {
      if (def.type === "Variable" && def.node?.type === "VariableDeclarator") {
        if (def.node.id?.type === "Identifier" && def.node.init) {
          if (isDbReceiver(context, def.node.init, visitedVars, paramBindings, visitedFns)) return true;
        } else if (def.node.id?.type === "ObjectPattern") {
          if (getObjectPatternKeyForVar(def.node.id, variable.name) === "db") return true;
        }
      }
    }
    for (const ref of variable.references ?? []) {
      if (!ref.isWrite?.()) continue;
      const parent = ref.identifier?.parent;
      if (parent?.type === "AssignmentExpression" && parent.left === ref.identifier) {
        if (isDbReceiver(context, parent.right, visitedVars, paramBindings, visitedFns)) return true;
      }
    }
    return false;
  }
  if (target.type === "MemberExpression") return getMemberPropertyName(target) === "db";
  if (target.type === "CallExpression") {
    const fnNode = resolveLocalFunctionNode(context, target.callee);
    if (!fnNode || visitedFns.has(fnNode)) return false;
    visitedFns.add(fnNode);
    const declaredVars = context.sourceCode.getDeclaredVariables(fnNode) ?? [];
    const childBindings = new Map();
    for (let i = 0; i < (fnNode.params?.length ?? 0); i += 1) {
      const param = fnNode.params[i];
      const arg = target.arguments?.[i];
      if (param?.type === "Identifier" && arg) {
        const pv = declaredVars.find((v) => v.name === param.name);
        if (pv) childBindings.set(pv, arg);
      }
    }
    const returns =
      fnNode.type === "ArrowFunctionExpression" && fnNode.expression
        ? [fnNode.body]
        : collectReturnedExprs(fnNode.body);
    return returns.some((ret) => isDbReceiver(context, ret, new Set(visitedVars), childBindings, new Set(visitedFns)));
  }
  return false;
}

function isAsConstExpression(node) {
  const ann = node?.typeAnnotation;
  if (!ann) return false;
  if (ann.type === "TSConstKeyword") return true;
  return (
    ann.type === "TSTypeReference" &&
    ann.typeName?.type === "Identifier" &&
    ann.typeName.name === "const"
  );
}

const noRouteDirectDbRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Forbid direct db operations and low-level DB helper imports inside runtime/routes/*.ts.",
    },
    schema: [],
  },
  create(context) {
    const normFilename = normalizeFilename(context.filename);
    if (!ROUTE_FILE_RE.test(normFilename) || isTestOrReproPath(normFilename)) return {};
    const dbKitNamespaces = new Set();

    return {
      ImportDeclaration(node) {
        const isKitDbSource =
          node.source?.type === "Literal" &&
          typeof node.source.value === "string" &&
          /(?:^|\/)kit\/db(?:\.[cm]?[jt]s)?$/.test(node.source.value);
        for (const spec of node.specifiers ?? []) {
          if (isKitDbSource && spec.type === "ImportNamespaceSpecifier" && spec.local?.type === "Identifier") {
            dbKitNamespaces.add(spec.local.name);
            continue;
          }
          const imported = getImportedName(spec);
          if (imported && FORBIDDEN_ROUTE_DB_HELPERS.has(imported)) {
            context.report({
              node: spec,
              message: `Route handler must not import DB helper "${imported}". Move database queries into services/* or kit/*.`,
            });
          }
        }
      },
      VariableDeclarator(node) {
        if (node.id?.type !== "ObjectPattern" || !node.init) return;
        const initTarget = unwrapTransparentNode(node.init);
        if (initTarget?.type !== "Identifier" || !dbKitNamespaces.has(initTarget.name)) return;
        for (const prop of node.id.properties ?? []) {
          if (prop.type !== "Property") continue;
          const keyName = getPropertyKeyName(prop);
          if (keyName && FORBIDDEN_ROUTE_DB_HELPERS.has(keyName)) {
            context.report({
              node: prop,
              message: `Route handler must not destructure DB helper "${keyName}" from kit/db namespace. Move database queries into services/* or kit/*.`,
            });
          }
        }
      },
      CallExpression(node) {
        const callee = unwrapTransparentNode(node.callee);
        if (!callee || callee.type !== "MemberExpression") return;
        const propName = getMemberPropertyName(callee);
        if (!propName) return;
        const objTarget = unwrapTransparentNode(callee.object);
        if (
          objTarget?.type === "Identifier" &&
          dbKitNamespaces.has(objTarget.name) &&
          FORBIDDEN_ROUTE_DB_HELPERS.has(propName)
        ) {
          context.report({
            node,
            message: `Route handler must not call DB helper "${objTarget.name}.${propName}()". Move database queries into services/* or kit/*.`,
          });
          return;
        }
        if (!FORBIDDEN_ROUTE_DB_METHODS.has(propName)) return;
        if (!isDbReceiver(context, callee.object)) return;
        context.report({
          node,
          message: `Route handler must not call direct DB method ".${propName}()". Pass db into a service helper instead.`,
        });
      },
    };
  },
};

const noRouteTypeAssertionRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Forbid non-const type assertions (as T / <T>x) inside runtime/routes/*.ts.",
    },
    schema: [],
  },
  create(context) {
    const normFilename = normalizeFilename(context.filename);
    if (!ROUTE_FILE_RE.test(normFilename) || isTestOrReproPath(normFilename)) return {};

    return {
      TSAsExpression(node) {
        if (isAsConstExpression(node)) return;
        context.report({
          node,
          message: "Route handler must not use non-const `as` type assertions. Validate at boundaries or move into services/*.",
        });
      },
      TSTypeAssertion(node) {
        context.report({
          node,
          message: "Route handler must not use angle-bracket type assertions `<T>x`.",
        });
      },
      TSTypePredicate(node) {
        context.report({
          node,
          message:
            "Route handler must not declare user-defined type predicates (`x is T` / `asserts x`). Validate at boundaries or move into services/*.",
        });
      },
    };
  },
};

export default {
  meta: {
    name: "wxtz",
  },
  rules: {
    "package-boundary": packageBoundaryRule,
    "pure-kernel": pureKernelRule,
    "no-discarded-cas": noDiscardedCasRule,
    "no-unapproved-suppression": noUnapprovedSuppressionRule,
    "no-raw-innerhtml": noRawInnerHtmlRule,
    "no-jsdoc-any": noJsdocAnyRule,
    "no-empty-catch": noEmptyCatchRule,
    "no-route-direct-db": noRouteDirectDbRule,
    "no-route-type-assertion": noRouteTypeAssertionRule,
  },
};
