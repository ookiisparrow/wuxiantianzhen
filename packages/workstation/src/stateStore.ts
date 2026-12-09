import fs from "node:fs";
import path from "node:path";
import type { WorkstationConfig } from "./autopilotEngine.ts";

export interface PersistedWorkstationState {
  config?: Partial<WorkstationConfig>;
  learnedProductIdBySku?: Record<string, string>;
  updatedAt?: number;
}

export function loadWorkstationState(statePath?: string | null): PersistedWorkstationState {
  if (!statePath) return {};
  try {
    if (!fs.existsSync(statePath)) return {};
    const raw = fs.readFileSync(statePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const obj = parsed as Record<string, unknown>;
    const config =
      obj.config && typeof obj.config === "object" && !Array.isArray(obj.config)
        ? (obj.config as Partial<WorkstationConfig>)
        : undefined;
    const learned: Record<string, string> = {};
    if (obj.learnedProductIdBySku && typeof obj.learnedProductIdBySku === "object" && !Array.isArray(obj.learnedProductIdBySku)) {
      for (const [k, v] of Object.entries(obj.learnedProductIdBySku as Record<string, unknown>)) {
        const sku = String(k ?? "").trim().toUpperCase();
        const pid = String(v ?? "").trim();
        if (sku && pid) learned[sku] = pid;
      }
    }
    return {
      ...(config ? { config } : {}),
      ...(Object.keys(learned).length > 0 ? { learnedProductIdBySku: learned } : {}),
      ...(typeof obj.updatedAt === "number" ? { updatedAt: obj.updatedAt } : {}),
    };
  } catch {
    return {};
  }
}

export function saveWorkstationState(statePath: string | null | undefined, state: PersistedWorkstationState): void {
  if (!statePath) return;
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const tmpPath = `${statePath}.${process.pid}.${Date.now()}.tmp`;
    const payload: PersistedWorkstationState = {
      ...(state.config ? { config: state.config } : {}),
      ...(state.learnedProductIdBySku ? { learnedProductIdBySku: state.learnedProductIdBySku } : {}),
      updatedAt: Date.now(),
    };
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, statePath);
    try { fs.chmodSync(statePath, 0o600); } catch {}
  } catch {
    // Non-fatal persistence failure; runtime state stays active in memory
  }
}
