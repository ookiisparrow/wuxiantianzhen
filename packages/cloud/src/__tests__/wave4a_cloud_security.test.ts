import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  COLLECTIONS,
  ERROR_CODES,
  type CloudActionInput,
  type SystemConfigDoc,
  type WeaverStockDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  WxCloudDbAdapter,
  createCloudMainHandler,
  createMockExternalPorts,
  dispatchCloudAction,
  signAdminJwt,
  weaverStockId,
  type WxCloudCollection,
  type WxCloudDatabase,
} from "../index.ts";
import type { ActionPayloadSpec } from "../runtime/payloadValidatorTypes.ts";
import { computePasscodeFingerprint } from "../runtime/routes/guards.ts";
import { makeMockWxCloud } from "./_helpers.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const ROUTES_DIR = path.join(ROOT, "packages/cloud/src/runtime/routes");
const ROOT_TSCONFIG = path.join(ROOT, "tsconfig.json");
const TSC_BIN = path.join(ROOT, "node_modules/typescript/bin/tsc");

const TEST_JWT_SECRET = "wxtz-t15b-cloud-security-secret-2026-min32";
const TEST_PASSCODE = "wxtz-t15b-operator-passcode-2026";
const NOW = Date.now();

const _incompleteBuyerCreateOrderSpec: ActionPayloadSpec<CloudActionInput<"buyer.createOrder">> = {
  fields: {
    productId: "string",
    receiverAddrId: "string",
    qty: "number",
    referrerCreatorId: "string",
    preferredWeaverShortCode: "string",
    idempotencyKey: "string",
  },
  // @ts-expect-error F-04: omitting required key "receiverAddrId" from buyer.createOrder spec must fail tsc
  required: ["productId"],
};
void _incompleteBuyerCreateOrderSpec;

function createRawWxDatabase(): WxCloudDatabase {
  const store = new Map<string, Map<string, Record<string, unknown>>>();
  const colMap = (name: string): Map<string, Record<string, unknown>> => {
    let m = store.get(name);
    if (!m) {
      m = new Map();
      store.set(name, m);
    }
    return m;
  };
  const makeCol = (name: string): WxCloudCollection => ({
    doc: (id: string) => ({
      get: async () => {
        const found = colMap(name).get(id);
        return found ? { data: structuredClone(found) } : {};
      },
      set: async ({ data }) => {
        colMap(name).set(id, structuredClone(data));
        return {};
      },
      remove: async () => ({
        stats: { removed: colMap(name).delete(id) ? 1 : 0 },
      }),
    }),
    add: async ({ data }) => {
      const id = String(data._id ?? "");
      if (colMap(name).has(id)) {
        throw new Error("errCode: -502001 duplicate key error");
      }
      const copy = structuredClone(data);
      delete copy._id;
      colMap(name).set(id, copy);
      return {};
    },
    where: (query: Record<string, unknown>) => {
      const buildQuery = (offset: number) => ({
        skip: (s: number) => buildQuery(s),
        limit: (n: number) => ({
          get: async () => {
            const rows = [...colMap(name).entries()]
              .filter(([id, doc]) => {
                const full: Record<string, unknown> = { ...doc, _id: id };
                return Object.entries(query).every(([k, v]) => full[k] === v);
              })
              .slice(offset, offset + n)
              .map(([id, doc]) => ({ ...structuredClone(doc), _id: id }));
            return { data: rows };
          },
        }),
      });
      return buildQuery(0);
    },
  });
  const rawDb: WxCloudDatabase = {
    collection: (name: string) => makeCol(name),
    runTransaction: async <T>(fn: (tx: WxCloudDatabase) => Promise<T>): Promise<T> => fn(rawDb),
  };
  return rawDb;
}

async function createTokensAndDb(): Promise<{
  db: InMemoryDb;
  ports: ReturnType<typeof createMockExternalPorts>;
  workstationToken: string;
  operatorToken: string;
}> {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const passcodeFp = computePasscodeFingerprint(TEST_PASSCODE, TEST_JWT_SECRET);
  const deviceId = "dev_w4a_ws_001";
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
  return { db, ports, workstationToken, operatorToken };
}

test("T15b.1 (F-02): cron.dailySettleAndReconcile and cron.dispatchTick reject workstation deviceId JWTs over http_gateway and reject omitted/unknown invocationSource outside production", async () => {
  const { db, ports, workstationToken, operatorToken } = await createTokensAndDb();
  const handler = createCloudMainHandler({
    wxCloud: makeMockWxCloud(db),
    ports,
    adminJwtSecret: TEST_JWT_SECRET,
    adminPasscode: TEST_PASSCODE,
    env: {
      NODE_ENV: "production",
      WXTZ_ENV_STAGE: "prod",
      WXTZ_ADMIN_JWT_SECRET: TEST_JWT_SECRET,
      WXTZ_ADMIN_PASSCODE: TEST_PASSCODE,
    },
  });

  for (const [action, payload] of [
    ["cron.dailySettleAndReconcile", { forceFullScan: true }],
    ["cron.dispatchTick", {}],
  ] as const) {
    const httpWsRes = (await handler({
      httpMethod: "POST",
      path: "/wxtz-api",
      headers: { authorization: `Bearer ${workstationToken}` },
      body: JSON.stringify({ action, payload }),
    })) as { statusCode: number; body: string };
    const parsedWs = JSON.parse(httpWsRes.body) as { ok: boolean; code?: string };
    assert.equal(parsedWs.ok, false, `${action} over HTTP gateway must reject workstation deviceId JWT`);
    assert.equal(parsedWs.code, ERROR_CODES.FORBIDDEN, `${action} workstation JWT rejection code must be FORBIDDEN`);

    const httpOpRes = (await handler({
      httpMethod: "POST",
      path: "/wxtz-api",
      headers: { authorization: `Bearer ${operatorToken}` },
      body: JSON.stringify({ action, payload }),
    })) as { statusCode: number; body: string };
    const parsedOp = JSON.parse(httpOpRes.body) as { ok: boolean };
    assert.equal(parsedOp.ok, true, `${action} over HTTP gateway must still allow human operator admin JWT`);
  }

  const prevNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "test";
  try {
    for (const [action, payload] of [
      ["cron.dailySettleAndReconcile", { forceFullScan: true }],
      ["cron.dispatchTick", {}],
    ] as const) {
      const omittedRes = await dispatchCloudAction(
        {
          db,
          ports,
          adminJwtSecret: TEST_JWT_SECRET,
          adminPasscode: TEST_PASSCODE,
          nowUtcMs: NOW,
        },
        action,
        payload,
      );
      assert.equal(omittedRes.ok, false, `${action} must reject omitted invocationSource when NODE_ENV !== "production"`);
      if (!omittedRes.ok) {
        assert.equal(omittedRes.code, ERROR_CODES.FORBIDDEN);
      }

      const unknownSourceRes = await Reflect.apply(dispatchCloudAction, undefined, [
        {
          db,
          ports,
          adminJwtSecret: TEST_JWT_SECRET,
          adminPasscode: TEST_PASSCODE,
          invocationSource: "rogue_untrusted_caller",
          nowUtcMs: NOW,
        },
        action,
        payload,
      ]);
      assert.equal(unknownSourceRes.ok, false, `${action} must reject unknown invocationSource`);
      assert.equal((unknownSourceRes as { code?: string }).code, ERROR_CODES.FORBIDDEN);
    }
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
  }
});

test("T15b.2 (F-03 config): admin.setConfig rejects '__proto__', 'constructor', 'prototype', and '.' with VALIDATION_ERROR on both InMemoryDb and WxCloudDbAdapter", async () => {
  const { operatorToken, ports } = await createTokensAndDb();
  const memDb = new InMemoryDb();
  const wxDb = new WxCloudDbAdapter(createRawWxDatabase());

  for (const [dbLabel, db] of [
    ["InMemoryDb", memDb],
    ["WxCloudDbAdapter", wxDb],
  ] as const) {
    for (const badKey of ["__proto__", "constructor", "prototype", "."] as const) {
      const res = await dispatchCloudAction(
        {
          db,
          ports,
          invocationSource: "http_gateway",
          adminToken: operatorToken,
          adminJwtSecret: TEST_JWT_SECRET,
          adminPasscode: TEST_PASSCODE,
          nowUtcMs: NOW,
        },
        "admin.setConfig",
        { key: badKey, value: { smuggled: 1 } },
      );
      assert.equal(res.ok, false, `${dbLabel} admin.setConfig must reject key="${badKey}"`);
      if (!res.ok) {
        assert.equal(
          res.code,
          ERROR_CODES.VALIDATION_ERROR,
          `${dbLabel} admin.setConfig("${badKey}") must return VALIDATION_ERROR, got ${res.code}: ${res.message}`,
        );
      }
    }
  }
});

test("T15b.3 (F-04): admin.upsertWeaverProfile rejects stockBySku null values with VALIDATION_ERROR (preserving ready stock 3) and ActionPayloadSpec enforces exhaustive required keys", async () => {
  const { db, ports, operatorToken } = await createTokensAndDb();
  const ctx = {
    db,
    ports,
    invocationSource: "http_gateway" as const,
    adminToken: operatorToken,
    adminJwtSecret: TEST_JWT_SECRET,
    adminPasscode: TEST_PASSCODE,
    nowUtcMs: NOW,
  };
  const baseProfile = {
    userId: "usr_f04_weaver",
    phone: "13800138905",
    realName: "测试织女五",
    weaverNo: "ZJ26905",
    regionCode: "jzh",
    pool: "live",
    sendAddress: {
      province: "浙江省",
      city: "杭州市",
      district: "西湖区",
      detail: "文三路 4 号",
    },
  };

  const seedRes = await dispatchCloudAction(ctx, "admin.upsertWeaverProfile", {
    ...baseProfile,
    stockBySku: { "TZ-SASA-01": 3 },
  });
  assert.equal(seedRes.ok, true, `Expected initial upsertWeaverProfile to succeed: ${JSON.stringify(seedRes)}`);
  const stockBefore = await db.get<WeaverStockDoc>(
    COLLECTIONS.WEAVER_STOCK,
    weaverStockId("usr_f04_weaver", "TZ-SASA-01"),
  );
  assert.equal(stockBefore?.availableQty, 3);

  const nullStockRes = await dispatchCloudAction(ctx, "admin.upsertWeaverProfile", {
    ...baseProfile,
    stockBySku: { "TZ-SASA-01": null },
  });
  assert.equal(nullStockRes.ok, false, "admin.upsertWeaverProfile must reject stockBySku: { 'TZ-SASA-01': null }");
  if (!nullStockRes.ok) {
    assert.equal(nullStockRes.code, ERROR_CODES.VALIDATION_ERROR);
  }
  const stockAfter = await db.get<WeaverStockDoc>(
    COLLECTIONS.WEAVER_STOCK,
    weaverStockId("usr_f04_weaver", "TZ-SASA-01"),
  );
  assert.equal(stockAfter?.availableQty, 3, "Rejected null stockBySku payload must preserve existing ready stock 3");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-t15b-f04-"));
  try {
    fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(tmpDir, "node_modules"), "dir");
    const probePath = path.join(tmpDir, "probe_f04.ts");
    const tsconfigPath = path.join(tmpDir, "tsconfig.json");
    const validatorTypesAbs = path.join(ROOT, "packages/cloud/src/runtime/payloadValidatorTypes.ts");
    fs.writeFileSync(
      probePath,
      [
        'import type { CloudActionInput } from "@wxtz/shared";',
        `import type { ActionPayloadSpec } from ${JSON.stringify(validatorTypesAbs)};`,
        'export const badSpec: ActionPayloadSpec<CloudActionInput<"buyer.createOrder">> = {',
        '  fields: { productId: "string", receiverAddrId: "string", qty: "number", referrerCreatorId: "string", idempotencyKey: "string" },',
        '  required: ["productId"],',
        "};",
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      tsconfigPath,
      JSON.stringify({ extends: ROOT_TSCONFIG, files: [probePath] }, null, 2),
      "utf8",
    );
    const tscRes = spawnSync(process.execPath, [TSC_BIN, "-p", tsconfigPath, "--noEmit", "--pretty", "false"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.notEqual(
      tscRes.status,
      0,
      "Omitting required key 'receiverAddrId' from buyer.createOrder ActionPayloadSpec must fail tsc",
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("T15b.4 (F-05): p.nonExistentTypoField inside real route HOF wrappers (adminRead, auditedAdmin, auditedCall, withWeaver, withApproved, withBuyer, withReviewer, cronRoute) fails tsc", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-t15b-f05-"));
  try {
    fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(tmpDir, "node_modules"), "dir");
    const tmpCloudDir = path.join(tmpDir, "packages/cloud/src");
    const tmpRuntimeDir = path.join(tmpCloudDir, "runtime");
    const tmpRoutesDir = path.join(tmpRuntimeDir, "routes");
    fs.mkdirSync(tmpRoutesDir, { recursive: true });

    for (const sub of ["kit", "services", "ports"] as const) {
      fs.symlinkSync(path.join(ROOT, "packages/cloud/src", sub), path.join(tmpCloudDir, sub), "dir");
    }
    for (const f of fs.readdirSync(path.join(ROOT, "packages/cloud/src/runtime"), { withFileTypes: true })) {
      if (f.isFile()) {
        fs.symlinkSync(
          path.join(ROOT, "packages/cloud/src/runtime", f.name),
          path.join(tmpRuntimeDir, f.name),
        );
      }
    }
    for (const f of fs.readdirSync(ROUTES_DIR)) {
      fs.copyFileSync(path.join(ROUTES_DIR, f), path.join(tmpRoutesDir, f));
    }

    const eofProbes: ReadonlyArray<{
      readonly file: string;
      readonly tokens: readonly string[];
      readonly snippet: string;
    }> = [
      {
        file: "admin.ts",
        tokens: [
          "nonExistentTypoFieldAdminRead",
          "nonExistentTypoFieldAuditedAdmin",
          "nonExistentTypoFieldAuditedCall",
        ],
        snippet: [
          "",
          "const _probeAdmin = defineRoutes({",
          '  "admin.getConfig": adminRead(async (_rc, p) => { void p.nonExistentTypoFieldAdminRead; throw new Error("probe"); }),',
          '  "admin.setAlertWebhook": auditedAdmin("probe", async (_rc, p) => { void p.nonExistentTypoFieldAuditedAdmin; throw new Error("probe"); }),',
          '  "admin.holdPackage": auditedCall("probe", async (_rc, p) => { void p.nonExistentTypoFieldAuditedCall; throw new Error("probe"); }, () => ""),',
          "});",
          "void _probeAdmin;",
          "",
        ].join("\n"),
      },
      {
        file: "adminDispatch.ts",
        tokens: [
          "nonExistentTypoFieldDispatchRead",
          "nonExistentTypoFieldDispatchAdmin",
          "nonExistentTypoFieldDispatchCall",
        ],
        snippet: [
          "",
          "const _probeAdminDispatch = defineRoutes({",
          '  "admin.previewDouyinCsv": adminRead(async (_rc, p) => { void p.nonExistentTypoFieldDispatchRead; throw new Error("probe"); }),',
          '  "admin.commitDouyinCsv": auditedAdmin("probe", async (_rc, p) => { void p.nonExistentTypoFieldDispatchAdmin; throw new Error("probe"); }),',
          '  "admin.releaseAftersaleHold": auditedCall("probe", async (_rc, p) => { void p.nonExistentTypoFieldDispatchCall; throw new Error("probe"); }, () => ""),',
          "});",
          "void _probeAdminDispatch;",
          "",
        ].join("\n"),
      },
      {
        file: "adminHealth.ts",
        tokens: ["nonExistentTypoFieldHealthAudited"],
        snippet: [
          "",
          "const _probeAdminHealth = defineRoutes({",
          '  "admin.resolveDeadLetter": auditedAdmin("probe", async (_rc, p) => { void p.nonExistentTypoFieldHealthAudited; throw new Error("probe"); }),',
          "});",
          "void _probeAdminHealth;",
          "",
        ].join("\n"),
      },
      {
        file: "weaver.ts",
        tokens: ["nonExistentTypoFieldWithWeaver", "nonExistentTypoFieldWithApproved"],
        snippet: [
          "",
          "const _probeWeaver = defineRoutes({",
          '  "weaver.funnelStep1": withWeaver(async (_rc, p) => { void p.nonExistentTypoFieldWithWeaver; throw new Error("probe"); }),',
          '  "weaver.releaseOrder": withApproved(async (_rc, p) => { void p.nonExistentTypoFieldWithApproved; throw new Error("probe"); }),',
          "});",
          "void _probeWeaver;",
          "",
        ].join("\n"),
      },
      {
        file: "buyer.ts",
        tokens: ["nonExistentTypoFieldWithBuyer"],
        snippet: [
          "",
          "const _probeBuyer = defineRoutes({",
          '  "buyer.createOrder": withBuyer(async (_rc, p) => { void p.nonExistentTypoFieldWithBuyer; throw new Error("probe"); }),',
          "});",
          "void _probeBuyer;",
          "",
        ].join("\n"),
      },
      {
        file: "reviewer.ts",
        tokens: ["nonExistentTypoFieldWithReviewer"],
        snippet: [
          "",
          "const _probeReviewer = defineRoutes({",
          '  "reviewer.listPending": withReviewer(async (_rc, p) => { void p.nonExistentTypoFieldWithReviewer; throw new Error("probe"); }),',
          "});",
          "void _probeReviewer;",
          "",
        ].join("\n"),
      },
      {
        file: "system.ts",
        tokens: ["nonExistentTypoFieldCronRoute"],
        snippet: [
          "",
          "const _probeSystem = defineRoutes({",
          '  "cron.dispatchTick": cronRoute(async (_rc, p) => { void p.nonExistentTypoFieldCronRoute; throw new Error("probe"); }),',
          "});",
          "void _probeSystem;",
          "",
        ].join("\n"),
      },
    ];

    const expectedTokens: string[] = [];
    for (const item of eofProbes) {
      const targetPath = path.join(tmpRoutesDir, item.file);
      fs.appendFileSync(targetPath, item.snippet, "utf8");
      expectedTokens.push(...item.tokens);
    }

    const tsconfigPath = path.join(tmpDir, "tsconfig.json");
    fs.writeFileSync(
      tsconfigPath,
      JSON.stringify(
        {
          extends: ROOT_TSCONFIG,
          include: [path.join(tmpRoutesDir, "*.ts")],
        },
        null,
        2,
      ),
      "utf8",
    );

    const tscRes = spawnSync(process.execPath, [TSC_BIN, "-p", tsconfigPath, "--noEmit", "--pretty", "false"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    const out = `${tscRes.stdout ?? ""}\n${tscRes.stderr ?? ""}`;
    assert.notEqual(tscRes.status, 0, "Route HOF wrappers must not erase CloudActionInput<K> to Record<string, unknown>");
    for (const tok of expectedTokens) {
      assert.match(
        out,
        new RegExp(`TS2339.*${tok}`),
        `Expected TS2339 property-not-found error for ${tok}, got:\n${out}`,
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
