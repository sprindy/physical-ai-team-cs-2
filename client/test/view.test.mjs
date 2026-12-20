import assert from "node:assert/strict";
import { test } from "node:test";
import { projectArm, projectJob } from "../lib/project.mjs";
import {
  describeArm,
  describeJob,
  describeLink,
  drawOnMat,
  formatNumber,
  placeInRange,
} from "../public/view.js";
import { createArm } from "./fake-robot.mjs";

const names = ["shoulder_pan", "elbow_flex"];
const arm = (overrides) => ({
  ...projectArm(createArm(overrides), names),
  sampleAgeMs: 20,
});
const status = (overrides) => ({
  staleArms: [],
  controller: { phase: "online", reason: null },
  session: { state: "active", clients: ["ana@laptop"] },
  ...overrides,
});
const titleOf = (overrides, statusOverrides) =>
  describeArm(arm(overrides), status(statusOverrides)).title;

test("each arm state gets its own headline", () => {
  assert.equal(titleOf({}), "Holding position");
  assert.equal(titleOf({ mode: "moving" }), "Moving");
  assert.equal(titleOf({ mode: "disabled" }), "Motors off");
  assert.equal(titleOf({ mode: "faulted" }), "Faulted, motors off");
  assert.equal(titleOf({ mode: "disconnected" }), "Arm not responding");
  assert.equal(titleOf({ active_trip: "Too close" }), "Motion blocked");
  assert.equal(
    titleOf({
      mode: "disabled",
      interlocks: [{ kind: "recovery_approval_required", motors: [] }],
    }),
    "Waiting for recovery approval",
  );
  assert.equal(titleOf({ mode: "brand_new" }), "Brand new");
});

test("a powered arm with nobody connected is a warning", () => {
  const empty = { session: { state: "ended", clients: [] } };
  assert.equal(titleOf({}, empty), "Holding, nobody connected");
  assert.equal(titleOf({}, { session: null }), "Holding position");
});

test("old feedback is flagged, but never hides a fault", () => {
  const old = { ...arm({}), sampleAgeMs: 4_000 };
  assert.equal(describeArm(old, status()).title, "No fresh feedback");
  assert.equal(titleOf({}, { staleArms: ["left-arm"] }), "No fresh feedback");
  const fault = { ...arm({ mode: "faulted", fault: "Overload." }), sampleAgeMs: 4_000 };
  assert.match(describeArm(fault, status()).detail, /^Overload\./);
});

test("page-wide problems come before arm states", () => {
  const ok = { connected: true, refused: false, telemetry: { error: null }, status: status() };
  assert.equal(describeLink(ok), null);
  assert.equal(describeLink({ ...ok, connected: false }).title, "Dashboard disconnected");
  assert.equal(
    describeLink({ ...ok, connected: false, refused: true }).title,
    "This link needs its access key",
  );
  assert.equal(describeLink({ ...ok, telemetry: { error: "Down" } }).detail, "Down");
  const offline = status({ controller: { phase: "unavailable", reason: "Unplugged" } });
  assert.equal(describeLink({ ...ok, status: offline }).detail, "Unplugged");
});

test("angles are placed within the joint's range", () => {
  assert.deepEqual(placeInRange(0, [-90, 90]), { share: 0.5, outside: false });
  assert.deepEqual(placeInRange(-95, [-90, 90]), { share: 0, outside: true });
  assert.equal(placeInRange(null, [-90, 90]), null);
  assert.equal(placeInRange(10, undefined), null);
});

test("numbers never read as minus zero", () => {
  assert.equal(formatNumber(-0.04), "0.0");
  assert.equal(formatNumber(-1.25, 0), "\u22121");
  assert.equal(formatNumber(null), "No data");
});

test("the mat keeps forward to the right, left up and height up", () => {
  const { above, side } = drawOnMat([
    [0, 0, 0],
    [100, 50, 200],
  ]);
  assert.deepEqual(above, [[200, 250], [300, 200]]);
  assert.deepEqual(side, [[200, 1000], [300, 800]]);
});

test("jobs report their progress or why they stopped", () => {
  const run = (phase) => ({ run: projectJob({ phase, requested_steps: [1, 2, 3] }) });
  assert.equal(describeJob(run({ state: "running", step: 1 })), "Running, step 2 of 3");
  assert.equal(describeJob(run({ state: "completed" })), "Completed");
  assert.equal(
    describeJob(run({ state: "stopped", failure: { step: 0, detail: "Blocked" } })),
    "Stopped, step 1 of 3. Blocked",
  );
  assert.equal(describeJob({ run: null }), "None yet");
  assert.equal(describeJob(null), "Unknown");
});
