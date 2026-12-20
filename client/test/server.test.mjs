import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { afterEach, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createApp } from "../lib/app.mjs";
import { createCommands } from "../lib/commands.mjs";
import { createCameraHub, createRobotFeed } from "../lib/feeds.mjs";
import {
  createApi,
  createCredentials,
  findRobot,
  waitForRobot,
} from "../lib/upstream.mjs";
import { ARM, CAMERA, startFakeRobot } from "./fake-robot.mjs";

let robot;
let app;
let origin;
const viewers = [];

async function startApp({ getToken = async () => null, ...options } = {}) {
  const api = createApi({ apiUrl: robot.url, getToken });
  const feed = createRobotFeed({
    api,
    robot: await findRobot(api),
    refreshMs: 20,
    statusRefreshMs: 40,
    errorAfterMs: 200,
  });
  const cameras = createCameraHub({
    api,
    root: feed.root,
    refreshMs: 20,
    retryMs: 20,
    lingerMs: 50,
    waitMs: 300,
  });
  app = createApp({
    feed,
    cameras,
    commands: createCommands({ directory: "/nowhere" }),
    controlKey: "control",
    ...options,
  });
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${app.address().port}`;
}

/** Opens the live stream and resolves events as they match. */
async function watch(path = "/api/live") {
  const controller = new AbortController();
  viewers.push(controller);
  const response = await fetch(origin + path, { signal: controller.signal });
  assert.equal(response.status, 200);
  const events = [];
  let text = "";
  (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of response.body) {
      text += decoder.decode(chunk, { stream: true });
      const blocks = text.split("\n\n");
      text = blocks.pop();
      for (const block of blocks) {
        const [, event, data] = /^event: (.*)\ndata: (.*)$/.exec(block);
        events.push({ event, data: JSON.parse(data) });
      }
    }
  })().catch(() => {});
  return {
    events,
    close: () => controller.abort(),
    async until(event, matches = () => true) {
      for (let tries = 0; tries < 600; tries++) {
        const found = events.find((e) => e.event === event && matches(e.data));
        if (found) return found.data;
        await sleep(10);
      }
      throw new Error(`No matching ${event} event`);
    },
  };
}

beforeEach(async () => {
  robot = await startFakeRobot();
});
afterEach(() => {
  for (const viewer of viewers.splice(0)) viewer.abort();
  app?.close();
  app?.closeAllConnections();
  robot.close();
});

test("viewers get readings in degrees, millimetres and percent", async () => {
  await startApp();
  const viewer = await watch();
  const { arms, limits, error } = await viewer.until("telemetry");
  assert.equal(error, null);
  assert.deepEqual(arms[0].joints[0], {
    name: "shoulder_pan",
    angle: 28.6,
    target: 14.3,
    speed: 5.7,
    effort: 1.23,
  });
  assert.deepEqual(arms[0].tool.position, [200, 100, 50]);
  assert.equal(arms[0].tool.jawYaw, 90);
  assert.equal(limits.maxJointSpeed, 180);
  assert.equal(limits.tableLeeway, 10);
  const status = await viewer.until("status");
  assert.deepEqual(status.ranges[ARM], {
    shoulder_pan: [-90, 90],
    elbow_flex: [0, 180],
  });
  assert.deepEqual(status.session.clients, ["ana@laptop"]);
});

test("many viewers share one set of upstream requests", async () => {
  await startApp();
  const many = await Promise.all(Array.from({ length: 12 }, () => watch()));
  await Promise.all(many.map((viewer) => viewer.until("status")));
  assert.equal(await many[0].until("watching", (count) => count === 12), 12);
  robot.requests.length = 0;
  const frames = await Promise.all(
    Array.from({ length: 12 }, () => fetch(`${origin}/api/cameras/${CAMERA}`)),
  );
  assert.ok(frames.every((frame) => frame.status === 200));
  const captures = robot.requests.filter((r) => r.path.startsWith("/cameras"));
  assert.ok(captures.length <= 4, `${captures.length} captures for 12 viewers`);
  assert.equal(robot.mostCamerasInFlight, 1);
});

test("nothing is requested from the robot once everyone leaves", async () => {
  await startApp();
  const viewer = await watch();
  await viewer.until("status");
  await fetch(`${origin}/api/cameras/${CAMERA}`);
  viewer.close();
  await sleep(200);
  robot.requests.length = 0;
  await sleep(200);
  assert.deepEqual(robot.requests, []);
});

test("the client only ever reads from the robot", async () => {
  await startApp();
  const viewer = await watch();
  await viewer.until("status");
  await fetch(`${origin}/api/cameras/${CAMERA}`);
  for (const method of ["POST", "PUT", "DELETE"]) {
    const response = await fetch(`${origin}/api/live`, { method });
    assert.equal(response.status, 405);
  }
  assert.deepEqual([...new Set(robot.requests.map((r) => r.method))], ["GET"]);
  assert.ok(robot.requests.every((r) => !r.path.includes("connect")));
  assert.ok(robot.requests.every((r) => r.headers["x-rua-client-version"]));
});

test("each frame is delivered once, and a frozen camera sends nothing", async () => {
  await startApp();
  const first = await fetch(`${origin}/api/cameras/${CAMERA}`);
  const id = first.headers.get("x-frame-id");
  const second = await fetch(`${origin}/api/cameras/${CAMERA}?after=${id}`);
  assert.notEqual(second.headers.get("x-frame-id"), id);
  robot.freezeCamera = true;
  let last = second;
  for (;;) {
    const after = last.headers.get("x-frame-id");
    const next = await fetch(`${origin}/api/cameras/${CAMERA}?after=${after}`);
    if (next.status === 204) break;
    last = next;
  }
  assert.equal(await last.text(), "jpeg frozen");
});

test("a camera failure is explained and then recovers", async () => {
  await startApp();
  robot.failing.set(`/cameras/${CAMERA}`, [503, "Camera forwarding is busy"]);
  const failed = await fetch(`${origin}/api/cameras/${CAMERA}`);
  assert.equal(failed.status, 503);
  assert.equal(await failed.text(), "Camera forwarding is busy");
  robot.failing.clear();
  let recovered;
  for (let tries = 0; tries < 20 && recovered?.status !== 200; tries++)
    recovered = await fetch(`${origin}/api/cameras/${CAMERA}`);
  assert.equal(recovered.status, 200);
  assert.equal((await fetch(`${origin}/api/cameras/other`)).status, 404);
});

test("an outage is reported with the last readings, then clears", async () => {
  await startApp();
  const viewer = await watch();
  await viewer.until("telemetry");
  robot.failing.set("/state", [503, "Controller is offline"]);
  await viewer.until("telemetry", (data) => data.arms[0].sampleAgeMs > 50);
  assert.ok(viewer.events.every(({ data }) => !data.error), "alarmed too early");
  const down = await viewer.until("telemetry", (data) => data.error);
  assert.equal(down.error, "Controller is offline");
  assert.equal(down.arms[0].joints[0].angle, 28.6);
  robot.failing.clear();
  viewer.events.length = 0;
  await viewer.until("telemetry", (data) => data.error === null);
});

test("feedback that stops changing grows old", async () => {
  await startApp();
  robot.freezeArm = true;
  const viewer = await watch();
  await viewer.until("telemetry", (data) => data.arms[0].sampleAgeMs > 100);
});

test("a dashboard with a key needs it for anything about the robot", async () => {
  await startApp({ key: "secret" });
  assert.equal((await fetch(`${origin}/`)).status, 200);
  for (const path of ["/api/live", `/api/cameras/${CAMERA}`, "/api/access"]) {
    assert.equal((await fetch(origin + path)).status, 401);
    assert.equal((await fetch(`${origin}${path}?key=wrong`)).status, 401);
  }
  assert.equal((await fetch(`${origin}/api/access?key=secret`)).status, 204);
  await (await watch("/api/live?key=secret")).until("telemetry");
});

test("rejoining while a reading is in flight doesn't start a second poll", async () => {
  await startApp();
  robot.stateDelayMs = 60;
  for (let visits = 0; visits < 5; visits++) {
    const viewer = await watch();
    await viewer.until("watching");
    viewer.close();
    await sleep(5);
  }
  await (await watch()).until("telemetry");
  assert.equal(robot.mostStatesInFlight, 1);
});

test("cameras stay listed when RUA can't list them for a moment", async () => {
  await startApp();
  robot.record = { ...robot.record, cameras: null };
  const viewer = await watch();
  const { cameras } = await viewer.until("status");
  assert.deepEqual(cameras, [{ name: CAMERA, available: true }]);
});

test("an unexpected answer is shown as unknown instead of crashing", async () => {
  await startApp();
  robot.session = { id: "s", clients: [] };
  const viewer = await watch();
  const status = await viewer.until("status");
  assert.equal(status.session, null);
  assert.equal(status.recording, "idle");
});

test("one connection can't pile up live streams", async () => {
  await startApp();
  const viewer = await watch();
  const socket = connect(app.address().port, "127.0.0.1");
  socket.on("error", () => {});
  socket.write("GET /api/live HTTP/1.1\r\nHost: localhost\r\n\r\n".repeat(50));
  await new Promise((resolve) => socket.once("close", resolve));
  const counts = viewer.events.filter(({ event }) => event === "watching");
  assert.ok(counts.every(({ data }) => data <= 2));
});

test("anyone can open it by any name unless it is limited to this computer", async () => {
  await startApp();
  const statusFor = (host) =>
    new Promise((resolve, reject) => {
      httpRequest(`${origin}/api/access`, { headers: { host } }, (response) => {
        response.resume();
        resolve(response.statusCode);
      })
        .on("error", reject)
        .end();
    });
  assert.equal(await statusFor("192.168.1.20:8795"), 204);
  app.close();
  await startApp({ localOnly: true });
  assert.equal(await statusFor("localhost:8795"), 204);
  assert.equal(await statusFor("evil.example:8795"), 403);
});

test("private upstream details and the token stay on the server", async () => {
  await startApp({ getToken: async () => "top-secret-token" });
  const viewer = await watch();
  await viewer.until("telemetry");
  await viewer.until("status");
  assert.equal(
    robot.requests.at(-1).headers.authorization,
    "Bearer top-secret-token",
  );
  const sent = JSON.stringify(viewer.events);
  for (const secret of ["top-secret-token", "private-workspace", "private description"])
    assert.ok(!sent.includes(secret), secret);
});

test("a refused token is replaced once and the request retried", async () => {
  const tokens = ["old", "new"];
  let reads = 0;
  let clock = 0;
  const getToken = createCredentials({
    apiUrl: "https://rua.example",
    env: {},
    now: () => clock,
    readToken: async () => ({ token: tokens[reads++], expiresAt: 600_000 }),
  });
  robot.acceptToken = (header) => header === "Bearer new";
  await startApp({ getToken });
  assert.equal(reads, 2);
  await (await watch()).until("telemetry", (data) => data.error === null);
  assert.equal(reads, 2);
});

test("a token is refreshed before it expires, by one reader at a time", async () => {
  let reads = 0;
  let clock = 0;
  const getToken = createCredentials({
    apiUrl: "https://rua.example",
    env: {},
    now: () => clock,
    readToken: async () => {
      await sleep(5);
      return { token: `t${++reads}`, expiresAt: clock + 300_000 };
    },
  });
  assert.deepEqual(await Promise.all([getToken(), getToken()]), ["t1", "t1"]);
  clock = 200_000;
  assert.equal(await getToken(), "t1");
  clock = 250_000;
  assert.equal(await getToken(), "t1");
  await sleep(20);
  assert.equal(await getToken(), "t2");
  assert.equal(reads, 2);
});

test("startup waits out an outage but stops on a wrong robot name", async () => {
  const api = createApi({ apiUrl: robot.url, getToken: async () => null });
  robot.failing.set("/v1/robots", [503, "Starting"]);
  const retries = [];
  const found = await waitForRobot(api, "bench", {
    retryMs: 5,
    onRetry: (error) => {
      retries.push(error.message);
      if (retries.length === 2) robot.failing.clear();
    },
  });
  assert.equal(found.id, "robot-1");
  assert.deepEqual(retries, ["Starting", "Starting"]);
  await assert.rejects(
    waitForRobot(api, "typo", { onRetry: () => assert.fail("retried") }),
    /"typo" matches 0 robots/,
  );
});

test("tokens are never sent over plain http to another computer", () => {
  assert.throws(
    () => createCredentials({ apiUrl: "http://rua.example", env: {} }),
    /https/,
  );
});

test("told there are too many requests, it waits before asking again", async () => {
  const api = createApi({ apiUrl: robot.url, getToken: async () => null, pauseMs: 250 });
  robot.failing.set("/state", [429, "Too many requests from this client. Try again."]);
  await assert.rejects(api.json("/v1/robots/robot-1/state"), { status: 429, message: /limiting requests/ });
  const sent = robot.requests.length;
  await assert.rejects(api.json("/v1/robots/robot-1"), { status: 429 });
  assert.equal(robot.requests.length, sent, "nothing is sent during the wait");
  robot.failing.clear();
  await sleep(300);
  assert.equal((await api.json("/v1/robots/robot-1")).id, "robot-1");
  // A robot list that is refused for the same reason is waited out at startup.
  robot.failing.set("/v1/robots", [429, "Too many requests from this client. Try again."]);
  const retries = [];
  const found = waitForRobot(api, undefined, { onRetry: (error) => retries.push(error.status), retryMs: 20 });
  await sleep(60);
  robot.failing.clear();
  assert.equal((await found).id, "robot-1");
  assert.ok(retries.every((status) => status === 429) && retries.length > 0);
});

test("only two requests are on their way to the robot at once", async () => {
  const api = createApi({ apiUrl: robot.url, getToken: async () => null });
  robot.stateDelayMs = 30;
  const answers = await Promise.all(
    Array.from({ length: 7 }, () => api.json("/v1/robots/robot-1/state")),
  );
  assert.equal(answers.length, 7);
  assert.equal(robot.mostStatesInFlight, 2);
});

test("the phone can join, leave and rejoin while the wrist stays available", async () => {
  await startApp();
  const viewer = await watch();
  await viewer.until("status");
  const wrist = { name: CAMERA, available: true };
  const phone = { name: "overhead", available: true };
  for (const pair of [[wrist, phone], [wrist], [phone, wrist]]) {
    viewer.events.length = 0;
    robot.record = { ...robot.record, cameras: pair };
    await viewer.until("status", ({ cameras }) =>
      cameras.length === pair.length && cameras[0].name === pair[0].name,
    );
    const [arm, overhead] = await Promise.all(
      [CAMERA, "overhead"].map((name) => fetch(`${origin}/api/cameras/${name}`)),
    );
    assert.equal(arm.status, 200);
    assert.equal(overhead.status, pair.length === 2 ? 200 : 404);
    if (overhead.ok) assert.notEqual(arm.headers.get("x-frame-id"), overhead.headers.get("x-frame-id"));
  }
});

test("the dashboard exposes only the two public object detection modules", async () => {
  await startApp();
  for (const file of ["scene.js", "tracking.js"]) {
    const response = await fetch(`${origin}/object-detection/${file}`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /javascript/);
    assert.match(await response.text(), /export function/);
  }
  for (const file of ["package.json", "README.md", "test/tracking.test.mjs"]) {
    const response = await fetch(`${origin}/object-detection/${file}`);
    assert.equal(response.status, 404);
  }
});

test("only public camera fusion scripts are served", async () => {
  await startApp();
  for (const file of ["fusion.js", "dashboard.js", "test/fusion.test.mjs", "package.json"]) {
    const response = await fetch(`${origin}/camera-fusion/${file}`);
    assert.equal(response.status, file.endsWith(".js") ? 200 : 404);
  }
});
