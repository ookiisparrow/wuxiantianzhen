import type { ScenarioId, ScenarioSpec } from "./types.ts";

export const SCENARIO_REGISTRY: readonly ScenarioSpec[] = Object.freeze([
  {
    id: "P0-single-order",
    phase: 1,
    title: "单笔正常订单 12 步全链路（进单 -> 核销）",
    dependsOn: [],
    runCommand: './scripts/with-node.sh npm run verify:e2e -- --run-id "p0-$(date +%Y%m%d-%H%M%S)"',
    hasDedicatedValidator: true,
    policyNotes: ["14-day-payout-cadence:ops-schedule-not-backend-hard-lock"],
    scopeBoundaries: [
      "no-doudian-58yuan-platform-settlement-or-commission-reconcile",
      "no-live-corporate-bank-api-or-doudian-waf",
      "no-mp-buyer-channel-in-phase-1",
    ],
  },
  {
    id: "P1-01-reassign",
    phase: 2,
    title: "拒单与 60 分钟超时改派",
    dependsOn: ["P0-single-order"],
    runCommand: "./scripts/with-node.sh node scripts/acceptance/cli.ts run --scenario P1-01-reassign --run-id p1-01-reassign",
    hasDedicatedValidator: true,
    policyNotes: [],
    scopeBoundaries: ["local-digital-twin-simulation"],
  },
  {
    id: "P1-02-rework",
    phase: 2,
    title: "盲审退回重拍与重复图转人工",
    dependsOn: ["P0-single-order"],
    runCommand: "./scripts/with-node.sh node scripts/acceptance/cli.ts run --scenario P1-02-rework --run-id p1-02-rework",
    hasDedicatedValidator: true,
    policyNotes: [],
    scopeBoundaries: ["local-digital-twin-simulation"],
  },
  {
    id: "P1-03-cancel-restock",
    phase: 2,
    title: "揽前撤件回库与揽后在途拦截",
    dependsOn: ["P0-single-order"],
    runCommand: "./scripts/with-node.sh node scripts/acceptance/cli.ts run --scenario P1-03-cancel-restock --run-id p1-03-cancel-restock",
    hasDedicatedValidator: true,
    policyNotes: ["F-4:allowNegativeYarnFloorFen=0(pending-final-decision)"],
    scopeBoundaries: ["local-digital-twin-simulation"],
  },
  {
    id: "P1-04-return-resale",
    phase: 2,
    title: "签收退货二段先付与二售补尾款",
    dependsOn: ["P0-single-order"],
    runCommand: "./scripts/with-node.sh node scripts/acceptance/cli.ts run --scenario P1-04-return-resale --run-id p1-04-return-resale",
    hasDedicatedValidator: true,
    policyNotes: ["F-3:douyinReturnAdvanceBp=5000(pending-final-decision)"],
    scopeBoundaries: ["local-digital-twin-simulation"],
  },
  {
    id: "P1-05-yarn-claim",
    phase: 2,
    title: "满 3 团领线申领、供应商批次与收货",
    dependsOn: ["P0-single-order"],
    runCommand: "./scripts/with-node.sh node scripts/acceptance/cli.ts run --scenario P1-05-yarn-claim --run-id p1-05-yarn-claim",
    hasDedicatedValidator: true,
    policyNotes: ["F-4:allowNegativeYarnFloorFen=0(pending-final-decision)"],
    scopeBoundaries: ["local-digital-twin-simulation"],
  },
  {
    id: "P2-stability-soak",
    phase: 3,
    title: "并发、模糊测试、72h 浸泡、形式化与包体红线",
    dependsOn: [
      "P1-01-reassign",
      "P1-02-rework",
      "P1-03-cancel-restock",
      "P1-04-return-resale",
      "P1-05-yarn-claim",
    ],
    runCommand: "./scripts/with-node.sh node scripts/acceptance/cli.ts run --scenario P2-stability-soak --run-id p2-stability-soak",
    hasDedicatedValidator: true,
    policyNotes: ["cloud-bundle-lt-990KiB-headroom-ge-15KiB"],
    scopeBoundaries: ["local-isolated-load-envelope"],
  },
  {
    id: "P3-real-store-wave1",
    phase: 4,
    title: "真店首波自然成交跟单（confirm_once）",
    dependsOn: ["P2-stability-soak"],
    runCommand: "Follow .agents/skills/verify-wxtz-bizflow/features/06-simulation-vs-real-store-boundaries.md",
    hasDedicatedValidator: false,
    policyNotes: ["no-self-buy-no-fault-injection"],
    scopeBoundaries: ["manual-watch-production-store"],
    manualOnly: true,
  },
]);

const SCENARIO_MAP = new Map<ScenarioId, ScenarioSpec>(SCENARIO_REGISTRY.map((s) => [s.id, s]));

export function isScenarioId(raw: string): raw is ScenarioId {
  return SCENARIO_MAP.has(raw as ScenarioId);
}

export function getScenarioSpec(id: ScenarioId): ScenarioSpec {
  const spec = SCENARIO_MAP.get(id);
  if (!spec) throw new Error(`Unknown acceptance scenario: ${id}`);
  return spec;
}
