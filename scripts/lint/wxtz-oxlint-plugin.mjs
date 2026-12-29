import fs from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import { scanJsTsModuleSpecifiers } from "../audit/js-lexer.mjs";
import {
  CANONICAL_REPRO_DIR_SET,
  CANONICAL_TEST_DIR_SET,
  EXACT_SYNCED_GENERATED_FILE_SET,
  SRC_SCOPED_PACKAGE_SET,
} from "../audit/test-hygiene.mjs";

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
const IN_PAGE_FORBIDDEN_NODE_GLOBALS = new Set([
  "process",
  "Buffer",
  "require",
  "__dirname",
  "__filename",
  "global",
]);
const ALLOWED_BROWSER_SESSION_VALUE_FILES = new Set([
  "packages/workstation/src/browserSession.ts",
  "packages/workstation/src/drivers/egoCdpDriver.ts",
  "packages/workstation/src/autopilotEngine.ts",
  "packages/workstation/src/server.ts",
  "packages/workstation/src/index.ts",
]);
const PURE_KERNEL_RESTRICTED_GLOBALS = new Set([
  "Date",
  "Math",
  "crypto",
  "performance",
  "fetch",
  "queueMicrotask",
  "process",
  "setTimeout",
  "setInterval",
  "globalThis",
  "global",
  "self",
  "window",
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
const JSDOC_JSON_PARSE_RETURN_RE =
  /\bReturnType\s*<\s*(?:typeof\s+)?JSON\s*(?:\.\s*parse|\[\s*["']parse["']\s*\])\s*>/;
const JSDOC_JSON_STRINGIFY_PARAMS_RE =
  /\bParameters\s*<\s*(?:typeof\s+)?JSON\s*(?:\.\s*stringify|\[\s*["']stringify["']\s*\])\s*>/;
const JSDOC_FETCH_JSON_RETURN_RE =
  /\bReturnType\s*<\s*(?:typeof\s+)?(?:Response|Request)(?:\s*\.\s*prototype)?\s*(?:\.\s*json|\[\s*["']json["']\s*\])\s*>/;
const PAGE_EVALUATE_SNIPPET_RE = /\.\s*evaluate\s*\(|\[\s*["'`]evaluate["'`]\s*\]\s*\(/;
const PAGE_COMMON_REL_PATH = "packages/workstation/src/ego/in-page/pageCommon.ts";
const IN_PAGE_DIR_PREFIX = "packages/workstation/src/ego/in-page/";

function normalizeFilename(filename) {
  return String(filename || "").replace(/\\/g, "/");
}

function extractPackagesRelPath(normFilename) {
  const match = normFilename.match(/(?:^|\/)(packages\/.+)$/);
  return match ? match[1] : null;
}

function extractRepoRelPath(normFilename) {
  const match = normFilename.match(/(?:^|\/)((?:packages|scripts)\/.+)$/);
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
  const rel = extractRepoRelPath(normFilename);
  if (!rel) return false;
  for (const dir of CANONICAL_TEST_DIR_SET) {
    if (rel.startsWith(`${dir}/`)) return true;
  }
  for (const dir of CANONICAL_REPRO_DIR_SET) {
    if (rel.startsWith(`${dir}/`)) return true;
  }
  return false;
}

function isExactSyncedGeneratedFile(normFilename) {
  const rel = extractRepoRelPath(normFilename);
  return Boolean(rel && EXACT_SYNCED_GENERATED_FILE_SET.has(rel));
}

function isTypeOnlyAstPosition(node) {
  let cur = node;
  while (cur && cur.parent) {
    const p = cur.parent;
    if (
      p.type === "TSAsExpression" ||
      p.type === "TSSatisfiesExpression" ||
      p.type === "TSNonNullExpression" ||
      p.type === "TSTypeAssertion" ||
      p.type === "TSInstantiationExpression"
    ) {
      if (p.typeAnnotation === cur) return true;
      return false;
    }
    if (p.type === "TSTypeReference" || p.type === "TSExpressionWithTypeArguments" || p.type === "TSTypeQuery" || p.type === "TSTypeAnnotation") {
      return true;
    }
    if (p.type === "TSQualifiedName") {
      cur = p;
      continue;
    }
    return false;
  }
  return false;
}

function isNonValueIdentifierPosition(node) {
  const p = node.parent;
  if (!p) return true;
  if (isTypeOnlyAstPosition(node)) return true;
  if (p.type === "ImportSpecifier" || p.type === "ImportDefaultSpecifier" || p.type === "ImportNamespaceSpecifier") return true;
  if (p.type === "ExportSpecifier") return true;
  if (p.type === "VariableDeclarator" && p.id === node) return true;
  if ((p.type === "FunctionDeclaration" || p.type === "FunctionExpression" || p.type === "ClassDeclaration" || p.type === "ClassExpression" || p.type === "TSDeclareFunction") && p.id === node) return true;
  if (p.type === "LabeledStatement" && p.label === node) return true;
  if ((p.type === "BreakStatement" || p.type === "ContinueStatement") && p.label === node) return true;
  if (p.type === "Property" && p.key === node && !p.computed && !p.shorthand) return true;
  if ((p.type === "MethodDefinition" || p.type === "PropertyDefinition" || p.type === "TSPropertySignature" || p.type === "TSMethodSignature") && p.key === node && !p.computed) return true;
  if (p.type === "MemberExpression" && p.property === node && !p.computed) return true;
  if (p.type === "ObjectPattern") return true;
  if (p.type === "Property" && p.parent?.type === "ObjectPattern" && p.value === node) return true;
  if (p.type === "AssignmentPattern" && p.left === node) return true;
  if (p.type === "RestElement" && p.argument === node) return true;
  if ((p.type === "ArrowFunctionExpression" || p.type === "FunctionExpression" || p.type === "FunctionDeclaration") && p.params?.includes(node)) return true;
  if (p.type === "CatchClause" && p.param === node) return true;
  if (p.type === "TSTypeParameter" || p.type === "TSInterfaceDeclaration" || p.type === "TSTypeAliasDeclaration" || p.type === "TSEnumDeclaration" || p.type === "TSModuleDeclaration") return true;
  return false;
}

function isReflectApplyMember(context, memberExpr) {
  if (!memberExpr || memberExpr.type !== "MemberExpression") return false;
  if (getResolvedMemberPropertyName(context, memberExpr) !== "apply") return false;
  const objParts = resolveGlobalMemberChain(context, memberExpr.object);
  return Boolean(objParts && objParts.length === 1 && objParts[0] === "Reflect");
}

function isAmbientDeclarationDef(def) {
  const node = def?.node;
  if (!node) return false;
  if (node.declare || node.parent?.declare || node.parent?.parent?.declare) return true;
  return isInsideAmbientGlobalDecl(node);
}

function unwrapCallApplyTarget(context, calleeExpr) {
  let cur = unwrapCalleeDown(calleeExpr);
  let depth = 0;
  let firstMethod = null;
  while (cur) {
    if (cur.type === "MemberExpression") {
      if (isReflectApplyMember(context, cur)) break;
      const prop = getResolvedMemberPropertyName(context, cur);
      if (prop === "call" || prop === "apply" || prop === "bind") {
        if (firstMethod === null) firstMethod = prop;
        depth += 1;
        cur = unwrapCalleeDown(cur.object);
        continue;
      }
      break;
    }
    if (
      cur.type === "CallExpression" &&
      cur.callee?.type === "MemberExpression" &&
      getResolvedMemberPropertyName(context, cur.callee) === "bind"
    ) {
      if (firstMethod === null) firstMethod = "bind";
      depth += 1;
      cur = unwrapCalleeDown(cur.callee.object);
      continue;
    }
    break;
  }
  return { target: cur, viaCallApply: depth > 0, depth, firstMethod };
}

function isInsideAmbientGlobalDecl(node) {
  let cur = node.parent;
  while (cur) {
    if (cur.type === "TSModuleDeclaration" && (cur.global || cur.declare)) return true;
    cur = cur.parent;
  }
  return false;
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

function extractRuntimeModuleSpecifiers(rawSrc) {
  return scanJsTsModuleSpecifiers(rawSrc, { includeRequire: true, includeTypeOnly: false }).specifiers.map(
    (s) => s.cookedSpec,
  );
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
  if (cur.type === "BinaryExpression" && cur.operator === "+") {
    const left = resolveStaticStringExpr(context, cur.left, visitedVars);
    const right = resolveStaticStringExpr(context, cur.right, visitedVars);
    return left !== null && right !== null ? left + right : null;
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
    const repoRelPath = extractRepoRelPath(normFilename);
    const isKernelFile = normFilename.endsWith(".kernel.ts");
    if (!relPath && !repoRelPath && !isKernelFile) return {};

    const sourcePkg = relPath ? relPath.split("/")[1] : null;
    const isProdPackage = Boolean(sourcePkg && ALL_PACKAGES.has(sourcePkg));
    const isInPageFile = relPath !== null && relPath.startsWith(IN_PAGE_DIR_PREFIX);
    const isCloudServicesFile =
      relPath !== null && relPath.startsWith("packages/cloud/src/services/");
    const isWorkstationFile = sourcePkg === "workstation";
    const isAllowedBrowserSessionFile =
      relPath !== null && ALLOWED_BROWSER_SESSION_VALUE_FILES.has(relPath);
    const isPageCommonFile = relPath === PAGE_COMMON_REL_PATH;
    const repoRoot = findRepoRootFromFilename(normFilename, relPath);
    const createRequireAliases = new Set();
    const getBuiltinModuleAliases = new Set();
    const cloudDbKitNamespaces = new Set();

    function typeNodeMentionsBrowserSession(typeNode) {
      if (!typeNode || typeof typeNode !== "object") return false;
      if (typeNode.type === "TSTypeReference") {
        const tn = typeNode.typeName;
        if (tn?.type === "Identifier" && tn.name === "BrowserSession") return true;
        if (tn?.type === "TSQualifiedName" && tn.right?.type === "Identifier" && tn.right.name === "BrowserSession") {
          return true;
        }
        const typeArgs = typeNode.typeArguments?.params ?? typeNode.typeParameters?.params ?? [];
        return typeArgs.some((p) => typeNodeMentionsBrowserSession(p));
      }
      if (typeNode.type === "TSUnionType" || typeNode.type === "TSIntersectionType") {
        return (typeNode.types ?? []).some((t) => typeNodeMentionsBrowserSession(t));
      }
      if (typeNode.type === "TSParenthesizedType") {
        return typeNodeMentionsBrowserSession(typeNode.typeAnnotation);
      }
      return false;
    }

    function isBrowserSessionTypedExpr(expr, visitedVars = new Set()) {
      const cur = unwrapCalleeDown(expr);
      if (!cur) return false;
      if (
        (expr?.type === "TSAsExpression" ||
          expr?.type === "TSTypeAssertion" ||
          expr?.type === "TSSatisfiesExpression") &&
        typeNodeMentionsBrowserSession(expr.typeAnnotation)
      ) {
        return true;
      }
      if (cur.type !== "Identifier") return false;
      const variable = resolveIdentifierVariable(context, cur);
      if (!variable || visitedVars.has(variable)) return false;
      visitedVars.add(variable);
      for (const def of variable.defs ?? []) {
        const typeAnn =
          def.name?.typeAnnotation?.typeAnnotation ??
          def.node?.typeAnnotation?.typeAnnotation ??
          def.node?.id?.typeAnnotation?.typeAnnotation;
        if (typeAnn && typeNodeMentionsBrowserSession(typeAnn)) return true;
        if (def.type === "Variable" && def.node?.type === "VariableDeclarator" && def.node.init) {
          if (isBrowserSessionTypedExpr(def.node.init, visitedVars)) return true;
        }
      }
      return false;
    }

    function checkPageEvaluateSnippet(node, text) {
      if (!isProdPackage || isPageCommonFile || typeof text !== "string") return;
      if (PAGE_EVALUATE_SNIPPET_RE.test(text)) {
        context.report({
          node,
          message:
            "Sub-layer boundary violation: .evaluate( / ['evaluate'] is restricted to packages/workstation/src/ego/in-page/pageCommon.ts. Route DOM scripts through evalInPage().",
        });
      }
    }

    function checkSpecifier(sourceNode) {
      if (!sourceNode || sourceNode.type !== "Literal" || typeof sourceNode.value !== "string") {
        return;
      }
      const spec = sourceNode.value;

      if (isProdPackage) {
        const normalizedRelTarget =
          relPath && spec.startsWith(".")
            ? path.posix.normalize(path.posix.join(path.posix.dirname(relPath), spec))
            : spec;
        if (/(?:^|\/)(?:__tests__|__repro__)(?:\/|$)/.test(normalizedRelTarget) || /(?:^|\/)(?:__tests__|__repro__)(?:\/|$)/.test(spec)) {
          context.report({
            node: sourceNode,
            message: `Package boundary violation: production file cannot import test/repro module "${spec}". Move reusable helpers into the package's src/ directory (or packages/shared/src/index.ts for cross-package sharing).`,
          });
          return;
        }
        if (spec.startsWith(".")) {
          const outsideSrcMatch = normalizedRelTarget.match(/^packages\/([^/]+)\/(.+)$/);
          if (
            outsideSrcMatch &&
            SRC_SCOPED_PACKAGE_SET.has(outsideSrcMatch[1]) &&
            !outsideSrcMatch[2].startsWith("src/") &&
            !/\.json$/i.test(normalizedRelTarget)
          ) {
            context.report({
              node: sourceNode,
              message: `Package boundary violation: cannot import "${spec}" outside packages/${outsideSrcMatch[1]}/src/. Re-export it from packages/${outsideSrcMatch[1]}/src/index.ts or move it inside src/.`,
            });
            return;
          }
        }
      }

      if (sourcePkg && ALL_PACKAGES.has(sourcePkg)) {
        const target = resolveTargetPackage(relPath, spec);
        if (sourcePkg === "shared") {
          if (spec.startsWith("@wxtz/") || (target && target.pkg !== "shared")) {
            context.report({
              node: sourceNode,
              message: `Package boundary violation: packages/shared cannot import "${spec}". Keep packages/shared/src/ at the bottom of the DAG and define shared interfaces/types inside @wxtz/shared (packages/shared/src/index.ts).`,
            });
            return;
          }
          if (!spec.startsWith(".") && !spec.startsWith("/") && !isBuiltin(spec)) {
            context.report({
              node: sourceNode,
              message: `Package boundary violation: packages/shared production code cannot import external npm package "${spec}". Keep @wxtz/shared zero-dependency so cloud, workstation, admin, and mini-programs share it safely.`,
            });
            return;
          }
        } else if (sourcePkg === "cloud") {
          if (target && target.pkg !== "shared" && target.pkg !== "cloud") {
            context.report({
              node: sourceNode,
              message: `Package boundary violation: packages/cloud cannot import "${spec}" (${target.pkg}). Move shared types/utilities to @wxtz/shared (packages/shared/src/index.ts).`,
            });
            return;
          }
        } else if (sourcePkg === "workstation") {
          if (target && target.pkg !== "shared" && target.pkg !== "workstation") {
            context.report({
              node: sourceNode,
              message: `Package boundary violation: packages/workstation cannot import "${spec}" (${target.pkg}). Move shared types/utilities to @wxtz/shared (packages/shared/src/index.ts) or call cloud via HTTP API.`,
            });
            return;
          }
          if (!spec.startsWith(".") && !spec.startsWith("/") && !spec.startsWith("@wxtz/shared") && !isBuiltin(spec)) {
            context.report({
              node: sourceNode,
              message: `Package boundary violation: packages/workstation production code cannot import external npm package "${spec}" because isolated daemon releases (~/.wxtz-workstation/releases/*) only link @wxtz/* workspaces without third-party node_modules. Implement zero-dep logic in @wxtz/shared or keep third-party checks in scripts/ and __tests__/.`,
            });
            return;
          }
        } else if (CLIENT_PACKAGES.has(sourcePkg)) {
          if (target && target.pkg !== "shared" && target.pkg !== sourcePkg) {
            context.report({
              node: sourceNode,
              message: `Package boundary violation: packages/${sourcePkg} cannot import "${spec}" (${target.pkg}). Move shared types/utilities to @wxtz/shared (packages/shared/src/index.ts) and talk to cloud via RPC/HTTP.`,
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
        const isParentOrOutsideInPage =
          /(?:^|\/)\.\.(?:\/|$)/.test(spec) ||
          !spec.startsWith("./") ||
          !normalizedRelTarget.startsWith(IN_PAGE_DIR_PREFIX);
        const isKernelTarget =
          /(?:^|\/)kernel(?:\/|$)/.test(normalizedRelTarget) ||
          /\.kernel(?:\.[cm]?[jt]s)?$/i.test(normalizedRelTarget);
        if (isForbiddenBuiltin || IN_PAGE_FORBIDDEN_HOST_MODULES.has(leafName) || isKernelTarget || isParentOrOutsideInPage) {
          context.report({
            node: sourceNode,
            message: `Sub-layer boundary violation: packages/workstation/src/ego/in-page/** cannot import "${spec}". Only sibling ./* imports are allowed; pass host data via evalInPage() in packages/workstation/src/ego/in-page/pageCommon.ts.`,
          });
          return;
        }
      }

      if (isKernelFile && isForbiddenKernelSpecifier(spec)) {
        context.report({
          node: sourceNode,
          message: `Sub-layer boundary violation: *.kernel.ts cannot import "${spec}". Pass host I/O results as explicit parameters into *.kernel.ts and keep I/O in drivers/* or stateStore.ts.`,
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
              message: `Sub-layer boundary violation: *.kernel.ts transitively imports "${childSpec}" via "${current.via}". Pass host I/O results as explicit parameters into *.kernel.ts and keep I/O in drivers/* or stateStore.ts.`,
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
      Program(node) {
        if (repoRelPath && /(?:^|\/)(?:__tests__|__repro__)\//.test(repoRelPath)) {
          context.report({
            node,
            message: `Non-canonical test/repro directory "${repoRelPath}" is forbidden; move under canonical TEST_DIRS/REPRO_DIRS in scripts/audit/test-hygiene.mjs.`,
          });
        }
        if (sourcePkg && SRC_SCOPED_PACKAGE_SET.has(sourcePkg) && relPath && !relPath.startsWith(`packages/${sourcePkg}/src/`)) {
          context.report({
            node,
            message: `Package boundary violation: code file "${relPath}" under packages/${sourcePkg}/ must reside inside packages/${sourcePkg}/src/ (or __tests__/).`,
          });
        }
      },
      FunctionDeclaration(node) {
        if (
          isInPageFile &&
          (node.declare || isInsideAmbientGlobalDecl(node)) &&
          node.id?.type === "Identifier" &&
          IN_PAGE_FORBIDDEN_NODE_GLOBALS.has(node.id.name)
        ) {
          context.report({
            node,
            message: `Sub-layer boundary violation: packages/workstation/src/ego/in-page/** cannot declare Node global "${node.id.name}". Pass host values as arguments via evalInPage() in packages/workstation/src/ego/in-page/pageCommon.ts.`,
          });
        }
      },
      ClassDeclaration(node) {
        if (
          isInPageFile &&
          (node.declare || isInsideAmbientGlobalDecl(node)) &&
          node.id?.type === "Identifier" &&
          IN_PAGE_FORBIDDEN_NODE_GLOBALS.has(node.id.name)
        ) {
          context.report({
            node,
            message: `Sub-layer boundary violation: packages/workstation/src/ego/in-page/** cannot declare Node global "${node.id.name}". Pass host values as arguments via evalInPage() in packages/workstation/src/ego/in-page/pageCommon.ts.`,
          });
        }
      },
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
                  'Sub-layer boundary violation: packages/cloud/src/services/** cannot import "atomicTransitionStateDoc". Use packages/cloud/src/kit/transition.ts (transitionStatus/transitionDoc/mustTransitionDoc) or packages/cloud/src/kit/funnelTransition.ts (advanceFunnelStageTx) instead.',
              });
            }
          }
        }
        if (isWorkstationFile && !isAllowedBrowserSessionFile && !isTypeOnlyImportDeclaration(node)) {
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
                  `Sub-layer boundary violation: "${relPath}" cannot import BrowserSession as a value/namespace. Use \`import type { BrowserSession }\` or \`assertBrowserLockToken\` + \`type BrowserLockToken\` from packages/workstation/src/browserSession.ts.`,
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
                  `Sub-layer boundary violation: "${relPath}" cannot value-import "BrowserSession". Use \`import type { BrowserSession }\` from packages/workstation/src/browserSession.ts instead.`,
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
                message: `Package boundary violation: namespace/default import from "${node.source.value}" is forbidden in production packages. Use static ESM imports (import ... from "...") instead.`,
              });
              continue;
            }
            if (getImportedName(spec) === "createRequire") {
              if (spec.local?.type === "Identifier") {
                createRequireAliases.add(spec.local.name);
              }
              context.report({
                node: spec,
                message: `Package boundary violation: importing createRequire from "${node.source.value}" is forbidden in production packages. Use static ESM imports (import ... from "...") instead.`,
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
        if (
          isInPageFile &&
          node.id?.type === "Identifier" &&
          IN_PAGE_FORBIDDEN_NODE_GLOBALS.has(node.id.name) &&
          (node.parent?.declare || isInsideAmbientGlobalDecl(node))
        ) {
          context.report({
            node,
            message: `Sub-layer boundary violation: packages/workstation/src/ego/in-page/** cannot declare Node global "${node.id.name}". Pass host values as arguments via evalInPage() in packages/workstation/src/ego/in-page/pageCommon.ts.`,
          });
        }
        if (node.id?.type === "ObjectPattern") {
          if (
            isWorkstationFile &&
            !isAllowedBrowserSessionFile &&
            node.init &&
            isBrowserSessionTypedExpr(node.init)
          ) {
            for (const prop of node.id.properties ?? []) {
              if (prop.type === "Property" && getPropertyKeyName(prop) === "constructor") {
                context.report({
                  node: prop,
                  message: `Sub-layer boundary violation: "${relPath}" cannot access .constructor on BrowserSession. Use assertBrowserLockToken() / isActiveBrowserLockToken() from packages/workstation/src/browserSession.ts instead.`,
                });
              }
            }
          }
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
                  'Sub-layer boundary violation: packages/cloud/src/services/** cannot destructure "atomicTransitionStateDoc" from kit/db. Use packages/cloud/src/kit/transition.ts (transitionStatus/transitionDoc/mustTransitionDoc) or packages/cloud/src/kit/funnelTransition.ts helpers instead.',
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
                  'Sub-layer boundary violation: packages/cloud/src/services/** cannot re-export "atomicTransitionStateDoc". Use packages/cloud/src/kit/transition.ts (transitionStatus/transitionDoc/mustTransitionDoc) or packages/cloud/src/kit/funnelTransition.ts helpers instead.',
              });
            }
          }
        }
        if (
          isWorkstationFile &&
          !isAllowedBrowserSessionFile &&
          !isTypeOnlyExportNamedDeclaration(node) &&
          srcVal !== null &&
          /(?:^|\/)browserSession(?:\.[cm]?[jt]s)?$/.test(srcVal)
        ) {
          for (const spec of node.specifiers ?? []) {
            if (spec.exportKind !== "type" && getExportedLocalName(spec) === "BrowserSession") {
              context.report({
                node: spec,
                message:
                  `Sub-layer boundary violation: "${relPath}" cannot value re-export "BrowserSession". Re-export \`export type { BrowserSession }\` from packages/workstation/src/browserSession.ts instead.`,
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
                message: `Package boundary violation: re-exporting createRequire from "${node.source.value}" is forbidden in production packages. Use static ESM imports (import ... from "...") instead.`,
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
            message: `Package boundary violation: re-exporting from "${node.source.value}" is forbidden in production packages. Use static ESM imports (import ... from "...") instead.`,
          });
        }
        if (
          isWorkstationFile &&
          !isAllowedBrowserSessionFile &&
          node.exportKind !== "type" &&
          node.source?.type === "Literal" &&
          typeof node.source.value === "string" &&
          /(?:^|\/)browserSession(?:\.[cm]?[jt]s)?$/.test(node.source.value)
        ) {
          context.report({
            node,
            message: `Sub-layer boundary violation: "${relPath}" cannot re-export from "${node.source.value}". Use \`export type { BrowserSession }\` from packages/workstation/src/browserSession.ts instead.`,
          });
        }
        checkSpecifier(node.source);
        if (isKernelFile && node.exportKind !== "type") {
          checkKernelTransitiveImports(node.source);
        }
      },
      ImportExpression(node) {
        const unwrappedSource = unwrapCalleeDown(node.source);
        const isBareStringLit = Boolean(
          node.source && node.source.type === "Literal" && typeof node.source.value === "string",
        );
        const isUnwrappedStringLit = Boolean(
          unwrappedSource && unwrappedSource.type === "Literal" && typeof unwrappedSource.value === "string",
        );
        if (
          isWorkstationFile &&
          !isAllowedBrowserSessionFile &&
          isUnwrappedStringLit &&
          /(?:^|\/)browserSession(?:\.[cm]?[jt]s)?$/i.test(unwrappedSource.value)
        ) {
          context.report({
            node,
            message: `Sub-layer boundary violation: "${relPath}" cannot dynamically import "${unwrappedSource.value}". Use \`import type { BrowserSession }\` or \`assertBrowserLockToken\` from packages/workstation/src/browserSession.ts.`,
          });
          return;
        }
        if (isUnwrappedStringLit) {
          checkSpecifier(unwrappedSource);
          if (isKernelFile) {
            checkKernelTransitiveImports(unwrappedSource);
          }
        }
        if ((isProdPackage || isKernelFile) && !isBareStringLit) {
          context.report({
            node,
            message: "Package boundary violation: dynamic import(...) must use a static string literal (e.g., import(\"./routes/auth.ts\")) so bundlers and DAG checks can resolve it.",
          });
        }
      },
      Identifier(node) {
        if (!isProdPackage || node.name !== "process") return;
        if (isNonValueIdentifierPosition(node)) return;
        const variable = resolveIdentifierVariable(context, node);
        if (variable && (variable.defs?.length ?? 0) > 0) return;
        const { node: cur, parent } = walkUpTransparentExpr(node);
        if (!parent) return;
        const isPassedAsValue =
          (parent.type === "CallExpression" && parent.arguments.includes(cur)) ||
          (parent.type === "NewExpression" && parent.arguments.includes(cur)) ||
          (parent.type === "ReturnStatement" && parent.argument === cur) ||
          (parent.type === "ArrowFunctionExpression" && parent.expression && parent.body === cur) ||
          (parent.type === "Property" && parent.value === cur) ||
          (parent.type === "ArrayExpression" && parent.elements.includes(cur)) ||
          (parent.type === "SpreadElement" && parent.argument === cur) ||
          (parent.type === "AssignmentPattern" && parent.right === cur);
        if (isPassedAsValue) {
          context.report({
            node,
            message:
              "Package boundary violation: passing bare `process` as a value/argument is forbidden in production packages. Pass explicit fields like process.env.<KEY> or process.argv instead.",
          });
        }
      },
      Literal(node) {
        if (typeof node.value === "string") {
          checkPageEvaluateSnippet(node, node.value);
          if ((isProdPackage || isKernelFile) && node.value === "getBuiltinModule") {
            context.report({
              node,
              message:
                'Package boundary violation: referencing "getBuiltinModule" is forbidden in production packages and *.kernel.ts. Use explicit static node:* ESM imports (e.g., import fs from "node:fs") in host modules instead.',
            });
          }
        }
      },
      TemplateElement(node) {
        const text = node.value?.cooked ?? node.value?.raw;
        checkPageEvaluateSnippet(node, text);
        if ((isProdPackage || isKernelFile) && text === "getBuiltinModule") {
          context.report({
            node,
            message:
              'Package boundary violation: referencing "getBuiltinModule" is forbidden in production packages and *.kernel.ts. Use explicit static node:* ESM imports (e.g., import fs from "node:fs") in host modules instead.',
          });
        }
      },
      MemberExpression(node) {
        const propName = getResolvedMemberPropertyName(context, node);
        if ((isProdPackage || isKernelFile) && propName === "getBuiltinModule") {
          context.report({
            node,
            message:
              'Package boundary violation: accessing "getBuiltinModule" is forbidden in production packages and *.kernel.ts. Use explicit static node:* ESM imports (e.g., import fs from "node:fs") in host modules instead.',
          });
          return;
        }
        if (
          isWorkstationFile &&
          !isAllowedBrowserSessionFile &&
          propName === "constructor" &&
          isBrowserSessionTypedExpr(node.object)
        ) {
          context.report({
            node,
            message: `Sub-layer boundary violation: "${relPath}" cannot access .constructor / ["constructor"] on BrowserSession. Use assertBrowserLockToken() / isActiveBrowserLockToken() from packages/workstation/src/browserSession.ts instead.`,
          });
          return;
        }
        if (!isCloudServicesFile) return;
        const objTarget = unwrapCalleeDown(node.object);
        if (
          objTarget?.type === "Identifier" &&
          cloudDbKitNamespaces.has(objTarget.name) &&
          propName === "atomicTransitionStateDoc"
        ) {
          context.report({
            node,
            message:
              'Sub-layer boundary violation: packages/cloud/src/services/** cannot access "atomicTransitionStateDoc" from kit/db namespace. Use packages/cloud/src/kit/transition.ts (transitionStatus/transitionDoc/mustTransitionDoc) or packages/cloud/src/kit/funnelTransition.ts helpers instead.',
          });
        }
      },
      CallExpression(node) {
        if (!isProdPackage) return;
        const callee = unwrapCalleeDown(node.callee);
        if (!callee) return;
        if (!isPageCommonFile) {
          const { target } = unwrapCallApplyTarget(context, callee);
          if (target?.type === "MemberExpression" && getResolvedMemberPropertyName(context, target) === "evaluate") {
            context.report({
              node,
              message:
                "Sub-layer boundary violation: .evaluate() is restricted to packages/workstation/src/ego/in-page/pageCommon.ts. Route DOM scripts through evalInPage().",
            });
            return;
          }
        }
        const resolvedParts = resolveGlobalMemberChain(context, callee);
        if (callee.type === "Identifier" && callee.name === "require") {
          context.report({
            node,
            message: "Package boundary violation: calling require() is forbidden in production packages. Use static ESM imports (import ... from \"...\") instead.",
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
            message: "Package boundary violation: calling require() is forbidden in production packages. Use static ESM imports (import ... from \"...\") instead.",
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
            message: "Package boundary violation: calling createRequire() is forbidden in production packages. Use static ESM imports (import ... from \"...\") instead.",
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
            message: "Package boundary violation: calling process.getBuiltinModule() is forbidden in production packages. Use explicit static node:* ESM imports (e.g., import fs from \"node:fs\") in host modules instead.",
          });
          return;
        }
        if (isWorkstationFile && !isAllowedBrowserSessionFile) {
          const { target: protoTarget } = unwrapCallApplyTarget(context, callee);
          const protoParts = resolveGlobalMemberChain(context, protoTarget);
          if (
            protoParts &&
            protoParts.length === 2 &&
            (protoParts[0] === "Object" || protoParts[0] === "Reflect") &&
            protoParts[1] === "getPrototypeOf" &&
            (node.arguments ?? []).some((a) => isBrowserSessionTypedExpr(a))
          ) {
            context.report({
              node,
              message: `Sub-layer boundary violation: "${relPath}" cannot call ${protoParts[0]}.getPrototypeOf() on BrowserSession. Use assertBrowserLockToken() / isActiveBrowserLockToken() from packages/workstation/src/browserSession.ts instead.`,
            });
            return;
          }
          if (
            protoParts &&
            protoParts.length === 2 &&
            protoParts[0] === "Reflect" &&
            protoParts[1] === "apply"
          ) {
            const firstTarget = resolveGlobalMemberChain(context, node.arguments?.[0]);
            const applyArgs = node.arguments?.[2];
            if (
              firstTarget &&
              firstTarget.length === 2 &&
              (firstTarget[0] === "Object" || firstTarget[0] === "Reflect") &&
              firstTarget[1] === "getPrototypeOf" &&
              applyArgs?.type === "ArrayExpression" &&
              (applyArgs.elements ?? []).some((el) => el && isBrowserSessionTypedExpr(el))
            ) {
              context.report({
                node,
                message: `Sub-layer boundary violation: "${relPath}" cannot invoke ${firstTarget[0]}.getPrototypeOf() on BrowserSession via Reflect.apply. Use assertBrowserLockToken() / isActiveBrowserLockToken() from packages/workstation/src/browserSession.ts instead.`,
              });
              return;
            }
          }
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
              "Package boundary violation: computed dynamic call process[expr]() is forbidden in production packages. Access explicit properties like process.env.<KEY> or process.cwd() directly.",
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

    function isAllowedPureKernelGlobalRef(refNode, globalName) {
      const { node: cur, parent } = walkUpTransparentExpr(refNode);
      if (!parent) return false;
      if (globalName === "Date") {
        if (parent.type === "NewExpression" && parent.callee === cur) {
          const hasSpread = (parent.arguments ?? []).some((a) => a?.type === "SpreadElement");
          return parent.arguments.length >= 1 && !hasSpread;
        }
        if (parent.type === "MemberExpression" && parent.object === cur) {
          const prop = getResolvedMemberPropertyName(context, parent);
          if (prop === "parse" || prop === "UTC") {
            const memWalk = walkUpTransparentExpr(parent);
            return Boolean(memWalk.parent?.type === "CallExpression" && memWalk.parent.callee === memWalk.node);
          }
        }
        return false;
      }
      if (globalName === "Math") {
        if (parent.type === "MemberExpression" && parent.object === cur) {
          const prop = getResolvedMemberPropertyName(context, parent);
          if (prop !== null && prop !== "random") {
            const memWalk = walkUpTransparentExpr(parent);
            return Boolean(memWalk.parent?.type === "CallExpression" && memWalk.parent.callee === memWalk.node);
          }
        }
        return false;
      }
      return false;
    }

    return {
      Identifier(node) {
        if (!PURE_KERNEL_RESTRICTED_GLOBALS.has(node.name)) return;
        if (isNonValueIdentifierPosition(node)) return;
        const variable = resolveIdentifierVariable(context, node);
        if (
          variable &&
          (variable.defs?.length ?? 0) > 0 &&
          variable.defs.every((d) => !isAmbientDeclarationDef(d))
        ) {
          return;
        }
        if (isAllowedPureKernelGlobalRef(node, node.name)) return;
        context.report({
          node,
          message: `Pure kernel violation: bare/aliased reference to "${node.name}" is forbidden in *.kernel.ts. Allow only Date.parse/Date.UTC/new Date(nonSpread) and pure Math.<fn>(...) calls.`,
        });
      },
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
        if (!parts) return;
        if (parts.length === 1 && PURE_KERNEL_RESTRICTED_GLOBALS.has(parts[0])) {
          if (!isAllowedPureKernelGlobalRef(node, parts[0])) {
            context.report({
              node,
              message: `Pure kernel violation: referencing ${parts[0]} is forbidden in *.kernel.ts. Allow only Date.parse/Date.UTC/new Date(nonSpread) and pure Math.<fn>(...) calls.`,
            });
          }
          return;
        }
        if (parts.length !== 2) return;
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
  if (parent.type === "ReturnStatement") return false;
  if (parent.type === "ArrowFunctionExpression" && parent.expression && parent.body === cur) return false;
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
    return false;
  }

  if (parent.type === "Property" && parent.value === cur && parent.parent?.type === "ObjectExpression") {
    const objExpr = parent.parent;
    const keyName = getPropertyKeyName(parent);
    const objWalk = walkUpTransparentExpr(objExpr);
    if (objWalk.truncatedInSequence || !objWalk.parent) return false;
    const checkObjectPropVarDecl = (varDeclNode) => {
      const id = varDeclNode.id;
      const declaredVars = context.sourceCode.getDeclaredVariables(varDeclNode) ?? [];
      if (id?.type === "ObjectPattern") {
        for (const p of id.properties ?? []) {
          if (p.type === "Property" && getPropertyKeyName(p) === keyName) {
            return isBindingNodeConsumed(context, p.value, varDeclNode, mode, visitedVars);
          }
        }
        return false;
      }
      if (id?.type === "Identifier") {
        const objVar = declaredVars.find((v) => v.name === id.name);
        if (!objVar || visitedVars.has(objVar)) return false;
        visitedVars.add(objVar);
        for (const ref of objVar.references ?? []) {
          if (!ref.isRead?.()) continue;
          const rw = walkUpTransparentExpr(ref.identifier);
          if (rw.truncatedInSequence || !rw.parent) continue;
          if (rw.parent.type === "MemberExpression" && rw.parent.object === rw.node && getResolvedMemberPropertyName(context, rw.parent) === keyName) {
            if (isCasExprConsumed(context, rw.parent, mode, visitedVars)) return true;
          }
        }
        return false;
      }
      return false;
    };
    if (
      objWalk.parent.type === "ReturnStatement" ||
      (objWalk.parent.type === "ArrowFunctionExpression" && objWalk.parent.expression && objWalk.parent.body === objWalk.node)
    ) {
      if (!keyName) return false;
      let enclFn = objWalk.parent.type === "ArrowFunctionExpression" ? objWalk.parent : objWalk.parent.parent;
      while (
        enclFn &&
        enclFn.type !== "ArrowFunctionExpression" &&
        enclFn.type !== "FunctionExpression" &&
        enclFn.type !== "FunctionDeclaration"
      ) {
        enclFn = enclFn.parent;
      }
      if (!enclFn) return false;
      const fnWalk = walkUpTransparentExpr(enclFn);
      if (
        fnWalk.parent?.type === "CallExpression" &&
        fnWalk.parent.arguments.includes(fnWalk.node) &&
        fnWalk.parent.callee?.type === "MemberExpression" &&
        getResolvedMemberPropertyName(context, fnWalk.parent.callee) === "transaction"
      ) {
        const txWalk = walkUpTransparentExpr(fnWalk.parent);
        if (
          !txWalk.truncatedInSequence &&
          txWalk.parent?.type === "VariableDeclarator" &&
          txWalk.parent.init === txWalk.node
        ) {
          return checkObjectPropVarDecl(txWalk.parent);
        }
      }
      return false;
    }
    if (!keyName || objWalk.parent.type !== "VariableDeclarator" || objWalk.parent.init !== objWalk.node) return false;
    return checkObjectPropVarDecl(objWalk.parent);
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

    function isDirectCasInvocationPosition(exprNode) {
      const { node: cur, parent } = walkUpTransparentExpr(exprNode);
      if (!parent) return false;
      if (parent.type === "CallExpression" && parent.callee === cur) return true;
      if (parent.type === "MemberExpression" && parent.object === cur) {
        const prop = getResolvedMemberPropertyName(context, parent);
        if (prop === "call" || prop === "apply") {
          let walk = parent;
          while (walk.parent?.type === "MemberExpression" && walk.parent.object === walk) {
            const nextProp = getResolvedMemberPropertyName(context, walk.parent);
            if (nextProp === "call" || nextProp === "apply") {
              walk = walk.parent;
              continue;
            }
            break;
          }
          if (walk.parent?.type === "CallExpression" && walk.parent.callee === walk) return true;
        }
      }
      return false;
    }

    function isCasCallExpr(callNode, visitedFns) {
      const callee = unwrapCalleeDown(callNode.callee);
      const { target: strippedCallee } = unwrapCallApplyTarget(context, callee);
      if (isCasReference(context, strippedCallee)) return true;
      const parts = resolveGlobalMemberChain(context, strippedCallee);
      if (
        parts &&
        parts.length === 2 &&
        parts[0] === "Reflect" &&
        parts[1] === "apply" &&
        (callNode.arguments ?? []).some((arg) => isCasReference(context, arg))
      ) {
        return true;
      }
      const localFn = resolveLocalFunctionNode(context, strippedCallee);
      if (localFn && !visitedFns.has(localFn)) {
        return isLocalCasHelperFn(localFn, visitedFns);
      }
      return false;
    }

    function exprReturnsDirectOrWrappedCas(expr, visitedFns) {
      let cur = unwrapCalleeDown(expr);
      while (cur && cur.type === "AwaitExpression") {
        cur = unwrapCalleeDown(cur.argument);
      }
      if (!cur) return false;
      if (cur.type === "CallExpression") return isCasCallExpr(cur, visitedFns);
      if (cur.type === "ObjectExpression") {
        return (cur.properties ?? []).some(
          (p) =>
            (p.type === "Property" && exprReturnsDirectOrWrappedCas(p.value, visitedFns)) ||
            (p.type === "SpreadElement" && exprReturnsDirectOrWrappedCas(p.argument, visitedFns)),
        );
      }
      if (cur.type === "ArrayExpression") {
        return (cur.elements ?? []).some(
          (el) =>
            el &&
            (el.type === "SpreadElement"
              ? exprReturnsDirectOrWrappedCas(el.argument, visitedFns)
              : exprReturnsDirectOrWrappedCas(el, visitedFns)),
        );
      }
      if (cur.type === "ConditionalExpression") {
        return (
          exprReturnsDirectOrWrappedCas(cur.consequent, visitedFns) ||
          exprReturnsDirectOrWrappedCas(cur.alternate, visitedFns)
        );
      }
      if (cur.type === "LogicalExpression") {
        return (
          exprReturnsDirectOrWrappedCas(cur.left, visitedFns) ||
          exprReturnsDirectOrWrappedCas(cur.right, visitedFns)
        );
      }
      return false;
    }

    function isLocalCasHelperFn(fnNode, visitedFns = new Set()) {
      if (!fnNode || visitedFns.has(fnNode)) return false;
      visitedFns.add(fnNode);
      const returns =
        fnNode.type === "ArrowFunctionExpression" && fnNode.expression
          ? [fnNode.body]
          : collectReturnedExprs(fnNode.body);
      return returns.some((ret) => exprReturnsDirectOrWrappedCas(ret, visitedFns));
    }

    return {
      Identifier(node) {
        if (isNonValueIdentifierPosition(node)) return;
        if (!isCasReference(context, node)) return;
        if (isDirectCasInvocationPosition(node)) return;
        context.report({
          node,
          message:
            "Do not pass CAS helper as a first-class value; invoke it directly and inspect .moved / .updated.",
        });
      },
      MemberExpression(node) {
        if (isTypeOnlyAstPosition(node)) return;
        const prop = getMemberPropertyName(node);
        if (!prop || !CAS_FN_NAMES.has(prop)) return;
        if (isDirectCasInvocationPosition(node)) return;
        context.report({
          node,
          message:
            "Do not pass CAS helper as a first-class value; invoke it directly and inspect .moved / .updated.",
        });
      },
      CallExpression(node) {
        if (!isCasCallExpr(node, new Set())) return;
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
    if (isExactSyncedGeneratedFile(normFilename)) return {};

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

const FORBIDDEN_PLAIN_OBJECT_WRITE_KEYS = new Set([
  ...RAW_HTML_WRITE_PROPS,
  "__proto__",
  "constructor",
  "prototype",
]);
const ADMIN_URL_SINK_PROPS = new Set(["href", "src", "action", "formAction"]);
const ADMIN_DANGEROUS_URL_RE = /^(?:javascript|vbscript):|^data:[^,]*text\/html/i;

function isDangerousStaticUrlString(raw) {
  if (typeof raw !== "string") return false;
  const stripped = raw.replace(/[\u0000-\u0020\u007f]+/g, "");
  return ADMIN_DANGEROUS_URL_RE.test(stripped);
}

function isPlainCollectionFactoryCall(context, callExpr) {
  const cur = unwrapCalleeDown(callExpr);
  if (!cur || cur.type !== "CallExpression") return false;
  const parts = resolveGlobalMemberChain(context, cur.callee);
  if (!parts || parts.length !== 2 || parts[0] !== "Object") return false;
  if (parts[1] === "fromEntries") return true;
  if (parts[1] === "create") {
    const firstArg = unwrapCalleeDown(cur.arguments?.[0]);
    return Boolean(firstArg && firstArg.type === "Literal" && firstArg.value === null);
  }
  return false;
}

function isProvablyPlainLocalCollection(context, expr, visitedVars = new Set()) {
  const cur = unwrapCalleeDown(expr);
  if (!cur) return false;
  if (cur.type === "ObjectExpression" || cur.type === "ArrayExpression") return true;
  if (cur.type === "CallExpression") return isPlainCollectionFactoryCall(context, cur);
  if (cur.type === "AssignmentExpression" && (cur.operator === "??=" || cur.operator === "||=" || cur.operator === "=")) {
    return (
      cur.left?.type === "MemberExpression" &&
      isProvablyPlainLocalCollection(context, cur.left.object, visitedVars) &&
      isProvablyPlainLocalCollection(context, cur.right, visitedVars)
    );
  }
  if (cur.type !== "Identifier") return false;
  if (GLOBAL_SCOPE_NAMES.has(cur.name) || cur.name === "document" || cur.name === "location") return false;
  const variable = resolveIdentifierVariable(context, cur);
  if (!variable || visitedVars.has(variable)) return false;
  const defs = variable.defs ?? [];
  if (defs.length !== 1) return false;
  const def = defs[0];
  if (
    def.type !== "Variable" ||
    def.node?.type !== "VariableDeclarator" ||
    def.node.id?.type !== "Identifier" ||
    !def.node.init
  ) {
    return false;
  }
  visitedVars.add(variable);
  if (!isProvablyPlainLocalCollection(context, def.node.init, visitedVars)) return false;
  for (const ref of variable.references ?? []) {
    if (!ref.isWrite?.()) continue;
    if (ref.identifier === def.node.id) continue;
    const writeParent = ref.identifier?.parent;
    if (
      !writeParent ||
      writeParent.type !== "AssignmentExpression" ||
      writeParent.operator !== "=" ||
      writeParent.left !== ref.identifier ||
      !isProvablyPlainLocalCollection(context, writeParent.right, visitedVars)
    ) {
      return false;
    }
  }
  return true;
}

function checkAdminMemberWriteTarget(context, target, reportNode, verb, rhsExpr = null) {
  if (!target || target.type !== "MemberExpression") return;
  const prop = getResolvedMemberPropertyName(context, target);
  if (prop && RAW_HTML_WRITE_PROPS.has(prop)) {
    context.report({
      node: reportNode,
      message: `Raw .${prop} ${verb} is forbidden in packages/admin/src. Use setHtml(el, html\`...\`) from packages/admin/src/safeHtml.js instead.`,
    });
    return;
  }
  if (prop && FORBIDDEN_PLAIN_OBJECT_WRITE_KEYS.has(prop)) {
    context.report({
      node: reportNode,
      message: `Unsafe prototype property .${prop} ${verb} is forbidden in packages/admin/src.`,
    });
    return;
  }
  if (rhsExpr && prop && (ADMIN_URL_SINK_PROPS.has(prop) || prop === "location")) {
    const rhsStr = resolveStaticStringExpr(context, rhsExpr);
    if (isDangerousStaticUrlString(rhsStr)) {
      context.report({
        node: reportNode,
        message: `Executable javascript:/data:text/html URL ${verb} on .${prop} is forbidden in packages/admin/src.`,
      });
      return;
    }
  }
  if (target.computed) {
    if (isProvablyPlainLocalCollection(context, target.object)) {
      return;
    }
    context.report({
      node: reportNode,
      message: `Computed property ${verb} (obj[expr]) on potential DOM/global receiver is forbidden in packages/admin/src to prevent dynamic .innerHTML/.outerHTML/.srcdoc sinks. Bind a local plain object literal / Object.create(null) / Map, or use setHtml(el, html\`...\`).`,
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
    if (isExactSyncedGeneratedFile(normFilename)) return {};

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

    function isDocumentTargetExpr(expr, visitedVars = new Set()) {
      const cur = unwrapCalleeDown(expr);
      if (!cur) return false;
      const parts = resolveGlobalMemberChain(context, cur);
      if (parts && parts.length === 1 && parts[0] === "document") return true;
      if (cur.type === "MemberExpression") {
        const prop = getResolvedMemberPropertyName(context, cur);
        if (prop === "ownerDocument" || prop === "contentDocument" || prop === "document") return true;
        return false;
      }
      if (cur.type === "Identifier") {
        const variable = resolveIdentifierVariable(context, cur);
        if (!variable || visitedVars.has(variable)) return false;
        visitedVars.add(variable);
        for (const def of variable.defs ?? []) {
          if (def.type === "Variable" && def.node?.type === "VariableDeclarator") {
            if (def.node.id?.type === "Identifier" && def.node.init) {
              if (isDocumentTargetExpr(def.node.init, visitedVars)) return true;
            } else if (def.node.id?.type === "ObjectPattern") {
              const keyName = getObjectPatternKeyForVar(def.node.id, variable.name);
              if (keyName === "ownerDocument" || keyName === "contentDocument" || keyName === "document") return true;
            }
          }
        }
      }
      return false;
    }

    const checkWritePattern = (left, reportNode, verb, rhsExpr = null) => {
      for (const target of collectAssignmentWriteTargets(left)) {
        checkAdminMemberWriteTarget(context, target, reportNode, verb, rhsExpr);
      }
    };

    function resolveLocalSinkAlias(expr, visitedVars = new Set()) {
      const cur = unwrapCalleeDown(expr);
      if (!cur || cur.type !== "Identifier") return cur;
      const variable = resolveIdentifierVariable(context, cur);
      if (!variable || visitedVars.has(variable)) return cur;
      visitedVars.add(variable);
      for (const def of variable.defs ?? []) {
        if (
          def.type === "Variable" &&
          def.node?.type === "VariableDeclarator" &&
          def.node.id?.type === "Identifier" &&
          def.node.init
        ) {
          return resolveLocalSinkAlias(def.node.init, visitedVars);
        }
      }
      return cur;
    }

    function checkAdminSinkExpr(reportNode, rawTarget, viaIndirect, callArgs = []) {
      const { target: unwrappedTarget, viaCallApply: targetIndirect } = unwrapCallApplyTarget(context, rawTarget);
      const target = resolveLocalSinkAlias(unwrappedTarget);
      const indirect = viaIndirect || targetIndirect;
      if (!target) return false;
      if (isSafeHtmlFnExpr(target)) {
        context.report({
          node: reportNode,
          message: indirect
            ? "Calling html via .call()/.apply()/.bind() or Reflect.apply() is forbidden in packages/admin/src. Always invoke it as a tagged template `html\\`...\\``."
            : "Calling html(...) as a regular function is forbidden in packages/admin/src. Always invoke it as a tagged template `html\\`...\\``.",
        });
        return true;
      }
      const resolvedParts = resolveGlobalMemberChain(context, target);
      if (resolvedParts && resolvedParts.length === 2) {
        const [root, member] = resolvedParts;
        if ((member === "write" || member === "writeln") && root === "document") {
          context.report({
            node: reportNode,
            message: `Raw document.${member}() call is forbidden in packages/admin/src. Use setHtml(el, html\`...\`) from packages/admin/src/safeHtml.js instead.`,
          });
          return true;
        }
        if ((member === "set" || member === "defineProperty") && root === "Reflect") {
          context.report({
            node: reportNode,
            message: `Reflect.${member}() call is forbidden in packages/admin/src to prevent dynamic DOM sink bypasses. Use setHtml(el, html\`...\`) from packages/admin/src/safeHtml.js instead.`,
          });
          return true;
        }
        if ((member === "defineProperty" || member === "defineProperties") && root === "Object") {
          context.report({
            node: reportNode,
            message: `Object.${member}() call is forbidden in packages/admin/src to prevent dynamic DOM sink bypasses. Use setHtml(el, html\`...\`) from packages/admin/src/safeHtml.js instead.`,
          });
          return true;
        }
        if (member === "getOwnPropertyDescriptors" && (root === "Object" || root === "Reflect")) {
          context.report({
            node: reportNode,
            message: `${root}.getOwnPropertyDescriptors() call is forbidden in packages/admin/src to prevent dynamic DOM sink bypasses. Use setHtml(el, html\`...\`) from packages/admin/src/safeHtml.js instead.`,
          });
          return true;
        }
        if (member === "getOwnPropertyDescriptor" && (root === "Object" || root === "Reflect")) {
          if (indirect) {
            context.report({
              node: reportNode,
              message: `${root}.${member}() via .call()/.apply()/.bind() or Reflect.apply() is forbidden in packages/admin/src.`,
            });
            return true;
          }
          const propArg = callArgs?.[1];
          const resolvedProp = resolveStaticStringExpr(context, propArg);
          const isStaticSafeProp = resolvedProp !== null && !RAW_HTML_WRITE_PROPS.has(resolvedProp);
          if (!isStaticSafeProp) {
            context.report({
              node: reportNode,
              message: `${member}() on raw HTML sink or dynamic property is forbidden in packages/admin/src. Use setHtml(el, html\`...\`) from packages/admin/src/safeHtml.js instead.`,
            });
          }
          return true;
        }
        if (member === "assign" && root === "Object") {
          if (indirect) {
            context.report({
              node: reportNode,
              message:
                "Object.assign() via .call()/.apply()/.bind() or Reflect.apply() is forbidden in packages/admin/src to prevent dynamic DOM sink bypasses.",
            });
            return true;
          }
          for (const arg of callArgs?.slice(1) ?? []) {
            if (arg?.type !== "ObjectExpression") {
              context.report({
                node: reportNode,
                message:
                  "Object.assign() with non-literal source object is forbidden in packages/admin/src to prevent dynamic DOM sink bypasses. Copy known fields explicitly or use setHtml(el, html`...`).",
              });
              return true;
            }
            for (const p of arg.properties ?? []) {
              if (p.type === "SpreadElement") {
                context.report({
                  node: reportNode,
                  message:
                    "Object.assign() with spread source property is forbidden in packages/admin/src to prevent dynamic DOM sink bypasses.",
                });
                return true;
              }
              if (p.type !== "Property") continue;
              const keyName =
                getPropertyKeyName(p) ?? (p.computed ? resolveStaticStringExpr(context, p.key) : null);
              if ((keyName && RAW_HTML_WRITE_PROPS.has(keyName)) || (p.computed && keyName === null)) {
                context.report({
                  node: reportNode,
                  message: `Object.assign() with ${keyName ? `.${keyName}` : "computed property"} is forbidden in packages/admin/src. Use setHtml(el, html\`...\`) from packages/admin/src/safeHtml.js instead.`,
                });
                return true;
              }
            }
          }
          return true;
        }
      }
      if (target.type !== "MemberExpression") return false;
      const prop = getResolvedMemberPropertyName(context, target);
      if ((prop === "write" || prop === "writeln") && isDocumentTargetExpr(target.object)) {
        context.report({
          node: reportNode,
          message: `Raw document/ownerDocument/contentDocument.${prop}() call is forbidden in packages/admin/src. Use setHtml(el, html\`...\`) from packages/admin/src/safeHtml.js instead.`,
        });
        return true;
      }
      if (
        prop === "insertAdjacentHTML" ||
        prop === "createContextualFragment" ||
        prop === "parseFromString" ||
        prop === "setHTMLUnsafe" ||
        prop === "parseHTMLUnsafe"
      ) {
        context.report({
          node: reportNode,
          message: `Raw .${prop}() call is forbidden in packages/admin/src. Use setHtml(el, html\`...\`) from packages/admin/src/safeHtml.js instead.`,
        });
        return true;
      }
      if (prop === "setAttribute") {
        const attrName = resolveStaticStringExpr(context, callArgs?.[0]);
        const attrVal = resolveStaticStringExpr(context, callArgs?.[1]);
        const lowerAttr = typeof attrName === "string" ? attrName.trim().toLowerCase() : null;
        if (lowerAttr && (/^on/i.test(lowerAttr) || lowerAttr === "srcdoc")) {
          context.report({
            node: reportNode,
            message: `.setAttribute("${attrName}", ...) is forbidden in packages/admin/src.`,
          });
          return true;
        }
        if (lowerAttr && isDangerousStaticUrlString(attrVal)) {
          context.report({
            node: reportNode,
            message: `.setAttribute("${attrName}", "javascript:/data:text/html...") is forbidden in packages/admin/src.`,
          });
          return true;
        }
      }
      return false;
    }

    return {
      ImportDeclaration(node) {
        const srcVal = node.source?.type === "Literal" && typeof node.source.value === "string" ? node.source.value : null;
        if (!srcVal || !/(?:^|\/)safeHtml(?:\.[cm]?[jt]s)?$/i.test(srcVal)) return;
        if (isTypeOnlyImportDeclaration(node)) return;
        for (const spec of node.specifiers ?? []) {
          if (spec.type === "ImportSpecifier" && spec.importKind !== "type" && getImportedName(spec) === "html" && spec.local?.type === "Identifier") {
            htmlAliases.add(spec.local.name);
          } else if (spec.type === "ImportNamespaceSpecifier" && spec.local?.type === "Identifier") {
            safeHtmlNamespaces.add(spec.local.name);
            context.report({
              node: spec,
              message:
                "Namespace import (`import * as ...`) from safeHtml.js is forbidden in packages/admin/src. Import named helpers explicitly.",
            });
          }
        }
      },
      ImportExpression(node) {
        const resolved = resolveStaticStringExpr(context, node.source);
        if (typeof resolved === "string" && /(?:^|\/)safeHtml(?:\.[cm]?[jt]s)?$/i.test(resolved)) {
          context.report({
            node,
            message:
              "Dynamic import() of safeHtml.js is forbidden in packages/admin/src. Use static named imports.",
          });
        }
      },
      Identifier(node) {
        if (node.name === "DOMParser" && !isNonValueIdentifierPosition(node)) {
          context.report({
            node,
            message:
              "DOMParser is forbidden in packages/admin/src to prevent raw HTML parsing sinks. Use setHtml(el, html`...`) from packages/admin/src/safeHtml.js instead.",
          });
          return;
        }
        if (!htmlAliases.has(node.name) && node.name !== "html") return;
        if (isNonValueIdentifierPosition(node)) return;
        const variable = resolveIdentifierVariable(context, node);
        if (variable && (variable.defs?.length ?? 0) > 0 && !htmlAliases.has(node.name)) return;
        if (variable && htmlAliases.has(node.name)) {
          const isFromSafeHtml = (variable.defs ?? []).some((d) => d.type === "ImportBinding");
          if (!isFromSafeHtml) return;
        }
        if (node.parent?.type === "TaggedTemplateExpression" && node.parent.tag === node) return;
        context.report({
          node,
          message:
            "Referencing `html` outside a direct tagged template `html\\`...\\`` is forbidden in packages/admin/src.",
        });
      },
      MemberExpression(node) {
        const parts = resolveGlobalMemberChain(context, node);
        if (parts && parts.length === 1 && parts[0] === "DOMParser") {
          context.report({
            node,
            message:
              "DOMParser is forbidden in packages/admin/src to prevent raw HTML parsing sinks. Use setHtml(el, html`...`) from packages/admin/src/safeHtml.js instead.",
          });
          return;
        }
        const obj = unwrapCalleeDown(node.object);
        if (
          obj?.type === "Identifier" &&
          safeHtmlNamespaces.has(obj.name) &&
          getResolvedMemberPropertyName(context, node) === "html"
        ) {
          if (node.parent?.type === "TaggedTemplateExpression" && node.parent.tag === node) return;
          context.report({
            node,
            message:
              "Referencing `safeHtml.html` outside a direct tagged template `safeHtml.html\\`...\\`` is forbidden in packages/admin/src.",
          });
        }
      },
      AssignmentExpression(node) {
        checkWritePattern(node.left, node, "assignment", node.right);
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
        const { target: strippedCallee, viaCallApply, firstMethod } = unwrapCallApplyTarget(context, callee);
        const resolvedParts = resolveGlobalMemberChain(context, strippedCallee);
        if (resolvedParts && resolvedParts.length === 2 && resolvedParts[0] === "Reflect" && resolvedParts[1] === "apply") {
          let targetFnArg = node.arguments?.[0];
          if (viaCallApply) {
            if (firstMethod === "call") {
              targetFnArg = node.arguments?.[1];
            } else if (firstMethod === "apply") {
              const arrArg = unwrapCalleeDown(node.arguments?.[1]);
              targetFnArg = arrArg?.type === "ArrayExpression" ? arrArg.elements?.[0] : undefined;
            } else if (firstMethod === "bind") {
              targetFnArg = callee.type === "MemberExpression" ? node.arguments?.[1] : node.arguments?.[0];
            }
          }
          if (targetFnArg && checkAdminSinkExpr(node, targetFnArg, true, [])) {
            return;
          }
        }
        if (
          resolvedParts &&
          resolvedParts.length === 2 &&
          resolvedParts[0] === "Reflect" &&
          resolvedParts[1] === "construct"
        ) {
          const ctorArg = viaCallApply ? node.arguments?.[1] : node.arguments?.[0];
          const ctorParts = resolveGlobalMemberChain(context, ctorArg);
          if (ctorParts && ctorParts.length === 1 && ctorParts[0] === "DOMParser") {
            context.report({
              node,
              message:
                "DOMParser is forbidden in packages/admin/src to prevent raw HTML parsing sinks. Use setHtml(el, html`...`) from packages/admin/src/safeHtml.js instead.",
            });
            return;
          }
        }
        checkAdminSinkExpr(node, strippedCallee, viaCallApply, node.arguments ?? []);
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
    if (isExactSyncedGeneratedFile(normFilename)) return {};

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
              const normalizedRaw = rawType.replace(/\r?\n[ \t]*\*(?=[ \t]|$)/g, " ");
              if (
                JSDOC_JSON_PARSE_RETURN_RE.test(normalizedRaw) ||
                JSDOC_JSON_STRINGIFY_PARAMS_RE.test(normalizedRaw) ||
                JSDOC_FETCH_JSON_RETURN_RE.test(normalizedRaw)
              ) {
                return true;
              }
              const typeText = normalizedRaw.replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, "");
              return /\bany\b/.test(typeText) || /\*/.test(typeText);
            };
            if (text[idx] === "{") {
              const bal = readBalancedBraces(text, idx);
              if (!bal) continue;
              if (hasUnsafeTypeText(bal.body)) {
                const atOffset = text.indexOf("@", m.index);
                context.report({
                  loc: offsetToBlockCommentLoc(comment, atOffset >= 0 ? atOffset : m.index),
                  message: `JSDoc @${tag} type must not use \`any\`, wildcard \`*\`, \`ReturnType<JSON["parse"]>\`, \`ReturnType<Response["json"]>\`, \`ReturnType<Request["json"]>\`, or \`Parameters<JSON["stringify"]>\`. Replace with a concrete type or \`unknown\`.`,
                });
                continue;
              }
              idx = bal.endIdx + 1;
            }
            if (tag === "template") {
              const rawRest = text.slice(idx).replace(/\r?\n[ \t]*\*?(?=[ \t]|$)/g, "\n");
              const rawClause = rawRest.split(/\n|[ \t]@[A-Za-z]/, 1)[0] ?? "";
              if (
                JSDOC_JSON_PARSE_RETURN_RE.test(rawClause) ||
                JSDOC_JSON_STRINGIFY_PARAMS_RE.test(rawClause) ||
                JSDOC_FETCH_JSON_RETURN_RE.test(rawClause)
              ) {
                const atOffset = text.indexOf("@", m.index);
                context.report({
                  loc: offsetToBlockCommentLoc(comment, atOffset >= 0 ? atOffset : m.index),
                  message:
                    "JSDoc @template default type must not use `any`, `ReturnType<JSON[\"parse\"]>`, `ReturnType<Response[\"json\"]>`, `ReturnType<Request[\"json\"]>`, or `Parameters<JSON[\"stringify\"]>`. Replace with a concrete type or `unknown`.",
                });
                continue;
              }
              const cleanedRest = rawRest.replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, "");
              const clause = cleanedRest.split(/\n|[ \t]@[A-Za-z]/, 1)[0] ?? "";
              let dp = 0;
              let db = 0;
              let dk = 0;
              let da = 0;
              let i = 0;
              const defaultTypes = [];
              while (i < clause.length) {
                const ch = clause[i];
                if (ch === "(") dp += 1;
                else if (ch === ")") dp = Math.max(0, dp - 1);
                else if (ch === "{") db += 1;
                else if (ch === "}") db = Math.max(0, db - 1);
                else if (ch === "[") dk += 1;
                else if (ch === "]") dk = Math.max(0, dk - 1);
                else if (ch === "<") da += 1;
                else if (ch === ">" && clause[i - 1] !== "=") da = Math.max(0, da - 1);
                else if (ch === "=" && clause[i + 1] !== ">" && dp === 0 && db === 0 && da === 0 && (dk === 0 || dk === 1)) {
                  let j = i + 1;
                  let edp = 0;
                  let edb = 0;
                  let edk = 0;
                  let eda = 0;
                  while (j < clause.length) {
                    const c2 = clause[j];
                    if (c2 === "(") edp += 1;
                    else if (c2 === ")") edp = Math.max(0, edp - 1);
                    else if (c2 === "{") edb += 1;
                    else if (c2 === "}") edb = Math.max(0, edb - 1);
                    else if (c2 === "[") edk += 1;
                    else if (c2 === "]") {
                      if (edk === 0) break;
                      edk -= 1;
                    } else if (c2 === "<") eda += 1;
                    else if (c2 === ">" && clause[j - 1] !== "=") eda = Math.max(0, eda - 1);
                    else if (c2 === "," && edp === 0 && edb === 0 && edk === 0 && eda === 0) break;
                    j += 1;
                  }
                  defaultTypes.push(clause.slice(i + 1, j));
                  i = j;
                  continue;
                }
                i += 1;
              }
              for (const defType of defaultTypes) {
                if (
                  /\bany\b/.test(defType) ||
                  JSDOC_JSON_PARSE_RETURN_RE.test(defType) ||
                  JSDOC_JSON_STRINGIFY_PARAMS_RE.test(defType)
                ) {
                  const atOffset = text.indexOf("@", m.index);
                  context.report({
                    loc: offsetToBlockCommentLoc(comment, atOffset >= 0 ? atOffset : m.index),
                    message:
                      "JSDoc @template default type must not use `any`, `ReturnType<typeof JSON.parse>`, or `Parameters<typeof JSON.stringify>`. Replace with a concrete type or `unknown`.",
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
    if (isExactSyncedGeneratedFile(normFilename)) return {};

    return {
      CatchClause(node) {
        if (node.body?.type === "BlockStatement" && node.body.body.length === 0) {
          context.report({
            node,
            message:
              "Empty catch block is forbidden in production packages. Log and rethrow, or return failedOutcome()/unknownOutcome() from packages/shared/src/outcome.ts (or packages/workstation/src/outcome.ts in workstation).",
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
  "seedBatch",
]);
const UNCONDITIONAL_ROUTE_DB_METHODS = new Set([
  "findWhere",
  "atomicUpdate",
  "insert",
  "put",
  "remove",
  "transaction",
  "seedBatch",
]);
const ROUTE_FORBIDDEN_GLOBALS = new Set(["Response", "Request", "Function", "eval"]);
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

function typeNodeContainsStringLiteral(typeNode, targetValue, startNode) {
  if (!typeNode) return false;
  if (typeNode.type === "TSLiteralType") {
    return typeNode.literal?.type === "Literal" && typeNode.literal.value === targetValue;
  }
  if (typeNode.type === "TSUnionType") {
    return (typeNode.types ?? []).some((t) => typeNodeContainsStringLiteral(t, targetValue, startNode));
  }
  if (typeNode.type === "TSTypeReference" && typeNode.typeName?.type === "Identifier") {
    const paramName = typeNode.typeName.name;
    let cur = startNode;
    while (cur) {
      for (const tp of cur.typeParameters?.params ?? []) {
        const tpName = typeof tp.name === "string" ? tp.name : tp.name?.name;
        if (tpName === paramName && tp.constraint) {
          return typeNodeContainsStringLiteral(tp.constraint, targetValue, cur.parent);
        }
      }
      cur = cur.parent;
    }
  }
  return false;
}

function resolveMemberPropertyCouldBeDb(context, memberExpr, visitedVars = new Set()) {
  const staticProp = getResolvedMemberPropertyName(context, memberExpr, visitedVars);
  if (staticProp !== null) return staticProp === "db";
  if (!memberExpr.computed) return false;
  const propExpr = unwrapTransparentNode(memberExpr.property);
  if (propExpr?.type !== "Identifier") return false;
  const variable = resolveIdentifierVariable(context, propExpr);
  if (!variable) return false;
  for (const def of variable.defs ?? []) {
    const typeAnn = def.name?.typeAnnotation?.typeAnnotation ?? def.node?.id?.typeAnnotation?.typeAnnotation;
    if (typeAnn && typeNodeContainsStringLiteral(typeAnn, "db", def.node)) return true;
  }
  return false;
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
      if (def.type === "Parameter") {
        let fnNode = def.node;
        while (fnNode && fnNode.type !== "ArrowFunctionExpression" && fnNode.type !== "FunctionExpression" && fnNode.type !== "FunctionDeclaration") {
          fnNode = fnNode.parent;
        }
        if (fnNode && !visitedFns.has(fnNode)) {
          const nextVisitedFns = new Set(visitedFns);
          nextVisitedFns.add(fnNode);
          const paramIdx = (fnNode.params ?? []).findIndex(
            (p) => (p?.type === "Identifier" && p.name === variable.name) || (p?.type === "AssignmentPattern" && p.left?.type === "Identifier" && p.left.name === variable.name),
          );
          if (paramIdx >= 0) {
            const wrappedFn = walkUpTransparentExpr(fnNode);
            if (wrappedFn.parent?.type === "CallExpression" && wrappedFn.parent.callee === wrappedFn.node) {
              const arg = wrappedFn.parent.arguments?.[paramIdx];
              if (arg && isDbReceiver(context, arg, new Set(visitedVars), new Map(), nextVisitedFns)) return true;
            }
            if (wrappedFn.parent?.type === "VariableDeclarator" && wrappedFn.parent.init === wrappedFn.node && wrappedFn.parent.id?.type === "Identifier") {
              const fnVar = (context.sourceCode.getDeclaredVariables(wrappedFn.parent) ?? []).find((v) => v.name === wrappedFn.parent.id.name);
              for (const ref of fnVar?.references ?? []) {
                if (!ref.isRead?.()) continue;
                const callWalk = walkUpTransparentExpr(ref.identifier);
                if (callWalk.parent?.type === "CallExpression" && callWalk.parent.callee === callWalk.node) {
                  const arg = callWalk.parent.arguments?.[paramIdx];
                  if (arg && isDbReceiver(context, arg, new Set(visitedVars), new Map(), nextVisitedFns)) return true;
                }
              }
            }
            if (fnNode.type === "FunctionDeclaration" && fnNode.id?.type === "Identifier") {
              const fnVar = resolveIdentifierVariable(context, fnNode.id);
              for (const ref of fnVar?.references ?? []) {
                if (!ref.isRead?.()) continue;
                const callWalk = walkUpTransparentExpr(ref.identifier);
                if (callWalk.parent?.type === "CallExpression" && callWalk.parent.callee === callWalk.node) {
                  const arg = callWalk.parent.arguments?.[paramIdx];
                  if (arg && isDbReceiver(context, arg, new Set(visitedVars), new Map(), nextVisitedFns)) return true;
                }
              }
            }
          }
        }
      }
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
  if (target.type === "MemberExpression") return resolveMemberPropertyCouldBeDb(context, target);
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

function astSubtreeHasNodePredicate(root, predicate) {
  if (!root || typeof root !== "object") return false;
  if (predicate(root)) return true;
  for (const [key, val] of Object.entries(root)) {
    if (key === "parent" || key === "loc" || key === "range") continue;
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item === "object" && astSubtreeHasNodePredicate(item, predicate)) return true;
      }
    } else if (val && typeof val === "object" && typeof val.type === "string") {
      if (astSubtreeHasNodePredicate(val, predicate)) return true;
    }
  }
  return false;
}

function isRouteCtxOrDbCarrierArg(context, expr) {
  const cur = unwrapTransparentNode(expr);
  if (!cur) return false;
  if (isDbReceiver(context, cur)) return true;
  if (cur.type !== "Identifier") return false;
  if (/^(?:ctx|context|routeCtx)$/i.test(cur.name)) return true;
  const variable = resolveIdentifierVariable(context, cur);
  if (!variable) return false;
  for (const def of variable.defs ?? []) {
    const typeAnn = def.name?.typeAnnotation?.typeAnnotation ?? def.node?.id?.typeAnnotation?.typeAnnotation;
    if (!typeAnn) continue;
    if (
      astSubtreeHasNodePredicate(
        typeAnn,
        (n) =>
          (n.type === "TSTypeReference" && n.typeName?.type === "Identifier" && /Context/.test(n.typeName.name)) ||
          (n.type === "TSPropertySignature" && getPropertyKeyName(n) === "db"),
      )
    ) {
      return true;
    }
  }
  return false;
}

function isSafeTypedNullProtoObjectCreate(node, viaCallApply) {
  if (viaCallApply || (node.arguments?.length ?? 0) !== 1) return false;
  const firstArg = unwrapTransparentNode(node.arguments[0]);
  if (!firstArg || firstArg.type !== "Literal" || firstArg.value !== null) return false;
  let cur = node;
  while (cur.parent?.type === "ParenthesizedExpression") cur = cur.parent;
  const parent = cur.parent;
  if (!parent || parent.type !== "VariableDeclarator" || parent.init !== cur) return false;
  if (parent.parent?.type !== "VariableDeclaration" || parent.parent.kind !== "const") return false;
  const typeAnn = parent.id?.typeAnnotation?.typeAnnotation;
  if (!typeAnn) return false;
  return !astSubtreeHasNodePredicate(typeAnn, (n) => n.type === "TSAnyKeyword");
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
      MemberExpression(node) {
        if (!node.computed || isTypeOnlyAstPosition(node)) return;
        const propStr = resolveStaticStringExpr(context, node.property);
        if (propStr === "db") {
          context.report({
            node,
            message: 'Route handler must not dynamically access property "db". Pass ctx.db explicitly into a service helper.',
          });
        }
      },
      CallExpression(node) {
        const { target: callee, viaCallApply, firstMethod } = unwrapCallApplyTarget(context, node.callee);
        const globalPair = resolveGlobalMemberChain(context, callee);
        const isReflectiveDbGlobal =
          Boolean(
            globalPair &&
              globalPair.length === 2 &&
              ((globalPair[0] === "Reflect" &&
                (globalPair[1] === "get" || globalPair[1] === "has" || globalPair[1] === "getOwnPropertyDescriptor")) ||
                (globalPair[0] === "Object" &&
                  (globalPair[1] === "getOwnPropertyDescriptor" ||
                    globalPair[1] === "getOwnPropertyDescriptors" ||
                    globalPair[1] === "hasOwn"))),
          );
        const callArgs = node.arguments ?? [];
        for (const arg of callArgs) {
          if (isTypeOnlyAstPosition(arg)) continue;
          if (resolveStaticStringExpr(context, arg) !== "db") continue;
          const hasCtxSibling = callArgs.some((other) => other !== arg && isRouteCtxOrDbCarrierArg(context, other));
          const localFn = resolveLocalFunctionNode(context, callee);
          const callsComputedHelper = Boolean(
            localFn && astSubtreeHasNodePredicate(localFn.body, (n) => n.type === "MemberExpression" && Boolean(n.computed)),
          );
          if (isReflectiveDbGlobal || hasCtxSibling || callsComputedHelper) {
            context.report({
              node: arg,
              message: 'Route handler must not reflect or dynamically pick property "db". Pass ctx.db explicitly into a service helper.',
            });
            return;
          }
        }
        if (!callee || callee.type !== "MemberExpression") return;
        const propName = getResolvedMemberPropertyName(context, callee);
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
        if (UNCONDITIONAL_ROUTE_DB_METHODS.has(propName)) {
          context.report({
            node,
            message: `Route handler must not call ".${propName}()". Move database queries into services/* or kit/*.`,
          });
          return;
        }
        if (propName === "get") {
          const effectiveArgsLen =
            viaCallApply && firstMethod === "call"
              ? Math.max(0, (node.arguments?.length ?? 0) - 1)
              : viaCallApply && firstMethod === "apply"
                ? node.arguments?.[1]?.type === "ArrayExpression"
                  ? node.arguments[1].elements.length
                  : 2
                : node.arguments?.length ?? 0;
          if (effectiveArgsLen >= 2) {
            context.report({
              node,
              message: 'Route handler must not call 2+-arg ".get(col, id)". Pass db into a service helper instead.',
            });
            return;
          }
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
      Identifier(node) {
        if (!ROUTE_FORBIDDEN_GLOBALS.has(node.name)) return;
        if (isNonValueIdentifierPosition(node)) return;
        const variable = resolveIdentifierVariable(context, node);
        if (variable && (variable.defs?.length ?? 0) > 0) return;
        context.report({
          node,
          message: `Route handler must not reference "${node.name}". Validate and construct payloads via packages/cloud/src/kit/parse.ts helpers (e.g., requireString/requirePlainObject) or services/*.`,
        });
      },
      CallExpression(node) {
        const { target, viaCallApply, firstMethod } = unwrapCallApplyTarget(context, node.callee);
        const parts = resolveGlobalMemberChain(context, target);
        if (parts && parts.length === 2 && parts[0] === "JSON" && parts[1] === "parse") {
          context.report({
            node,
            message:
              "Route handler must not call JSON.parse(). Parse and validate JSON payloads inside services/* or validate objects with packages/cloud/src/kit/parse.ts (requirePlainObject/requireString).",
          });
          return;
        }
        if (parts && parts.length === 2 && parts[0] === "Object" && parts[1] === "create") {
          if (!isSafeTypedNullProtoObjectCreate(node, viaCallApply)) {
            context.report({
              node,
              message:
                "Route handler must not call untyped Object.create() (which returns any). Bind Object.create(null) directly to an explicitly typed const variable (e.g. const map: Record<string, number> = Object.create(null)) or use object literals.",
            });
            return;
          }
        }
        if (parts && parts.length === 2 && parts[0] === "Reflect" && parts[1] === "construct") {
          context.report({
            node,
            message:
              "Route handler must not call Reflect.construct(). Construct typed objects directly in services/* or validate inputs with packages/cloud/src/kit/parse.ts.",
          });
          return;
        }
        if (parts && parts.length === 2 && parts[0] === "Reflect" && parts[1] === "apply") {
          const fnArg =
            viaCallApply && firstMethod === "call"
              ? node.arguments?.[1]
              : viaCallApply && firstMethod === "apply" && node.arguments?.[1]?.type === "ArrayExpression"
                ? node.arguments[1].elements?.[0]
                : node.arguments?.[0];
          const unwrappedArg = unwrapCallApplyTarget(context, fnArg).target;
          if (unwrappedArg?.type === "MemberExpression" && getResolvedMemberPropertyName(context, unwrappedArg) === "json") {
            context.report({
              node,
              message:
                "Route handler must not invoke .json() via Reflect.apply(). Parse and validate payloads inside services/* using packages/cloud/src/kit/parse.ts helpers.",
            });
            return;
          }
        }
        if (target?.type === "MemberExpression" && getResolvedMemberPropertyName(context, target) === "json") {
          context.report({
            node,
            message:
              "Route handler must not call .json() / [\"json\"](). Validate payloads inside services/* using packages/cloud/src/kit/parse.ts (requirePlainObject/requireString/requireArray).",
          });
        }
      },
      MemberExpression(node) {
        const parts = resolveGlobalMemberChain(context, node);
        if (parts && parts.length === 1 && ROUTE_FORBIDDEN_GLOBALS.has(parts[0])) {
          context.report({
            node,
            message: `Route handler must not reference "${parts[0]}". Validate and construct payloads via packages/cloud/src/kit/parse.ts helpers or services/*.`,
          });
          return;
        }
        if (parts && parts.length === 2) {
          if (parts[0] === "JSON" && parts[1] === "parse") {
            if (node.parent?.type === "CallExpression" && node.parent.callee === node) return;
            context.report({
              node,
              message:
                "Route handler must not reference JSON.parse. Parse and validate JSON payloads inside services/* or validate objects with packages/cloud/src/kit/parse.ts (requirePlainObject/requireString).",
            });
            return;
          }
          if (parts[0] === "Object" && parts[1] === "create") {
            if (node.parent?.type === "CallExpression" && node.parent.callee === node) return;
            context.report({
              node,
              message:
                "Route handler must not reference detached Object.create. Bind Object.create(null) directly to an explicitly typed const variable or use object literals.",
            });
            return;
          }
          if (parts[0] === "Reflect" && parts[1] === "construct") {
            if (node.parent?.type === "CallExpression" && node.parent.callee === node) return;
            context.report({
              node,
              message:
                "Route handler must not reference Reflect.construct. Construct typed objects directly in services/* or validate inputs with packages/cloud/src/kit/parse.ts.",
            });
            return;
          }
        }
      },
      TSAsExpression(node) {
        if (isAsConstExpression(node)) return;
        context.report({
          node,
          message:
            "Route handler must not use non-const `as` type assertions. Parse and validate values with packages/cloud/src/kit/parse.ts (requireString/requireEnum/requireInt/requirePlainObject) or move logic into services/*.",
        });
      },
      TSTypeAssertion(node) {
        context.report({
          node,
          message:
            "Route handler must not use angle-bracket type assertions `<T>x`. Parse and validate values with packages/cloud/src/kit/parse.ts (requireString/requireEnum/requireInt/requirePlainObject) or move logic into services/*.",
        });
      },
      TSTypePredicate(node) {
        context.report({
          node,
          message:
            "Route handler must not declare user-defined type predicates (`x is T` / `asserts x`). Use packages/cloud/src/kit/parse.ts validators (e.g., isPlainObject/requirePlainObject) or move guards into services/*.",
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
