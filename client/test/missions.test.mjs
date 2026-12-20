import assert from "node:assert/strict";
import { createServer } from "node:http";
import { afterEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createApp } from "../lib/app.mjs";
import { existsSync } from "node:fs";
import { createMissions, loadToolkit } from "../lib/missions.mjs";
import { batchScene } from "../../cmds/simulation.js";
import { onPad } from "../../tasks/test/world.js";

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
  const controller = { key, operatorKey: "the-operator-key-0", moves: 0, stops: 0, state: "ready", requests: new Map() };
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
        pause: controller.state === "paused" ? { id: "pause-1", reason: "Stopped by operator." } : null,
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
  assert.deepEqual(offered.map(({ name }) => name), ["boxes-in", "boxes-out", "box-in", "box-out"]);
  const failing = Object.fromEntries(live.checks.filter(({ ok }) => !ok).map(({ id, detail }) => [id, detail]));
  assert.match(failing.controller, /npm run live/);
  assert.match(failing.key, /CONTROLLER_KEY/);
  assert.match(failing.setup, /teach grasp/);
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
  assert.match((await missions.list()).live.checks.find(({ id }) => id === "claw").detail, /Not open/);

  // The phone gone, or two arm cameras with nothing to choose between them.
  const camera = (name, available = true) => ({ name, available });
  const blind = liveMissions(world, controller, { listCameras: () => [camera("wrist"), camera("overhead", false)] });
  const { live: single } = await blind.list();
  assert.deepEqual([single.ok, single.batch], [false, false]);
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
  assert.match(await arm(ours), /Turn them on below/);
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
async function startApp(missions) {
  const quiet = { subscribe: () => () => {} };
  const sent = [];
  const app = createApp({
    feed: { ...quiet, hasCamera: () => false },
    cameras: {},
    commands: { ...quiet, list: async () => ({}), run: (wanted) => (sent.push(wanted), { id: "1" }) },
    missions,
    controlKey: "control",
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
