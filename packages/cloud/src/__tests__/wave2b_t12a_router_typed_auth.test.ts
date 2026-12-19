import assert from "node:assert/strict";
import test from "node:test";
import {
  CLOUD_ACTION_META,
  COLLECTIONS,
  type SharedCloudActionName,
  type SystemConfigDoc,
} from "@wxtz/shared";
import { InMemoryDb } from "../kit/db.ts";
import { createMockExternalPorts } from "../ports/index.ts";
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
