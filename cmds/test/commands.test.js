import assert from "node:assert/strict";
import { test } from "node:test";
import { onPad } from "../../tasks/test/world.js";
import { commands } from "../commands.js";
import { inventory } from "../inventory.js";
import { batchScene, simulate, sortScene } from "../simulation.js";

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

test("hazards-in feels each box once, moves only those on the wrong side and counts after each", async () => {
  const world = sortScene();
  const [emptyInside, fullOutside, emptyOutside] = world.boxes.map((box) => ({ ...box }));
  const progress = [];
  world.progress = (now) => progress.push(now);
  const result = await commands["hazards-in"](world);
  assert.deepEqual(result, {
    task: "contain_hazards", outcome: "complete",
    checked: 3, moved: 2, hazards: 1, safe: 2, total: 3, counts: { in: 1, out: 2 },
  });
  assert.equal(pickups(world), 3, "a box put back down is never picked up again");
  assert.deepEqual(world.boxes.map(onPad), [false, true, false]);
  assert.deepEqual(world.boxes.map(({ hard }) => hard), [false, true, false]);
  const shift = (box, was) => Math.hypot(box.x - was.x, box.y - was.y);
  assert.ok(shift(world.boxes[2], emptyOutside) < 3, "the safe box outside went back down where it was");
  assert.ok(shift(world.boxes[0], emptyInside) > 50 && shift(world.boxes[1], fullOutside) > 50);
  assert.deepEqual(progress.map(({ moved, left }) => [moved, left]), [[0, 3], [1, 2], [2, 1], [3, 0]]);
});

test("a box is felt only against two taught boxes that feel different", async () => {
  const world = simulate("box-check");
  const checked = await commands["box-check"](world);
  assert.deepEqual([checked.kind, checked.reading, checked.from, checked.to], ["hard", { opening: 0.5, load: 9 }, "out", "out"]);
  assert.equal(onPad(world.boxes[0]), false);

  for (const feel of [undefined, { soft: { opening: 0.4, load: 1 } }, { soft: { opening: 0.4, load: 1 }, hard: { opening: 0.41, load: 1.5 } }]) {
    const untaught = simulate("box-check");
    untaught.setup.feel = feel;
    await assert.rejects(commands["box-check"](untaught), { code: "feel", message: /Nothing moved/ });
    assert.equal(untaught.moves.length, 0);
  }

  // Teaching returns what to save, and only replaces the kind that was taught.
  const taughtFull = await commands["feel-full"](simulate("feel-full"));
  assert.deepEqual(taughtFull.feel.hard, { opening: 0.5, load: 9 });
  const empty = simulate("feel-empty");
  empty.setup.feel = undefined;
  assert.deepEqual((await commands["feel-empty"](empty)).feel, { soft: { opening: 0.4, load: 1.2 } });
});

test("teaching how a box feels only closes the claw on one held in it, and opens again", async () => {
  // Nothing taught, no camera: the box is in someone's hand, between the jaws.
  const world = simulate("feel-full");
  const asked = [];
  const taught = await commands["feel-full"]({
    arm: world.arm,
    hold: async (step) => {
      asked.push([step, world.moves.length]);
      return true;
    },
  });
  assert.deepEqual(world.moves, [{ gripper: 0 }, { gripper: 1 }], "the arm goes nowhere");
  assert.deepEqual(asked, [["grab", 0], ["release", 1]], "it waits for the box, and for a hand under it");
  assert.deepEqual(taught.reading, { opening: 0.5, load: 9 });
  assert.equal(world.pictures, 0);

  // A claw that was closed opens first. With nobody ready to catch it, it keeps hold.
  const closed = simulate("feel-empty");
  closed.drop();
  const kept = await commands["feel-empty"]({ arm: closed.arm, hold: async (step) => step === "grab" });
  assert.deepEqual(closed.moves, [{ gripper: 1 }, { gripper: 0 }]);
  assert.deepEqual(kept.feel, { soft: { opening: 0.4, load: 1.2 } });

  // No box between the jaws, or nobody to say it is there: nothing is taught.
  const nothing = simulate("feel-empty");
  nothing.boxes.length = 0;
  await assert.rejects(commands["feel-empty"]({ arm: nothing.arm }), { code: "missed" });
  const refused = simulate("feel-empty");
  await assert.rejects(commands["feel-empty"]({ arm: refused.arm, hold: async () => false }), { code: "declined" });
  assert.deepEqual(refused.moves, []);
});

test("without load readings the claw's opening alone tells the boxes apart", async () => {
  const world = simulate("box-check");
  const { state } = world.arm;
  world.arm.state = async () => {
    const now = await state();
    return { ...now, joints: now.joints.map(({ effort, ...joint }) => ({ ...joint, effort: null })) };
  };
  const checked = await commands["box-check"](world);
  assert.deepEqual([checked.kind, checked.reading], ["hard", { opening: 0.5, load: null }]);
});
