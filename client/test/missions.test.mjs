import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { afterEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createApp } from "../lib/app.mjs";
import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMissions, loadToolkit, MISSIONS } from "../lib/missions.mjs";
import { createInterpreter } from "../lib/voice.mjs";
import { batchScene, handScene } from "../../cmds/simulation.js";
import { createWorld, onPad } from "../../tasks/test/world.js";

const closing = [];
afterEach(async () => {
  for (const close of closing.splice(0)) await close();
});

/** Collects every state a mission goes through. */
function follow(missions) {
  const states = [];
  missions.subscribe((_, state) => states.push(state));
  return {
    states,
    async until(matches) {
      for (let tries = 0; tries < 1500; tries++) {
        const found = states.find(matches);
        if (found) return found;
        await sleep(5);
      }
      throw new Error(`Never happened. Last: ${JSON.stringify(states.at(-1))}`);
    },
    ended: () => follow.ended(states),
  };
}
const over = ({ state }) => ["done", "failed", "stopped"].includes(state);

// A controller may really be running on this computer. fetch refuses this port
// itself, so a test without its own controller contacts nothing.
const NOWHERE = "http://127.0.0.1:9";
const rehearsal = (options) => createMissions({ controllerUrl: NOWHERE, ...options });

/** The simulator's world, with the scene a test wants in place of a fresh one. */
const withWorld = (world) => async () => ({ ...(await loadToolkit()), simulate: () => world });

/** Answers like ../controller's HTTP API, moving a simulated arm. */
async function startController(world, { key = "the-control-key-0", mode = "live" } = {}) {
  const controller = {
    key,
    operatorKey: "the-operator-key-0",
    moves: 0,
    stops: 0,
    state: "ready",
    reason: "Stopped by operator.",
    requests: new Map(),
  };
  const server = createServer(async (request, response) => {
    const send = (status, value) =>
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    const { pathname } = new URL(request.url, "http://controller");
    const id = /^\/v1\/requests\/(.+)$/.exec(pathname)?.[1];
    if (pathname === "/v1/state")
      return send(200, {
        mode,
        robot: "robot-1",
        ...(await world.arm.state()),
        state: controller.state,
        reason: controller.state === "paused" ? controller.reason : null,
        pause: controller.state === "paused" ? { id: "pause-1", reason: controller.reason } : null,
      });
    if (pathname === "/v1/stop") {
      controller.stops++;
      return send(200, { mode, message: "Stop confirmed." });
    }
    if (id) return send(200, controller.requests.get(id));
    let body = "";
    for await (const chunk of request) body += chunk;
    const power = /^\/v1\/(enable|resume|park)$/.exec(pathname)?.[1];
    if (power) {
      if (request.headers["x-operator-key"] !== controller.operatorKey)
        return send(403, { error: { code: "forbidden", message: "This needs a valid x-operator-key header." } });
      const asked = JSON.parse(body);
      const entry = { id: asked.id, kind: power, state: "done", result: `${power} done` };
      if (power === "enable" && controller.state !== "off")
        Object.assign(entry, { state: "failed", error: { code: "refused", message: "The motors are already on." } });
      else if (power === "resume" && asked.pause !== "pause-1")
        Object.assign(entry, { state: "failed", error: { code: "conflict", message: "The arm is not paused." } });
      else controller.state = power === "park" ? "off" : "ready";
      controller.requests.set(asked.id, entry);
      return send(202, { mode, ...entry });
    }
    if (request.headers["x-control-key"] !== key)
      return send(403, { error: { code: "forbidden", message: "This needs a valid x-control-key header." } });
    const wanted = JSON.parse(body);
    if (!Array.isArray(wanted.steps))
      return send(400, { error: { code: "invalid", message: "Give either steps or a phrase." } });
    controller.moves++;
    const entry = { id: wanted.id, state: "done", result: await world.arm.move(wanted.steps) };
    controller.requests.set(wanted.id, entry);
    send(202, { mode, ...entry });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  controller.url = `http://127.0.0.1:${server.address().port}`;
  closing.push(() => {
    server.close();
    server.closeAllConnections();
  });
  return controller;
}

/** A dashboard whose cameras and taught poses are the simulated world's. */
function liveMissions(world, controller, options = {}) {
  return createMissions({
    api: {},
    robot: { id: "robot-1" },
    listCameras: () => ["wrist", "overhead"].map((name) => ({ name, available: true })),
    controllerUrl: controller.url,
    controllerKey: controller.key,
    inspectEveryMs: 0,
    toolkit: async () => ({
      ...(await loadToolkit()),
      readSetup: async () => world.setup,
      openCameras: async () => ({ names: { wrist: "wrist", overhead: "overhead" }, ...world.cameras }),
    }),
    ...options,
  });
}

test("a simulated mission runs every step to a verified end", async () => {
  const missions = rehearsal({ simStepMs: 0 });
  const { states, until } = follow(missions);
  assert.equal(states[0].state, "idle");
  const started = missions.start({ mission: "boxes-in", mode: "simulation" });
  assert.equal(started.state, "starting");
  assert.equal(started.askDrop, false);

  const done = await until(over);
  assert.equal(done.state, "done");
  assert.deepEqual(done.result, {
    outcome: "complete", from: "out", to: "in", moved: 2, total: 2, counts: { in: 2, out: 0 },
  });
  assert.deepEqual(done.progress, { moved: 2, left: 0, total: 2, counts: { in: 2, out: 0 } });
  const stages = states.map(({ stage }) => stage).filter((stage, i, all) => stage && stage !== all[i - 1]);
  const lap = ["observe", "align", "pick", "carry", "place", "verify"];
  assert.deepEqual(stages, [...lap, ...lap]);
  assert.match(done.log[0].text, /Simulation only/);
  assert.equal(done.log.at(-1).text, "Done.");
  assert.equal(done.history[0].state, "done");
  assert.equal(states.some(({ prompt }) => prompt), false, "a simulation asks nothing unless told to");

  // The last picture stays up until the mission is dismissed.
  for (const camera of ["overhead", "wrist"]) {
    const { id, jpeg } = await missions.frame(camera, null);
    assert.deepEqual([...jpeg.subarray(0, 2)], [0xff, 0xd8]);
    assert.ok(Number(id) > 0);
  }
  assert.equal(missions.dismiss().state, "idle");
  assert.equal(await missions.frame("overhead", null), null);
  assert.equal(missions.dismiss().history.length, 1);
});

test("one box reports its own progress", async () => {
  const missions = rehearsal({ simStepMs: 0 });
  const { until } = follow(missions);
  assert.deepEqual(missions.start({ mission: "box-out", mode: "simulation" }).progress, {
    moved: 0, left: 1, total: null, counts: null,
  });
  const done = await until(over);
  assert.equal(done.state, "done");
  assert.deepEqual(done.progress, { moved: 1, left: 0, total: 1, counts: { in: 0, out: 1 } });
});

test("only one mission runs, and a repeated request doesn't start another", async () => {
  const missions = rehearsal({ simStepMs: 2 });
  const { until } = follow(missions);
  const first = missions.start({ mission: "box-in", mode: "simulation", id: "one" });
  assert.equal(missions.start({ mission: "box-in", mode: "simulation", id: "one" }).id, first.id);
  assert.throws(() => missions.start({ mission: "box-out", mode: "simulation" }), { status: 409 });
  assert.throws(() => missions.dismiss(), { status: 409 });
  for (const wrong of [
    { mission: "dance" },
    { mission: "box-in", mode: "real" },
    { mission: "box-in", mode: "live", minutes: 99 },
    { mission: "box-in", mode: "live", askDrop: "no" },
  ])
    assert.throws(() => missions.start({ mode: "simulation", ...wrong }), { status: 400 });
  await until(over);
  assert.equal(missions.isActive(), false);
});

test("a stop ends the mission where it is and never starts another pickup", async () => {
  const world = batchScene(true);
  const missions = rehearsal({ simStepMs: 5, toolkit: withWorld(world) });
  const { until } = follow(missions);
  missions.start({ mission: "boxes-out", mode: "simulation" });
  await until(({ stage }) => stage === "carry");
  const stopping = await missions.stop("Stopped by a test.");
  assert.equal(stopping.stop, "confirmed");
  const stopped = await until(over);
  assert.equal(stopped.state, "stopped");
  assert.deepEqual(stopped.error, {
    code: "stopped", message: "Stopped. The claw may still hold a box.", holding: true,
  });
  assert.equal(world.stops, 1);
  assert.equal(world.moves.filter((step) => step.gripper === 0).length, 1);
  assert.ok(stopped.log.some(({ text }) => text === "Stopped by a test."));
  assert.equal((await missions.stop()).state, "stopped", "stopping twice is harmless");
});

test("a failed grasp ends the mission with its reason, and nothing is retried", async () => {
  const world = batchScene(false);
  world.slippery = true;
  const missions = rehearsal({ simStepMs: 0, toolkit: withWorld(world) });
  const { until } = follow(missions);
  missions.start({ mission: "boxes-in", mode: "simulation" });
  const failed = await until(over);
  assert.equal(failed.state, "failed");
  assert.equal(failed.error.code, "missed");
  assert.equal(failed.error.holding, false);
  assert.equal(failed.stage, "pick", "the page can show where it went wrong");
  assert.equal(failed.progress.moved, 0);
  assert.equal(world.moves.filter((step) => step.gripper === 0).length, 1);
  assert.equal(failed.history[0].text, failed.error.message);
});

test("a drop waits for a yes, and silence or a no keeps the claw closed", async () => {
  for (const reply of [false, null]) {
    const world = batchScene(false);
    const missions = rehearsal({ simStepMs: 0, promptMs: 60, toolkit: withWorld(world) });
    const { until } = follow(missions);
    missions.start({ mission: "boxes-in", mode: "simulation", askDrop: true });
    const { prompt } = await until(({ state }) => state === "waiting");
    assert.equal(prompt.kind, "drop");
    assert.equal(prompt.zone, "in");
    assert.throws(() => missions.answer({ prompt: "another", yes: true }), { status: 409 });
    assert.throws(() => missions.answer({ prompt: prompt.id, yes: "yes" }), { status: 400 });
    if (reply !== null) missions.answer({ prompt: prompt.id, yes: reply });
    const failed = await until(over);
    assert.equal(failed.error.code, "declined");
    assert.equal(failed.error.holding, true);
    assert.equal(failed.prompt, null);
    assert.ok(failed.log.some(({ text }) => text === (reply === null ? "Nobody answered in time." : "Declined.")));
    assert.equal(world.moves.some((step) => step.gripper === 1), false);
  }
});

test("a live mission lists what it still needs and moves nothing without it", async () => {
  const missions = createMissions({
    api: null,
    controllerUrl: NOWHERE,
    setupFile: "/nowhere/setup.json",
    inspectEveryMs: 0,
  });
  const { live, simulation, missions: offered } = await missions.list();
  assert.equal(simulation, true);
  assert.equal(live.ok, false);
  assert.deepEqual(
    offered.map(({ name }) => name),
    ["hazards-in", "box-check", "boxes-in", "boxes-out", "box-in", "box-out"],
  );
  // Sorting waits for both kinds of box to be taught. Moving boxes doesn't.
  const unfelt = live.checks.find(({ id }) => id === "feel");
  assert.deepEqual([unfelt.ok, unfelt.needs], [false, "feel"]);
  assert.match(unfelt.detail, /an empty box and a box with something inside/);
  const failing = Object.fromEntries(live.checks.filter(({ ok }) => !ok).map(({ id, detail }) => [id, detail]));
  assert.match(failing.controller, /npm run live/);
  assert.match(failing.key, /CONTROLLER_KEY/);
  const unlearned = live.checks.find(({ id }) => id === "setup");
  assert.deepEqual([unlearned.ok, /The first mission does that first/.test(unlearned.detail)], [true, true]);
  assert.match(failing.wrist, /cameras/);

  const { until } = follow(missions);
  missions.start({ mission: "box-in", mode: "live" });
  const failed = await until(over);
  assert.equal(failed.error.code, "preflight");
  assert.match(failed.error.message, /^Arm controller: /);
});

test("a controller that holds its port without answering is told from one that isn't running", async () => {
  // Like a controller that was suspended: connections open and are then dropped.
  const hung = createServer((request, response) => response.socket.destroy());
  await new Promise((resolve) => hung.listen(0, "127.0.0.1", resolve));
  closing.push(() => hung.close());
  const stuck = createMissions({ controllerUrl: `http://127.0.0.1:${hung.address().port}`, inspectEveryMs: 0 });
  const controller = async (missions) =>
    (await missions.list()).live.checks.find(({ id }) => id === "controller").detail;
  assert.match(await controller(stuck), /holds .* but doesn't answer.*End that process/);
  assert.match(await controller(rehearsal({ inspectEveryMs: 0 })), /^Not running\. Start it/);
  await stuck.setKey("a-key-nobody-can-check");
});

test("a practice controller, a paused arm or a closed claw holds a live mission back", async () => {
  const world = batchScene(false);
  const practice = await startController(world, { mode: "dry" });
  const { live } = await liveMissions(world, practice).list();
  assert.match(live.checks.find(({ id }) => id === "controller").detail, /practice mode/);

  const controller = await startController(world);
  const missions = liveMissions(world, controller);
  assert.equal((await missions.list()).live.ok, true);
  controller.state = "paused";
  const paused = (await missions.list()).live;
  assert.equal(paused.ok, false);
  assert.match(paused.checks.find(({ id }) => id === "arm").detail, /resume/);
  controller.state = "ready";
  world.drop();
  const claw = (await missions.list()).live.checks.find(({ id }) => id === "claw");
  assert.deepEqual([claw.ok, claw.detail], [true, "Closed. A mission opens it when it starts."]);

  // The phone gone, or two arm cameras with nothing to choose between them.
  const camera = (name, available = true) => ({ name, available });
  const blind = liveMissions(world, controller, { listCameras: () => [camera("wrist"), camera("overhead", false)] });
  const { live: single } = await blind.list();
  assert.deepEqual([single.ok, single.batch], [true, false], "one box at a time needs no phone");
  assert.equal(single.checks.find(({ id }) => id === "overhead").needs, "batch");
  const twins = liveMissions(world, controller, { listCameras: () => [camera("left_wrist"), camera("right_wrist")] });
  assert.match((await twins.list()).live.checks.find(({ id }) => id === "wrist").detail, /Several arm cameras/);
});

test("a live mission asks before moving and before each drop, then verifies the count", async () => {
  const world = batchScene(false);
  const controller = await startController(world);
  const missions = liveMissions(world, controller);
  const { states, until } = follow(missions);
  assert.equal(missions.start({ mission: "boxes-in", mode: "live" }).askDrop, true);

  const { prompt } = await until(({ prompt }) => prompt?.kind === "start");
  assert.deepEqual(prompt.counts, { in: 0, out: 2 });
  assert.ok(prompt.leftMs > 0);
  assert.equal(controller.moves, 0, "nothing moves before the first yes");
  missions.answer({ prompt: prompt.id, yes: true });
  for (let drops = 0; drops < 2; drops++) {
    const asked = await until(({ prompt }) => prompt?.kind === "drop" && !states.seen?.has(prompt.id));
    (states.seen ??= new Set()).add(asked.prompt.id);
    missions.answer({ prompt: asked.prompt.id, yes: true });
  }
  const done = await until(over);
  assert.equal(done.state, "done", done.error?.message);
  assert.equal(done.result.moved, 2);
  assert.ok(world.boxes.every(onPad));
  assert.ok(controller.moves > 20, "every move went through the controller");
  assert.equal(controller.stops, 0);
});

test("a wrong control key fails the first move and stops there", async () => {
  const world = batchScene(false);
  const controller = await startController(world);
  const missions = liveMissions(world, controller, { controllerKey: "not-the-right-key" });
  const { until } = follow(missions);
  missions.start({ mission: "boxes-in", mode: "live", askDrop: false });
  const { prompt } = await until(({ prompt }) => prompt);
  missions.answer({ prompt: prompt.id, yes: true });
  const failed = await until(over);
  assert.equal(failed.error.code, "forbidden");
  assert.deepEqual(world.moves, []);
});

test("a pasted control key is checked before it is used, without moving anything", async () => {
  const world = batchScene(false);
  const controller = await startController(world);
  const missions = liveMissions(world, controller, { controllerKey: "" });
  const check = async () => (await missions.list()).live.checks.find(({ id }) => id === "key");
  assert.match((await check()).detail, /Paste the control key/);
  await assert.rejects(missions.setKey("too short"), { status: 400 });
  await assert.rejects(missions.setKey(undefined), { status: 400 });
  await assert.rejects(missions.setKey("not-the-right-key-at-all"), {
    status: 400,
    message: /isn't the control key/,
  });
  assert.equal((await check()).ok, false);
  assert.equal((await missions.setKey(` ${controller.key}\n`)).state, "idle");
  assert.equal((await check()).ok, true);
  assert.equal((await missions.list()).live.ok, true);
  assert.deepEqual([controller.moves, world.moves.length], [0, 0]);

  // With no controller to ask, the key is kept and the list says what is missing.
  const alone = rehearsal();
  await alone.setKey("a-key-nobody-can-check");
  assert.equal((await alone.list()).live.checks.find(({ id }) => id === "key").ok, true);
});

test("the page switches the motors only on an arm the dashboard opened itself", async () => {
  const world = batchScene(false);
  const controller = await startController(world);
  const arm = async (missions) => (await missions.list()).live.checks.find(({ id }) => id === "arm").detail;

  // A controller someone else started keeps its power in its own terminal.
  const theirs = liveMissions(world, controller);
  controller.state = "off";
  assert.match(await arm(theirs), /Type enable in the controller's terminal/);
  assert.deepEqual((await theirs.list()).power, { can: false, state: "off" });
  await assert.rejects(theirs.power("enable"), { status: 409, message: /controller's terminal/ });
  assert.equal(controller.state, "off");

  const ours = liveMissions(world, controller, { operatorKey: controller.operatorKey });
  assert.match(await arm(ours), /A mission turns them on when it starts/);
  assert.equal((await ours.list()).live.ok, true, "motors that are off hold nothing back");
  assert.deepEqual((await ours.list()).power, { can: true, state: "off" });
  assert.deepEqual(await ours.power("enable"), { message: "enable done" });
  assert.equal((await ours.list()).power.state, "ready");
  await assert.rejects(ours.power("enable"), { status: 409, message: "The motors are already on." });
  await assert.rejects(ours.power("resume"), { status: 409, message: "The arm isn't paused." });
  controller.state = "paused";
  assert.match(await arm(ours), /resume below/);
  await ours.power("resume");
  assert.equal(controller.state, "ready");
  await ours.power("park");
  assert.equal(controller.state, "off");
  await assert.rejects(ours.power("explode"), { status: 400 });
  assert.equal(controller.moves, 0);

  // Not while a mission runs: it has the arm.
  controller.state = "ready";
  const { until } = follow(ours);
  ours.start({ mission: "box-in", mode: "live" });
  await until(({ prompt }) => prompt);
  await assert.rejects(ours.power("park"), { status: 409, message: /Stop the mission/ });
  await ours.stop();
  await until(over);
});

test("a mission wakes the arm, starts from one place with the claw open and parks when done", async () => {
  const world = batchScene(false);
  const start = { shoulder_pan: 5, shoulder_lift: 0, elbow_flex: 0, wrist_flex: 0, wrist_roll: 0 };
  world.setup.start = { joints: start };
  world.drop(); // The last mission left the claw closed.
  const controller = await startController(world);
  controller.state = "off";
  const missions = liveMissions(world, controller, { operatorKey: controller.operatorKey });
  const { states, until } = follow(missions);
  const begun = missions.start({ mission: "boxes-in", mode: "live", askDrop: false });
  assert.deepEqual([begun.park, begun.parked], [true, null]);

  const { prompt } = await until(({ prompt }) => prompt);
  assert.equal(prompt.kind, "start", "one question, and nothing has moved before it");
  assert.equal(controller.state, "ready", "the motors are on, holding");
  assert.deepEqual(world.moves, []);
  missions.answer({ prompt: prompt.id, yes: true });
  const done = await until(over);
  assert.equal(done.state, "done", done.error?.message);
  assert.deepEqual(world.moves.slice(0, 2), [{ gripper: 1 }, { joints: start }]);
  assert.equal(done.parked, true);
  assert.equal(controller.state, "off", "and off again until the next one");
  assert.ok(states.some(({ stage }) => stage === "park"));
  const said = done.log.map(({ text }) => text);
  for (const line of ["Turning the motors on. The arm holds where it is.", "Opening the claw.", "Going to the start position.", "Parked. The motors are off."])
    assert.ok(said.includes(line), line);

  // Asked not to park, it leaves the arm holding. A refused start says why.
  controller.state = "off";
  missions.start({ mission: "boxes-in", mode: "live", askDrop: false, park: false });
  const again = await until(({ prompt, id }) => prompt && id !== done.id);
  missions.answer({ prompt: again.prompt.id, yes: true });
  const held = await until((state) => over(state) && state.id !== done.id);
  assert.deepEqual([held.state, held.parked, controller.state], ["done", null, "ready"]);
  assert.throws(() => missions.start({ mission: "box-in", mode: "live", park: "yes" }), { status: 400 });
});

test("an arm left with its motors on is taken over, but one that was stopped waits for a person", async () => {
  const world = batchScene(false);
  const controller = await startController(world);
  let released = 0;
  const missions = liveMissions(world, controller, {
    operatorKey: controller.operatorKey,
    releaseArm: async () => ++released > 0,
  });
  const arm = async () => (await missions.list()).live.checks.find(({ id }) => id === "arm");
  controller.state = "paused";
  assert.equal((await arm()).ok, false);
  assert.match((await arm()).detail, /Stopped by operator\. Check the arm, then resume below/);

  controller.reason = "The motors were already on. Check who is using the arm, then resume to take over or park it.";
  assert.deepEqual(await arm(), {
    id: "arm",
    label: "Arm",
    ok: true,
    detail: "Motors left on by an earlier session. A mission takes the arm over when it starts.",
    needs: "all",
  });
  const { until } = follow(missions);
  missions.start({ mission: "box-in", mode: "live", park: false });
  const waiting = await until(({ prompt }) => prompt);
  assert.equal(controller.state, "ready");
  // A rua connect left open on this computer would have kept the arm from it.
  assert.equal(released, 1);
  assert.ok(waiting.log.some(({ text }) => /Closed this computer's rua connect/.test(text)));
  await missions.stop();
  await until(over);
});

test("the arm learns its grip and where to look from one box, then moves it from there", async () => {
  // A box under the open jaws, outside the arena, 80 degrees round. The claw rests
  // at no particular height: the box's size says how high to grip.
  const at = (reach) => ({ x: reach * Math.cos((80 * Math.PI) / 180), y: reach * Math.sin((80 * Math.PI) / 180) });
  const world = createWorld({ boxes: [{ ...at(260), angle: 80 }], phone: true, start: { joints: { shoulder_pan: 80 }, z: 47 } });
  world.drop(); // Closed, as an arm at rest often is.
  const setupFile = join(tmpdir(), `learned-${process.pid}-${Date.now()}.json`);
  closing.push(() => rm(setupFile, { force: true }));
  const controller = await startController(world);
  controller.state = "off";
  const missions = liveMissions(world, controller, {
    operatorKey: controller.operatorKey,
    setupFile,
    boxMm: { height: 40 }, // The simulated cartons are 4 cm tall.
    toolkit: async () => ({
      ...(await loadToolkit()),
      openCameras: async () => ({ names: { wrist: "wrist", overhead: "overhead" }, ...world.cameras }),
    }),
  });
  const setupCheck = async () => (await missions.list()).live.checks.find(({ id }) => id === "setup");
  assert.match((await setupCheck()).detail, /Not learned yet/);
  assert.equal((await missions.list()).live.ok, true, "not having learned holds nothing back");
  for (const wrong of [{ mode: "simulation" }, { pad: 99 }, { sweep: 5 }])
    assert.throws(() => missions.start({ mission: "learn", mode: "live", ...wrong }), { status: 400 });

  const { until } = follow(missions);
  // Wide enough to pass over the arena as well as the table beside it.
  missions.start({ mission: "learn", mode: "live", sweep: 90 });
  const opening = await until(({ prompt }) => prompt?.kind === "claw");
  assert.deepEqual(world.moves, []);
  missions.answer({ prompt: opening.prompt.id, yes: true });
  const asked = await until(({ prompt }) => prompt?.kind === "learn");
  assert.equal(asked.prompt.sweep, 90);
  assert.deepEqual(world.moves, [{ gripper: 1 }], "only the claw has opened, for the box to go in");
  missions.answer({ prompt: asked.prompt.id, yes: true });
  const learned = await until(over);
  assert.equal(learned.state, "done", learned.error?.message);
  assert.deepEqual(learned.result, { outcome: "learned", places: 2, gripMm: 20, workMm: 120 });
  assert.deepEqual(world.moves[1], { shift: { x: 0, y: 0, z: 73 } }, "straight up to where it looks from");
  assert.equal(controller.state, "off");

  const saved = JSON.parse(await readFile(setupFile, "utf8"));
  assert.deepEqual([saved.grasp.gripMm, saved.grasp.workMm, saved.grasp.padMm, saved.grasp.unit], [20, 120, 8, 56]);
  assert.deepEqual(saved.look.map(({ azimuth }) => azimuth), [170, -10]);
  assert.equal(saved.start.joints.shoulder_pan, 80);
  assert.match((await setupCheck()).detail, /Learned, with 2 places/);

  // The same box, moved onto the arena by a mission that starts where the arm learned.
  missions.start({ mission: "box-in", mode: "live", askDrop: false });
  const go = await until(({ prompt, name }) => name === "box-in" && prompt);
  missions.answer({ prompt: go.prompt.id, yes: true });
  const moved = await until((state) => state.name === "box-in" && over(state));
  assert.equal(moved.state, "done", moved.error?.message);
  assert.ok(onPad(world.boxes[0]));
});

test("the first mission on a table learns from the box under the claw, then moves it", async () => {
  const at = (reach) => ({ x: reach * Math.cos((80 * Math.PI) / 180), y: reach * Math.sin((80 * Math.PI) / 180) });
  const world = createWorld({ boxes: [{ ...at(260), angle: 80 }], phone: true, start: { joints: { shoulder_pan: 80 }, z: 47 } });
  const setupFile = join(tmpdir(), `first-${process.pid}-${Date.now()}.json`);
  closing.push(() => rm(setupFile, { force: true }));
  const controller = await startController(world);
  controller.state = "off";
  const missions = liveMissions(world, controller, {
    operatorKey: controller.operatorKey,
    setupFile,
    boxMm: { height: 40 },
    toolkit: async () => ({
      ...(await loadToolkit()),
      openCameras: async () => ({ names: { wrist: "wrist", overhead: "overhead" }, ...world.cameras }),
    }),
  });
  const { until } = follow(missions);
  missions.start({ mission: "box-in", mode: "live", askDrop: false, sweep: 90 });
  const kinds = [];
  for (const kind of ["learn", "start"]) {
    const asked = await until(({ prompt }) => prompt?.kind === kind);
    kinds.push(asked.prompt.kind);
    missions.answer({ prompt: asked.prompt.id, yes: true });
  }
  const done = await until(over);
  assert.equal(done.state, "done", done.error?.message);
  assert.ok(onPad(world.boxes[0]));
  assert.equal(JSON.parse(await readFile(setupFile, "utf8")).grasp.gripMm, 20);
  assert.ok(done.log.some(({ text }) => /First mission on this table/.test(text)));
  assert.equal(controller.state, "off", "parked once, at the end");

  // Without a box under the claw it says so and stops there.
  await rm(setupFile);
  world.boxes.length = 0;
  missions.start({ mission: "box-in", mode: "live", askDrop: false });
  const asked = await until(({ prompt, id }) => id !== done.id && prompt?.kind === "learn");
  missions.answer({ prompt: asked.prompt.id, yes: true });
  const failed = await until((state) => state.id !== done.id && over(state));
  assert.equal(failed.error.code, "setup");
  assert.match(failed.error.message, /doesn't see one box under the claw/);
});

test("teaching how a box feels moves only the claw, on a box held in it", async () => {
  // A table the arm has learned nothing about, and no camera to be had.
  const setupFile = join(tmpdir(), `feel-${process.pid}-${Date.now()}.json`);
  closing.push(() => rm(setupFile, { force: true }));
  const taught = {};
  for (const [mission, hard] of [["feel-empty", false], ["feel-full", true]]) {
    const world = handScene(hard);
    const controller = await startController(world);
    controller.state = "off";
    const missions = liveMissions(world, controller, {
      operatorKey: controller.operatorKey,
      setupFile,
      listCameras: () => [],
      toolkit: async () => ({
        ...(await loadToolkit()),
        openCameras: async () => {
          throw new Error("teaching by hand asked for a camera");
        },
      }),
    });
    const { until } = follow(missions);
    const begun = missions.start({ mission, mode: "live", park: true });
    assert.equal(begun.park, false, "the arm went nowhere, so it has nowhere to come back from");
    const holding = await until(({ prompt }) => prompt?.kind === "hold");
    assert.deepEqual(world.moves, [], "the claw waits for the box");
    assert.equal(controller.state, "ready", "with the motors on, holding where it is");
    missions.answer({ prompt: holding.prompt.id, yes: true });
    const releasing = await until(({ prompt }) => prompt?.kind === "release");
    assert.deepEqual(world.moves, [{ gripper: 0 }]);
    missions.answer({ prompt: releasing.prompt.id, yes: true });
    const done = await until(over);
    assert.equal(done.state, "done", done.error?.message);
    assert.deepEqual(world.moves, [{ gripper: 0 }, { gripper: 1 }]);
    assert.equal(controller.state, "ready", "not parked");
    taught[mission] = done.result.reading;
  }
  // Both kinds are kept, the second without losing the first.
  assert.deepEqual(JSON.parse(await readFile(setupFile, "utf8")).feel, {
    soft: { opening: 0.4, load: 1.2 },
    hard: { opening: 0.5, load: 9 },
  });
  assert.deepEqual(taught, { "feel-empty": { opening: 0.4, load: 1.2 }, "feel-full": { opening: 0.5, load: 9 } });
});

test("the grip height comes from the height of the boxes on this table", async () => {
  const { BOX_MM } = await import("../lib/missions.mjs");
  assert.deepEqual(BOX_MM, { length: 70, width: 40, height: 60 });
});

const controllerSource = new URL("../../controller/", import.meta.url);
const skip =
  existsSync(new URL("src/http.ts", controllerSource)) &&
  existsSync(new URL("node_modules/zod", controllerSource))
    ? false
    : "needs the controller's packages (npm --prefix controller ci)";

test("the real controller tells a wrong key from a right one and stays where it is", { skip }, async () => {
  const load = (name) => import(new URL(`src/${name}.ts`, controllerSource));
  const [{ createApi }, { Controller }, { speedLimits }] = await Promise.all(
    ["http", "controller", "motion"].map(load),
  );
  const key = "practice-control-key";
  const api = createApi({ mode: "dry", keys: { control: key, operator: "practice-operator-key" } });
  const port = await api.listen(0);
  api.attach(new Controller(speedLimits(1)));
  closing.push(() => api.close());
  const controllerUrl = `http://127.0.0.1:${port}`;
  const state = async () => (await fetch(`${controllerUrl}/v1/state`)).json();
  const { toolMm, request } = await state();

  const missions = createMissions({ controllerUrl });
  await assert.rejects(missions.setKey("practice-operator-key"), /isn't the control key/);
  await missions.setKey(key);
  const after = await state();
  assert.deepEqual(after.toolMm, toolMm);
  assert.equal(after.request, request, "the check was refused before it became a request");
});

test("stopping a live mission tells the controller, and closing the dashboard stops it", async () => {
  for (const end of ["stop", "close"]) {
    const world = batchScene(false);
    const controller = await startController(world);
    const missions = liveMissions(world, controller);
    const { until } = follow(missions);
    missions.start({ mission: "boxes-in", mode: "live", askDrop: false });
    const { prompt } = await until(({ prompt }) => prompt);
    missions.answer({ prompt: prompt.id, yes: true });
    await until(({ stage }) => stage === "align");
    await missions[end]();
    const stopped = await until(over);
    assert.equal(stopped.state, "stopped");
    assert.equal(controller.stops, 1);
  }
});

/** The dashboard's HTTP side with nothing behind it but the missions. */
async function startApp(missions, options = {}) {
  const quiet = { subscribe: () => () => {} };
  const sent = [];
  const app = createApp({
    feed: { ...quiet, hasCamera: () => false },
    cameras: {},
    commands: { ...quiet, list: async () => ({}), run: (wanted) => (sent.push(wanted), { id: "1" }) },
    missions,
    controlKey: "control",
    ...options,
  });
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  closing.push(() => {
    app.close();
    app.closeAllConnections();
  });
  const origin = `http://127.0.0.1:${app.address().port}`;
  const post = (path, body, key = "control") =>
    fetch(origin + path, {
      method: "POST",
      headers: { "content-type": "application/json", "x-control-key": key },
      body: JSON.stringify(body),
    });
  return { origin, post, sent };
}

test("anyone can watch a mission, and only the control link can run one", async () => {
  const missions = rehearsal({ simStepMs: 0 });
  const { origin, post } = await startApp(missions);
  const start = { action: "start", mission: "box-in", mode: "simulation" };
  assert.equal((await post("/api/mission", start, "guess")).status, 403);
  assert.equal(missions.isActive(), false);

  const watching = await (await fetch(`${origin}/api/mission`)).json();
  assert.equal(watching.canSend, false);
  assert.equal(watching.state.state, "idle");
  assert.equal((await fetch(`${origin}/api/mission/frames/overhead`)).status, 404);

  const started = await post("/api/mission", start);
  assert.equal(started.status, 202);
  assert.equal((await started.json()).name, "box-in");
  assert.equal((await post("/api/mission", { action: "fly" })).status, 400);
  assert.equal((await post("/api/mission", { action: "key", key: "short" })).status, 400);
  assert.equal((await post("/api/mission", { action: "park" })).status, 409);
  assert.equal((await post("/api/mission", { action: "enable" }, "guess")).status, 403);
  assert.equal((await post("/api/mission", { action: "answer", prompt: "x", yes: true })).status, 409);
  await follow(missions).until(over);

  const frame = await fetch(`${origin}/api/mission/frames/overhead`);
  assert.equal(frame.headers.get("content-type"), "image/jpeg");
  const seen = frame.headers.get("x-frame-id");
  const again = await fetch(`${origin}/api/mission/frames/overhead?after=${seen}`);
  assert.equal(again.headers.get("x-frame-id"), seen, "a still scene is sent again, not left to stall");
  assert.equal((await fetch(`${origin}/mission.js`)).status, 200);

  assert.equal((await post("/api/mission", { action: "dismiss" })).status, 200);
  assert.equal((await fetch(`${origin}/api/mission/frames/overhead`)).status, 404);
});

test("the computer that runs the dashboard needs no key, and no other website can borrow that", async () => {
  const missions = rehearsal({ simStepMs: 0 });
  const { origin, post } = await startApp(missions, { localControl: true });
  const asked = { action: "start", mission: "box-in", mode: "simulation" };
  // A page opened here as localhost: any key, even none, as long as the header is sent.
  assert.equal((await (await fetch(`${origin}/api/mission`, { headers: { "x-control-key": "" } })).json()).canSend, true);
  assert.equal((await (await fetch(`${origin}/api/mission`)).json()).canSend, false, "a plain link from elsewhere has no header");
  assert.equal((await post("/api/mission", asked, "")).status, 202);
  await follow(missions).until(over);

  // A website that points its own name at this computer still sends that name.
  const status = await new Promise((resolve, reject) => {
    const { port } = new URL(origin);
    const sent = httpRequest(
      { host: "127.0.0.1", port, path: "/api/mission", method: "POST", headers: { host: "evil.example", "x-control-key": "", "content-type": "application/json" } },
      (response) => resolve(response.statusCode),
    );
    sent.on("error", reject);
    sent.end(JSON.stringify(asked));
  });
  assert.equal(status, 403);
});

test("a stop from the Commands tab ends the mission, and other commands wait for it", async () => {
  const missions = rehearsal({ simStepMs: 5 });
  const { post, sent } = await startApp(missions);
  await post("/api/mission", { action: "start", mission: "boxes-in", mode: "simulation" });
  const { until } = follow(missions);
  await until(({ stage }) => stage === "align");
  const refused = await post("/api/commands", { command: "lift 20 mm", mode: "dry" });
  assert.equal(refused.status, 409);
  assert.match(await refused.text(), /mission is running/);
  assert.deepEqual(sent, []);

  assert.equal((await post("/api/commands", { command: "stop" })).status, 202);
  assert.equal((await until(over)).state, "stopped");
  assert.equal(sent.length, 1, "the stop still went to the controller");
  assert.equal((await post("/api/commands", { command: "lift 20 mm", mode: "dry" })).status, 202);
});

test("a simulated sort feels every box once and ends with the hazards on the arena", async () => {
  const missions = createMissions({ controllerUrl: NOWHERE, simStepMs: 0 });
  const { until } = follow(missions);
  assert.equal(missions.start({ mission: "hazards-in", mode: "simulation" }).feels, true);
  const done = await until(over);
  assert.equal(done.state, "done", done.error?.message);
  assert.deepEqual(done.result, {
    outcome: "complete", from: undefined, to: undefined, moved: 2, total: 3,
    counts: { in: 1, out: 2 }, checked: 3, hazards: 1, safe: 2,
  });
  assert.deepEqual(done.progress, { moved: 3, left: 0, total: 3, counts: { in: 1, out: 2 }, hazards: 1, safe: 2 });
  assert.ok(done.log.some(({ text }) => /Something is inside: claw stopped 50% open/.test(text)));

  missions.dismiss();
  missions.start({ mission: "box-check", mode: "simulation" });
  const checked = await until(({ state, name }) => name === "box-check" && state === "done");
  assert.deepEqual(
    [checked.result.kind, checked.result.moved, checked.result.reading],
    ["hard", 0, { opening: 0.5, load: 9 }],
  );
});

test("a spoken command is worked out for the control link only, and starts nothing by itself", async () => {
  const missions = rehearsal({ simStepMs: 0 });
  const { origin, post } = await startApp(missions, { voice: createInterpreter({ missions: MISSIONS }) });
  assert.equal((await post("/api/voice", { text: "contain the hazards" }, "guess")).status, 403);
  const heard = await (await post("/api/voice", { text: "simulate containing the hazards" })).json();
  assert.deepEqual(
    [heard.action, heard.mission, heard.title, heard.mode],
    ["start", "hazards-in", "Contain the hazards", "simulation"],
  );
  assert.equal((await (await post("/api/voice", { text: "stop!" })).json()).action, "stop");
  assert.equal((await (await post("/api/voice", {})).json()).action, "none");
  assert.equal(missions.isActive(), false);
  assert.equal((await fetch(`${origin}/voice.js`)).status, 200);
});
