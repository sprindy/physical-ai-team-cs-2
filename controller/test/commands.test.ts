import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rmdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCommands } from "../src/commands.ts";
import { Controller } from "../src/controller.ts";
import { plan, speedLimits } from "../src/motion.ts";
import { address, listen, send } from "../src/socket.ts";

const state = {
  arm: "left",
  measured_joints: [0, -1, 1, -1, 0],
  tool: {
    position: [0.16, 0.01, 0.29],
    quaternion: [0, 0, 0, 1],
  },
};
const speed = speedLimits(1);

test("one batch contains only gripper commands for close and open", () => {
  const commands = parseCommands("Could you please close and open the claw?");
  assert.deepEqual(plan(commands, state, 4, speed).steps, [
    { arms: { left: { kind: "gripper", gripper_opening: 0, max_joint_speed: Math.PI / 6 } } },
    { arms: { left: { kind: "gripper", gripper_opening: 1, max_joint_speed: Math.PI / 6 } } },
  ]);
  assert.deepEqual(parseCommands("cycle"), commands);
  assert.deepEqual(parseCommands("close and open the claw (only the claw)"), commands);
  assert.throws(() => parseCommands("close then wave (only the claw)"));
  assert.deepEqual(parseCommands("open the gripper, then lift 2 cm and wave"), [
    { kind: "open" },
    { kind: "lift", mm: 20 },
    { kind: "wave" },
  ]);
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
    "open; wave",
    "open\nclose",
    "open then park",
    "cycle, cycle, cycle, close",
    "move up 1m",
    "activate",
  ]) {
    assert.throws(() => parseCommands(phrase), phrase);
  }
  for (const v of [0, -1, 1.51, NaN, Infinity]) assert.throws(() => speedLimits(v));
  assert.equal(speedLimits(1.5).arm, Math.PI / 15);
});

test("vertical path fixes XY and orientation and reverses every waypoint", () => {
  const steps = plan(parseCommands("lift 3 cm"), state, 4, speed).steps;
  assert.equal(steps.length, 2);
  const [up, back] = steps.map((s) => s.arms.left);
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

test("wave uses only the named wrist joint, never the jaw", () => {
  const steps = plan(parseCommands("wave"), state, 4, speed).steps;
  const angles = steps.map((step) => {
    const m = step.arms.left;
    assert(m.kind === "move" && m.goal.kind === "joints");
    assert.deepEqual(m.goal.joints.slice(0, 4), [0, -1, 1, -1]);
    assert.equal(m.gripper_opening, undefined);
    return Math.round((m.goal.joints[4] * 180) / Math.PI);
  });
  assert.deepEqual(angles, [8, -8, 0]);
  assert.throws(() => plan(parseCommands("wave"), state, -1, speed));
});

test("a model can only suggest supported actions, with no execution", async (t) => {
  const c = new Controller(speed, undefined, "test-model");
  let actions = ["close", "open"];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "http://127.0.0.1:11434/api/chat");
    assert.equal(JSON.parse(String(init.body)).model, "test-model");
    return Response.json({ message: { content: JSON.stringify({ actions }) } });
  });
  assert.match(String(await c.command("ask pinch and let go")), /Suggestion only.*\nclose then open/);
  actions = ["enable"];
  await assert.rejects(c.command("ask enable"), /No supported action/);
  await assert.rejects(c.command("ask wave", true), /Unknown action/);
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

test("local sender is separated by mode and cannot enable, resume or power down", async (t) => {
  assert.notEqual(address(true), address(false));
  const dir = await mkdtemp(join(tmpdir(), "cs2-"));
  const path = join(dir, "cmd.sock");
  const c = new Controller(speed);
  const close = await listen(path, (text) => c.command(text, true));
  t.after(async () => {
    close();
    await rmdir(dir);
  });
  assert.equal((await stat(path)).mode & 0o077, 0);
  const reply = await send(path, "cycle");
  assert(reply.ok);
  assert.equal((reply.result as { actions: string }).actions, "close then open");
  for (const cmd of ["enable", "resume", "park", "release supported", "quit", "open\nclose"])
    assert.equal((await send(path, cmd)).ok, false);
});
