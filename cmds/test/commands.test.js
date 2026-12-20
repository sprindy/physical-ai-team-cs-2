import assert from "node:assert/strict";
import { test } from "node:test";
import { onPad } from "../../tasks/test/world.js";
import { commands } from "../commands.js";
import { inventory } from "../inventory.js";
import { batchScene } from "../simulation.js";

const pickups = (world) => world.moves.filter((step) => step.gripper === 0).length;

for (const [name, inside] of [["boxes-in", true], ["boxes-out", false]]) {
  test(`${name} moves only the remaining box and stops without another sweep`, async () => {
    const world = batchScene(!inside);
    const correct = batchScene(inside).boxes[0];
    world.boxes[0] = { ...correct };
    const result = await commands[name](world);
    assert.equal(result.moved, 1);
    assert.equal(result.total, 2);
    assert.equal(pickups(world), 1);
    assert.deepEqual(world.boxes[0], correct);
    assert.ok(world.boxes.every((box) => onPad(box) === inside));

    const before = world.moves.length;
    assert.equal((await commands[name](world)).moved, 0);
    assert.equal(world.moves.length, before);
  });
}

test("a round trip reuses the same scene and asks before every drop", async () => {
  const world = batchScene(false);
  const drops = [];
  const counts = [];
  world.confirm = async (_, seen) => { counts.push(seen); return true; };
  world.confirmDrop = async (zone) => { drops.push(zone); return true; };
  await commands["boxes-in"](world);
  assert.ok(world.boxes.every(onPad));
  await commands["boxes-out"](world);
  assert.ok(world.boxes.every((box) => !onPad(box)));
  assert.deepEqual(counts, [{ in: 0, out: 2 }, { in: 2, out: 0 }]);
  assert.deepEqual(drops, ["in", "in", "out", "out"]);
  assert.equal(pickups(world), 4);
});

test("whoever watches hears each step and the count after every box", async () => {
  const world = batchScene(false);
  const stages = [];
  const counts = [];
  world.stage = (name) => stages.push(name);
  world.progress = (now) => counts.push(now);
  await commands["boxes-in"](world);
  const lap = ["observe", "align", "pick", "carry", "place", "verify"];
  assert.deepEqual(stages, ["observe", ...lap, ...lap]);
  assert.deepEqual(counts, [
    { moved: 0, left: 2, total: 2, counts: { in: 0, out: 2 } },
    { moved: 1, left: 1, total: 2, counts: { in: 1, out: 1 } },
    { moved: 2, left: 0, total: 2, counts: { in: 2, out: 0 } },
  ]);
});

test("a stop while carrying says the claw may hold a box", async () => {
  const world = batchScene(true);
  const stop = new AbortController();
  world.signal = stop.signal;
  world.stage = (name) => name === "carry" && stop.abort();
  await assert.rejects(commands["boxes-out"](world), { code: "stopped", holding: true });
  // A grasp that closed on nothing leaves nothing to hold.
  const empty = batchScene(true);
  empty.slippery = true;
  await assert.rejects(commands["boxes-out"](empty), (error) => error.code === "missed" && !error.holding);
});

test("no overhead image or no detections cannot establish completion", async () => {
  const world = batchScene(false);
  world.boxes.length = 0;
  await assert.rejects(commands["boxes-in"](world), { code: "unclear" });
  world.cameras.overhead = async () => null;
  await assert.rejects(commands["boxes-out"](world), { code: "camera" });
  assert.deepEqual(world.moves, []);
});

test("a count change while waiting for confirmation cancels before motion", async () => {
  const world = batchScene(true);
  world.confirm = async () => { world.boxes.pop(); return true; };
  await assert.rejects(commands["boxes-out"](world), { code: "changed" });
  assert.deepEqual(world.moves, []);
});

test("a frozen or lost overview after release prevents the next pickup", async () => {
  for (const lost of [false, true]) {
    const world = batchScene(false);
    const first = await world.cameras.overhead();
    world.cameras.overhead = async () => lost && pickups(world) ? null : first;
    await assert.rejects(commands["boxes-in"](world), { code: lost ? "camera" : "progress" });
    assert.equal(pickups(world), 1);
  }
});

test("an interrupted batch never starts a second pickup", async () => {
  const world = batchScene(true);
  const stop = new AbortController();
  world.signal = stop.signal;
  world.beforeMove = ([step]) => { if (step.gripper === 1) stop.abort(); };
  await assert.rejects(commands["boxes-out"](world), { code: "stopped" });
  assert.equal(pickups(world), 1);
});

test("a failed grasp stops the batch immediately", async () => {
  const world = batchScene(false);
  world.slippery = true;
  await assert.rejects(commands["boxes-in"](world), { code: "missed" });
  assert.equal(pickups(world), 1);
});

test("a center on either side cannot hide a box crossing the border", () => {
  const frame = {
    width: 300, height: 200,
    corners: [{ x: 100, y: 30 }, { x: 250, y: 30 }, { x: 250, y: 170 }, { x: 100, y: 170 }],
  };
  for (const [x, zone] of [[90, "out"], [110, "in"], [100, "edge"]]) {
    const boxes = [{ x, y: 100, angle: Math.PI / 4, length: 50, width: 30, zone }];
    assert.throws(() => inventory({ ...frame, boxes }), { code: "unclear" });
  }
});
