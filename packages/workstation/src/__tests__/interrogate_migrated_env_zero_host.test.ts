import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { createWorkstationServer } from "../server.ts";

test("env WXTZ_CLOUD_API_URL=http://0.0.0.0:<port> blocks live full_auto dispatch and POST /api/workstation/config rejects 0.0.0.0", async () => {
  const seenActions: string[] = [];
  const localDb = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += String(chunk);
    });
    req.on("end", () => {
      try {
        const parsed = JSON.parse(body) as { action?: string };
        if (parsed.action) seenActions.push(parsed.action);
      } catch {
        // Ignore non-JSON bodies from test probes.
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true, data: { groups: [] } }));
    });
  });

  await new Promise<void>((resolve) => localDb.listen(0, "127.0.0.1", resolve));
  const addr = localDb.address();
  assert.ok(addr && typeof addr !== "string");
  const zeroHostUrl = `http://0.0.0.0:${addr.port}/wxtz-api`;
  const prevEnv = process.env.WXTZ_CLOUD_API_URL;
  process.env.WXTZ_CLOUD_API_URL = zeroHostUrl;

  const denyWrite = async () => {
    throw new Error("transport write must never be reached");
  };
  const ws = createWorkstationServer({
    statePath: null,
    queuePath: null,
    dispatchCheckpointPath: null,
    incidentsDir: null,
    doudianOrigin: "https://fxg.jinritemai.com",
    initialConfig: { cloudAdminToken: "test-token" },
    transport: {
      async capturePassiveJson({ pageUrl }) {
        return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, responses: [] };
      },
      executeOnlinePostGroup: denyWrite,
      executeCloneListing: denyWrite,
      executeStockDrawerUpdate: denyWrite,
      cancelOnlinePostPickup: denyWrite,
      executeAddressModalPrefill: denyWrite,
    },
  });
  await new Promise<void>((resolve) => ws.server.listen(0, "127.0.0.1", resolve));
  const wsAddr = ws.server.address();
  assert.ok(wsAddr && typeof wsAddr !== "string");

  try {
    assert.equal(ws.engine.getConfig().cloudEndpointUrl, zeroHostUrl);
    await assert.rejects(
      () => ws.engine.executeDispatchWave({ mode: "full_auto" }),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/,
    );
    assert.deepEqual(seenActions, [], "local DB must not be queried during blocked live dispatch wave");

    const cfgRes = await fetch(`http://127.0.0.1:${wsAddr.port}/api/workstation/config`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Workstation-Token": ws.workstationToken,
      },
      body: JSON.stringify({ cloudEndpointUrl: zeroHostUrl }),
    });
    assert.equal(cfgRes.status, 400);
    const cfgBody = (await cfgRes.json()) as { ok?: boolean; code?: string };
    assert.equal(cfgBody.ok, false);
    assert.equal(cfgBody.code, "VALIDATION_ERROR");
  } finally {
    if (prevEnv === undefined) delete process.env.WXTZ_CLOUD_API_URL;
    else process.env.WXTZ_CLOUD_API_URL = prevEnv;
    await ws.closeTransport();
    await new Promise<void>((resolve) => ws.server.close(() => resolve()));
    await new Promise<void>((resolve) => localDb.close(() => resolve()));
  }
});
