import assert from "node:assert/strict";
import { test } from "node:test";
import { projectArm, projectJob } from "../lib/project.mjs";
import {
  cameraViews,
  describeArm,
  describeControl,
  describeJob,
  describeLaunch,
  describeLink,
  describeMission,
  describePrompt,
  drawOnMat,
  formatDuration,
  formatNumber,
  missionAdvice,
  missionProgress,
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

test("a mission's headline follows it from the first look to the end", () => {
  const mission = { name: "boxes-in", batch: true, mode: "live", to: "in" };
  const title = (fields) => describeMission({ ...mission, ...fields }).title;
  assert.equal(describeMission({ state: "idle" }).title, "Ready for a mission");
  assert.equal(title({ state: "running", stage: "observe", progress: null }), "Counting the boxes");
  const progress = { moved: 1, left: 1, total: 2, counts: { in: 1, out: 1 } };
  assert.equal(title({ state: "running", stage: "pick", progress }), "Picking up box 2 of 2");
  assert.match(describeMission({ ...mission, state: "running", stage: "pick", progress }).detail, /real arm/);
  assert.match(describeMission({ ...mission, mode: "simulation", state: "running", stage: "pick", progress }).detail, /Simulation/);
  assert.equal(
    title({ state: "running", stage: "carry", batch: false, progress: { moved: 0, left: 1 } }),
    "Carrying the box",
  );
  assert.equal(describeMission({ ...mission, state: "waiting", prompt: { kind: "drop" } }).level, "warn");

  const done = (result) => describeMission({ ...mission, state: "done", result: { to: "in", ...result } });
  assert.equal(done({ moved: 2, total: 2 }).level, "good");
  assert.match(done({ moved: 2, total: 2 }).detail, /Moved 2 boxes.*All 2 are on the arena/);
  assert.match(done({ moved: 0, total: 1 }).detail, /Nothing to move. All 1 box were already/);
  const error = { code: "missed", message: "The claw closed without a box in it.", holding: false };
  assert.deepEqual(
    [describeMission({ ...mission, state: "failed", error }).level, describeMission({ ...mission, state: "stopped", error }).level],
    ["bad", "warn"],
  );
  assert.match(done({ moved: 2, total: 2, }).detail + describeMission({ ...mission, state: "done", parked: true, result: { to: "in", moved: 2, total: 2 } }).detail, /parked with its motors off/);
  assert.equal(describeMission({ ...mission, name: "learn", state: "running", stage: "grip" }).title, "Learning the grip");
  assert.equal(describeMission({ ...mission, state: "running", stage: "park", progress }).title, "Parking the arm");
  assert.match(describeMission({ ...mission, name: "learn", state: "done", result: { places: 7 } }).detail, /7 places to look from/);
  assert.deepEqual(missionProgress({ progress }), { moved: 1, goal: 2, share: 0.5 });
  assert.equal(missionProgress({ progress: null }), null);
  assert.deepEqual([formatDuration(0), formatDuration(61_400), formatDuration(-5)], ["0:00", "1:01", "0:00"]);
});

test("a mission that ended early says what to do next, and whether a box is held", () => {
  const ended = (code, more = {}) =>
    missionAdvice({ state: "failed", mode: "live", error: { code, holding: false }, stop: null, ...more });
  assert.match(ended("missed"), /open the claw from the Commands tab/);
  assert.match(ended("forbidden"), /CONTROLLER_KEY/);
  assert.match(ended("uncertain"), /power cutoff/);
  assert.match(ended("paused"), /controller's terminal/);
  assert.match(ended("something new"), /Check the arm and the table/);
  assert.match(ended("declined", { error: { code: "declined", holding: true } }), /Support the box/);
  assert.match(ended("stopped", { state: "stopped" }), /resume/);
  assert.match(ended("stopped", { state: "stopped", stop: "unconfirmed" }), /power cutoff/);
  assert.match(ended("missed", { mode: "simulation" }), /^Simulation only/);
  assert.match(missionAdvice({ state: "done", mode: "live", error: null }), /Park it from this tab/);
  assert.equal(missionAdvice({ state: "done", mode: "live", error: null, parked: true }), "");
  assert.match(ended("power"), /Only one client can hold the robot/);
  assert.equal(missionAdvice({ state: "done", mode: "simulation", error: null }), "");
});

test("a question says what is being agreed to", () => {
  const start = describePrompt({ kind: "start", stops: 9, counts: { in: 1, out: 2 } }, { mode: "live" });
  assert.match(start.text, /counts 1 on the arena and 2 outside.*up to 9 places.*power cutoff/);
  assert.equal(start.yes, "Start");
  assert.match(describePrompt({ kind: "start", stops: 9, counts: null }, { mode: "live" }).text, /one box/);
  assert.match(start.text, /First the claw opens and the arm goes to its start position/);
  assert.equal(describePrompt({ kind: "claw" }, { mode: "live" }).yes, "Open it");
  const hold = describePrompt({ kind: "hold" }, { mode: "live", teaches: "hard" });
  assert.match(hold.title, /a box with something inside between the jaws/);
  assert.match(hold.text, /Nothing else moves/);
  assert.equal(describePrompt({ kind: "release" }, { mode: "live", teaches: "hard" }).no, "Keep it closed");
  assert.match(describePrompt({ kind: "learn", sweep: 45 }, { mode: "live" }).text, /under the open jaws.*turns 45° each way/);
  const drop = describePrompt({ kind: "drop", zone: "out" }, { mode: "live" });
  assert.match(drop.text, /fully outside the arena.*hides it/);
  assert.deepEqual([drop.yes, drop.no], ["Release", "Keep it closed"]);
});

test("a mission can start only with the control link and everything it needs", () => {
  const check = (ok, needs = "all") => ({ id: "x", label: "Overhead phone", ok, detail: "Not streaming.", needs });
  const control = (checks, more = {}) => ({ canSend: true, simulation: true, live: { checks }, ...more });
  const single = { batch: false };
  const batch = { batch: true };
  assert.match(describeLaunch(null, single, "simulation"), /Looking/);
  assert.match(describeLaunch(control([], { canSend: false }), single, "simulation"), /control link/);
  assert.equal(describeLaunch(control([check(false)]), batch, "simulation"), "", "a simulation needs no robot");
  assert.equal(describeLaunch(control([check(false)]), single, "live"), "Overhead phone: Not streaming.");
  assert.equal(describeLaunch(control([check(false, "batch")]), single, "live"), "");
  assert.match(describeLaunch(control([check(false, "batch")]), batch, "live"), /Not streaming/);
  assert.equal(describeLaunch(control([check(true)]), batch, "live"), "");
  assert.equal(describeLaunch(control([check(false)], { simulation: false }), single, "simulation"), "Not streaming.");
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
