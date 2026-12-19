import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

type JsLexerMod = {
  lexJsTs: (src: string) => { codeOnly: string; codeNoComments: string };
  extractBalancedAligned: (
    codeOnly: string,
    raw: string,
    openIdx: number,
    openCh: string,
    closeCh: string,
  ) => { bodyCodeOnly: string; bodyRaw: string; endIdx: number } | null;
};

async function loadJsLexer(): Promise<JsLexerMod> {
  const lexerUrl = pathToFileURL(path.join(ROOT, "scripts/audit/js-lexer.mjs")).href;
  return (await import(lexerUrl)) as JsLexerMod;
}

function findEnclosingBraceBlock(
  lex: JsLexerMod,
  codeOnly: string,
  codeNoComments: string,
  targetIdx: number,
): { startIdx: number; endIdx: number; bodyCodeOnly: string; bodyNoComments: string } {
  let best: { startIdx: number; endIdx: number; bodyCodeOnly: string; bodyNoComments: string } = {
    startIdx: 0,
    endIdx: codeOnly.length - 1,
    bodyCodeOnly: codeOnly,
    bodyNoComments: codeNoComments,
  };
  for (let i = 0; i < targetIdx; i += 1) {
    if (codeOnly[i] !== "{") continue;
    const bal = lex.extractBalancedAligned(codeOnly, codeNoComments, i, "{", "}");
    if (!bal) continue;
    if (bal.endIdx > targetIdx) {
      // Skip object-literal `{ enforceWorldInvariants: false }` itself; keep statement block `{ ... ; ... }`
      if (/;\s*|\b(?:const|let|var|await|assert|return)\b/.test(bal.bodyCodeOnly)) {
        best = {
          startIdx: i,
          endIdx: bal.endIdx,
          bodyCodeOnly: bal.bodyCodeOnly,
          bodyNoComments: bal.bodyRaw,
        };
      }
    }
  }
  return best;
}

test("T03-1: enforceWorldInvariants: false is absent from audit_wave5, audit_wave8_interrogate, auto_ship_fix_c_w2b, and audit_wave4", async () => {
  const lex = await loadJsLexer();
  const mustBeCleanFiles = [
    "packages/workstation/src/__tests__/audit_wave5.test.ts",
    "packages/workstation/src/__tests__/audit_wave8_interrogate.test.ts",
    "packages/workstation/src/__tests__/auto_ship_fix_c_w2b.test.ts",
    "packages/admin/src/__tests__/audit_wave4.test.ts",
  ] as const;

  const violations: string[] = [];
  for (const rel of mustBeCleanFiles) {
    const abs = path.join(ROOT, rel);
    assert.equal(fs.existsSync(abs), true, `Expected test file ${rel} to exist`);
    const code = lex.lexJsTs(fs.readFileSync(abs, "utf8")).codeNoComments;
    const matches = [...code.matchAll(/\benforceWorldInvariants\s*:\s*false\b/g)];
    if (matches.length > 0) {
      violations.push(`${rel} (${matches.length} occurrence(s) of enforceWorldInvariants: false)`);
    }
  }
  assert.deepEqual(
    violations,
    [],
    `enforceWorldInvariants: false must be eliminated from target test suites: ${violations.join("; ")}`,
  );
});

test("T03-2: auto_ship_swarm_r3.test.ts scopes enforceWorldInvariants: false strictly to legacy dirty-data M5-01 and never shares it with M5-02, M5-06, or M5-08", async () => {
  const lex = await loadJsLexer();
  const rel = "packages/cloud/src/__tests__/auto_ship_swarm_r3.test.ts";
  const raw = fs.readFileSync(path.join(ROOT, rel), "utf8");
  const { codeOnly, codeNoComments } = lex.lexJsTs(raw);

  const matches = [...codeNoComments.matchAll(/\benforceWorldInvariants\s*:\s*false\b/g)];
  assert.ok(
    matches.length <= 1,
    `Expected at most 1 enforceWorldInvariants: false (for M5-01) in ${rel}, found ${matches.length}`,
  );

  if (matches.length === 1) {
    const hitIdx = matches[0]!.index ?? 0;
    const block = findEnclosingBraceBlock(lex, codeOnly, codeNoComments, hitIdx);

    const beforeHitInBlock = codeNoComments.slice(block.startIdx, hitIdx);
    const declMatches = [...beforeHitInBlock.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g)];
    const boundVar = declMatches.length > 0 ? declMatches[declMatches.length - 1]![1]! : null;

    const trackedVars = new Set<string>();
    if (boundVar) {
      trackedVars.add(boundVar);
      for (const aliasM of block.bodyNoComments.matchAll(
        new RegExp(`\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*${boundVar}(?:\\.db)?\\b`, "g"),
      )) {
        if (aliasM[1]) trackedVars.add(aliasM[1]);
      }
    }

    const forbiddenSharedMarkers = [
      { id: "M5-08", re: /pkg_m508_d2|6951000000000000508/ },
      { id: "M5-06", re: /resolveInTransitReturn|already_picked_up|pkg_m506/ },
      { id: "M5-02", re: /6952000000000000501|6952000000000000502|combPkgId/ },
    ] as const;

    const statements = block.bodyNoComments.split(/;\s*\r?\n|\r?\n(?=\s*(?:const|let|var|await|assert)\b)/);
    const sharedLeaks: string[] = [];

    for (const marker of forbiddenSharedMarkers) {
      for (const stmt of statements) {
        if (!marker.re.test(stmt)) continue;
        const usesUncheckedDb =
          trackedVars.size === 0 ||
          [...trackedVars].some((v) => new RegExp(`\\b${v}\\b`).test(stmt));
        if (usesUncheckedDb) {
          sharedLeaks.push(
            `${marker.id} shares unchecked DB binding (${[...trackedVars].join(",") || "<unassigned>"})`,
          );
          break;
        }
      }
    }

    assert.match(
      block.bodyNoComments,
      /pkg_m501_orphan|6951000000000000501/,
      "The sole enforceWorldInvariants: false scope in auto_ship_swarm_r3.test.ts must be the M5-01 orphan fixture",
    );
    assert.deepEqual(
      sharedLeaks,
      [],
      `enforceWorldInvariants: false in ${rel} must not be shared outside M5-01: ${sharedLeaks.join("; ")}`,
    );
  }
});

test("T03-3: skipLedgerReplay: true is absent from typed_db_compile_guards.test.ts and stateful_conformance.test.ts", async () => {
  const lex = await loadJsLexer();
  const targetFiles = [
    "packages/cloud/src/__tests__/typed_db_compile_guards.test.ts",
    "packages/cloud/src/__tests__/stateful_conformance.test.ts",
  ] as const;

  const violations: string[] = [];
  for (const rel of targetFiles) {
    const abs = path.join(ROOT, rel);
    assert.equal(fs.existsSync(abs), true, `Expected test file ${rel} to exist`);
    const code = lex.lexJsTs(fs.readFileSync(abs, "utf8")).codeNoComments;
    const matches = [...code.matchAll(/\bskipLedgerReplay\s*:\s*true\b/g)];
    if (matches.length > 0) {
      violations.push(`${rel} (${matches.length} occurrence(s) of skipLedgerReplay: true)`);
    }
  }
  assert.deepEqual(
    violations,
    [],
    `skipLedgerReplay: true must be removed from target test suites: ${violations.join("; ")}`,
  );
});
