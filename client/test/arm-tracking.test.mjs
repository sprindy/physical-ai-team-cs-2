import { test } from "node:test";
import assert from "node:assert/strict";
import { drawArmTracker, trackedPose } from "../public/view.js";

const arm = {
  mode: "holding", sampleAgeMs: 100,
  tool: { points: [[38,0,62],[104,0,339],[235,15,236]], position: [235,15,236] },
};

test("arm tracker rejects stale, unavailable and malformed feedback", () => {
  assert.equal(trackedPose(arm, 2500), null);
  assert.equal(trackedPose({ ...arm, mode: "disconnected" }, 0), null);
  assert.equal(trackedPose({ ...arm, sampleAgeMs: null }, 0), null);
  assert.equal(trackedPose({ ...arm, tool: null }, 0), null);
  assert.equal(trackedPose({ ...arm, tool: { ...arm.tool, position: [null,0,0] } }, 0), null);
});

test("arm view draws live telemetry and clears the last pose on loss", () => {
  const calls = [];
  const ctx = new Proxy({}, { get: (_, key) => (...args) => calls.push([key,...args]) });
  const canvas = { getContext: () => ctx };
  assert.equal(drawArmTracker(canvas, arm, 0), "X 235  ·  Y 15  ·  Z 236");
  assert.ok(calls.some(([key]) => key === "arc"));
  calls.length = 0;
  assert.equal(drawArmTracker(canvas, null, 0), null);
  assert.deepEqual(calls.map(([key]) => key), ["fillRect","fillText"]);
});
