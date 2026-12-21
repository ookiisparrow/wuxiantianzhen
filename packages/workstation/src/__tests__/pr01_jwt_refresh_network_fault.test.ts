import assert from "node:assert/strict";
import http from "node:http";
import type net from "node:net";
import test from "node:test";
import { classifyWorkstationFault } from "@wxtz/shared";
import { classifyRiskOrAuthError } from "../engine/autopilotTypes.ts";
import { createHttpCloudClient, createSharedRefreshRunner } from "../server/cloudHttpClient.ts";
import { makeDeltaProbe, makeTransport, withWorkstationServer } from "./_helpers.ts";

async function withLoopbackServer<T>(
  handler: (req: http.IncomingMessage, body: Record<string, unknown>, res: http.ServerResponse) => void | Promise<void>,
  fn: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const server = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
      await handler(req, body, res);
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as net.AddressInfo;
  try {
    return await fn(`http://127.0.0.1:${addr.port}/wxtz-api`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("#21: createHttpCloudClient distinguishes transient network/5xx refresh faults from real auth rejection", async () => {
  let refreshBehavior: "drop" | "502" | "auth_rejected" = "drop";
  let token = "jwt_expired_12h";
  let deviceId = "dev_pr01_01";
  let refreshToken = "wxtzrt_pr01_valid";

  await withLoopbackServer(
    async (req, body, res) => {
      const action = String(body.action ?? "");
      if (action === "admin.refreshSession") {
        if (refreshBehavior === "drop") {
          req.socket.destroy();
          return;
        }
        if (refreshBehavior === "502") {
          res.writeHead(502, { "Content-Type": "text/plain" });
          res.end("502 Bad Gateway");
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, code: "FORBIDDEN", message: "设备免密续期凭证已过期或已吊销，请重新登录" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, code: "FORBIDDEN", message: "运营后台登录已过期，请重新登录" }));
    },
    async (endpoint) => {
      const client = createHttpCloudClient({
        getEndpoint: () => endpoint,
        getToken: () => token,
        getDeviceId: () => deviceId,
        getRefreshToken: () => refreshToken,
        runSharedRefreshSession: createSharedRefreshRunner(),
        onTokenRefreshed: (next) => {
          token = next.token;
          if (next.refreshToken) refreshToken = next.refreshToken;
          if (next.deviceId) deviceId = next.deviceId;
        },
      });

      // 1. Network disconnect (ECONNRESET / socket destroy) during refresh -> transient error WITHOUT authScope="cloud"
      refreshBehavior = "drop";
      let dropErr: (Error & { authScope?: string }) | undefined;
      try {
        await client.invoke("admin.workstationHeartbeat", { shopId: "D1" } as never);
      } catch (e) {
        dropErr = e as Error & { authScope?: string };
      }
      assert.ok(dropErr, "expected invoke to throw on dropped refresh");
      assert.equal(dropErr.authScope, undefined, "dropped refresh must NOT set authScope='cloud'");
      assert.match(dropErr.message, /\[CLOUD_REFRESH_TRANSIENT\]/);
      assert.equal(classifyWorkstationFault(dropErr).code, "TRANSIENT_OR_UNKNOWN");
      assert.equal(classifyRiskOrAuthError(dropErr), null);

      // 2. HTTP 502 during refresh -> transient error WITHOUT authScope="cloud"
      refreshBehavior = "502";
      let err502: (Error & { authScope?: string }) | undefined;
      try {
        await client.invoke("admin.workstationHeartbeat", { shopId: "D1" } as never);
      } catch (e) {
        err502 = e as Error & { authScope?: string };
      }
      assert.ok(err502, "expected invoke to throw on 502 refresh");
      assert.equal(err502.authScope, undefined, "502 refresh must NOT set authScope='cloud'");
      assert.match(err502.message, /\[CLOUD_REFRESH_TRANSIENT\]/);
      assert.equal(classifyWorkstationFault(err502).code, "TRANSIENT_OR_UNKNOWN");
      assert.equal(classifyRiskOrAuthError(err502), null);

      // 3. Explicit auth rejection during refresh -> MUST set authScope="cloud"
      refreshBehavior = "auth_rejected";
      let authErr: (Error & { authScope?: string }) | undefined;
      try {
        await client.invoke("admin.workstationHeartbeat", { shopId: "D1" } as never);
      } catch (e) {
        authErr = e as Error & { authScope?: string };
      }
      assert.ok(authErr, "expected invoke to throw on auth rejection");
      assert.equal(authErr.authScope, "cloud", "explicit refresh auth rejection MUST set authScope='cloud'");
      assert.deepEqual(classifyRiskOrAuthError(authErr), { kind: "auth_expired", source: "cloud" });

      // 4. Missing refresh credentials (skipped) -> MUST set authScope="cloud"
      deviceId = "";
      refreshToken = "";
      let skippedErr: (Error & { authScope?: string }) | undefined;
      try {
        await client.invoke("admin.workstationHeartbeat", { shopId: "D1" } as never);
      } catch (e) {
        skippedErr = e as Error & { authScope?: string };
      }
      assert.ok(skippedErr);
      assert.equal(skippedErr.authScope, "cloud", "expired JWT with no refresh credentials MUST set authScope='cloud'");
      assert.deepEqual(classifyRiskOrAuthError(skippedErr), { kind: "auth_expired", source: "cloud" });
    },
  );
});

test("#21: sendCloudHeartbeat retries transient refresh failures without tripping riskPaused(source='cloud') and recovers automatically", async () => {
  let activeJwt = "jwt_fresh_after_12h";
  let refreshMode: "502" | "drop" | "ok" | "revoked" = "502";
  let refreshAttempts = 0;

  await withLoopbackServer(
    async (req, body, res) => {
      const action = String(body.action ?? "");
      const sentToken = String(body.adminToken ?? "");
      if (action === "admin.refreshSession") {
        refreshAttempts++;
        if (refreshMode === "502") {
          res.writeHead(502, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, code: "INTERNAL_ERROR", message: "gateway temporarily unavailable" }));
          return;
        }
        if (refreshMode === "drop") {
          req.socket.destroy();
          return;
        }
        if (refreshMode === "revoked") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, code: "FORBIDDEN", message: "设备免密续期凭证已过期或已吊销，请重新登录" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, data: { token: activeJwt, refreshToken: "wxtzrt_rotated_2", deviceId: "dev_hb_01" } }));
        return;
      }
      if (sentToken !== activeJwt) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, code: "FORBIDDEN", message: "运营后台登录已过期，请重新登录" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, data: { ok: true, pendingCancelPickupCount: 0 } }));
    },
    async (cloudUrl) => {
      await withWorkstationServer(
        {
          transport: makeTransport({ runDeltaProbe: async () => makeDeltaProbe() }),
          initialConfig: {
            cloudEndpointUrl: cloudUrl,
            cloudAdminToken: "jwt_expired_0",
            deviceId: "dev_hb_01",
            deviceRefreshToken: "wxtzrt_initial_1",
          },
        },
        async ({ ws }) => {
          // Heartbeat 1: 502 on refresh -> fails transiently, must NOT trip riskPaused
          refreshMode = "502";
          assert.equal(await ws.engine.sendCloudHeartbeat(), false);
          assert.equal(ws.engine.getSnapshot().riskPaused, undefined, "502 during JWT refresh must NOT trip riskPaused");
          assert.equal(ws.engine.getConfig().deviceRefreshToken, "wxtzrt_initial_1");

          // Heartbeat 2: ECONNRESET on refresh -> fails transiently, must NOT trip riskPaused
          refreshMode = "drop";
          assert.equal(await ws.engine.sendCloudHeartbeat(), false);
          assert.equal(ws.engine.getSnapshot().riskPaused, undefined, "ECONNRESET during JWT refresh must NOT trip riskPaused");

          // Heartbeat 3: Network recovers -> refreshes JWT and succeeds automatically
          refreshMode = "ok";
          assert.equal(await ws.engine.sendCloudHeartbeat(), true);
          assert.equal(ws.engine.getSnapshot().riskPaused, undefined);
          assert.equal(ws.engine.getConfig().cloudAdminToken, activeJwt);
          assert.equal(ws.engine.getConfig().deviceRefreshToken, "wxtzrt_rotated_2");
          assert.equal(refreshAttempts, 3);

          // Heartbeat 4: Server rotates expected JWT and explicitly revokes device -> MUST trip riskPaused(source="cloud")
          activeJwt = "jwt_requires_relogin";
          refreshMode = "revoked";
          assert.equal(await ws.engine.sendCloudHeartbeat(), false);
          const paused = ws.engine.getSnapshot().riskPaused;
          assert.ok(paused, "explicit auth rejection during refresh MUST trip riskPaused");
          assert.equal(paused.kind, "auth_expired");
          assert.equal(paused.source, "cloud");
        },
      );
    },
  );
});
