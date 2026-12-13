import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createMockExternalPorts } from "../index.ts";
import { asFen } from "@wxtz/shared";

const CLOUD_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVICES_DIR = path.join(CLOUD_SRC, "services");
function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkTsFiles(full));
    else if (e.isFile() && e.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

function serviceDomainKey(absFile: string): string {
  const rel = path.relative(SERVICES_DIR, absFile);
  const first = rel.split(path.sep)[0] ?? "";
  return first.replace(/\.ts$/, "");
}

test("Modularity architecture guard: zero relative cross-package imports and zero horizontal service-to-service imports", () => {
  for (const file of walkTsFiles(CLOUD_SRC).filter((f) => !f.endsWith("modularity.test.ts"))) {
    assert.equal(/from\s+["'](?:\.\.\/)+shared\//.test(fs.readFileSync(file, "utf8")), false, `${path.relative(CLOUD_SRC, file)} must import from "@wxtz/shared", not relative ../shared/*`);
  }
  const serviceFiles = walkTsFiles(SERVICES_DIR);
  assert.ok(serviceFiles.length >= 6);
  for (const file of serviceFiles) {
    const myDomain = serviceDomainKey(file);
    const src = fs.readFileSync(file, "utf8");
    for (const m of src.matchAll(/from\s+["'](\.\.?\/[^"']+)["']/g)) {
      const spec = m[1] ?? "";
      const target = path.resolve(path.dirname(file), spec);
      if (!target.startsWith(SERVICES_DIR + path.sep)) continue;
      const targetDomain = serviceDomainKey(target);
      assert.equal(
        targetDomain,
        myDomain,
        `Service ${path.relative(SERVICES_DIR, file)} must not horizontally import service ${path.relative(SERVICES_DIR, target)}; push shared primitives to kit/ or @wxtz/shared`,
      );
    }
  }
});

test("External hexagonal ports work cleanly with mock adapter", async () => {
  const ports = createMockExternalPorts();
  const prepay = await ports.payment.createJsapiPrepay({ mchId: "MCH_01", outTradeNo: "OUT_1", buyerOpenid: "oid_1", amountFen: asFen(5800), description: "天真宝宝挂件" });
  const pickup = await ports.logistics.scheduleDoorstepPickup({
    packageId: "pkg_1", privacyWaybill: true,
    sender: { contactName: "林织女", contactPhone: "13600002222", province: "浙江省", city: "杭州市", district: "余杭区", detail: "良渚18号" },
    receiver: { contactName: "陈买家", contactPhone: "13933334444", province: "上海市", city: "上海市", district: "徐汇区", detail: "淮海中路99号" },
  });
  assert.deepEqual([prepay.prepayId, pickup.taskId, ports.logs.prepays.length, ports.logs.pickups.length], ["prepay_OUT_1", "kd100_pkg_1", 1, 1]);
});