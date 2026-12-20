import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createApp } from "../lib/app.mjs";
import { createCommands, summarize } from "../lib/commands.mjs";

const LIFT = { min: 5, max: 30, default: 30, unit: "mm" };
const LISTING = {
  state: "ready",
  commands: [
    { name: "open", description: "Opens the claw.", input: null },
    { name: "lift", description: "Goes up and back.", input: LIFT },
  ],
  example: "open then lift 2 cm",
};

let directory;
let app;
let origin;
const controllers = [];

/** Speaks the controller's socket protocol: one JSON line in, one out. */
async function startController(mode, { listing = LISTING, answer = () => "Done." } = {}) {
  const heard = [];
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.setEncoding("utf8").on("data", async (line) => {
      const request = JSON.parse(line);
      const phrase = request.command ?? request;
      heard.push(request);
      try {
        const result = phrase === "commands" ? listing : await answer(phrase);
        socket.end(`${JSON.stringify({ ok: true, result })}\n`);
      } catch (error) {
        socket.end(`${JSON.stringify({ ok: false, error: String(error) })}\n`);
      }
    });
  });
  await new Promise((resolve) => server.listen(join(directory, `.rua-${mode}.sock`), resolve));
  const controller = {
    heard,
    moves: () => heard.map((r) => r.command ?? r).filter((r) => r !== "commands"),
    stop: () => new Promise((resolve) => server.close(resolve)),
  };
  controllers.push(controller);
  return controller;
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "arm-"));
  const feed = { subscribe: () => () => {}, hasCamera: () => false };
  app = createApp({
    feed,
    cameras: null,
    commands: createCommands({ directory, checkEveryMs: 0 }),
    controlKey: "let-me-in",
  });
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${app.address().port}/api/commands`;
});
afterEach(async () => {
  app.closeAllConnections();
  app.close();
  for (const controller of controllers.splice(0)) await controller.stop();
  await rm(directory, { recursive: true });
});

const list = async (key) =>
  (await fetch(origin, { headers: key ? { "x-control-key": key } : {} })).json();
const post = (body, key = "let-me-in") =>
  fetch(origin, {
    method: "POST",
    headers: { "x-control-key": key },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

/** Sends a command and waits for how it ended, as a viewer would see it. */
async function run(body) {
  const response = await post(body);
  assert.equal(response.status, 202);
  const { id } = await response.json();
  const live = await fetch(origin.replace("commands", "live"));
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of live.body) {
    text += decoder.decode(chunk, { stream: true });
    for (const [, data] of text.matchAll(/event: activity\ndata: (.*)\n\n/g)) {
      const entry = JSON.parse(data).find((candidate) => candidate.id === id);
      if (entry && entry.state !== "running") return entry;
    }
  }
}

/** Leaves a socket file nobody answers, as a crash does. */
async function crashController(mode) {
  const path = JSON.stringify(join(directory, `.rua-${mode}.sock`));
  const script = `require("node:net").createServer().listen(${path}, () => console.log("up"))`;
  const child = spawn(process.execPath, ["-e", script]);
  await once(child.stdout, "data");
  child.kill("SIGKILL");
  await once(child, "exit");
}

test("the list of commands is the controller's own", async () => {
  await startController("live", { listing: { ...LISTING, state: "paused" } });
  const { now, ...control } = await list("let-me-in");
  assert.deepEqual(control, {
    mode: "live",
    state: "paused",
    commands: LISTING.commands,
    example: "open then lift 2 cm",
    canSend: true,
  });
  assert.ok(Math.abs(now - Date.now()) < 5_000);
});

test("a command added to the controller appears after it restarts", async () => {
  const before = await startController("dry");
  await list();
  await before.stop();
  const added = [{ name: "turn", description: "Turns the base.", input: null }];
  await startController("dry", { listing: { ...LISTING, commands: added } });
  assert.deepEqual((await list()).commands, added);
});

test("without a controller there is nothing to send", async () => {
  const { now, ...control } = await list();
  assert.deepEqual(control, {
    mode: null,
    state: null,
    commands: [],
    example: "",
    canSend: false,
  });
  const entry = await run({ command: "open", mode: "dry" });
  assert.equal(entry.state, "failed");
  assert.equal(entry.detail, "The controller isn't running.");
});

test("a crashed live controller never looks like practice mode", async () => {
  await crashController("live");
  const dry = await startController("dry");
  const { mode, state } = await list();
  assert.deepEqual({ mode, state }, { mode: "live", state: "silent" });
  for (const seen of ["live", "dry", undefined]) {
    const entry = await run({ command: "stop", mode: seen });
    assert.equal(entry.state, "failed");
    assert.equal(entry.detail, "The live controller stopped unexpectedly.");
  }
  assert.deepEqual(dry.heard, []);
});

test("a practice stop says the real arm wasn't reached", async () => {
  await startController("dry");
  const practice = await run({ command: "stop", mode: "dry" });
  assert.equal(practice.detail, "Practice only. Nothing was sent to the real arm.");
  // Someone whose page said live must not be told this worked.
  assert.equal((await run({ command: "stop", mode: "live" })).state, "failed");
});

test("a move that arrives too late is refused, a stop never is", async () => {
  const controller = await startController("live");
  const expires = Date.now() - 1;
  const late = await post({ command: "open", mode: "live", expires });
  assert.equal(late.status, 400);
  assert.match(await late.text(), /too late/);
  await run({ command: "stop", mode: "live", expires });
  assert.deepEqual(controller.heard, ["stop"]);
});

test("the controller is told when a move expires", async () => {
  const controller = await startController("live");
  const soon = Date.now() + 1_000;
  await run({ command: "open", mode: "live", expires: soon });
  await run({ command: "open", mode: "live" });
  const [first, second] = controller.heard;
  assert.deepEqual(first, { command: "open", expires: soon });
  assert.ok(second.expires > Date.now() && second.expires <= Date.now() + 4_000);
});

test("a move is dropped if its sender has already left, a stop is not", async () => {
  const controller = await startController("live");
  const leave = async (command) => {
    const body = JSON.stringify({ command, mode: "live" });
    const socket = connect(app.address().port, "127.0.0.1");
    await once(socket, "connect");
    socket.write(
      `POST /api/commands HTTP/1.1\r\nHost: x\r\nx-control-key: let-me-in\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
      () => socket.destroy(),
    );
  };
  await leave("open");
  await leave("stop");
  while (controller.heard.length === 0) await sleep(5);
  await sleep(60);
  assert.deepEqual(controller.heard, ["stop"]);
});

test("a command runs and everyone sees how it ended", async () => {
  const controller = await startController("live", {
    answer: () => ({ job: "j", steps: 2, dispatchMs: 90, executionMs: 4210 }),
  });
  const entry = await run({ command: "close then open", mode: "live" });
  assert.deepEqual(controller.moves(), ["close then open"]);
  assert.equal(entry.state, "done");
  assert.equal(entry.detail, "Finished in 4.2 s.");
});

test("a refusal from the controller is passed on", async () => {
  await startController("live", {
    answer: () => {
      throw new Error("Enable or resume in the operator terminal first.");
    },
  });
  const entry = await run({ command: "open", mode: "live" });
  assert.equal(entry.state, "failed");
  assert.equal(entry.detail, "Enable or resume in the operator terminal first.");
});

test("only the control link can send commands", async () => {
  const controller = await startController("live");
  assert.equal((await list()).canSend, false);
  for (const key of ["", "wrong"]) {
    const response = await post({ command: "open", mode: "live" }, key);
    assert.equal(response.status, 403);
    const stop = await post({ command: "stop" }, key);
    assert.equal(stop.status, 403);
  }
  assert.deepEqual(controller.moves(), []);
});

test("a practice command never reaches the live arm", async () => {
  const live = await startController("live");
  const entry = await run({ command: "open", mode: "dry" });
  assert.equal(entry.state, "failed");
  assert.equal((await post({ command: "open" })).status, 400);
  assert.equal((await post({ command: "open", mode: "toString" })).status, 400);
  assert.deepEqual(live.moves(), []);
});

test("stop reaches the live arm whatever the page was showing", async () => {
  const [dry, live] = [await startController("dry"), await startController("live")];
  const entry = await run({ command: "Stop", mode: "dry" });
  assert.equal(entry.mode, "live");
  assert.deepEqual(live.moves(), ["Stop"]);
  assert.deepEqual(dry.moves(), []);
});

test("stop gets through while a move is still running", async () => {
  let finish;
  const controller = await startController("live", {
    answer: (phrase) =>
      phrase === "stop" ? "Stop confirmed." : new Promise((resolve) => (finish = resolve)),
  });
  await post({ command: "wave", mode: "live" });
  const entry = await run({ command: "stop" });
  assert.equal(entry.detail, "Stop confirmed.");
  assert.deepEqual(controller.moves(), ["wave", "stop"]);
  finish("Done.");
});

test("sending the same id again doesn't repeat the move", async () => {
  const controller = await startController("live");
  const command = { command: "open", mode: "live", id: "one" };
  await Promise.all([post(command), post(command)]);
  await run(command);
  assert.deepEqual(controller.moves(), ["open"]);
});

test("an id can't swallow a stop or be reused for another move", async () => {
  const controller = await startController("live");
  await run({ command: "open", mode: "live", id: "job" });
  const stop = await run({ command: "stop", mode: "live", id: "job" });
  assert.notEqual(stop.id, "job");
  const other = { command: "close", mode: "live", id: "job" };
  assert.equal((await post(other)).status, 400);
  for (let others = 0; others < 25; others++) await run({ command: "stop" });
  const again = await post({ command: "open", mode: "live", id: "job" });
  assert.equal((await again.json()).state, "done");
  assert.equal(controller.moves().filter((move) => move === "open").length, 1);
});

test("malformed requests are refused", async () => {
  const controller = await startController("live");
  for (const body of ["{", "null", { mode: "live" }, { command: "a\nb", mode: "live" }, { command: "open", mode: "live", expires: "soon" }])
    assert.equal((await post(body)).status, 400);
  const long = { command: "x".repeat(5_000), mode: "live" };
  assert.equal((await post(long)).status, 413);
  await sleep(20);
  assert.deepEqual(controller.moves(), []);
});

test("results of any shape fit on one line", () => {
  assert.equal(summarize("Stop confirmed."), "Stop confirmed.");
  assert.equal(
    summarize({ dryRun: true, actions: "open then close", job: {} }),
    "Practice only, nothing moved: open then close.",
  );
  assert.equal(summarize({ mode: "holding", fault: null, busy: false }), "mode holding, busy false");
});
