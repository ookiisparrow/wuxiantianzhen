#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parse as parseHtml } from "parse5";
import { NodeFlags, SyntaxKind, isTypeNode, skipOuterExpressions } from "typescript/unstable/ast";
import { API, SymbolFlags, TypeFlags } from "typescript/unstable/sync";
import { CANONICAL_REPRO_DIR_SET, CANONICAL_TEST_DIR_SET } from "../audit/test-hygiene.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const ALLOWED_ROUTE_DB_KIT_FILES = new Set([
  "packages/cloud/src/kit/auth.ts",
  "packages/cloud/src/kit/config.ts",
  "packages/cloud/src/kit/routeAuth.ts",
  "packages/cloud/src/kit/address.ts",
  "packages/cloud/src/kit/resilience.ts",
  "packages/cloud/src/kit/analytics.ts",
]);

const CAS_PRIMITIVE_EXCLUDED_FILES = new Set([
  "packages/cloud/src/kit/db.ts",
  "packages/cloud/src/runtime/wxCloudAdapter.ts",
]);

const EXEMPT_SECONDARY_CAS_HOOKS = new Set(["applyFunnelReviewOutcomeTx"]);

const HTML_DANGEROUS_TAGS = new Set(["base", "object", "embed", "applet"]);
const HTML_URL_ATTRS = new Set([
  "href",
  "src",
  "action",
  "formaction",
  "poster",
  "data",
  "background",
  "cite",
  "xlink:href",
]);
const ALLOWED_ADMIN_SCRIPT_SRC_RE = /^\.\/src\/[A-Za-z0-9_./-]+\.js$/;
const ASCII_WS_AND_CTRL_RE = /[\u0000-\u0020\u007f]+/g;

function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  const argPath = path.resolve(process.argv[1]);
  const modPath = fileURLToPath(metaUrl);
  if (argPath === modPath) return true;
  try {
    return fs.realpathSync(argPath) === fs.realpathSync(modPath);
  } catch {
    return false;
  }
}

function isCanonicalTestOrReproRel(rel) {
  for (const dir of CANONICAL_TEST_DIR_SET) {
    if (rel.startsWith(`${dir}/`)) return true;
  }
  for (const dir of CANONICAL_REPRO_DIR_SET) {
    if (rel.startsWith(`${dir}/`)) return true;
  }
  return false;
}

function buildPathToRelLookup(program, rootDir) {
  const absRoot = path.resolve(rootDir);
  let realRoot = absRoot;
  try {
    realRoot = fs.realpathSync(absRoot);
  } catch {
    realRoot = absRoot;
  }
  const byKey = new Map();
  const relFiles = [];

  for (const fileName of program.getSourceFileNames()) {
    let rel;
    if (fileName.startsWith(`${absRoot}${path.sep}`)) {
      rel = path.relative(absRoot, fileName);
    } else if (fileName.startsWith(`${realRoot}${path.sep}`)) {
      rel = path.relative(realRoot, fileName);
    } else {
      rel = path.relative(absRoot, fileName);
    }
    const normRel = rel.replace(/\\/g, "/");
    byKey.set(fileName, normRel);
    byKey.set(fileName.toLowerCase(), normRel);
    relFiles.push({ fileName, rel: normRel });
  }

  return {
    relFiles,
    registerSourceFile(sf, rel) {
      if (sf?.path) {
        byKey.set(sf.path, rel);
        byKey.set(String(sf.path).toLowerCase(), rel);
      }
      if (sf?.fileName) {
        byKey.set(sf.fileName, rel);
        byKey.set(String(sf.fileName).toLowerCase(), rel);
      }
    },
    resolveRel(rawPathOrHandle, project) {
      if (!rawPathOrHandle) return null;
      const raw = typeof rawPathOrHandle === "string" ? rawPathOrHandle : rawPathOrHandle.path;
      if (raw) {
        const direct = byKey.get(raw) ?? byKey.get(String(raw).toLowerCase());
        if (direct) return direct;
      }
      if (typeof rawPathOrHandle === "object" && typeof rawPathOrHandle.resolve === "function" && project) {
        const resolved = rawPathOrHandle.resolve(project);
        const sf = resolved ? program.getSourceFile(raw) : null;
        if (sf?.fileName) {
          const hit = byKey.get(sf.fileName) ?? byKey.get(sf.fileName.toLowerCase());
          if (hit) return hit;
        }
      }
      if (typeof raw === "string") {
        const normRaw = raw.replace(/\\/g, "/");
        const idx = normRaw.lastIndexOf("/packages/");
        if (idx >= 0) return normRaw.slice(idx + 1);
      }
      return null;
    },
  };
}

function lineAtPos(text, pos, end) {
  const limit = Math.min(text.length, Math.max(pos, end ?? pos));
  let i = Math.max(0, pos);
  while (i < limit) {
    const ch = text.charCodeAt(i);
    if (ch === 32 || ch === 9 || ch === 13 || ch === 10) {
      i += 1;
      continue;
    }
    if (ch === 47 && i + 1 < limit && text.charCodeAt(i + 1) === 47) {
      i += 2;
      while (i < limit && text.charCodeAt(i) !== 10) i += 1;
      continue;
    }
    if (ch === 47 && i + 1 < limit && text.charCodeAt(i + 1) === 42) {
      i += 2;
      while (i + 1 < limit && !(text.charCodeAt(i) === 42 && text.charCodeAt(i + 1) === 47)) i += 1;
      i = Math.min(limit, i + 2);
      continue;
    }
    break;
  }
  let line = 1;
  for (let k = 0; k < i && k < text.length; k += 1) {
    if (text.charCodeAt(k) === 10) line += 1;
  }
  return line;
}

function indexAstParents(sf) {
  const parentMap = new WeakMap();
  const visit = (node, parent) => {
    parentMap.set(node, parent);
    node.forEachChild((child) => {
      visit(child, node);
    });
  };
  visit(sf, null);
  return parentMap;
}

function isDbAdapterType(type, checker, seen = new Set()) {
  if (!type || seen.has(type.id)) return false;
  if (type.flags & (TypeFlags.Any | TypeFlags.Unknown | TypeFlags.Never)) return false;
  if (type.isErrorType()) return false;
  seen.add(type.id);

  if (type.isUnionType() || type.isIntersectionType()) {
    const parts = type.getTypes() ?? [];
    return parts.some((part) => isDbAdapterType(part, checker, seen));
  }

  const symName = type.getSymbol()?.name ?? type.getAliasSymbol()?.name ?? "";
  if (symName === "DbAdapter" || symName === "InMemoryDb" || symName === "WxCloudDbAdapter") {
    return true;
  }

  if (type.flags & TypeFlags.Object) {
    const hasAtomic = Boolean(checker.getPropertyOfType(type, "atomicUpdate"));
    const hasFindWhere = Boolean(checker.getPropertyOfType(type, "findWhere"));
    const hasRunTx = Boolean(checker.getPropertyOfType(type, "runTransaction"));
    const hasCollection = Boolean(checker.getPropertyOfType(type, "collection"));
    if ((hasAtomic && hasFindWhere) || (hasRunTx && hasCollection)) {
      return true;
    }
  }
  return false;
}

function carriesDbAdapter(type, checker, seen = new Set()) {
  if (!type || seen.has(type.id)) return false;
  if (isDbAdapterType(type, checker)) return true;
  if (type.flags & (TypeFlags.Any | TypeFlags.Unknown | TypeFlags.Never)) return false;
  if (type.isErrorType()) return false;
  seen.add(type.id);

  if (type.isUnionType() || type.isIntersectionType()) {
    return (type.getTypes() ?? []).some((part) => carriesDbAdapter(part, checker, seen));
  }
  if (type.flags & TypeFlags.Object) {
    const dbProp = checker.getPropertyOfType(type, "db");
    if (dbProp) {
      const dbType = checker.getTypeOfSymbol(dbProp);
      if (dbType && isDbAdapterType(dbType, checker)) return true;
    }
    const ctxProp = checker.getPropertyOfType(type, "ctx");
    if (ctxProp) {
      const ctxType = checker.getTypeOfSymbol(ctxProp);
      if (ctxType && carriesDbAdapter(ctxType, checker, seen)) return true;
    }
  }
  return false;
}

function isAllowedRouteDbTargetRel(declRel) {
  if (!declRel) return false;
  const norm = declRel.toLowerCase();
  if (norm.startsWith("packages/cloud/src/services/")) {
    return !isCanonicalTestOrReproRel(declRel);
  }
  for (const allowed of ALLOWED_ROUTE_DB_KIT_FILES) {
    if (norm === allowed.toLowerCase()) return true;
  }
  return norm === "packages/cloud/src/runtime/adminjwt.ts";
}

function isRouteInternalRel(declRel) {
  if (!declRel) return false;
  return (
    declRel.toLowerCase().startsWith("packages/cloud/src/runtime/routes/") &&
    !isCanonicalTestOrReproRel(declRel)
  );
}

function resolveImportTargetRel(fromRel, moduleSpec) {
  if (typeof moduleSpec !== "string" || !moduleSpec.startsWith(".")) return null;
  const joined = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), moduleSpec));
  return joined.replace(/\.(?:[cm]?[jt]sx?)$/, "");
}

function collectServiceImportBindings(sf, fromRel) {
  const serviceNamespaces = new Set();
  const serviceNamedImports = new Set();
  sf.forEachChild((stmt) => {
    if (stmt.kind !== SyntaxKind.ImportDeclaration || isTypeOnlyImportDecl(stmt)) return;
    const targetNoExt = resolveImportTargetRel(fromRel, stmt.moduleSpecifier?.text);
    if (!targetNoExt || !targetNoExt.toLowerCase().startsWith("packages/cloud/src/services/")) return;
    const bindings = stmt.importClause?.namedBindings;
    if (!bindings) return;
    if (bindings.kind === SyntaxKind.NamespaceImport && bindings.name?.text) {
      serviceNamespaces.add(bindings.name.text);
    } else if (bindings.kind === SyntaxKind.NamedImports) {
      for (const el of bindings.elements ?? []) {
        if (!el.isTypeOnly && el.name?.text) {
          serviceNamedImports.add(el.name.text);
        }
      }
    }
  });
  return { serviceNamespaces, serviceNamedImports };
}

function isCallToImportedServiceSurface(callExpr, serviceImports) {
  const callee = skipOuterExpressions(callExpr.expression);
  if (!callee) return false;
  if (callee.kind === SyntaxKind.Identifier) {
    return serviceImports.serviceNamedImports.has(callee.text);
  }
  if (callee.kind === SyntaxKind.PropertyAccessExpression) {
    const obj = skipOuterExpressions(callee.expression);
    return obj?.kind === SyntaxKind.Identifier && serviceImports.serviceNamespaces.has(obj.text);
  }
  return false;
}

function isTypeOnlyImportDecl(node) {
  const clause = node.importClause;
  if (!clause) return false;
  if (clause.phaseModifier === SyntaxKind.TypeKeyword || clause.isTypeOnly) return true;
  if (clause.name) return false;
  const bindings = clause.namedBindings;
  if (!bindings) return true;
  if (bindings.kind === SyntaxKind.NamespaceImport) return false;
  if (bindings.kind === SyntaxKind.NamedImports) {
    const elems = bindings.elements ?? [];
    return elems.length > 0 && elems.every((el) => Boolean(el.isTypeOnly));
  }
  return false;
}

function isTypeOnlyExportDecl(node) {
  if (node.isTypeOnly) return true;
  const clause = node.exportClause;
  if (!clause || clause.kind !== SyntaxKind.NamedExports) return false;
  const elems = clause.elements ?? [];
  return elems.length > 0 && elems.every((el) => Boolean(el.isTypeOnly));
}

function isInsideTypePosition(node, parentMap) {
  let cur = node;
  while (cur) {
    if (isTypeNode(cur)) return true;
    if (
      cur.kind === SyntaxKind.InterfaceDeclaration ||
      cur.kind === SyntaxKind.TypeAliasDeclaration ||
      cur.kind === SyntaxKind.ImportDeclaration ||
      cur.kind === SyntaxKind.ExportDeclaration
    ) {
      return true;
    }
    const p = parentMap.get(cur);
    if (p) {
      if (p.type === cur) return true;
      if (Array.isArray(p.typeArguments) && p.typeArguments.includes(cur)) return true;
      if (Array.isArray(p.typeParameters) && p.typeParameters.includes(cur)) return true;
    }
    cur = p;
  }
  return false;
}

function isDeclarationNameIdentifier(idNode, parentMap) {
  const p = parentMap.get(idNode);
  if (!p) return false;
  if (p.kind === SyntaxKind.PropertyAccessExpression && p.name === idNode) return true;
  if (p.kind === SyntaxKind.PropertyAssignment && p.name === idNode) return true;
  if (p.kind === SyntaxKind.BindingElement && (p.name === idNode || p.propertyName === idNode)) return true;
  if (
    (p.kind === SyntaxKind.VariableDeclaration ||
      p.kind === SyntaxKind.Parameter ||
      p.kind === SyntaxKind.FunctionDeclaration ||
      p.kind === SyntaxKind.FunctionExpression ||
      p.kind === SyntaxKind.ClassDeclaration ||
      p.kind === SyntaxKind.ClassExpression ||
      p.kind === SyntaxKind.MethodDeclaration ||
      p.kind === SyntaxKind.PropertyDeclaration ||
      p.kind === SyntaxKind.EnumDeclaration ||
      p.kind === SyntaxKind.EnumMember ||
      p.kind === SyntaxKind.LabeledStatement ||
      p.kind === SyntaxKind.BreakStatement ||
      p.kind === SyntaxKind.ContinueStatement) &&
    p.name === idNode
  ) {
    return true;
  }
  return false;
}

function getGlobalReflectionPair(calleeExpr) {
  const cur = skipOuterExpressions(calleeExpr);
  if (!cur || cur.kind !== SyntaxKind.PropertyAccessExpression) return null;
  const obj = skipOuterExpressions(cur.expression);
  const prop = cur.name?.text;
  if (!obj || !prop) return null;
  if (obj.kind === SyntaxKind.Identifier && (obj.text === "Reflect" || obj.text === "Object")) {
    return [obj.text, prop];
  }
  if (
    obj.kind === SyntaxKind.PropertyAccessExpression &&
    skipOuterExpressions(obj.expression)?.kind === SyntaxKind.Identifier &&
    skipOuterExpressions(obj.expression).text === "globalThis" &&
    (obj.name?.text === "Reflect" || obj.name?.text === "Object")
  ) {
    return [obj.name.text, prop];
  }
  return null;
}

const CARRIER_REFLECTION_METHODS = new Set([
  "Reflect.get",
  "Reflect.has",
  "Reflect.ownKeys",
  "Reflect.getOwnPropertyDescriptor",
  "Object.getOwnPropertyDescriptor",
  "Object.getOwnPropertyDescriptors",
  "Object.entries",
  "Object.values",
  "Object.assign",
]);

const CALLABLE_DECLARATION_KINDS = new Set([
  SyntaxKind.FunctionDeclaration,
  SyntaxKind.FunctionExpression,
  SyntaxKind.ArrowFunction,
  SyntaxKind.MethodDeclaration,
  SyntaxKind.FunctionType,
  SyntaxKind.CallSignature,
  SyntaxKind.MethodSignature,
]);

function resolveCalleeDeclarationRel(callExpr, sig, checker, lookup, project) {
  if (sig?.declaration && CALLABLE_DECLARATION_KINDS.has(sig.declaration.kind)) {
    const direct = lookup.resolveRel(sig.declaration, project);
    if (direct) return direct;
  }
  const targetSig = sig?.getTarget?.();
  if (targetSig?.declaration && CALLABLE_DECLARATION_KINDS.has(targetSig.declaration.kind)) {
    const viaTarget = lookup.resolveRel(targetSig.declaration, project);
    if (viaTarget) return viaTarget;
  }
  const callee = skipOuterExpressions(callExpr.expression);
  if (!callee) return null;
  let sym = checker.getSymbolAtLocation(callee);
  if (sym && (sym.flags & SymbolFlags.Alias)) {
    const aliased = checker.getAliasedSymbol(sym);
    if (!aliased || checker.isUnknownSymbol(aliased)) return null;
    sym = aliased;
  }
  for (const decl of sym?.declarations ?? []) {
    if (
      decl.kind === SyntaxKind.ImportSpecifier ||
      decl.kind === SyntaxKind.ImportClause ||
      decl.kind === SyntaxKind.NamespaceImport
    ) {
      continue;
    }
    const rel = lookup.resolveRel(decl, project);
    if (rel) return rel;
  }
  return null;
}

function checkRouteDbAdapterFlow(project, lookup) {
  const { program, checker } = project;
  const violations = [];

  for (const { fileName, rel } of lookup.relFiles) {
    if (!rel.toLowerCase().startsWith("packages/cloud/src/runtime/routes/")) continue;
    if (!rel.endsWith(".ts") || rel.endsWith(".d.ts")) continue;
    if (isCanonicalTestOrReproRel(rel)) continue;

    const sf = program.getSourceFile(fileName);
    if (!sf) continue;
    lookup.registerSourceFile(sf, rel);
    const parentMap = indexAstParents(sf);
    const serviceImports = collectServiceImportBindings(sf, rel);
    const text = sf.text ?? "";
    const candidateDbExprs = [];

    const report = (kind, node, message) => {
      violations.push({
        kind,
        file: rel,
        line: lineAtPos(text, node.pos, node.end),
        message,
      });
    };

    const visit = (node) => {
      if (node.kind === SyntaxKind.ImportDeclaration) {
        const spec = node.moduleSpecifier?.text;
        if (resolveImportTargetRel(rel, spec) === "packages/cloud/src/kit/db" && !isTypeOnlyImportDecl(node)) {
          report(
            "route_forbidden_db_import",
            node,
            `Route module "${rel}" must not import runtime helpers from kit/db.ts; move database queries into services/*.`,
          );
        }
        return;
      }

      if (node.kind === SyntaxKind.ExportDeclaration) {
        const spec = node.moduleSpecifier?.text;
        if (resolveImportTargetRel(rel, spec) === "packages/cloud/src/kit/db" && !isTypeOnlyExportDecl(node)) {
          report(
            "route_forbidden_db_import",
            node,
            `Route module "${rel}" must not re-export runtime helpers from kit/db.ts.`,
          );
        }
        return;
      }

      if (isInsideTypePosition(node, parentMap)) return;

      if (node.kind === SyntaxKind.CallExpression && node.expression?.kind === SyntaxKind.ImportKeyword) {
        const firstArg = node.arguments?.[0];
        const spec = firstArg?.text;
        if (resolveImportTargetRel(rel, spec) === "packages/cloud/src/kit/db") {
          report(
            "route_forbidden_db_import",
            node,
            `Route module "${rel}" must not dynamically import kit/db.ts.`,
          );
        }
      }

      if (node.kind === SyntaxKind.ElementAccessExpression) {
        const objType = checker.getTypeAtLocation(node.expression);
        if (objType && carriesDbAdapter(objType, checker)) {
          report(
            "route_db_computed_access",
            node,
            `Route module "${rel}" must not use computed property access on DbAdapter or CloudRequestContext.`,
          );
        }
      }

      if (node.kind === SyntaxKind.SpreadAssignment || node.kind === SyntaxKind.SpreadElement) {
        const exprType = node.expression ? checker.getTypeAtLocation(node.expression) : null;
        if (exprType && carriesDbAdapter(exprType, checker)) {
          report(
            "route_db_spread_escape",
            node,
            `Route module "${rel}" must not spread DbAdapter or CloudRequestContext.`,
          );
        }
      }

      if (node.kind === SyntaxKind.BindingElement) {
        const pattern = parentMap.get(node);
        const holder = pattern ? parentMap.get(pattern) : null;
        if (pattern?.kind === SyntaxKind.ObjectBindingPattern && holder) {
          const holderType = checker.getTypeAtLocation(pattern);
          if (holderType && carriesDbAdapter(holderType, checker)) {
            if (node.dotDotDotToken) {
              report(
                "route_db_rest_destructure",
                node,
                `Route module "${rel}" must not rest-destructure an object carrying DbAdapter.`,
              );
            } else {
              const propName = node.propertyName?.text ?? (node.name?.kind === SyntaxKind.Identifier ? node.name.text : null);
              if (propName === "db") {
                if (node.name?.kind !== SyntaxKind.Identifier) {
                  report(
                    "route_direct_db_access",
                    node,
                    `Route module "${rel}" must not destructure methods/properties off DbAdapter.`,
                  );
                } else {
                  const boundType = checker.getTypeAtLocation(node.name);
                  if (!boundType || !isDbAdapterType(boundType, checker)) {
                    report(
                      "route_db_widening",
                      node,
                      `Route module "${rel}" must not widen destructured DbAdapter binding "${node.name.text}".`,
                    );
                  }
                  if (holder.kind === SyntaxKind.VariableDeclaration) {
                    const varList = parentMap.get(holder);
                    if (varList && !(varList.flags & NodeFlags.Const)) {
                      report(
                        "route_mutable_db_binding",
                        node,
                        `Route module "${rel}" must bind destructured DbAdapter with const.`,
                      );
                    }
                  }
                }
              }
            }
          }
        }
      }

      if (node.kind === SyntaxKind.CallExpression) {
        const reflPair = getGlobalReflectionPair(node.expression);
        if (reflPair && CARRIER_REFLECTION_METHODS.has(`${reflPair[0]}.${reflPair[1]}`)) {
          for (const arg of node.arguments ?? []) {
            const argType = checker.getTypeAtLocation(arg);
            if (argType && carriesDbAdapter(argType, checker)) {
              report(
                "route_db_reflection_access",
                node,
                `Route module "${rel}" must not inspect or copy DbAdapter/CloudRequestContext via ${reflPair[0]}.${reflPair[1]}().`,
              );
              break;
            }
          }
        }
      }

      const isCandidateDbExpr =
        (node.kind === SyntaxKind.Identifier && !isDeclarationNameIdentifier(node, parentMap)) ||
        node.kind === SyntaxKind.PropertyAccessExpression ||
        node.kind === SyntaxKind.CallExpression;

      if (isCandidateDbExpr) {
        candidateDbExprs.push(node);
      }

      node.forEachChild(visit);
    };

    visit(sf);

    if (candidateDbExprs.length === 0) continue;
    const exprTypes = checker.getTypeAtLocation(candidateDbExprs);
    for (let idx = 0; idx < candidateDbExprs.length; idx += 1) {
      const node = candidateDbExprs[idx];
      const exprType = exprTypes[idx];
      if (!exprType || !isDbAdapterType(exprType, checker)) continue;

      let cur = node;
      while (parentMap.get(cur)?.kind === SyntaxKind.ParenthesizedExpression) {
        cur = parentMap.get(cur);
      }
      const consumer = parentMap.get(cur);

      let allowed = false;
      let violationKind = "route_untrusted_db_sink";
      let detail =
        "Pass ctx.db directly as an argument to services/*, kit/{auth,config,routeAuth,address,resilience,analytics}.ts, or runtime/adminJwt.ts.";

      if (
        consumer?.kind === SyntaxKind.VariableDeclaration &&
        consumer.initializer === cur &&
        consumer.name?.kind === SyntaxKind.Identifier
      ) {
        const varList = parentMap.get(consumer);
        const lhsType = checker.getTypeAtLocation(consumer.name);
        if (!varList || !(varList.flags & NodeFlags.Const)) {
          violationKind = "route_mutable_db_binding";
          detail = `Bind local DbAdapter alias "${consumer.name.text}" with const.`;
        } else if (!lhsType || !isDbAdapterType(lhsType, checker)) {
          violationKind = "route_db_widening";
          detail = `Do not widen DbAdapter alias "${consumer.name.text}" to a non-DbAdapter type.`;
        } else {
          allowed = true;
        }
      } else if (
        consumer?.kind === SyntaxKind.CallExpression &&
        consumer.expression !== cur
      ) {
        const argIdx = (consumer.arguments ?? []).indexOf(cur);
        if (argIdx >= 0) {
          if (isCallToImportedServiceSurface(consumer, serviceImports)) {
            allowed = true;
          } else {
            const sig = checker.getResolvedSignature(consumer);
            const declRel = resolveCalleeDeclarationRel(consumer, sig, checker, lookup, project);
            if (isAllowedRouteDbTargetRel(declRel)) {
              allowed = true;
            } else if (isRouteInternalRel(declRel) && sig) {
              const paramType = checker.getParameterType(sig, argIdx);
              if (paramType && isDbAdapterType(paramType, checker)) {
                allowed = true;
              } else {
                violationKind = "route_db_widening";
                detail = `Route helper in "${declRel}" widens DbAdapter parameter at index ${argIdx}.`;
              }
            } else {
              violationKind = "route_untrusted_db_sink";
              detail = `Untrusted DbAdapter call target (${declRel ?? "unresolved/builtin"}). ${detail}`;
            }
          }
        }
      } else if (
        consumer?.kind === SyntaxKind.PropertyAccessExpression &&
        consumer.expression === cur
      ) {
        violationKind = "route_direct_db_access";
        detail = `Direct DbAdapter member access ".${consumer.name?.text ?? "?"}" is forbidden in routes/*.ts.`;
      }

      if (!allowed) {
        report(violationKind, node, `Route DbAdapter flow violation in "${rel}": ${detail}`);
      }
    }
  }

  return violations;
}

function unwrapPromiseType(type, checker, depth = 0) {
  if (!type || depth > 4) return type;
  if (type.isTypeReference()) {
    const name = type.getSymbol()?.name ?? type.getTarget()?.getSymbol()?.name;
    if (name === "Promise" || name === "PromiseLike") {
      const args = checker.getTypeArguments(type);
      if (args.length > 0 && args[0]) {
        return unwrapPromiseType(args[0], checker, depth + 1);
      }
    }
  }
  return type;
}

function typeIncludesTrueAndFalse(propType) {
  if (!propType) return { hasTrue: false, hasFalse: false, onlyBoolean: false };
  if (propType.flags & TypeFlags.Boolean) {
    return { hasTrue: true, hasFalse: true, onlyBoolean: true };
  }
  const parts = propType.isUnionType() ? (propType.getTypes() ?? []) : [propType];
  if (parts.length === 0) return { hasTrue: false, hasFalse: false, onlyBoolean: false };
  let hasTrue = false;
  let hasFalse = false;
  for (const p of parts) {
    if (p.flags & TypeFlags.Boolean) {
      hasTrue = true;
      hasFalse = true;
    } else if (p.isBooleanLiteralType()) {
      if (p.value === true) hasTrue = true;
      if (p.value === false) hasFalse = true;
    } else {
      return { hasTrue: false, hasFalse: false, onlyBoolean: false };
    }
  }
  return { hasTrue, hasFalse, onlyBoolean: true };
}

function isCasResultObjectType(rawType, checker) {
  const unwrapped = unwrapPromiseType(rawType, checker);
  if (!unwrapped) return false;
  if (unwrapped.flags & (TypeFlags.Any | TypeFlags.Unknown | TypeFlags.Never)) return false;
  if (unwrapped.isErrorType()) return false;

  const branches = unwrapped.isUnionType()
    ? (unwrapped.getTypes() ?? []).filter((b) => !(b.flags & (TypeFlags.Null | TypeFlags.Undefined | TypeFlags.Void)))
    : [unwrapped];
  if (branches.length === 0) return false;

  for (const flagKey of ["moved", "updated"]) {
    let everyBranchHasRequiredBool = true;
    let sawTrue = false;
    let sawFalse = false;
    for (const branch of branches) {
      if (!(branch.flags & (TypeFlags.Object | TypeFlags.Intersection))) {
        everyBranchHasRequiredBool = false;
        break;
      }
      const prop = checker.getPropertyOfType(branch, flagKey);
      if (!prop || (prop.flags & SymbolFlags.Optional)) {
        everyBranchHasRequiredBool = false;
        break;
      }
      const propType = checker.getTypeOfSymbol(prop);
      const verdict = typeIncludesTrueAndFalse(propType);
      if (!verdict.onlyBoolean) {
        everyBranchHasRequiredBool = false;
        break;
      }
      if (verdict.hasTrue) sawTrue = true;
      if (verdict.hasFalse) sawFalse = true;
    }
    if (everyBranchHasRequiredBool && sawTrue && sawFalse) {
      return true;
    }
  }
  return false;
}

function isUndefinedExpr(node) {
  const cur = skipOuterExpressions(node);
  if (!cur) return true;
  if (cur.kind === SyntaxKind.Identifier && cur.text === "undefined") return true;
  return cur.kind === SyntaxKind.VoidExpression;
}

function hasThrowingConflictMsgArg(callNode, sig) {
  if (sig) {
    const params = sig.getParameters();
    for (let i = 0; i < params.length; i += 1) {
      const pName = params[i]?.name;
      if ((pName === "conflictMsg" || pName === "strictConflictMsg") && i < (callNode.arguments?.length ?? 0)) {
        if (!isUndefinedExpr(callNode.arguments[i])) return true;
      }
    }
  }
  for (const arg of callNode.arguments ?? []) {
    const clean = skipOuterExpressions(arg);
    if (clean?.kind !== SyntaxKind.ObjectLiteralExpression) continue;
    for (const prop of clean.properties ?? []) {
      if (prop.kind === SyntaxKind.PropertyAssignment) {
        const key = prop.name?.text;
        if ((key === "conflictMsg" || key === "strictConflictMsg") && !isUndefinedExpr(prop.initializer)) {
          return true;
        }
      } else if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
        const key = prop.name?.text;
        if (key === "conflictMsg" || key === "strictConflictMsg") return true;
      }
    }
  }
  return false;
}

function getCalleeLeafName(callNode) {
  const cur = skipOuterExpressions(callNode.expression);
  if (!cur) return "";
  if (cur.kind === SyntaxKind.Identifier) return cur.text ?? "";
  if (cur.kind === SyntaxKind.PropertyAccessExpression) return cur.name?.text ?? "";
  return "";
}

function isLoopSyntaxKind(kind) {
  return (
    kind === SyntaxKind.ForStatement ||
    kind === SyntaxKind.ForOfStatement ||
    kind === SyntaxKind.ForInStatement ||
    kind === SyntaxKind.WhileStatement ||
    kind === SyntaxKind.DoWhileStatement
  );
}

function isInsideLoop(node, parentMap) {
  let cur = parentMap.get(node);
  while (cur) {
    if (
      cur.kind === SyntaxKind.FunctionDeclaration ||
      cur.kind === SyntaxKind.FunctionExpression ||
      cur.kind === SyntaxKind.ArrowFunction ||
      cur.kind === SyntaxKind.MethodDeclaration
    ) {
      return false;
    }
    if (isLoopSyntaxKind(cur.kind)) return true;
    cur = parentMap.get(cur);
  }
  return false;
}

function isIdempotentPerItemTxCleanupLoop(callNode, leafName, parentMap) {
  if (leafName !== "reversePackageInTx") return false;
  let fnNode = null;
  let cur = parentMap.get(callNode);
  while (cur) {
    if (cur.kind === SyntaxKind.ArrowFunction || cur.kind === SyntaxKind.FunctionExpression) {
      fnNode = cur;
      break;
    }
    if (cur.kind === SyntaxKind.FunctionDeclaration || cur.kind === SyntaxKind.MethodDeclaration) {
      return false;
    }
    cur = parentMap.get(cur);
  }
  if (!fnNode || fnNode.body?.kind !== SyntaxKind.Block) return false;
  const txCall = parentMap.get(fnNode);
  if (
    txCall?.kind !== SyntaxKind.CallExpression ||
    getCalleeLeafName(txCall) !== "transaction" ||
    !isInsideLoop(txCall, parentMap)
  ) {
    return false;
  }
  const stmts = fnNode.body.statements ?? [];
  return stmts.some((s) => s.kind === SyntaxKind.IfStatement);
}

function hasIdempotentCleanupAnnotation(text, lineNum) {
  const lines = text.split(/\r?\n/);
  for (const idx of [lineNum - 1, lineNum - 2]) {
    if (idx >= 0 && idx < lines.length && /@wxtz-idempotent-cas-cleanup:\s*\S/.test(lines[idx])) {
      return true;
    }
  }
  return false;
}

function findEnclosingScopeRoot(node, parentMap) {
  let cur = parentMap.get(node);
  while (cur) {
    if (
      cur.kind === SyntaxKind.Block ||
      cur.kind === SyntaxKind.SourceFile ||
      cur.kind === SyntaxKind.ArrowFunction ||
      cur.kind === SyntaxKind.FunctionExpression ||
      cur.kind === SyntaxKind.FunctionDeclaration ||
      cur.kind === SyntaxKind.MethodDeclaration
    ) {
      return cur;
    }
    cur = parentMap.get(cur);
  }
  return null;
}

function collectLocalIdentifierReads(scopeNode, identNode, parentMap) {
  if (!scopeNode || !identNode?.text) return [];
  const targetName = identNode.text;
  const reads = [];
  const walk = (n) => {
    if (n !== identNode && n.kind === SyntaxKind.Identifier && n.text === targetName) {
      if (!isDeclarationNameIdentifier(n, parentMap) && !isInsideTypePosition(n, parentMap)) {
        reads.push(n);
      }
    }
    n.forEachChild(walk);
  };
  walk(scopeNode);
  return reads;
}

function isTruthinessOnlyObjectTest(readIdent, parentMap) {
  let cur = readIdent;
  while (parentMap.get(cur)?.kind === SyntaxKind.ParenthesizedExpression) {
    cur = parentMap.get(cur);
  }
  const p = parentMap.get(cur);
  if (!p) return false;
  if (p.kind === SyntaxKind.VoidExpression) return true;
  if (p.kind === SyntaxKind.PrefixUnaryExpression && p.operator === SyntaxKind.ExclamationToken) return true;
  if (p.kind === SyntaxKind.IfStatement && p.expression === cur) return true;
  if (p.kind === SyntaxKind.ConditionalExpression && p.condition === cur) return true;
  if (p.kind === SyntaxKind.WhileStatement && p.expression === cur) return true;
  return false;
}

function hasMeaningfulCasObjectReads(identNode, scopeNode, parentMap) {
  if (!identNode || identNode.text?.startsWith("_")) return false;
  const reads = collectLocalIdentifierReads(scopeNode, identNode, parentMap);
  if (reads.length === 0) return false;
  return reads.some((r) => !isTruthinessOnlyObjectTest(r, parentMap));
}

function hasMeaningfulScalarReads(identNode, scopeNode, parentMap) {
  if (!identNode || identNode.text?.startsWith("_")) return false;
  const reads = collectLocalIdentifierReads(scopeNode, identNode, parentMap);
  if (reads.length === 0) return false;
  return reads.some((r) => {
    let cur = r;
    while (parentMap.get(cur)?.kind === SyntaxKind.ParenthesizedExpression) {
      cur = parentMap.get(cur);
    }
    return parentMap.get(cur)?.kind !== SyntaxKind.VoidExpression;
  });
}

function isPromiseAggregatorCall(callNode) {
  const callee = skipOuterExpressions(callNode.expression);
  if (!callee || callee.kind !== SyntaxKind.PropertyAccessExpression) return false;
  const obj = skipOuterExpressions(callee.expression);
  const prop = callee.name?.text;
  return (
    obj?.kind === SyntaxKind.Identifier &&
    obj.text === "Promise" &&
    (prop === "all" || prop === "allSettled" || prop === "race" || prop === "any")
  );
}

function unwrapUpAwaitAndParens(node, parentMap) {
  let cur = node;
  while (true) {
    const p = parentMap.get(cur);
    if (p && (p.kind === SyntaxKind.AwaitExpression || p.kind === SyntaxKind.ParenthesizedExpression)) {
      cur = p;
    } else {
      return cur;
    }
  }
}

function detectDiscardedWrapperCasReason(callNode, parentMap) {
  const top = unwrapUpAwaitAndParens(callNode, parentMap);
  const consumer = parentMap.get(top);
  if (!consumer) return null;

  if (consumer.kind === SyntaxKind.ExpressionStatement) {
    return "standalone CAS call discards { moved }/{ updated } result";
  }
  if (consumer.kind === SyntaxKind.VoidExpression) {
    return "void operator discards { moved }/{ updated } CAS result";
  }
  if (
    consumer.kind === SyntaxKind.BinaryExpression &&
    consumer.operatorToken?.kind === SyntaxKind.CommaToken &&
    consumer.left === top
  ) {
    return "comma operator discards { moved }/{ updated } CAS result";
  }

  if (
    consumer.kind === SyntaxKind.PropertyAccessExpression &&
    consumer.expression === top &&
    consumer.name?.text === "then"
  ) {
    const thenCall = parentMap.get(consumer);
    if (thenCall?.kind === SyntaxKind.CallExpression && thenCall.expression === consumer) {
      const cb = thenCall.arguments?.[0] ? skipOuterExpressions(thenCall.arguments[0]) : null;
      if (cb && (cb.kind === SyntaxKind.ArrowFunction || cb.kind === SyntaxKind.FunctionExpression)) {
        const firstParam = cb.parameters?.[0];
        if (!firstParam) {
          return ".then(() => ...) callback ignores CAS result";
        }
        if (firstParam.name?.kind === SyntaxKind.Identifier) {
          if (!hasMeaningfulCasObjectReads(firstParam.name, cb.body, parentMap)) {
            return `.then((${firstParam.name.text}) => ...) ignores CAS result`;
          }
          const bodyExpr = skipOuterExpressions(cb.body);
          if (
            bodyExpr?.kind === SyntaxKind.PropertyAccessExpression &&
            (bodyExpr.name?.text === "moved" || bodyExpr.name?.text === "updated")
          ) {
            const thenTop = unwrapUpAwaitAndParens(thenCall, parentMap);
            const thenConsumer = parentMap.get(thenTop);
            if (
              thenConsumer?.kind === SyntaxKind.ExpressionStatement ||
              thenConsumer?.kind === SyntaxKind.VoidExpression
            ) {
              return `projected .then((r) => r.${bodyExpr.name.text}) result is discarded`;
            }
          }
        }
      }
    }
  }

  if (consumer.kind === SyntaxKind.ArrayLiteralExpression) {
    const elemIdx = (consumer.elements ?? []).indexOf(top);
    const aggCall = parentMap.get(consumer);
    if (elemIdx >= 0 && aggCall?.kind === SyntaxKind.CallExpression && isPromiseAggregatorCall(aggCall)) {
      const aggTop = unwrapUpAwaitAndParens(aggCall, parentMap);
      const aggConsumer = parentMap.get(aggTop);
      if (
        aggConsumer?.kind === SyntaxKind.ExpressionStatement ||
        aggConsumer?.kind === SyntaxKind.VoidExpression
      ) {
        return "Promise.all/allSettled array discards CAS result";
      }
      if (aggConsumer?.kind === SyntaxKind.VariableDeclaration && aggConsumer.initializer === aggTop) {
        const scope = findEnclosingScopeRoot(aggConsumer, parentMap);
        if (aggConsumer.name?.kind === SyntaxKind.ArrayBindingPattern) {
          const slot = aggConsumer.name.elements?.[elemIdx];
          if (!slot || slot.kind === SyntaxKind.OmittedExpression) {
            return "Promise.all array destructuring omits CAS result slot";
          }
          if (
            slot.kind === SyntaxKind.BindingElement &&
            slot.name?.kind === SyntaxKind.Identifier &&
            !hasMeaningfulCasObjectReads(slot.name, scope, parentMap)
          ) {
            return `Promise.all destructured variable "${slot.name.text}" is never inspected`;
          }
        } else if (
          aggConsumer.name?.kind === SyntaxKind.Identifier &&
          !hasMeaningfulScalarReads(aggConsumer.name, scope, parentMap)
        ) {
          return `Promise.all result variable "${aggConsumer.name.text}" is never inspected`;
        }
      }
    }
  }

  if (consumer.kind === SyntaxKind.VariableDeclaration && consumer.initializer === top) {
    const scope = findEnclosingScopeRoot(consumer, parentMap);
    if (consumer.name?.kind === SyntaxKind.Identifier) {
      if (!hasMeaningfulCasObjectReads(consumer.name, scope, parentMap)) {
        return `CAS result bound to "${consumer.name.text}" is unused or only truthiness-tested`;
      }
    } else if (consumer.name?.kind === SyntaxKind.ObjectBindingPattern) {
      const elems = consumer.name.elements ?? [];
      if (elems.length === 0) {
        return "empty object destructuring `const {} = ...` discards CAS result";
      }
      const outcomeElems = elems.filter((el) => {
        const key = el.propertyName?.text ?? (el.name?.kind === SyntaxKind.Identifier ? el.name.text : "");
        return key === "moved" || key === "updated" || key === "doc";
      });
      if (outcomeElems.length === 0) {
        return "object destructuring omits .moved / .updated / .doc";
      }
      const anyInspected = outcomeElems.some(
        (el) => el.name?.kind === SyntaxKind.Identifier && hasMeaningfulScalarReads(el.name, scope, parentMap),
      );
      if (!anyInspected) {
        return "destructured .moved / .updated / .doc binding is never inspected";
      }
    }
  }

  return null;
}

function checkWrapperCasReturnValues(project, lookup) {
  const { program, checker } = project;
  const violations = [];
  const discardedSites = [];

  for (const { fileName, rel } of lookup.relFiles) {
    if (!rel.toLowerCase().startsWith("packages/cloud/src/")) continue;
    if (!rel.endsWith(".ts") || rel.endsWith(".d.ts")) continue;
    if (isCanonicalTestOrReproRel(rel)) continue;
    if (CAS_PRIMITIVE_EXCLUDED_FILES.has(rel)) continue;

    const sf = program.getSourceFile(fileName);
    if (!sf) continue;
    lookup.registerSourceFile(sf, rel);
    const parentMap = indexAstParents(sf);
    const text = sf.text ?? "";

    const visit = (node) => {
      if (node.kind === SyntaxKind.CallExpression && node.expression?.kind !== SyntaxKind.ImportKeyword) {
        if (!isInsideTypePosition(node, parentMap)) {
          const leafName = getCalleeLeafName(node);
          if (!EXEMPT_SECONDARY_CAS_HOOKS.has(leafName)) {
            const reason = detectDiscardedWrapperCasReason(node, parentMap);
            if (reason) {
              discardedSites.push({ node, rel, text, parentMap, leafName, reason });
            }
          }
        }
      }
      node.forEachChild(visit);
    };

    visit(sf);
  }

  if (discardedSites.length === 0) return violations;
  const retTypes = checker.getTypeAtLocation(discardedSites.map((s) => s.node));
  for (let i = 0; i < discardedSites.length; i += 1) {
    const retType = retTypes[i];
    if (!retType || !isCasResultObjectType(retType, checker)) continue;
    const { node, rel, text, parentMap, leafName, reason } = discardedSites[i];
    const sig = checker.getResolvedSignature(node);
    const line = lineAtPos(text, node.pos, node.end);
    const exemptLoop =
      (isInsideLoop(node, parentMap) && hasIdempotentCleanupAnnotation(text, line)) ||
      isIdempotentPerItemTxCleanupLoop(node, leafName, parentMap);
    if (!exemptLoop && !hasThrowingConflictMsgArg(node, sig)) {
      violations.push({
        kind: "discarded_wrapper_cas",
        file: rel,
        line,
        callee: leafName || "<anonymous>",
        message: `Discarded CAS wrapper "${leafName || "<call>"}" in "${rel}:${line}" (${reason}). Inspect .moved/.updated, pass a throwing conflictMsg, or use a must* helper.`,
      });
    }
  }

  return violations;
}

function isDangerousHtmlUrl(rawVal) {
  const stripped = String(rawVal ?? "").replace(ASCII_WS_AND_CTRL_RE, "").toLowerCase();
  if (!stripped) return false;
  if (stripped.startsWith("javascript:") || stripped.startsWith("vbscript:")) return true;
  if (/^data:[^,]*text\/html/i.test(stripped)) return true;
  return false;
}

export function checkAdminIndexHtmlSecurity(rootDir = ROOT, opts = {}) {
  const relPath = opts.relPath ?? "packages/admin/index.html";
  const absPath = path.join(rootDir, relPath);
  if (!fs.existsSync(absPath)) {
    return [
      {
        kind: "admin_index_html_missing",
        file: relPath,
        line: 1,
        message: `Missing required Admin entry HTML file "${relPath}".`,
      },
    ];
  }

  const htmlSource = opts.htmlSource ?? fs.readFileSync(absPath, "utf8");
  const doc = parseHtml(htmlSource, { sourceCodeLocationInfo: true });
  const violations = [];

  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (typeof node.tagName === "string") {
      const tag = node.tagName.toLowerCase();
      const line = node.sourceCodeLocation?.startLine ?? 1;
      const attrs = Array.isArray(node.attrs) ? node.attrs : [];

      if (HTML_DANGEROUS_TAGS.has(tag)) {
        violations.push({
          kind: "admin_html_dangerous_tag",
          file: relPath,
          line,
          message: `Forbidden <${tag}> element in "${relPath}:${line}".`,
        });
      }

      if (tag === "meta") {
        const httpEquiv = attrs.find((a) => String(a.name ?? "").toLowerCase() === "http-equiv");
        if (httpEquiv && String(httpEquiv.value ?? "").trim().toLowerCase() === "refresh") {
          violations.push({
            kind: "admin_html_meta_refresh_forbidden",
            file: relPath,
            line,
            message: `Forbidden <meta http-equiv="refresh"> redirect in "${relPath}:${line}".`,
          });
        }
      }

      for (const attr of attrs) {
        const rawName = String(attr.name ?? "");
        const fullName = attr.prefix ? `${attr.prefix}:${rawName}`.toLowerCase() : rawName.toLowerCase();
        const attrLine = node.sourceCodeLocation?.attrs?.[fullName]?.startLine ?? line;

        if (/^on/i.test(rawName)) {
          violations.push({
            kind: "admin_html_inline_event_handler",
            file: relPath,
            line: attrLine,
            message: `Forbidden inline event attribute "${rawName}" on <${tag}> in "${relPath}:${attrLine}". Bind events in packages/admin/src/*.js instead.`,
          });
        } else if (fullName === "srcdoc") {
          violations.push({
            kind: "admin_html_srcdoc_forbidden",
            file: relPath,
            line: attrLine,
            message: `Forbidden srcdoc attribute on <${tag}> in "${relPath}:${attrLine}".`,
          });
        } else if (HTML_URL_ATTRS.has(fullName) && isDangerousHtmlUrl(attr.value)) {
          violations.push({
            kind: "admin_html_dangerous_url",
            file: relPath,
            line: attrLine,
            message: `Forbidden executable URL in ${fullName} on <${tag}> in "${relPath}:${attrLine}".`,
          });
        }
      }

      if (tag === "script") {
        const hasInlineBody = (node.childNodes ?? []).some(
          (c) => c.nodeName === "#text" && String(c.value ?? "").trim().length > 0,
        );
        if (hasInlineBody) {
          violations.push({
            kind: "admin_html_inline_script_forbidden",
            file: relPath,
            line,
            message: `Forbidden inline <script> body in "${relPath}:${line}". Move code into packages/admin/src/*.js.`,
          });
        }
        const srcAttr = attrs.find((a) => String(a.name ?? "").toLowerCase() === "src");
        const srcVal = String(srcAttr?.value ?? "").trim();
        if (!srcAttr || !srcVal) {
          if (!hasInlineBody) {
            violations.push({
              kind: "admin_html_inline_script_forbidden",
              file: relPath,
              line,
              message: `Forbidden <script> tag without allowlisted local src in "${relPath}:${line}".`,
            });
          }
        } else if (!ALLOWED_ADMIN_SCRIPT_SRC_RE.test(srcVal) || srcVal.includes("..") || srcVal.includes("//")) {
          violations.push({
            kind: "admin_html_disallowed_script_src",
            file: relPath,
            line,
            message: `Disallowed <script src="${srcVal}"> in "${relPath}:${line}". Only relative "./src/*.js" module entrypoints are permitted.`,
          });
        }
      }
    }

    for (const child of node.childNodes ?? []) {
      walk(child);
    }
    if (node.content && Array.isArray(node.content.childNodes)) {
      for (const tmplChild of node.content.childNodes) {
        walk(tmplChild);
      }
    }
  };

  walk(doc);
  return violations;
}

export function runTs7SemanticGuards(opts = {}) {
  const rootDir = path.resolve(opts.rootDir ?? ROOT);
  const tsconfigRel = opts.tsconfigRel ?? "tsconfig.json";
  const includeRouteDb = opts.routeDb !== false;
  const includeWrapperCas = opts.wrapperCas !== false;
  const includeAdminHtml = opts.adminHtml !== false;

  const startedAt = performance.now();
  const violations = [];

  if (includeRouteDb || includeWrapperCas) {
    const cfgPath = path.resolve(rootDir, tsconfigRel);
    const api = new API({ cwd: rootDir });
    try {
      const snap = api.updateSnapshot({ openProject: cfgPath });
      const project = snap.getProject(cfgPath);
      if (!project) {
        throw new Error(`TS7 failed to open project "${cfgPath}"`);
      }
      const lookup = buildPathToRelLookup(project.program, rootDir);
      if (includeRouteDb) {
        violations.push(...checkRouteDbAdapterFlow(project, lookup));
      }
      if (includeWrapperCas) {
        violations.push(...checkWrapperCasReturnValues(project, lookup));
      }
    } finally {
      api.close();
    }
  }

  if (includeAdminHtml) {
    violations.push(...checkAdminIndexHtmlSecurity(rootDir));
  }

  return {
    ok: violations.length === 0,
    durationMs: Math.round(performance.now() - startedAt),
    violations,
  };
}

function main() {
  const { values } = parseArgs({
    options: {
      root: { type: "string" },
      tsconfig: { type: "string" },
      json: { type: "boolean", default: false },
    },
    strict: true,
  });

  const report = runTs7SemanticGuards({
    rootDir: values.root ? path.resolve(values.root) : ROOT,
    tsconfigRel: values.tsconfig ?? "tsconfig.json",
  });

  if (values.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (report.ok) {
    console.log(
      `[ts7-semantic-guards] OK — route DbAdapter flow, wrapper CAS return values, and Admin index.html verified (${report.durationMs}ms)`,
    );
  } else {
    console.error(`[ts7-semantic-guards] FAILED — ${report.violations.length} violation(s) (${report.durationMs}ms):`);
    for (const v of report.violations) {
      console.error(`  - [${v.kind}] ${v.file}:${v.line} — ${v.message}`);
    }
  }
  process.exit(report.ok ? 0 : 1);
}

if (isMainModule(import.meta.url)) {
  main();
}
