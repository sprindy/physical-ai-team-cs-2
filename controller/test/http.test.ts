import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { Controller } from "../src/controller.ts";
import { createApi, readKeys, type ApiMode } from "../src/http.ts";
import { speedLimits } from "../src/motion.ts";
import { fixture, hang, limitedMove, stoppedRun } from "./fake-rua.ts";

const keys = { control: "control-key-for-tests", operator: "operator-key-for-tests" };
const control = { "x-control-key": keys.control };
const operator = { "x-operator-key": keys.operator };
const open: { close(): void }[] = [];
afterEach(() => {
  for (const api of open.splice(0)) api.close();
});

async function serve(controller = new Controller(speedLimits(1)), mode: ApiMode = "dry") {
  const api = createApi({ mode, keys });
  open.push(api);
  const port = await api.listen(0);
  api.attach(controller);
  const origin = `http://127.0.0.1:${port}`;
  let next = 0;
  const call = async (method: string, path: string, headers: object = {}, body?: unknown) => {
    const response = await fetch(origin + path, {
      method,
      headers: headers as Record<string, string>,
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const fresh = (more: object) => ({ mode, id: `request-${++next}`, expires: Date.now() + 5_000, ...more });
  return {
    port,
    origin,
    call,
    fresh,
    get: (path: string) => call("GET", path),
    move: (more: object) => call("POST", "/v1/moves", control, fresh(more)),
    power: (kind: string, more: object = {}) => call("POST", `/v1/${kind}`, operator, fresh(more)),
  };
}
const angle = (state: { joints: { name: string; angle: number }[] }, name: string) =>
  state.joints.find((joint) => joint.name === name)!.angle;

test("an app can read the arm, edit joints and read the result", async () => {
  const { get, move } = await serve();
  const before = (await get("/v1/state")).body;
  assert.equal(before.mode, "dry");
  assert.equal(before.state, "ready");
  assert.deepEqual(before.speed, { default: 8, max: 30 });
  assert.deepEqual(before.joints[2], { name: "elbow_flex", angle: 85.9, target: 85.9, effort: null, min: -96.8, max: 96.8 });
  const sent = await move({ speed: 20, steps: [{ joints: { elbow_flex: -12, wrist_roll: 30 } }, { gripper: 0.4 }] });
  assert.equal(sent.status, 202);
  const done = (await get(`/v1/requests/${sent.body.id}?wait=5`)).body;
  assert.equal(done.state, "done");
  assert.equal(done.request, "set elbow_flex -12 wrist_roll 30 then open the claw to 40%");
  assert.equal(done.result.dryRun, true);
  const after = (await get("/v1/state")).body;
  assert.equal(angle(after, "elbow_flex"), -12);
  assert.equal(angle(after, "wrist_roll"), 30);
  assert.equal(after.gripper, 0.4);
  assert.equal(after.request.id, sent.body.id);
  assert.equal((await move({ phrase: "turn elbow_flex 5 deg then wave" })).status, 202);
  assert.equal(angle((await get("/v1/state")).body, "elbow_flex"), -7);
  assert.equal((await get("/v1/commands")).body.commands.length, 10);
});

test("requests that can't run say why and that nothing moved", async () => {
  const { call, fresh, move, get } = await serve();
  const cases: [object | string, number, string, RegExp][] = [
    ["{", 400, "invalid", /JSON/],
    ["null", 400, "invalid", /object/],
    ['{"steps":[{"joints":{"elbow_flex":5,"__proto__":10}}]}', 400, "invalid", /JSON/],
    [fresh({}), 400, "invalid", /either steps or a phrase/],
    [fresh({ steps: [], phrase: "open" }), 400, "invalid", /either/],
    [fresh({ steps: [] }), 400, "invalid", /at least one/],
    [fresh({ steps: Array(7).fill({ gripper: 1 }) }), 400, "invalid", /./],
    [fresh({ steps: [{ gripper: 1, lift: 10 }] }), 400, "invalid", /exactly one/],
    [fresh({ steps: [{ gripper: 2 }] }), 400, "invalid", /0\.gripper/],
    [fresh({ steps: [{ shift: { z: -101 } }] }), 400, "invalid", /0\.shift\.z/],
    [fresh({ steps: [{ shift: { x: 0 } }] }), 400, "invalid", /distance/],
    [fresh({ steps: [{ gripper: 1 }, { shift: { x: 5 } }] }), 400, "invalid", /separate move/],
    [fresh({ steps: [{ joints: { elbow_flex: "5" } }] }), 400, "invalid", /elbow_flex/],
    [fresh({ steps: [{ joints: { elbow: 5 } }] }), 400, "invalid", /Unknown joint/],
    [fresh({ steps: [{ park: true }] }), 400, "invalid", /park/],
    [fresh({ phrase: "park" }), 400, "invalid", /Unknown action/],
    [fresh({ phrase: "open", speed: 31 }), 400, "invalid", /speed/],
    [fresh({ phrase: "open", id: "a/b" }), 400, "invalid", /id/],
    [fresh({ phrase: "open", expires: Date.now() + 60_000 }), 400, "invalid", /10 s ahead/],
    [fresh({ phrase: "open", expires: undefined }), 400, "invalid", /expires/],
    [fresh({ phrase: "open", expires: Date.now() - 1 }), 409, "expired", /too late/],
    [fresh({ phrase: "open", mode: "live" }), 409, "wrong_mode", /is dry/],
    [fresh({ steps: [{ joints: { elbow_flex: 97 } }] }), 422, "outside_limits", /96\.8/],
    [fresh({ phrase: "x".repeat(5_000) }), 413, "too_large", /too long/],
  ];
  for (const [body, status, code, message] of cases) {
    const reply = await call("POST", "/v1/moves", control, body);
    assert.equal(reply.status, status, JSON.stringify([body, reply]).slice(0, 300));
    assert.equal(reply.body.error.code, code);
    assert.match(reply.body.error.message, message);
    assert.equal(reply.body.moved, "no");
  }
  const { body } = await call("POST", "/v1/moves", control, fresh({ steps: [{ joints: { elbow_flex: 97 } }] }));
  assert.deepEqual([body.error.joint, body.error.min, body.error.max], ["elbow_flex", -96.8, 96.8]);
  // An ID whose request never ran can be used again.
  const again = fresh({ phrase: "set elbow_flex 97" });
  assert.equal((await call("POST", "/v1/moves", control, again)).status, 422);
  const missing = await get(`/v1/requests/${again.id}`);
  assert.deepEqual([missing.status, missing.body.moved], [404, "unknown"]);
  assert.equal((await call("POST", "/v1/moves", control, { ...again, phrase: "open" })).status, 202);
  assert.equal((await move({ phrase: "close" })).status, 202);
});

test("a repeated id never moves twice", async () => {
  const { call, fresh, get } = await serve();
  const turn = fresh({ steps: [{ turn: { elbow_flex: -10 } }] });
  const replies = await Promise.all([1, 2, 3].map(() => call("POST", "/v1/moves", control, turn)));
  assert.deepEqual(replies.map(({ status }) => status), [202, 202, 202]);
  assert.equal(angle((await get("/v1/state")).body, "elbow_flex"), 75.9);
  // A retry is answered even after the original deadline.
  assert.equal((await call("POST", "/v1/moves", control, { ...turn, expires: 1 })).body.state, "done");
  const other = await call("POST", "/v1/moves", control, { ...turn, speed: 20 });
  assert.equal(other.body.error.code, "conflict");
  assert.equal(angle((await get("/v1/state")).body, "elbow_flex"), 75.9);
});

test("each request needs its own key, and reading needs none", async () => {
  const { call, fresh, get } = await serve();
  const status = async (path: string, headers: object) =>
    (await call("POST", path, headers, fresh({ phrase: "open" }))).status;
  for (const headers of [{}, { "x-control-key": "" }, { "x-control-key": "wrong" }, operator])
    assert.equal(await status("/v1/moves", headers), 403);
  for (const kind of ["enable", "resume", "park"])
    for (const headers of [{}, control, { "x-operator-key": "" }])
      assert.equal(await status(`/v1/${kind}`, headers), 403);
  assert.equal(await status("/v1/stop", {}), 403);
  for (const headers of [control, operator]) assert.equal(await status("/v1/stop", headers), 200);
  assert.equal((await get("/v1/state")).status, 200);
  assert.equal((await get("/v1/nothing")).status, 404);
  assert.equal((await get("/v1/moves")).status, 405);
  assert.equal((await call("DELETE", "/v1/state")).status, 405);
});

test("keys are made when missing or blank, and must be long and different", () => {
  const made = readKeys({ CONTROLLER_KEY: " " });
  assert.ok(made.control.generated && made.control.key.length >= 16);
  assert.notEqual(made.control.key, made.operator.key);
  const given = readKeys({ CONTROLLER_KEY: "a".repeat(16) });
  assert.deepEqual(given.control, { key: "a".repeat(16), generated: false });
  assert.throws(() => readKeys({ CONTROLLER_KEY: "short" }), /16 characters/);
  const same = "b".repeat(20);
  assert.throws(() => readKeys({ CONTROLLER_KEY: same, CONTROLLER_OPERATOR_KEY: same }), /different/);
});

test("websites can't use it, even by pointing their name at this computer", async () => {
  const { port } = await serve();
  // fetch won't send these headers as given.
  const status = async (headers: Record<string, string>) => {
    const request = httpRequest({ port, host: "127.0.0.1", path: "/v1/state", headers }).end();
    const [response] = await once(request, "response");
    response.resume();
    return response.statusCode;
  };
  assert.equal(await status({ host: `localhost:${port}` }), 200);
  assert.equal(await status({ host: `evil.example:${port}` }), 403);
  assert.equal(await status({ origin: "https://evil.example" }), 403);
  assert.equal(await status({ "sec-fetch-site": "cross-site" }), 403);
});

test("stop needs no body, and a dry one says no real arm was involved", async () => {
  const { call, get, move, power } = await serve();
  const stopped = await call("POST", "/v1/stop", control);
  assert.equal(stopped.status, 200);
  assert.match(stopped.body.message, /Nothing was sent to a real arm/);
  assert.equal((await call("POST", "/v1/stop", control, "not json")).status, 200);
  const { pause, state } = (await get("/v1/state")).body;
  assert.equal(state, "paused");
  assert.equal((await move({ phrase: "open" })).body.error.code, "paused");
  assert.equal((await power("resume")).status, 400);
  assert.equal((await power("resume", { pause: "another" })).body.error.code, "conflict");
  assert.equal((await power("resume", { pause: pause.id })).status, 202);
  assert.equal((await power("park")).body.state, "done");
  assert.equal((await move({ phrase: "open" })).body.error.code, "off");
  assert.equal((await power("enable")).status, 202);
  // However it is sent, and whatever else is wrong with the request.
  assert.equal((await call("POST", "/v1/moves", control, { phrase: "Stop!" })).status, 200);
  assert.equal((await get("/v1/state")).body.state, "paused");
});

test("a live arm reports progress, refuses a second move and can be stopped", async () => {
  const f = fixture();
  const { call, get, move, power } = await serve(f.c, "live");
  const enabling = await power("enable");
  assert.equal(enabling.status, 202);
  assert.equal((await get(`/v1/requests/${enabling.body.id}?wait=5`)).body.state, "done");
  assert.equal((await get("/v1/state")).body.joints[1].min, -100.2);
  f.events.wait = hang;
  const moving = await move({ phrase: "wave" });
  assert.equal(moving.body.state, "running");
  const busy = await move({ phrase: "open" });
  assert.deepEqual([busy.status, busy.body.error.code, busy.body.moved], [409, "busy", "no"]);
  const asked = performance.now();
  assert.equal((await get(`/v1/requests/${moving.body.id}?wait=0.05`)).body.state, "running");
  assert.ok(performance.now() - asked < 1_000);
  const waiting = get(`/v1/requests/${moving.body.id}?wait=10`);
  assert.equal((await call("POST", "/v1/stop", control)).status, 200);
  const ended = (await waiting).body;
  assert.deepEqual([ended.state, ended.error.code, ended.moved], ["failed", "stopped", "unknown"]);
  const { pause } = (await get("/v1/state")).body;
  const resuming = await power("resume", { pause: pause.id });
  assert.equal((await get(`/v1/requests/${resuming.body.id}?wait=5`)).body.state, "done");
  f.events.wait = async () => {};
  f.events.outcome = () => stoppedRun("execution", [[limitedMove()]]);
  const short = await move({ steps: [{ turn: { elbow_flex: -10 } }, { gripper: 0 }] });
  const { error, moved } = (await get(`/v1/requests/${short.body.id}?wait=5`)).body;
  assert.deepEqual([error.code, moved, error.stepsDone, error.steps], ["limited", "yes", 1, 2]);
  assert.equal(error.reached.joints.elbow_flex, 57.3);
  // Someone already waiting for a move that is then refused learns that it failed.
  f.events.preview = async () => {
    await sleep(40);
    throw new TypeError("fetch failed");
  };
  const lifting = move({ phrase: "lift" });
  await sleep(30);
  const early = (await get(`/v1/requests/request-${Number(short.body.id.split("-")[1]) + 1}?wait=5`)).body;
  assert.deepEqual([early.state, early.moved], ["failed", "no"]);
  assert.equal((await lifting).body.error.code, "unavailable");
  f.events.stop = async () => {
    throw new Error("offline");
  };
  const unconfirmed = await call("POST", "/v1/stop", control);
  assert.deepEqual([unconfirmed.status, unconfirmed.body.error.code], [504, "stop_unconfirmed"]);
  f.events.stop = async () => {};
  await sleep(20);
});

test("a move is dropped if its sender has already left", async () => {
  const { port, fresh, get } = await serve();
  const body = JSON.stringify(fresh({ phrase: "set elbow_flex 0" }));
  const socket = connect(port, "127.0.0.1");
  await once(socket, "connect");
  socket.write(
    `POST /v1/moves HTTP/1.1\r\nHost: localhost\r\nx-control-key: ${keys.control}\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
    () => socket.destroy(),
  );
  await once(socket, "close");
  await sleep(60);
  assert.equal(angle((await get("/v1/state")).body, "elbow_flex"), 85.9);
});

test("the event stream sends the whole state at once and on every change", async () => {
  const { origin, move } = await serve();
  const leave = new AbortController();
  const response = await fetch(`${origin}/v1/events`, { signal: leave.signal });
  const seen: number[] = [];
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of response.body!) {
    text += decoder.decode(chunk, { stream: true });
    const events = [...text.matchAll(/event: state\ndata: (.*)\n\n/g)].map(([, data]) => JSON.parse(data));
    if (events.length === 1 && !seen.length) void move({ phrase: "set elbow_flex 10" });
    seen.splice(0, Infinity, ...events.map((state) => angle(state, "elbow_flex")));
    if (seen.at(-1) === 10) break;
  }
  leave.abort();
  assert.equal(seen[0], 85.9);
  assert.ok(seen.length <= 3);
});

test("open streams are limited, and a port in use is reported", async () => {
  const { origin, port, get } = await serve();
  const leave = new AbortController();
  const streams = await Promise.all(
    Array.from({ length: 16 }, () => fetch(`${origin}/v1/events`, { signal: leave.signal })),
  );
  assert.ok(streams.every((response) => response.ok));
  assert.equal((await get("/v1/events")).body.error.code, "too_many");
  leave.abort();
  const second = createApi({ mode: "dry", keys });
  await assert.rejects(second.listen(port), /in use.*--port/);
});
