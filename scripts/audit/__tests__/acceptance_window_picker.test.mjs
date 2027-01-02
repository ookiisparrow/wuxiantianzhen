import assert from "node:assert/strict";
import test from "node:test";
import { rankMpDevtoolsWindows } from "../../acceptance/runtimeAndDrivers.ts";

test("rankMpDevtoolsWindows prefers larger main mp-weaver window over earlier phantom window", () => {
  const ranked = rankMpDevtoolsWindows([
    {
      window_id: 21826,
      title: "wxtz-mp-weaver",
      is_on_screen: true,
      bounds: { x: 100, y: 100, width: 594, height: 798 },
    },
    {
      window_id: 19966,
      title: "wxtz-mp-weaver",
      is_on_screen: true,
      bounds: { x: 0, y: 25, width: 1250, height: 813 },
    },
  ]);

  assert.equal(ranked.length, 2);
  assert.equal(ranked[0]?.windowId, 19966);
  assert.equal(ranked[1]?.windowId, 21826);
});

test("rankMpDevtoolsWindows prefers on-screen window over larger off-screen window and tie-breaks by window_id", () => {
  const ranked = rankMpDevtoolsWindows([
    {
      window_id: 100,
      title: "wxtz-mp-weaver",
      is_on_screen: false,
      bounds: { x: 0, y: 0, width: 1600, height: 1000 },
    },
    {
      window_id: 300,
      title: "wxtz-mp-weaver",
      is_on_screen: true,
      bounds: { x: 0, y: 0, width: 1200, height: 800 },
    },
    {
      window_id: 200,
      title: "wxtz-mp-weaver",
      is_on_screen: true,
      bounds: { x: 0, y: 0, width: 1200, height: 800 },
    },
    {
      window_id: 400,
      title: "wxtz-mp-buyer",
      is_on_screen: true,
      bounds: { x: 0, y: 0, width: 1400, height: 900 },
    },
    {
      window_id: 500,
      title: "wxtz-mp-weaver",
      is_on_screen: true,
      bounds: { x: 0, y: 0, width: 0, height: 800 },
    },
    {
      window_id: "bad",
      title: "wxtz-mp-weaver",
      is_on_screen: true,
      bounds: { x: 0, y: 0, width: 1200, height: 800 },
    },
  ]);

  assert.deepEqual(
    ranked.map((w) => w.windowId),
    [200, 300, 100],
  );
});
