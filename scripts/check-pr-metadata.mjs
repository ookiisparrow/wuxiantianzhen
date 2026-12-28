#!/usr/bin/env node
/**
 * Validates PR title (Conventional Commits) and PR body sections against the
 * single source of truth in `.github/PULL_REQUEST_TEMPLATE.md`.
 *
 * Usage:
 *   node scripts/check-pr-metadata.mjs                                   # GitHub Actions (GITHUB_EVENT_PATH) or template self-check
 *   node scripts/check-pr-metadata.mjs --title "fix(x): ..." --body-file path/to/body.md
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_TEMPLATE_PATH = path.join(ROOT, ".github/PULL_REQUEST_TEMPLATE.md");

export const CONVENTIONAL_PR_TITLE_RE =
  /^(feat|fix|refactor|docs|test|chore|ci|perf|build)(\([A-Za-z0-9_.,/\s-]+\))?!?:\s+\S/;
export const FIX_PR_TITLE_RE = /^fix(\([A-Za-z0-9_.,/\s-]+\))?!?:\s+\S/;

export function isFixPrTitle(title) {
  return FIX_PR_TITLE_RE.test(String(title ?? "").trim());
}

export function extractRequiredTemplateSections(templateText) {
  const sections = [];
  for (const line of String(templateText ?? "").split(/\r?\n/)) {
    const m = /^##\s+(.+?)\s*$/.exec(line);
    if (m && m[1]) sections.push(m[1].trim());
  }
  return sections;
}

function parseBodySections(bodyText) {
  const map = new Map();
  let currentKey = null;
  let buf = [];
  const flush = () => {
    if (currentKey !== null) {
      const prev = map.get(currentKey) ?? "";
      const joined = buf.join("\n");
      map.set(currentKey, prev ? `${prev}\n${joined}` : joined);
    }
  };
  for (const line of String(bodyText ?? "").split(/\r?\n/)) {
    const m = /^##\s+(.+?)\s*$/.exec(line);
    if (m && m[1]) {
      flush();
      currentKey = m[1].trim().toLowerCase();
      buf = [];
      continue;
    }
    if (currentKey !== null) buf.push(line);
  }
  flush();
  return map;
}

function stripBoilerplateText(sectionName, rawContent, templateSectionRaw) {
  const withoutComments = String(rawContent ?? "").replace(/<!--[\s\S]*?-->/g, "");
  const templateLines = new Set(
    String(templateSectionRaw ?? "")
      .replace(/<!--[\s\S]*?-->/g, "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean),
  );

  const meaningfulLines = [];
  for (const rawLine of withoutComments.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^[-*]\s*$/.test(line)) continue;
    if (templateLines.has(line)) continue;
    if (sectionName.toLowerCase() === "verification" && /^-\s*\[\s\]\s*/.test(line)) continue;
    meaningfulLines.push(line);
  }
  return meaningfulLines.join("\n").trim();
}

export function validatePrMetadata({
  title,
  body,
  templateText = fs.readFileSync(DEFAULT_TEMPLATE_PATH, "utf8"),
}) {
  const errors = [];
  const requiredSections = extractRequiredTemplateSections(templateText);
  if (requiredSections.length === 0) {
    return {
      ok: false,
      requiredSections,
      errors: ["No `## <Section>` headings found in .github/PULL_REQUEST_TEMPLATE.md."],
    };
  }

  const cleanTitle = String(title ?? "").trim();
  if (!CONVENTIONAL_PR_TITLE_RE.test(cleanTitle)) {
    errors.push(
      `PR title "${cleanTitle}" must follow Conventional Commits (e.g. "fix(scope): summary" or "feat: summary"). See AGENTS.md §2.`,
    );
  }

  const templateSections = parseBodySections(templateText);
  const bodySections = parseBodySections(body);
  const missing = [];
  const empty = [];

  for (const sec of requiredSections) {
    const key = sec.toLowerCase();
    if (!bodySections.has(key)) {
      missing.push(`## ${sec}`);
      continue;
    }
    const meaningful = stripBoilerplateText(sec, bodySections.get(key), templateSections.get(key));
    if (!meaningful) {
      empty.push(`## ${sec}`);
    }
  }

  if (missing.length > 0) {
    errors.push(
      `PR body is missing required section(s) from .github/PULL_REQUEST_TEMPLATE.md: ${missing.join(", ")}. Fill every section and update via \`gh pr edit <pr> --body-file <file>\`.`,
    );
  }
  if (empty.length > 0) {
    errors.push(
      `PR body has empty/unfilled template section(s) from .github/PULL_REQUEST_TEMPLATE.md: ${empty.join(", ")}. Replace placeholder comments or check at least one verification item before merging.`,
    );
  }

  return { ok: errors.length === 0, requiredSections, errors };
}

function parseCliArgs(argv) {
  const args = { title: undefined, body: undefined, bodyFile: undefined, template: DEFAULT_TEMPLATE_PATH };
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === "--title" && argv[i + 1] !== undefined) {
      args.title = argv[i + 1];
      i += 1;
    } else if (tok === "--body" && argv[i + 1] !== undefined) {
      args.body = argv[i + 1];
      i += 1;
    } else if (tok === "--body-file" && argv[i + 1] !== undefined) {
      args.bodyFile = argv[i + 1];
      i += 1;
    } else if (tok === "--template" && argv[i + 1] !== undefined) {
      args.template = path.resolve(argv[i + 1]);
      i += 1;
    }
  }
  return args;
}

function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  const templateText = fs.readFileSync(cli.template, "utf8");

  let title = cli.title;
  let body = cli.body;
  if (cli.bodyFile) {
    body = fs.readFileSync(path.resolve(cli.bodyFile), "utf8");
  }

  if (title === undefined && body === undefined) {
    const eventPath = process.env.GITHUB_EVENT_PATH;
    if (eventPath && fs.existsSync(eventPath)) {
      const ev = JSON.parse(fs.readFileSync(eventPath, "utf8"));
      if (ev?.pull_request) {
        title = ev.pull_request.title ?? "";
        body = ev.pull_request.body ?? "";
      } else {
        console.log("[check:pr-metadata] SKIP — GITHUB_EVENT_PATH has no pull_request payload.");
        return;
      }
    } else {
      const sections = extractRequiredTemplateSections(templateText);
      if (sections.length === 0) {
        console.error("[check:pr-metadata] FAILED — .github/PULL_REQUEST_TEMPLATE.md defines 0 required sections.");
        process.exit(1);
      }
      console.log(
        `[check:pr-metadata] OK — template defines ${sections.length} required sections (${sections.join(", ")}). Pass --title and --body-file to validate a PR locally.`,
      );
      return;
    }
  }

  const res = validatePrMetadata({ title, body, templateText });
  if (!res.ok) {
    console.error("[check:pr-metadata] FAILED:");
    for (const err of res.errors) console.error(`  - ${err}`);
    process.exit(1);
  }
  console.log(`[check:pr-metadata] OK — PR title and all ${res.requiredSections.length} template sections verified.`);
}

const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) main();
