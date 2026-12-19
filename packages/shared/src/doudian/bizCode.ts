export const DOUDIAN_BIZ_CODE_FIELDS = Object.freeze([
  "code",
  "st",
  "err_no",
  "errno",
  "status_code",
  "sub_code",
] as const);

export type DoudianBizCodeField = (typeof DOUDIAN_BIZ_CODE_FIELDS)[number];

export interface DoudianBizCodeEntry {
  readonly field: DoudianBizCodeField;
  readonly value: string;
}

export function extractDoudianBizCodeEntries(body: unknown): DoudianBizCodeEntry[] {
  if (!body || typeof body !== "object" || Array.isArray(body)) return [];
  const rec = body as Record<string, unknown>;
  const out: DoudianBizCodeEntry[] = [];
  for (const field of DOUDIAN_BIZ_CODE_FIELDS) {
    const raw = rec[field];
    if (raw === undefined || raw === null) continue;
    const value = String(raw).trim();
    if (value) out.push({ field, value });
  }
  return out;
}

export function extractDoudianBizCodes(body: unknown): string[] {
  return extractDoudianBizCodeEntries(body).map((e) => e.value);
}

export function findFirstNonZeroDoudianBizCode(
  body: unknown,
  opts?: { readonly extraZeroCodes?: ReadonlySet<string> },
): string | undefined {
  for (const entry of extractDoudianBizCodeEntries(body)) {
    if (entry.value === "0") continue;
    if (opts?.extraZeroCodes?.has(entry.value)) continue;
    return entry.value;
  }
  return undefined;
}

export const DOUDIAN_BIZ_CODE_FIELD_RE_SRC = "(?:err_?no|st|status_code|sub_code|code)";

export const DOUDIAN_BIZ_CODE_JS_SNIPPET = `
function extractDoudianBizCodes(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return [];
  const fields = ${JSON.stringify(DOUDIAN_BIZ_CODE_FIELDS)};
  const out = [];
  for (const f of fields) {
    const raw = body[f];
    if (raw === undefined || raw === null) continue;
    const s = String(raw).trim();
    if (s) out.push(s);
  }
  return out;
}
function firstNonZeroDoudianBizCode(body) {
  for (const s of extractDoudianBizCodes(body)) {
    if (s !== "0") return s;
  }
  return undefined;
}
`;
