import assert from "node:assert/strict";
import { test } from "node:test";
import { projectArm, projectJob } from "../lib/project.mjs";
import {
  cameraViews,
  projectBoxes,
  describeArm,
  describeControl,
  describeJob,
  describeLink,
  drawOnMat,
  formatNumber,
  phraseFor,
  placeInRange,
} from "../public/view.js";
import { createArm } from "./fake-robot.mjs";

const names = ["shoulder_pan", "elbow_flex"];
const arm = (overrides) => ({
  ...projectArm(createArm(overrides), names),
  sampleAgeMs: 20,
});
const status = (overrides) => ({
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
  assert.equal(titleOf({ mode: "faulted" }), "Faulted");
  assert.equal(titleOf({ mode: "disconnected" }), "Arm not responding");
  assert.equal(titleOf({ active_trip: "Too close" }), "Motion blocked");
  assert.equal(titleOf({ mode: "disabled", fault: "Hot" }), "Hardware fault");
  assert.equal(
    titleOf({
      mode: "disconnected",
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
  const fault = { ...arm({ mode: "faulted", fault: "Overload." }), sampleAgeMs: 4_000 };
  // RUA reports lost feedback as a fault, when the motors may well be on.
  assert.equal(
    describeArm(fault, status()).detail,
    "Overload. The motors may still be on. Inspect the arm before clearing the fault.",
  );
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
  assert.deepEqual(above, [[450, 450], [550, 400]]);
  assert.deepEqual(side, [[450, 1450], [550, 1250]]);
});

test("jobs report their progress or why they stopped", () => {
  const run = (phase) => ({ run: projectJob({ phase, requested_steps: [1, 2, 3] }) });
  assert.equal(describeJob(run({ state: "running", step: 1 })), "Running, step 2 of 3");
  assert.equal(describeJob(run({ state: "completed" })), "Completed");
  assert.equal(
    describeJob(run({ state: "stopped", failure: { step: 0, detail: "Blocked" } })),
    "Stopped, step 1 of 3. Blocked",
  );
  const interactive = projectJob({ phase: { state: "running", step: 0 }, requested_steps: [] });
  assert.equal(describeJob({ run: interactive }), "Running");
  assert.equal(describeJob({ run: null }), "None yet");
  assert.equal(describeJob(null), "Unknown");
});

test("the Commands tab says whether the real arm can move", () => {
  const text = (control) => describeControl(control).text;
  const live = (state) => text({ mode: "live", state, canSend: true });
  assert.match(live("ready"), /^Live\. .*real arm/);
  assert.match(live("off"), /isn't enabled/);
  assert.match(live("paused"), /type resume/);
  assert.match(live("silent"), /power cutoff/);
  assert.match(text({ mode: "dry", state: "ready", canSend: true }), /nothing moves/);
  assert.match(text({ mode: "live", canSend: false }), /control link/);
  assert.match(text({ mode: null, canSend: true }), /isn't running/);
});

test("a command is sent with its value and unit, or on its own", () => {
  const lift = { name: "lift", input: { min: 5, max: 30, default: 30, unit: "mm" } };
  assert.equal(phraseFor(lift, "20"), "lift 20 mm");
  assert.equal(phraseFor({ name: "open", input: null }, ""), "open");
});

test("overhead and wrist lead the camera grid regardless of connection order", () => {
  const cameras = [
    { name: "side" },
    { name: "host5_arm17_wrist", available: true },
    { name: "overhead", available: false },
  ];
  assert.deepEqual(cameraViews(cameras), [cameras[2], cameras[1], cameras[0]]);
  assert.deepEqual(cameraViews(cameras.slice(0, 2)), [cameras[1], cameras[0]]);
  assert.deepEqual(cameraViews([]), []);
});

test("the five reference cartons stay in frame through a full orbit", () => {
  for (let angle = -180; angle <= 180; angle += 5) {
    const { boxes } = projectBoxes(angle);
    assert.equal(boxes.length, 5);
    assert.deepEqual(boxes.filter((box) => box.flat).map((box) => box.id), [5]);
    for (const box of boxes) {
      for (const [x, y] of [...box.base, ...box.top])
        assert.ok(x > 0 && x < 1000 && y > 0 && y < 680);
    }
  }
});
