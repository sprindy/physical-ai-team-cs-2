import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runTask } from "../../tasks/tasks.js";
import { createWorld, taught } from "../../tasks/test/world.js";

const cli = fileURLToPath(new URL("../run.js", import.meta.url));
function invoke(...args) {
  return spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    env: { ...process.env, CONTROLLER_KEY: "" },
    timeout: 15_000,
  });
}

for (const [skill, task, from, to] of [
  ["box-in", "move_box_inside_arena", "out", "in"],
  ["box-out", "move_box_outside_arena", "in", "out"],
]) {
  test(`${skill} completes one offline transfer without a controller key`, () => {
    const result = invoke(skill);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      skill, mode: "simulation", task, outcome: "moved", from, to, overhead: [to],
    });
  });

  test(`${skill} refuses noninteractive live use without falling back to simulation`, () => {
    const result = invoke(skill, "--live");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /terminal/);
    assert.equal(result.stdout, "");
  });
}

for (const [skill, to] of [["boxes-in", "in"], ["boxes-out", "out"]]) {
  test(`${skill} simulates a complete batch by default`, () => {
    const result = invoke(skill);
    assert.equal(result.status, 0, result.stderr);
    const data = JSON.parse(result.stdout);
    assert.equal(data.mode, "simulation");
    assert.equal(data.outcome, "complete");
    assert.equal(data.moved, 2);
    assert.equal(data.counts[to], 2);
    assert.equal(data.counts[data.from], 0);
  });

  test(`${skill} requires an operator for live motion`, () => {
    const result = invoke(skill, "--live");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /terminal/);
    assert.equal(result.stdout, "");
  });
}

test("two directions or a still photo cannot start a box skill", () => {
  for (const args of [["box-in", "box-out"], ["box-out", "--image", "photo.jpeg"]]) {
    const result = invoke(...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
  }
});

test("declining a newly blocked destination prevents descent and release", async () => {
  const world = createWorld({ boxes: [{ x: 160, y: 192, angle: 35 }] });
  const setup = taught();
  let atDrop;
  await assert.rejects(runTask("move_box_inside_arena", {
    arm: world.arm, cameras: world.cameras, setup,
    confirmDrop: async (zone) => {
      assert.equal(zone, "in");
      const { toolMm: [x, y, z], gripper } = await world.arm.state();
      assert.equal(z, setup.grasp.workMm);
      assert.equal(gripper, 0.4);
      world.boxes.push({ x, y, angle: 0 });
      atDrop = world.moves.length;
      return false;
    },
  }), { code: "declined", message: /may still hold a box/ });
  assert.equal(world.moves.length, atDrop);
  assert.equal((await world.arm.state()).gripper, 0.4);
});

test("the grip is checked again after the operator confirms the drop", async () => {
  const world = createWorld({ boxes: [{ x: 250, y: 30, angle: 70 }] });
  await assert.rejects(runTask("move_box_outside_arena", {
    arm: world.arm, cameras: world.cameras, setup: taught(),
    confirmDrop: async (zone) => {
      assert.equal(zone, "out");
      world.drop();
      return true;
    },
  }), { code: "slipped" });
  assert.ok(!world.moves.some((step) => step.gripper === 1));
});
