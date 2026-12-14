import type { PatternDoc } from "./schemas.ts";

export interface PatternValidationWarning {
  partName: string;
  rowNo?: number;
  code: "EMPTY_PART" | "NON_MONOTONIC_ROW" | "STITCH_COUNT_MISMATCH";
  message: string;
  expectedStitches?: number;
  actualStitches?: number;
}

const ASSEMBLY_STEP_EXEMPT_RE =
  /缝合|拼接|绣|粘|胶|装眼|安装|塞棉|填充|收口|藏线|断线|留线|挂扣|扣环|配件|整理|定型|打结|穿绳|引拔结束/;

const MAGIC_RING_RE = /^(?:环形起针|环起|魔术环|MR|Magic\s*Ring)\s*/i;

interface ParsedCrochetFormula {
  consumedPrev: number;
  produced: number;
  isStartRound: boolean;
}

function parseSingleToken(tok: string): { consumed: number; produced: number } | null {
  const clean = tok.trim().toUpperCase();
  if (!clean) return null;
  // Support leading repeat count e.g. 6X, 2X, 6V, 6A, 6W, 6M, 3T, 2F, FV, FA, TV, TA
  const m = clean.match(/^(\d+)?(FV|FA|TV|TA|X|V|A|W|M|T|F|E|SL|CH)$/);
  if (!m) return null;
  const n = m[1] ? Number(m[1]) : 1;
  if (!Number.isSafeInteger(n) || n <= 0 || n > 1000) return null;
  const op = m[2]!;
  switch (op) {
    case "X":
    case "T":
    case "F":
    case "E":
    case "SL":
      return { consumed: n, produced: n };
    case "CH":
      return { consumed: 0, produced: n };
    case "V":
    case "FV":
    case "TV":
      return { consumed: n, produced: n * 2 };
    case "W":
      return { consumed: n, produced: n * 3 };
    case "A":
    case "FA":
    case "TA":
      return { consumed: n * 2, produced: n };
    case "M":
      return { consumed: n * 3, produced: n };
    default:
      return null;
  }
}

function parseSequence(expr: string): { consumed: number; produced: number } | null {
  const tokens = expr
    .split(/[，,、+\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (tokens.length === 0) return null;
  let consumed = 0;
  let produced = 0;
  for (const t of tokens) {
    const parsed = parseSingleToken(t);
    if (!parsed) return null;
    consumed += parsed.consumed;
    produced += parsed.produced;
  }
  return { consumed, produced };
}

/**
 * Parses clean standard crochet notation (e.g. "环起 6X", "6V", "6(X,V)", "(2X,A)*6", "24X").
 * Returns null for free-form Chinese prose so non-standard descriptions never produce false positives.
 */
export function parseStandardCrochetFormula(rawText: string): ParsedCrochetFormula | null {
  let text = String(rawText ?? "").trim();
  if (!text || ASSEMBLY_STEP_EXEMPT_RE.test(text)) return null;
  const isStartRound = MAGIC_RING_RE.test(text);
  text = text.replace(MAGIC_RING_RE, "").trim();
  // Strip optional trailing Chinese stitch hints like "加针" / "减针" / "不加不减短针" only if pure formula remains
  text = text.replace(/^(?:不加不减\s*)?/, "").replace(/\s*(?:短针|加针|减针|针)$/, "").trim();
  if (!text) return null;

  // Normalize fullwidth brackets/multipliers
  const norm = text
    .replace(/（/g, "(")
    .replace(/）/g, ")")
    .replace(/[×xX]\s*(\d+)/g, "*$1");

  // Reject anything containing non-ASCII characters (free-form Chinese prose)
  if (/[^\x20-\x7E]/.test(norm)) return null;

  // Pattern A: N(inner) or (inner)*N
  const groupMatch = norm.match(/^(\d+)\s*\(([^()]+)\)$/) ?? norm.match(/^\(([^()]+)\)\s*\*\s*(\d+)$/);
  if (groupMatch) {
    const isPrefix = /^\d/.test(norm);
    const repeat = Number(isPrefix ? groupMatch[1] : groupMatch[2]);
    const inner = (isPrefix ? groupMatch[2] : groupMatch[1]) ?? "";
    if (!Number.isSafeInteger(repeat) || repeat <= 0 || repeat > 200) return null;
    const seq = parseSequence(inner);
    if (!seq) return null;
    return { consumedPrev: seq.consumed * repeat, produced: seq.produced * repeat, isStartRound };
  }

  // Reject unbalanced/nested parentheses
  if (/[()*]/.test(norm)) return null;

  const seq = parseSequence(norm);
  if (!seq) return null;
  return { consumedPrev: seq.consumed, produced: seq.produced, isStartRound };
}

/**
 * Clean-room non-blocking crochet pattern validator.
 * Checks row monotonicity and arithmetic consistency for standard notation rounds,
 * while explicitly exempting Chinese assembly/sewing/finishing steps.
 */
export function validateCrochetPattern(parts: PatternDoc["parts"]): PatternValidationWarning[] {
  const warnings: PatternValidationWarning[] = [];
  if (!Array.isArray(parts)) return warnings;

  for (const part of parts) {
    const partName = String(part?.partName ?? "未命名部位");
    const steps = Array.isArray(part?.steps) ? part.steps : [];
    if (steps.length === 0) {
      warnings.push({
        partName,
        code: "EMPTY_PART",
        message: `部位「${partName}」没有任何步骤`,
      });
      continue;
    }

    let prevRowNo = 0;
    let prevStitches: number | null = null;
    for (const step of steps) {
      const rowNo = Number(step.rowNo);
      if (Number.isFinite(rowNo) && rowNo <= prevRowNo) {
        warnings.push({
          partName,
          rowNo,
          code: "NON_MONOTONIC_ROW",
          message: `部位「${partName}」第 ${rowNo} 圈序号重复或倒序（上一圈为 ${prevRowNo}）`,
        });
      }
      if (Number.isFinite(rowNo) && rowNo > prevRowNo) prevRowNo = rowNo;

      const declared = typeof step.stitchCount === "number" && Number.isSafeInteger(step.stitchCount) && step.stitchCount > 0
        ? step.stitchCount
        : null;
      const formula = parseStandardCrochetFormula(step.text);
      if (formula && declared !== null) {
        if (formula.produced !== declared) {
          warnings.push({
            partName,
            rowNo,
            code: "STITCH_COUNT_MISMATCH",
            message: `部位「${partName}」R${rowNo}（${step.text}）按针法推算为 ${formula.produced} 针，但标注为 ${declared} 针`,
            expectedStitches: formula.produced,
            actualStitches: declared,
          });
        } else if (!formula.isStartRound && prevStitches !== null && formula.consumedPrev > 0 && formula.consumedPrev !== prevStitches) {
          warnings.push({
            partName,
            rowNo,
            code: "STITCH_COUNT_MISMATCH",
            message: `部位「${partName}」R${rowNo}（${step.text}）消耗底针 ${formula.consumedPrev} 针，与上一圈 ${prevStitches} 针不匹配`,
            expectedStitches: prevStitches,
            actualStitches: formula.consumedPrev,
          });
        }
      }
      if (declared !== null) prevStitches = declared;
      else if (formula) prevStitches = formula.produced;
    }
  }
  return warnings;
}
