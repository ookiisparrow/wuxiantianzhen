import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  CLOUD_ACTION_META,
  COLLECTIONS,
  type SharedCloudActionName,
  type SystemConfigDoc,
} from "@wxtz/shared";
import { InMemoryDb } from "../kit/inMemoryDb.ts";
import { createMockExternalPorts } from "../ports/mockPorts.ts";
import { signAdminJwt } from "../runtime/adminJwt.ts";
import {
  REGISTERED_CLOUD_ACTIONS,
  dispatchCloudAction,
  type TypedActionRouteMap,
} from "../runtime/router.ts";
import { computePasscodeFingerprint } from "../runtime/routes/guards.ts";
import { defineRoutes } from "../runtime/routes/types.ts";

const TEST_JWT_SECRET = "wxtz-t12a-router-auth-secret-2026-min32";
const TEST_PASSCODE = "wxtz-operator-passcode-2026";
const NOW = 1_765_000_000_000;

const ALLOWED_AUTH_LEVELS = new Set([
  "public",
  "buyer",
  "weaver",
  "reviewer",
  "admin_or_workstation",
  "admin_only",
  "webhook",
  "cron",
]);

const _compileNegativeTypedRouteMap: TypedActionRouteMap<"admin.setAlertWebhook"> = {
  "admin.setAlertWebhook": async (_rc, p) => {
    // @ts-expect-error payload must be Readonly<CloudActionInput<"admin.setAlertWebhook">>, not Record<string, unknown>
    void p.nonExistentTypoField;
    return { enabled: Boolean(p.enabled), hasUrl: false, maskedUrl: "", source: "none" };
  },
};

const _compileNegativeDefineRoutes = defineRoutes({
  "admin.setAlertWebhook": async (_rc, p) => {
    // @ts-expect-error defineRoutes must narrow payload to Readonly<CloudActionInput<K>>
    void p.nonExistentTypoField;
    return { enabled: Boolean(p.enabled), hasUrl: false, maskedUrl: "", source: "none" };
  },
});

void _compileNegativeTypedRouteMap;
void _compileNegativeDefineRoutes;

test("T12a.1 (B-4.1 + RT-18): CLOUD_ACTION_META declares an explicit exhaustive authLevel for all registered actions", () => {
  const actions = Object.keys(CLOUD_ACTION_META) as SharedCloudActionName[];
  assert.ok(actions.length >= 100, `Expected >= 100 actions in CLOUD_ACTION_META, got ${actions.length}`);
  assert.deepEqual(
    [...actions].sort(),
    [...REGISTERED_CLOUD_ACTIONS].sort(),
    "CLOUD_ACTION_META keys and REGISTERED_CLOUD_ACTIONS must stay in exact 1:1 parity",
  );

  const missingOrInvalid: string[] = [];
  const countsByLevel = new Map<string, number>();
  for (const action of actions) {
    const meta = CLOUD_ACTION_META[action] as unknown as Record<string, unknown>;
    const authLevel = meta.authLevel;
    if (typeof authLevel !== "string" || !ALLOWED_AUTH_LEVELS.has(authLevel)) {
      missingOrInvalid.push(`${action}: invalid authLevel=${String(authLevel)}`);
    } else {
      countsByLevel.set(authLevel, (countsByLevel.get(authLevel) ?? 0) + 1);
    }
  }
  assert.deepEqual(missingOrInvalid, [], missingOrInvalid.join("\n"));

  for (const requiredBucket of [
    "public",
    "buyer",
    "weaver",
    "reviewer",
    "admin_or_workstation",
    "admin_only",
    "webhook",
    "cron",
  ]) {
    assert.ok(
      (countsByLevel.get(requiredBucket) ?? 0) >= 1,
      `Expected >= 1 action classified with authLevel="${requiredBucket}"`,
    );
  }

  const levelOf = (a: SharedCloudActionName) =>
    (CLOUD_ACTION_META[a] as unknown as { authLevel?: string }).authLevel;
  assert.equal(levelOf("system.health"), "public");
  assert.equal(levelOf("buyer.createOrder"), "buyer");
  assert.equal(levelOf("weaver.dashboard"), "weaver");
  assert.equal(levelOf("reviewer.listPending"), "reviewer");
  assert.equal(levelOf("admin.workstationHeartbeat"), "admin_or_workstation");
  assert.equal(levelOf("admin.issueDeviceSession"), "admin_only");
  assert.equal(levelOf("admin.confirmBankPayoutPaid"), "admin_only");
  assert.equal(levelOf("webhook.wxpay"), "webhook");
  assert.equal(levelOf("cron.dispatchTick"), "cron");
});

test("T12a.2 (RT-18): dispatchCloudAction enforces router-layer authLevel pre-check for admin_only vs workstation device tokens, cron, webhook, buyer, weaver, and reviewer", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const passcodeFp = computePasscodeFingerprint(TEST_PASSCODE, TEST_JWT_SECRET);
  const deviceId = "dev_1234567890abcdef";
  await db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: `admin_device_session:${deviceId}`,
    kind: "admin_device_session",
    updatedAt: NOW,
    value: {
      sub: "usr_admin_01",
      deviceLabel: "win11-workstation",
      deviceType: "win11_helper",
      passcodeFingerprint: passcodeFp,
      expiresAt: NOW + 86_400_000,
      revoked: false,
      createdAt: NOW,
      lastRefreshedAt: NOW,
    },
  });

  const workstationToken = signAdminJwt(
    {
      sub: "usr_admin_01",
      role: "admin",
      exp: NOW + 3_600_000,
      deviceId,
      passcodeFp,
    } as Parameters<typeof signAdminJwt>[0],
    TEST_JWT_SECRET,
  );
  const operatorToken = signAdminJwt(
    {
      sub: "usr_admin_01",
      role: "admin",
      exp: NOW + 3_600_000,
      passcodeFp,
    } as Parameters<typeof signAdminJwt>[0],
    TEST_JWT_SECRET,
  );

  const baseCtx = {
    db,
    ports,
    adminJwtSecret: TEST_JWT_SECRET,
    adminPasscode: TEST_PASSCODE,
    nowUtcMs: NOW,
  };

  const wsAllowed = await dispatchCloudAction(
    { ...baseCtx, adminToken: workstationToken, invocationSource: "http_gateway" },
    "admin.getSettingsSnapshot",
    {},
  );
  assert.equal(wsAllowed.ok, true, `Workstation token must be allowed on admin_or_workstation action: ${JSON.stringify(wsAllowed)}`);

  const wsBlockedIssueDevice = await dispatchCloudAction(
    { ...baseCtx, adminToken: workstationToken, invocationSource: "http_gateway" },
    "admin.issueDeviceSession",
    {},
  );
  assert.equal(wsBlockedIssueDevice.ok, false, "RT-18: workstation device JWT must be rejected on admin_only action admin.issueDeviceSession");
  if (!wsBlockedIssueDevice.ok) {
    assert.equal(wsBlockedIssueDevice.code, "FORBIDDEN");
  }

  const wsBlockedPayout = await dispatchCloudAction(
    { ...baseCtx, adminToken: workstationToken, invocationSource: "http_gateway" },
    "admin.confirmBankPayoutPaid",
    { batchId: "stl_nonexistent_1", bankReferenceNo: "BANK_REF_01" },
  );
  assert.equal(wsBlockedPayout.ok, false, "RT-18: workstation device JWT must be rejected on admin_only action admin.confirmBankPayoutPaid before handler DB lookup");
  if (!wsBlockedPayout.ok) {
    assert.equal(wsBlockedPayout.code, "FORBIDDEN");
  }

  const opAllowedIssueDevice = await dispatchCloudAction(
    { ...baseCtx, adminToken: operatorToken, invocationSource: "http_gateway" },
    "admin.issueDeviceSession",
    { deviceLabel: "admin-paired-helper" },
  );
  assert.equal(opAllowedIssueDevice.ok, true, `Human operator JWT must be allowed on admin_only action: ${JSON.stringify(opAllowedIssueDevice)}`);

  const unauthAdmin = await dispatchCloudAction(
    { ...baseCtx, invocationSource: "http_gateway" },
    "admin.overview",
    {},
  );
  assert.equal(unauthAdmin.ok, false);
  if (!unauthAdmin.ok) assert.equal(unauthAdmin.code, "FORBIDDEN");

  const unauthCronFromGateway = await dispatchCloudAction(
    { ...baseCtx, invocationSource: "http_gateway" },
    "cron.dispatchTick",
    {},
  );
  assert.equal(unauthCronFromGateway.ok, false);
  if (!unauthCronFromGateway.ok) assert.equal(unauthCronFromGateway.code, "FORBIDDEN");

  const cronFromMp = await dispatchCloudAction(
    { ...baseCtx, invocationSource: "mp_client", app: "mp-weaver", openid: "oid_w1" },
    "cron.dispatchTick",
    {},
  );
  assert.equal(cronFromMp.ok, false);
  if (!cronFromMp.ok) assert.equal(cronFromMp.code, "FORBIDDEN");

  const webhookFromTimer = await dispatchCloudAction(
    { ...baseCtx, invocationSource: "timer" },
    "webhook.wxpay",
    {},
  );
  assert.equal(webhookFromTimer.ok, false, "webhook action must reject non-gateway timer/mp invocationSource at router pre-check");
  if (!webhookFromTimer.ok) assert.equal(webhookFromTimer.code, "FORBIDDEN");

  const wrongAppWeaver = await dispatchCloudAction(
    { ...baseCtx, invocationSource: "mp_client", app: "mp-buyer", openid: "oid_b1" },
    "weaver.dashboard",
    {},
  );
  assert.equal(wrongAppWeaver.ok, false);
  if (!wrongAppWeaver.ok) assert.equal(wrongAppWeaver.code, "FORBIDDEN");

  const unauthReviewer = await dispatchCloudAction(
    { ...baseCtx, invocationSource: "mp_client", app: "mp-weaver", openid: "oid_w1" },
    "reviewer.listPending",
    {},
  );
  assert.equal(unauthReviewer.ok, false);
  if (!unauthReviewer.ok) assert.equal(unauthReviewer.code, "FORBIDDEN");
});

test("PR-14: split adminDispatch chunk preserves authLevel boundaries (admin_only vs admin_or_workstation) with zero audit side effects on rejection", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const passcodeFp = computePasscodeFingerprint(TEST_PASSCODE, TEST_JWT_SECRET);
  const deviceId = "dev_abcdef1234567890";
  await db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: `admin_device_session:${deviceId}`,
    kind: "admin_device_session",
    updatedAt: NOW,
    value: {
      sub: "usr_admin_pr14",
      deviceLabel: "pr14-workstation",
      deviceType: "win11_helper",
      passcodeFingerprint: passcodeFp,
      expiresAt: NOW + 86_400_000,
      revoked: false,
      createdAt: NOW,
      lastRefreshedAt: NOW,
    },
  });

  const workstationToken = signAdminJwt(
    { sub: "usr_admin_pr14", role: "admin", exp: NOW + 3_600_000, deviceId, passcodeFp } as Parameters<typeof signAdminJwt>[0],
    TEST_JWT_SECRET,
  );
  const baseCtx = { db, ports, adminJwtSecret: TEST_JWT_SECRET, adminPasscode: TEST_PASSCODE, nowUtcMs: NOW };

  for (const wsAction of ["admin.listDoudianDispatchQueue", "admin.getCopilotStateSnapshot"] as const) {
    const allowed = await dispatchCloudAction({ ...baseCtx, adminToken: workstationToken, invocationSource: "http_gateway" }, wsAction, {});
    assert.equal(allowed.ok, true, `Workstation token must be allowed on ${wsAction}: ${JSON.stringify(allowed)}`);

    const unauth = await dispatchCloudAction({ ...baseCtx, invocationSource: "http_gateway" }, wsAction, {});
    assert.equal(unauth.ok, false);
    if (!unauth.ok) assert.equal(unauth.code, "FORBIDDEN");

    const fromMp = await dispatchCloudAction({ ...baseCtx, adminToken: workstationToken, invocationSource: "mp_client", app: "mp-buyer", openid: "oid_b1" }, wsAction, {});
    assert.equal(fromMp.ok, false);
    if (!fromMp.ok) assert.equal(fromMp.code, "FORBIDDEN");
  }

  for (const adminOnlyAction of [
    ["admin.releaseCoolingPackage", { packageId: "pkg_missing_1" }],
    ["admin.releaseAftersaleHold", { packageId: "pkg_missing_1" }],
    ["admin.resolveInTransitReturn", { packageId: "pkg_missing_1", outcome: "return_to_station" }],
    ["admin.confirmPendingAftersaleRefund", { packageId: "pkg_missing_1" }],
    ["admin.updateAftersaleReturnTracking", { packageId: "pkg_missing_1", returnTrackingNo: "SF1234567890" }],
  ] as const) {
    const [action, payload] = adminOnlyAction;
    const wsBlocked = await dispatchCloudAction({ ...baseCtx, adminToken: workstationToken, invocationSource: "http_gateway" }, action, { ...payload });
    assert.equal(wsBlocked.ok, false, `Workstation token must be blocked on admin_only action ${action}`);
    if (!wsBlocked.ok) assert.equal(wsBlocked.code, "FORBIDDEN");
  }

  const wsCommitUnauthMp = await dispatchCloudAction(
    { ...baseCtx, adminToken: workstationToken, invocationSource: "mp_client", app: "mp-buyer", openid: "oid_b1" },
    "admin.commitDouyinCsv",
    { orderRows: [], confirmZeroRefundsToday: true },
  );
  assert.equal(wsCommitUnauthMp.ok, false);
  if (!wsCommitUnauthMp.ok) assert.equal(wsCommitUnauthMp.code, "FORBIDDEN");

  const audits = await db.findWhere(COLLECTIONS.AUDIT_LOG, {});
  assert.equal(audits.length, 0, "Rejected auth calls must write zero admin audit logs");
});

test("PR-14: fresh cold-start processes execute Douyin and WeChat channel flows across split router chunks with consistent failure and audit semantics", () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
  const runColdProbe = (channel: "douyin" | "wechat") => {
    const script = `
      import { COLLECTIONS, asPackageId } from "@wxtz/shared";
      import { InMemoryDb } from "./packages/cloud/src/kit/inMemoryDb.ts";
      import { createMockExternalPorts } from "./packages/cloud/src/ports/mockPorts.ts";
      import { signAdminJwt } from "./packages/cloud/src/runtime/adminJwt.ts";
      import { dispatchCloudAction } from "./packages/cloud/src/runtime/router.ts";
      import { computePasscodeFingerprint } from "./packages/cloud/src/runtime/routes/guards.ts";
      import { mkDyRow, mkPkg, seedCatalog, seedDoc } from "./packages/cloud/src/__tests__/_helpers.ts";

      const SECRET = "wxtz-pr14-coldstart-secret-2026-min32";
      const PASS = "wxtz-pr14-passcode-2026";
      const NOW = 1_765_000_000_000;
      const db = new InMemoryDb();
      const ports = createMockExternalPorts();
      const passcodeFp = computePasscodeFingerprint(PASS, SECRET);
      const opToken = signAdminJwt({ sub: "usr_admin_cold", role: "admin", exp: NOW + 3_600_000, passcodeFp }, SECRET);
      const baseCtx = { db, ports, adminJwtSecret: SECRET, adminPasscode: PASS, nowUtcMs: NOW };

      if (${JSON.stringify(channel)} === "douyin") {
        await seedCatalog(db, { now: NOW, skuCode: "TZ-COLD-01" });
        const orderRows = [mkDyRow("6961000000000000901", { skuCode: "TZ-COLD-01", saleMode: "presale", maskedName: "陈*", maskedPhone: "138****9001" })];
        const preview = await dispatchCloudAction({ ...baseCtx, adminToken: opToken, invocationSource: "http_gateway" }, "admin.previewDouyinCsv", { orderRows, refundRows: [], confirmZeroRefundsToday: true });
        const badCommit = await dispatchCloudAction({ ...baseCtx, adminToken: opToken, invocationSource: "http_gateway" }, "admin.commitDouyinCsv", { orderRows });
        const unauthCommit = await dispatchCloudAction({ ...baseCtx, invocationSource: "http_gateway" }, "admin.commitDouyinCsv", { orderRows, refundRows: [], confirmZeroRefundsToday: true });
        const okCommit = await dispatchCloudAction({ ...baseCtx, adminToken: opToken, invocationSource: "http_gateway" }, "admin.commitDouyinCsv", { orderRows, refundRows: [], confirmZeroRefundsToday: true, saleMode: "presale" });
        const pkgs = await db.findWhere(COLLECTIONS.ORDER_PACKAGES, {});
        const release = await dispatchCloudAction({ ...baseCtx, adminToken: opToken, invocationSource: "http_gateway" }, "admin.releaseCoolingPackage", { packageId: pkgs[0]._id });
        const audits = await db.findWhere(COLLECTIONS.AUDIT_LOG, {});
        console.log(JSON.stringify({ preview, badCommit, unauthCommit, okCommit, release, audits: audits.map((a) => ({ action: a.action, actorUserId: a.actorUserId, targetId: a.targetId })) }));
      } else {
        const buyerCatalog = await dispatchCloudAction({ ...baseCtx, invocationSource: "mp_client", app: "mp-buyer", openid: "oid_b_cold" }, "buyer.listCatalog", {});
        await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_mp_cold_ok", { channel: "mp", poolTarget: "mp", status: "confirming", attemptCount: 0, dispatchableAt: NOW + 7_200_000, updatedAt: NOW }));
        await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_mp_cold_frozen", { channel: "mp", poolTarget: "mp", status: "confirming", attemptCount: 0, dispatchableAt: NOW + 7_200_000, aftersaleState: "pending_review", updatedAt: NOW }));
        const frozenFail = await dispatchCloudAction({ ...baseCtx, adminToken: opToken, invocationSource: "http_gateway" }, "admin.releaseCoolingPackage", { packageId: "pkg_mp_cold_frozen" });
        const unauthFail = await dispatchCloudAction({ ...baseCtx, invocationSource: "http_gateway" }, "admin.releaseCoolingPackage", { packageId: "pkg_mp_cold_ok" });
        const okRelease = await dispatchCloudAction({ ...baseCtx, adminToken: opToken, invocationSource: "http_gateway" }, "admin.releaseCoolingPackage", { packageId: "pkg_mp_cold_ok" });
        const updatedPkg = await db.get(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_mp_cold_ok"));
        const audits = await db.findWhere(COLLECTIONS.AUDIT_LOG, {});
        console.log(JSON.stringify({ buyerCatalogOk: buyerCatalog.ok, frozenFail, unauthFail, okRelease, dispatchableAtAfter: updatedPkg?.dispatchableAt, audits: audits.map((a) => ({ action: a.action, actorUserId: a.actorUserId, targetId: a.targetId })) }));
      }
    `;
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...process.env, NODE_ENV: "test" },
    });
    const lastLine = out.trim().split("\n").filter(Boolean).pop() ?? "";
    return JSON.parse(lastLine) as Record<string, unknown>;
  };

  const dy = runColdProbe("douyin") as {
    preview: { ok: boolean; data?: { valid: boolean; newOrderCount: number } };
    badCommit: { ok: boolean; code?: string };
    unauthCommit: { ok: boolean; code?: string };
    okCommit: { ok: boolean; data?: { createdPackages: number } };
    release: { ok: boolean; data?: { packageId: string } };
    audits: Array<{ action: string; actorUserId: string; targetId?: string }>;
  };
  assert.equal(dy.preview.ok, true);
  assert.equal(dy.preview.data?.valid, true);
  assert.equal(dy.preview.data?.newOrderCount, 1);
  assert.equal(dy.badCommit.ok, false);
  assert.equal(dy.badCommit.code, "VALIDATION_ERROR");
  assert.equal(dy.unauthCommit.ok, false);
  assert.equal(dy.unauthCommit.code, "FORBIDDEN");
  assert.equal(dy.okCommit.ok, true);
  assert.equal(dy.okCommit.data?.createdPackages, 1);
  assert.equal(dy.release.ok, true);
  assert.deepEqual(
    dy.audits.map((a) => a.action),
    ["commitDouyinCsv", "releaseCoolingPackage"],
    "Douyin cold-start must audit only successful mutations",
  );
  assert.equal(dy.audits[1]?.targetId, dy.release.data?.packageId);

  const wx = runColdProbe("wechat") as {
    buyerCatalogOk: boolean;
    frozenFail: { ok: boolean; code?: string };
    unauthFail: { ok: boolean; code?: string };
    okRelease: { ok: boolean; data?: { packageId: string } };
    dispatchableAtAfter: number;
    audits: Array<{ action: string; actorUserId: string; targetId?: string }>;
  };
  assert.equal(wx.buyerCatalogOk, true);
  assert.equal(wx.frozenFail.ok, false);
  assert.equal(wx.frozenFail.code, "INVALID_STATE_TRANSITION");
  assert.equal(wx.unauthFail.ok, false);
  assert.equal(wx.unauthFail.code, "FORBIDDEN");
  assert.equal(wx.okRelease.ok, true);
  assert.equal(wx.okRelease.data?.packageId, "pkg_mp_cold_ok");
  assert.equal(wx.dispatchableAtAfter, 0);
  assert.deepEqual(wx.audits, [
    { action: "releaseCoolingPackage", actorUserId: "usr_admin_cold", targetId: "pkg_mp_cold_ok" },
  ]);
});
