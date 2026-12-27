#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { startDoudianDigitalTwin } from "../../../../scripts/sim/doudianDigitalTwin.ts";

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i] ?? "";
    if (!cur.startsWith("--")) continue;
    const key = cur.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      out[key] = next;
      i++;
    } else {
      out[key] = "true";
    }
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const host = args.host || "127.0.0.1";
  const port = Number(args.port ?? 0);
  const metaFile = args["meta-file"] ? path.resolve(args["meta-file"]) : "";

  const twin = await startDoudianDigitalTwin({
    host,
    port: Number.isInteger(port) && port >= 0 ? port : 0,
    strictCsrfValidation: true,
  });

  const meta = {
    ok: true,
    service: "wxtz-doudian-digital-twin",
    pid: process.pid,
    host: twin.host,
    port: twin.port,
    origin: twin.origin,
    startedAt: Date.now(),
  };

  if (metaFile) {
    fs.mkdirSync(path.dirname(metaFile), { recursive: true });
    const tmp = `${metaFile}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(meta, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, metaFile);
  }
  console.log(`[twin-daemon] ready at ${twin.origin} (pid=${process.pid})`);

  let closing = false;
  const shutdown = (sig: string) => {
    if (closing) return;
    closing = true;
    console.log(`[twin-daemon] received ${sig}, closing...`);
    void twin.close().finally(() => process.exit(0));
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((err) => {
  console.error("[twin-daemon] fatal:", err);
  process.exit(1);
});
