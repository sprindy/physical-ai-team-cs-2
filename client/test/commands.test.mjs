import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createApp } from "../lib/app.mjs";
import { createCommands, parseHelp, summarize } from "../lib/commands.mjs";

// The controller's help text as of writing. Its layout is the contract.
const HELP = `Motion      open | close | cycle | lift [5–30 mm] | wave
Sequence    close and open the claw, then lift 2 cm
Control     status | stop (Ctrl+C) | help | quit
Terminal    enable | resume | park | release supported
Lift goes up and back. Wave rolls the wrist ±8° and returns.
Park opens the claw, returns home and restores the opening before power-off.`;

let directory;
let app;
let origin;
const controllers = [];

/** Speaks the controller's socket protocol: one JSON line in, one out. */
async function startController(mode, { help = HELP, answer = () => "Done." } = {}) {
  const heard = [];
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.setEncoding("utf8").on("data", async (line) => {
      const phrase = JSON.parse(line);
      heard.push(phrase);
      try {
        const result = phrase === "help" ? help : await answer(phrase);
        socket.end(`${JSON.stringify({ ok: true, result })}\n`);
      } catch (error) {
        socket.end(`${JSON.stringify({ ok: false, error: String(error) })}\n`);
      }
    });
  });
  await new Promise((resolve) => server.listen(join(directory, `.rua-${mode}.sock`), resolve));
  const controller = {
    heard,
    moves: () => heard.filter((phrase) => phrase !== "help"),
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

test("commands come from the controller, with their limits and descriptions", async () => {
  await startController("dry");
  const { mode, commands, example, canSend } = await list("let-me-in");
  assert.equal(mode, "dry");
  assert.equal(canSend, true);
  assert.equal(example, "close and open the claw, then lift 2 cm");
  assert.deepEqual(commands.map(({ name }) => name), ["open", "close", "cycle", "lift", "wave"]);
  assert.deepEqual(commands[3], {
    name: "lift",
    description: "Lift goes up and back.",
    input: { hint: "5–30 mm", min: 5, max: 30, unit: "mm" },
  });
  assert.equal(commands[0].input, null);
});

test("a command added to the controller appears after it restarts", async () => {
  const before = await startController("dry");
  await list();
  await before.stop();
  await startController("dry", {
    help: "Motion      open | turn [10-90 deg] | say [text]\nTurn rotates the base.",
  });
  const { commands } = await list();
  assert.deepEqual(commands, [
    { name: "open", description: "", input: null },
    {
      name: "turn",
      description: "Turn rotates the base.",
      input: { hint: "10-90 deg", min: 10, max: 90, unit: "deg" },
    },
    { name: "say", description: "", input: { hint: "text" } },
  ]);
});

test("looking for commands asks the operator's terminal for help only once", async () => {
  const controller = await startController("live");
  for (let looks = 0; looks < 5; looks++) await list();
  assert.deepEqual(controller.heard, ["help"]);
});

test("without a controller there is nothing to send", async () => {
  assert.deepEqual(await list(), { mode: null, commands: [], example: "", canSend: false });
  const entry = await run({ command: "open", mode: "dry" });
  assert.equal(entry.state, "failed");
  assert.equal(entry.detail, "The controller isn't running.");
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

test("malformed requests are refused", async () => {
  const controller = await startController("live");
  for (const body of ["{", "null", { mode: "live" }, { command: "a\nb", mode: "live" }])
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
  assert.deepEqual(parseHelp("No commands here"), { commands: [], example: "" });
});
