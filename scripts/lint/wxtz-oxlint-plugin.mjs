import path from "node:path";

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

const KERNEL_FORBIDDEN_NODE_BUILTINS = new Set(["fs", "http", "https", "child_process"]);
const KERNEL_FORBIDDEN_HOST_MODULES = new Set(["browsersession", "egodriver", "egocdpdriver"]);

const PURE_KERNEL_FORBIDDEN_GLOBALS = new Set(["setTimeout", "setInterval", "fetch"]);
const CAS_FN_NAMES = new Set(["transitionDoc", "transitionStatus", "casPatchDoc"]);

const SUPPRESSION_RE =
  /\b(?:oxlint-disable(?:-next-line|-line)?|eslint-disable(?:-next-line|-line)?)\b|@ts-(?:ignore|expect-error|nocheck)\b/;
const REASON_FIELD_RE = /\breason="[^"\r\n]+"/;
const EXPIRES_FIELD_RE = /\bexpires="\d{4}-\d{2}-\d{2}"/;
const APPROVED_BY_FIELD_RE = /\bapprovedBy="[^"\r\n]+"/;
const WORKAROUND_MARKER_RE = /\b(?:TODO|FIXME|HACK|XXX)\b/;

function normalizeFilename(filename) {
  return String(filename || "").replace(/\\/g, "/");
}

function extractPackagesRelPath(normFilename) {
  const match = normFilename.match(/(?:^|\/)(packages\/.+)$/);
  return match ? match[1] : null;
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

function getCalleeName(callee) {
  if (!callee) return null;
  if (callee.type === "Identifier") return callee.name;
  if (callee.type === "MemberExpression") return getMemberPropertyName(callee);
  return null;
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

function unwrapDiscardedExpressions(expr, out) {
  if (!expr) return;
  switch (expr.type) {
    case "ParenthesizedExpression":
    case "ChainExpression":
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSNonNullExpression":
    case "TSTypeAssertion":
      unwrapDiscardedExpressions(expr.expression, out);
      return;
    case "AwaitExpression":
      unwrapDiscardedExpressions(expr.argument, out);
      return;
    case "UnaryExpression":
      if (expr.operator === "void") {
        unwrapDiscardedExpressions(expr.argument, out);
        return;
      }
      out.push(expr);
      return;
    case "SequenceExpression":
      for (const item of expr.expressions) {
        unwrapDiscardedExpressions(item, out);
      }
      return;
    default:
      out.push(expr);
  }
}

function hasDirectThrowOrReturn(node) {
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
      return Array.isArray(node.body) && node.body.some(hasDirectThrowOrReturn);
    case "IfStatement":
      return hasDirectThrowOrReturn(node.consequent) || hasDirectThrowOrReturn(node.alternate);
    case "SwitchStatement":
      return Array.isArray(node.cases) && node.cases.some(hasDirectThrowOrReturn);
    case "SwitchCase":
      return Array.isArray(node.consequent) && node.consequent.some(hasDirectThrowOrReturn);
    case "TryStatement":
      return (
        hasDirectThrowOrReturn(node.block) ||
        hasDirectThrowOrReturn(node.handler) ||
        hasDirectThrowOrReturn(node.finalizer)
      );
    case "CatchClause":
      return hasDirectThrowOrReturn(node.body);
    case "ForStatement":
    case "ForInStatement":
    case "ForOfStatement":
    case "WhileStatement":
    case "DoWhileStatement":
    case "LabeledStatement":
    case "WithStatement":
      return hasDirectThrowOrReturn(node.body);
    default:
      return false;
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
    const isInPageFile =
      relPath !== null && relPath.startsWith("packages/workstation/src/ego/in-page/");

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
        if (isForbiddenBuiltin || IN_PAGE_FORBIDDEN_HOST_MODULES.has(leafName)) {
          context.report({
            node: sourceNode,
            message: `Sub-layer boundary violation: packages/workstation/src/ego/in-page/** cannot import "${spec}". Keep in-page scripts browser-pure and pass host data as explicit arguments.`,
          });
          return;
        }
      }

      if (isKernelFile) {
        const isForbiddenKernelBuiltin =
          builtinRoot !== null && KERNEL_FORBIDDEN_NODE_BUILTINS.has(builtinRoot);
        if (isForbiddenKernelBuiltin || KERNEL_FORBIDDEN_HOST_MODULES.has(leafName)) {
          context.report({
            node: sourceNode,
            message: `Sub-layer boundary violation: *.kernel.ts cannot import "${spec}". Pass host I/O results as explicit parameters into *.kernel.ts.`,
          });
        }
      }
    }

    return {
      ImportDeclaration(node) {
        checkSpecifier(node.source);
      },
      ExportNamedDeclaration(node) {
        if (node.source) checkSpecifier(node.source);
      },
      ExportAllDeclaration(node) {
        checkSpecifier(node.source);
      },
      ImportExpression(node) {
        checkSpecifier(node.source);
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
        const { callee } = node;
        if (callee.type === "MemberExpression") {
          const prop = getMemberPropertyName(callee);
          if (callee.object?.type === "Identifier") {
            if (callee.object.name === "Date" && prop === "now") {
              context.report({
                node,
                message:
                  "Pure kernel violation: Date.now() is forbidden in *.kernel.ts. Pass nowUtcMs as an explicit parameter.",
              });
              return;
            }
            if (callee.object.name === "Math" && prop === "random") {
              context.report({
                node,
                message:
                  "Pure kernel violation: Math.random() is forbidden in *.kernel.ts. Pass deterministic inputs or a seed as explicit parameters.",
              });
              return;
            }
            if (
              (callee.object.name === "globalThis" || callee.object.name === "window") &&
              prop !== null &&
              PURE_KERNEL_FORBIDDEN_GLOBALS.has(prop)
            ) {
              context.report({
                node,
                message: `Pure kernel violation: ${prop}() is forbidden in *.kernel.ts. Keep timers and network I/O outside the kernel.`,
              });
              return;
            }
          }
        } else if (callee.type === "Identifier" && PURE_KERNEL_FORBIDDEN_GLOBALS.has(callee.name)) {
          context.report({
            node,
            message: `Pure kernel violation: ${callee.name}() is forbidden in *.kernel.ts. Keep timers and network I/O outside the kernel.`,
          });
        }
      },
      NewExpression(node) {
        if (
          node.callee?.type === "Identifier" &&
          node.callee.name === "Date" &&
          node.arguments.length === 0
        ) {
          context.report({
            node,
            message:
              "Pure kernel violation: zero-arg new Date() is forbidden in *.kernel.ts. Pass an explicit timestamp parameter instead.",
          });
        }
      },
      CatchClause(node) {
        if (!hasDirectThrowOrReturn(node.body)) {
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
    if (base === "transition.ts" || base === "orderLifecycle.ts") return {};

    return {
      ExpressionStatement(node) {
        const terminals = [];
        unwrapDiscardedExpressions(node.expression, terminals);
        for (const expr of terminals) {
          if (expr.type !== "CallExpression") continue;
          const calleeName = getCalleeName(expr.callee);
          if (calleeName && CAS_FN_NAMES.has(calleeName)) {
            context.report({
              node: expr,
              message:
                "Do not discard CAS result; use mustTransitionDoc / mustCasPatchDoc or inspect .moved / .updated",
            });
          }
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

const noRawInnerHtmlRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Forbid raw .innerHTML, .outerHTML, and .insertAdjacentHTML sinks in packages/admin/src.",
    },
    schema: [],
  },
  create(context) {
    const normFilename = normalizeFilename(context.filename);
    if (!/(?:^|\/)packages\/admin\/src\/.*\.js$/.test(normFilename)) return {};
    if (isTestOrReproPath(normFilename)) return {};
    if (/(?:^|\/)packages\/admin\/src\/safeHtml\.js$/.test(normFilename)) return {};

    return {
      AssignmentExpression(node) {
        const prop = getMemberPropertyName(node.left);
        if (prop === "innerHTML" || prop === "outerHTML") {
          context.report({
            node,
            message: `Raw .${prop} assignment is forbidden in packages/admin/src. Use setHtml(el, html\`...\`) from packages/admin/src/safeHtml.js instead.`,
          });
        }
      },
      CallExpression(node) {
        const prop = getMemberPropertyName(node.callee);
        if (prop === "insertAdjacentHTML") {
          context.report({
            node,
            message:
              "Raw .insertAdjacentHTML() call is forbidden in packages/admin/src. Use setHtml(el, html`...`) from packages/admin/src/safeHtml.js instead.",
          });
        }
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
  },
};
