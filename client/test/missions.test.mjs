import assert from "node:assert/strict";
import { createServer } from "node:http";
import { afterEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createApp } from "../lib/app.mjs";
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

/** The simulator's world, with the scene a test wants in place of a fresh one. */
const withWorld = (world) => async () => ({ ...(await loadToolkit()), simulate: () => world });

/** Answers like ../controller's HTTP API, moving a simulated arm. */
async function startController(world, { key = "the-control-key-0", mode = "live" } = {}) {
  const controller = { key, moves: 0, stops: 0, state: "ready", requests: new Map() };
  const server = createServer(async (request, response) => {
    const send = (status, value) =>
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    const { pathname } = new URL(request.url, "http://controller");
    const id = /^\/v1\/requests\/(.+)$/.exec(pathname)?.[1];
    if (pathname === "/v1/state")
      return send(200, { mode, robot: "robot-1", ...(await world.arm.state()), state: controller.state });
    if (pathname === "/v1/stop") {
      controller.stops++;
      return send(200, { mode, message: "Stop confirmed." });
    }
    if (id) return send(200, controller.requests.get(id));
    if (request.headers["x-control-key"] !== key)
      return send(403, { error: { code: "forbidden", message: "This needs a valid x-control-key header." } });
    let body = "";
    for await (const chunk of request) body += chunk;
    const wanted = JSON.parse(body);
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
  const missions = createMissions({ simStepMs: 0 });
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
  const missions = createMissions({ simStepMs: 0 });
  const { until } = follow(missions);
  assert.deepEqual(missions.start({ mission: "box-out", mode: "simulation" }).progress, {
    moved: 0, left: 1, total: null, counts: null,
  });
  const done = await until(over);
  assert.equal(done.state, "done");
  assert.deepEqual(done.progress, { moved: 1, left: 0, total: 1, counts: { in: 0, out: 1 } });
});

test("only one mission runs, and a repeated request doesn't start another", async () => {
  const missions = createMissions({ simStepMs: 2 });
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
  const missions = createMissions({ simStepMs: 5, toolkit: withWorld(world) });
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
  const missions = createMissions({ simStepMs: 0, toolkit: withWorld(world) });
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
    const missions = createMissions({ simStepMs: 0, promptMs: 60, toolkit: withWorld(world) });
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
    controllerUrl: "http://127.0.0.1:9",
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

  world.cameras.overhead = async () => null;
  const blind = liveMissions(world, controller, {
    toolkit: async () => ({
      ...(await loadToolkit()),
      readSetup: async () => world.setup,
      openCameras: async () => ({ names: { wrist: "wrist", overhead: null }, ...world.cameras }),
    }),
  });
  const { live: single } = await blind.list();
  assert.deepEqual([single.ok, single.batch], [false, false]);
  assert.equal(single.checks.find(({ id }) => id === "overhead").needs, "batch");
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
  const missions = createMissions({ simStepMs: 0 });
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
  const missions = createMissions({ simStepMs: 5 });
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
