import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rmdir, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, maxActions, so101Joints } from "../src/actions.ts";
import { commands, isStop, listCommands, parseCommands } from "../src/commands.ts";
import { Controller } from "../src/controller.ts";
import { estimate, plan, radians, speedLimits, startupLimits, travelTime, withArmSpeed } from "../src/motion.ts";
import { address, listen, send } from "../src/socket.ts";

const start = {
  arm: "left",
  names: so101Joints,
  joints: [0, -1, 1, -1, 0],
  ranges: null as { min: number; max: number }[] | null,
  opening: 0.5,
  tool: { position: [0.16, 0.01, 0.29], quaternion: [0, 0, 0, 1] },
};
const speed = speedLimits(1);
const steps = (phrase: string, from = start) => plan(parseCommands(phrase), from, speed).job.steps;
const goals = (phrase: string, from = start) =>
  steps(phrase, from).map(({ arms: { left } }) => {
    assert(left.kind === "move" && left.goal.kind === "joints");
    return left.goal.joints.map((q) => Math.round((q * 1800) / Math.PI) / 10);
  });
/** The dashboard's own wording of a result. */
const { summarize } = await import(new URL("../../client/lib/commands.mjs", import.meta.url).href);

test("one batch contains only gripper commands for close and open", () => {
  const actions = parseCommands("Could you please close and open the claw?");
  assert.deepEqual(plan(actions, start, speed).job.steps, [
    { arms: { left: { kind: "gripper", gripper_opening: 0, max_joint_speed: Math.PI / 6 } } },
    { arms: { left: { kind: "gripper", gripper_opening: 1, max_joint_speed: Math.PI / 6 } } },
  ]);
  assert.deepEqual(parseCommands("cycle"), actions);
  assert.deepEqual(parseCommands("close and open the claw (only the claw)"), actions);
  assert.throws(() => parseCommands("close then wave (only the claw)"));
  assert.deepEqual(parseCommands("open the gripper, then lift 2 cm and wave"), [
    { gripper: 1 },
    { lift: 20 },
    { wave: true },
  ]);
  assert.deepEqual(parseCommands("lift 1.1 cm"), [{ lift: 11 }]);
});

test("unsupported requests fail as a whole", () => {
  for (const phrase of [
    "",
    "don't close",
    "open both claws",
    "close and delete",
    "lift 5",
    "lift 4mm",
    "lift 4 cm",
    "lift -1 cm",
    "lift 12.5 mm",
    "open; wave",
    "open\nclose",
    "open then park",
    "cycle, cycle, cycle, close",
    "move up 1m",
    "activate",
    "turn wrist_roll 31 deg",
    "turn wrist_roll",
    "set wrist_roll 1 wrist_roll 2",
    "set 12",
    "set shoulder_pan 10 deg 20 deg",
    "turn wrist_roll 5 deg 10",
  ]) {
    assert.throws(() => parseCommands(phrase), phrase);
  }
  for (const v of [0, -1, 1.51, NaN, Infinity]) assert.throws(() => speedLimits(v));
  assert.equal(speedLimits(1.5).arm, Math.PI / 15);
});

test("stop is understood however it is put, and nothing else is", () => {
  for (const phrase of ["stop", "Stop!", " STOP NOW ", "please stop", "emergency stop", "stop the arm."])
    assert.ok(isStop(phrase), phrase);
  for (const phrase of ["don't stop", "open then stop", "stopwatch", "", null, { stop: 1 }])
    assert.ok(!isStop(phrase), String(phrase));
});

test("joint phrases name any joints, absolute or relative", () => {
  assert.deepEqual(parseCommands("set elbow_flex -12"), [{ joints: { elbow_flex: -12 } }]);
  assert.deepEqual(parseCommands("Set shoulder_pan to 10.5 deg elbow_flex \u221212°"), [
    { joints: { shoulder_pan: 10.5, elbow_flex: -12 } },
  ]);
  assert.deepEqual(parseCommands("turn wrist_roll by 5 degrees, then turn wrist_roll -5"), [
    { turn: { wrist_roll: 5 } },
    { turn: { wrist_roll: -5 } },
  ]);
  assert.throws(() => goals("set elbow -12"), /Unknown joint "elbow".*elbow_flex/);
});

test("later steps build on earlier ones", () => {
  const rest = [0, -57.3, 57.3, -57.3, 0];
  const with_ = (changes: Record<number, number>) => rest.map((q, i) => changes[i] ?? q);
  assert.deepEqual(goals("turn wrist_roll 5 deg then turn wrist_roll 5 deg"), [
    with_({ 4: 5 }),
    with_({ 4: 10 }),
  ]);
  assert.deepEqual(goals("set elbow_flex 40 then wave"), [
    with_({ 2: 40 }),
    with_({ 2: 40, 4: 8 }),
    with_({ 2: 40, 4: -8 }),
    with_({ 2: 40 }),
  ]);
  // A lift needs the tool's position, which isn't known until the joints have moved.
  assert.throws(() => steps("turn elbow_flex 5 deg then lift 10 mm"), /separate move/);
  assert.equal(steps("wave then lift 10 mm").length, 5);
});

test("named joints outside their range are refused, and others are brought just inside", () => {
  const ranges = [1.92, 1.0, 1.69, 1.66, 2.74].map((most) => ({ min: -most, max: most }));
  assert.throws(
    () => goals("set elbow_flex 97", { ...start, ranges }),
    /elbow_flex must stay between -96.8 and 96.8 deg/,
  );
  assert.deepEqual(goals("set elbow_flex 96.8", { ...start, ranges })[0][2], 96.8);
  // An angle read back from the state is accepted, though rounding put it just outside.
  const { left: shown } = plan([{ joints: { shoulder_lift: -57.3 } }], { ...start, ranges }, speed).job.steps[0].arms;
  assert(shown.kind === "move" && shown.goal.kind === "joints");
  assert.equal(shown.goal.joints[1], -1);
  assert.throws(() => goals("turn elbow_flex 30 deg", { ...start, ranges, joints: [0, -1, 1.5, -1, 0] }));
  // Resting 1.5 degrees outside, as RUA allows but refuses as a goal.
  const resting = { ...start, ranges, joints: [0, -1 - radians(1.5), 1, -1, 0] };
  const { job, adjusted } = plan(parseCommands("set wrist_roll 5"), resting, speed);
  const { left } = job.steps[0].arms;
  assert(left.kind === "move" && left.goal.kind === "joints");
  assert.equal(left.goal.joints[1], -1);
  assert.match(adjusted[0], /shoulder_lift moves from -58.8 to -57.3 deg/);
  assert.equal(plan(parseCommands("open"), resting, speed).adjusted.length, 0);
  const far = { ...start, ranges, joints: [0, -1.1, 1, -1, 0] };
  assert.throws(() => goals("set wrist_roll 5", far), /shoulder_lift is at -63 deg/);
  assert.deepEqual(goals("set shoulder_lift -50", far)[0][1], -50); // The way back in.
});

test("faster moves also accelerate harder, and the claw keeps its speed", () => {
  const motion = (most?: number) => {
    const { left } = plan([{ turn: { wrist_roll: 10 } }, { gripper: 1 }], start, withArmSpeed(speed, most)).job.steps[0].arms;
    assert(left.kind === "move");
    return [left.max_joint_speed, left.max_joint_acceleration, left.max_joint_jerk].map((v) =>
      Math.round((v! * 180) / Math.PI),
    );
  };
  assert.deepEqual(motion(), [8, 24, 100]);
  assert.deepEqual(motion(30), [30, 90, 375]);
  assert.deepEqual(motion(2), [2, 24, 100]);
  assert.equal(withArmSpeed(speed, 30).claw, speed.claw);
  for (const most of [0, -1, 30.1, NaN]) assert.throws(() => withArmSpeed(speed, most), /at most 30/);
});

test("durations follow speed, acceleration and jerk", () => {
  const close = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 0.02, `${actual}`);
  close(travelTime(10, 8, 24, 100), 1.82);
  close(travelTime(10, 30, 24, 100), 1.55);
  close(travelTime(10, 30, 90, 375), 0.95);
  assert.equal(travelTime(0, 8, 24, 100), 0);
  const { job } = plan([{ turn: { wrist_roll: 10 } }], start, speed);
  const { seconds, patience } = estimate(job, start);
  close(seconds, 2.07);
  assert.ok(patience > seconds / 0.3 + 2);
  // RUA passes the waypoints of a lift more slowly than its top speed.
  const lift = plan([{ lift: 30 }], start, speed).job;
  assert.ok(estimate(lift, start).seconds > 7);
  const still = new Map(lift.steps.flatMap(({ arms: { left } }) =>
    left.kind === "move" ? [...left.waypoints!.map((w) => w.at), left.goal].map((p) => [JSON.stringify(p), start.joints] as const) : [],
  ));
  assert.equal(estimate(lift, start, still).seconds, 0.5);
});

test("vertical path fixes XY and orientation and reverses every waypoint", () => {
  const [up, back] = steps("lift 3 cm").map((s) => s.arms.left);
  assert(up.kind === "move" && up.goal.kind === "pose" && back.kind === "move");
  assert.deepEqual(back.goal, { kind: "joints", joints: [0, -1, 1, -1, 0] });
  assert.equal(up.gripper_opening, undefined);
  const path = [...up.waypoints!.map((w) => w.at), up.goal];
  assert.equal(path.length, 6);
  path.forEach((p, i) => {
    assert(p.kind === "pose");
    assert.deepEqual(p.orientation, { kind: "quaternion", quaternion: [0, 0, 0, 1] });
    assert.deepEqual(p.position.slice(0, 2), [0.16, 0.01]);
    assert.equal(Math.round(p.position[2] * 1000), 295 + i * 5);
  });
  assert.deepEqual(back.waypoints, [...up.waypoints!].reverse());
});

test("a shift goes straight to one place in small steps and stays there", () => {
  const { job, end } = plan(parseCommands("shift x 12 y -16 mm z 0"), start, speed);
  assert.equal(job.steps.length, 1);
  const { left } = job.steps[0].arms;
  assert(left.kind === "move" && left.goal.kind === "pose");
  const round = (position: readonly number[]) => position.map((p) => Math.round(p * 10000) / 10);
  assert.deepEqual(round(left.goal.position), [172, -6, 290]);
  assert.deepEqual(round(end.tool!), [172, -6, 290]);
  assert.deepEqual(left.goal.orientation, { kind: "quaternion", quaternion: [0, 0, 0, 1] });
  assert.deepEqual(
    left.waypoints!.map(({ at }) => at.kind === "pose" && round(at.position)),
    [[163, 6, 290], [166, 2, 290], [169, -2, 290]],
  );
  assert.equal(describe(parseCommands("shift z -20")), "shift z -20 mm");
  for (const phrase of ["shift", "shift z 0", "shift z 101", "shift w 5", "shift x 5 x 6"])
    assert.throws(() => parseCommands(phrase), phrase);
  assert.throws(() => steps("open then shift z 10"), /separate move/);
  assert.throws(() => steps("shift z 10", { ...start, tool: null as never }), /tool pose/);
});

test("wave uses only the named wrist joint, never the jaw", () => {
  assert.deepEqual(goals("wave").map((joints) => joints[4]), [8, -8, 0]);
  for (const { arms } of steps("wave")) {
    assert(arms.left.kind === "move");
    assert.equal(arms.left.gripper_opening, undefined);
  }
  assert.throws(() => steps("wave", { ...start, names: ["a", "b", "c", "d", "e"] }), /wrist_roll/);
});

test("every listed command works as a dashboard would send it", () => {
  for (const { name, input } of listCommands()) {
    const phrases = input
      ? [input.min, input.max, input.default].map((value) => `${name} ${value} ${input.unit}`)
      : [name];
    for (const phrase of phrases) assert.ok(parseCommands(phrase).length > 0, phrase);
    if (input)
      for (const value of [input.min - 1, input.max + 1])
        assert.throws(() => parseCommands(`${name} ${value} ${input.unit}`));
  }
  assert.equal(new Set(commands.map((c) => c.name)).size, commands.length);
});

test("commands are listed as data, with a turn for each joint", async () => {
  const listing = (await new Controller(speed).command("commands")) as {
    state: string;
    commands: ReturnType<typeof listCommands>;
    example: string;
  };
  assert.equal(listing.state, "ready");
  assert.deepEqual(
    listing.commands.map((c) => c.name),
    ["open", "close", "cycle", "lift", "wave", ...so101Joints.map((joint) => `turn ${joint}`)],
  );
  assert.deepEqual(listing.commands[3], {
    name: "lift",
    description: "Goes straight up, then back down.",
    input: { min: 5, max: 30, default: 30, unit: "mm" },
  });
  assert.equal(describe(parseCommands(listing.example)), "close then open then lift 20 mm");
});

test("the dashboard shows practice, finished and unusual results correctly", async () => {
  const practice = await new Controller(speed).command("turn elbow_flex 5 deg");
  assert.equal(summarize(practice), "Practice only, nothing moved: turn elbow_flex 5.");
  assert.equal(summarize({ job: "j", executionMs: 2100, reached: { joints: {} } }), "Finished in 2.1 s.");
  const unusual = "Finished in 2.1 s. The claw closed on something at 43% open.";
  assert.equal(summarize(unusual), unusual);
});

test("a model can only suggest supported actions, with no execution", async (t) => {
  const c = new Controller(speed, undefined, "test-model");
  let actions = ["close", "open"];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "http://127.0.0.1:11434/api/chat");
    assert.equal(JSON.parse(String(init.body)).model, "test-model");
    return Response.json({ message: { content: JSON.stringify({ actions }) } });
  });
  assert.match(String(await c.operator("ask pinch and let go")), /Suggestion only.*\nclose then open/);
  actions = ["enable"];
  await assert.rejects(c.operator("ask enable"), /No supported action/);
  await assert.rejects(c.command("ask wave"), /Unknown action/);
});

test("dry runs need no credentials, live mode rejects non-interactive startup", () => {
  const invoke = (...args: string[]) =>
    spawnSync(process.execPath, ["src/main.ts", ...args], {
      input: "",
      encoding: "utf8",
      env: { PATH: "", RUA_API_URL: "invalid" },
    });
  assert.equal(JSON.parse(invoke("close then open").stdout).dryRun, true);
  const result = invoke("--live", "--robot", "fake", "open");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /interactive/);
});

test("quit exits even if the program that started it keeps the input open", async () => {
  const child = spawn(process.execPath, ["src/main.ts"]);
  child.stdin.write("quit\n");
  child.stdout.resume();
  assert.deepEqual(await once(child, "exit", { signal: AbortSignal.timeout(10_000) }), [0, null]);
});

async function socketIn(t: { after: (fn: () => Promise<void>) => void }, execute: Parameters<typeof listen>[1]) {
  const dir = await mkdtemp(join(tmpdir(), "cs2-"));
  const path = join(dir, "cmd.sock");
  const close = await listen(path, execute);
  t.after(async () => {
    close();
    await rmdir(dir);
  });
  return path;
}

test("local sender is separated by mode and cannot enable, resume or power down", async (t) => {
  assert.notEqual(address(true), address(false));
  const c = new Controller(speed);
  const path = await socketIn(t, (text) => c.command(text));
  assert.equal((await stat(path)).mode & 0o077, 0);
  const reply = await send(path, "cycle");
  assert(reply.ok);
  assert.equal((reply.result as { actions: string }).actions, "close then open");
  for (const cmd of ["enable", "resume", "park", "release supported", "clear fault", "quit", "open\nclose"])
    assert.equal((await send(path, cmd)).ok, false);
});

test("a command that arrives too late is not run, a stop always is", async (t) => {
  const ran: unknown[] = [];
  const path = await socketIn(t, async (text, expires) => ran.push([text, expires]));
  const late = await send(path, { command: "wave", expires: Date.now() - 1 });
  assert(!late.ok);
  assert.match(late.error, /too late/);
  const soon = Date.now() + 5000;
  assert.equal((await send(path, { command: "open", expires: soon })).ok, true);
  assert.equal((await send(path, { command: "close" } as never)).ok, false);
  assert.equal((await send(path, { command: "stop!", expires: 1 })).ok, true);
  assert.equal((await send(path, { command: "stop" } as never)).ok, true);
  assert.deepEqual(ran, [["open", soon], ["stop!", undefined], ["stop", undefined]]);
});

test("a program that closes its side after asking still gets the answer", async (t) => {
  const path = await socketIn(t, async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return "moved";
  });
  const socket = createConnection(path);
  socket.end('"cycle"\n');
  let reply = "";
  for await (const chunk of socket) reply += chunk;
  assert.deepEqual(JSON.parse(reply), { ok: true, result: "moved" });
});

test("a crashed controller does not block the next one, a running one does", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cs2-"));
  const path = join(dir, "cmd.sock");
  const crashed = spawn(process.execPath, [
    "-e",
    `require("node:net").createServer().listen(${JSON.stringify(path)}, () => console.log("up"))`,
  ]);
  await once(crashed.stdout, "data");
  await assert.rejects(listen(path, async () => "second"), /EADDRINUSE/);
  crashed.kill("SIGKILL");
  await once(crashed, "exit");
  assert.ok(await stat(path));
  const close = await listen(path, async () => "recovered");
  t.after(async () => {
    close();
    await rmdir(dir);
  });
  assert.deepEqual(await send(path, "status"), { ok: true, result: "recovered" });
});

test("a phrase has room for as many actions as a move", () => {
  assert.equal(parseCommands(Array(maxActions).fill("open").join(", ")).length, maxActions);
});

test("fast startup reduces planned arm travel time without changing the claw", () => {
  assert.deepEqual(startupLimits(), speed);
  assert.deepEqual(startupLimits("0.5"), speedLimits(0.5));
  assert.throws(() => startupLimits("0.5", true), /either/);
  const fast = startupLimits(undefined, true);
  assert.deepEqual(fast, { arm: radians(12), claw: speed.claw });
  const duration = (limits: typeof fast) =>
    estimate(plan([{ turn: { wrist_roll: 10 } }], start, limits).job, start).seconds;
  assert.ok(duration(fast) < duration(speed));
});
