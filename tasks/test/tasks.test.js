import assert from "node:assert/strict";
import { test } from "node:test";
import { TaskError } from "../errors.js";
import { planStops } from "../setup.js";
import { runTask } from "../tasks.js";
import { createWorld, onPad, taught } from "./world.js";

const setup = taught();
const at = (pan, reach = 260) => ({
  x: reach * Math.cos((pan * Math.PI) / 180),
  y: reach * Math.sin((pan * Math.PI) / 180),
});
const run = (name, world, options = {}) =>
  runTask(name, { arm: world.arm, cameras: world.cameras, setup, minutes: 0.2, ...options });
const failsWith = (code) => (error) => {
  assert.ok(error instanceof TaskError, error.stack);
  assert.equal(error.code, code, error.message);
  return true;
};
const closed = (world) => world.moves.some((step) => step.gripper === 0);

test("a box already in view is found without moving", async () => {
  const world = createWorld({ boxes: [{ x: 265, y: 5, angle: 20 }] });
  const result = await run("find_boxes", world);
  assert.equal(result.outcome, "found");
  assert.equal(result.box.zone, "in");
  assert.deepEqual(world.moves, []);
});

test("with no box in view, it sweeps until one is", async () => {
  const world = createWorld({ boxes: [{ ...at(58), angle: 80 }] });
  const result = await run("find_boxes", world);
  assert.equal(result.box.zone, "out");
  assert.ok(world.moves.length > 0);
  assert.ok(world.moves.every((step) => step.joints), "a sweep only visits taught places");
});

test("a sweep goes around again for a box that appears later", async () => {
  const world = createWorld();
  world.beforeLook = () => {
    if (world.pictures === 14) world.boxes.push({ ...at(-50), angle: 10 });
  };
  assert.equal((await run("find_boxes", world)).outcome, "found");
  assert.ok(world.pictures > planStops(setup.look).length);
});

test("it gives up when the time is over", async () => {
  await assert.rejects(run("find_boxes", createWorld(), { minutes: 0.01 }), failsWith("not_found"));
});

test("looking for outside boxes ignores those on the pad and its edge", async () => {
  const inside = { x: 260, y: 20 };
  const world = createWorld({ boxes: [inside, { ...at(-52), angle: -60 }] });
  const result = await run("find_boxes_outside_arena", world);
  assert.equal(result.box.zone, "out");

  const edge = createWorld({ boxes: [inside, { x: 250, y: 110, angle: 0 }] });
  await assert.rejects(run("find_boxes_outside_arena", edge, { minutes: 0.02 }), (error) => {
    assert.match(error.message, /edge/);
    return failsWith("not_found")(error);
  });
});

test("the overhead camera decides where to look first", async () => {
  for (const pan of [-57, 57]) {
    const boxes = [{ ...at(pan), angle: 30 }];
    const world = createWorld({ boxes, phone: true });
    await run("find_boxes_outside_arena", world);
    const pans = world.moves.map((step) => Math.sign(step.joints.shoulder_pan)).filter(Boolean);
    assert.ok(pans.every((sign) => sign === Math.sign(pan)), `went the wrong way for ${pan}`);
  }
});

for (const angle of [0, 35, 90, 160, 250])
  test(`a box outside, turned ${angle} degrees, ends up inside`, async () => {
    const world = createWorld({ boxes: [{ ...at(50, 250), angle }] });
    const result = await run("move_box_inside_arena", world);
    assert.equal(result.outcome, "moved");
    assert.ok(onPad(world.boxes[0]));
    assert.equal((await world.arm.state()).gripper, 1);
    assert.equal((await world.arm.state()).toolMm[2].toFixed(0), "120");
  });

test("a box inside ends up outside and the others stay put", async () => {
  const other = { ...at(-55), angle: 15 };
  const world = createWorld({ boxes: [{ x: 250, y: 30, angle: 70 }, other], phone: true });
  const result = await run("move_box_outside_arena", world);
  assert.equal(result.outcome, "moved");
  assert.ok(!onPad(world.boxes[0]));
  assert.deepEqual({ x: world.boxes[1].x, y: world.boxes[1].y, angle: world.boxes[1].angle }, other);
  assert.deepEqual(result.overhead, ["out", "out"]);
});

test("a box with coordinates is reached directly", async () => {
  // Not implemented by the detector yet, so add what it is expected to report.
  const { directionTo } = await import("../tasks.js");
  const frame = {
    width: 480,
    height: 400,
    corners: [],
    boxes: [
      { zone: "in", position: { x: 260, y: 0 } },
      { zone: "out", position: { x: 100, y: 200 } },
    ],
  };
  const hint = directionTo(frame, "out", undefined, 0);
  assert.deepEqual(hint.position, { x: 100, y: 200 });
  assert.equal(Math.round(hint.azimuth), 63);
  assert.equal(directionTo({ ...frame, boxes: [] }, "out", setup.overhead, 0), null);
});

test("an empty grasp is noticed and the box isn't carried", async () => {
  const world = createWorld({ boxes: [{ ...at(50), angle: 40 }] });
  world.slippery = true;
  await assert.rejects(run("move_box_inside_arena", world), failsWith("missed"));
  assert.deepEqual((({ x, y }) => ({ x, y }))(world.boxes[0]), at(50));
});

test("a box lost on the way keeps the claw closed", async () => {
  const world = createWorld({ boxes: [{ ...at(50), angle: 40 }] });
  world.beforeMove = (steps) => {
    if (closed(world) && steps[0].joints) world.drop();
  };
  await assert.rejects(run("move_box_inside_arena", world), failsWith("slipped"));
  assert.notEqual(world.moves.at(-1).gripper, 1);
});

test("a box that disappears while lining up is never gripped", async () => {
  const world = createWorld({ boxes: [{ ...at(50), angle: 40 }] });
  world.beforeMove = (steps) => {
    if (steps[0].shift?.y === 10) world.boxes = [];
  };
  await assert.rejects(run("move_box_inside_arena", world), failsWith("lost"));
  assert.ok(!closed(world));
});

test("boxes too close together are left alone", async () => {
  const boxes = [
    { x: 150, y: 190, angle: 0 },
    { x: 150, y: 242, angle: 0 },
  ];
  const world = createWorld({ boxes });
  await assert.rejects(run("move_box_inside_arena", world, { minutes: 0.02 }), (error) => {
    assert.match(error.message, /too close/);
    return failsWith("not_found")(error);
  });
  assert.ok(!closed(world));
});

test("without a clear spot nothing is picked up", async () => {
  // The detector can't see these, but they still aren't clear pad.
  const full = [-80, -20, 40, 100].flatMap((y) => [200, 280].map((x) => ({ x, y, plain: true })));
  const world = createWorld({ boxes: [{ ...at(56), angle: 40 }, ...full] });
  await assert.rejects(run("move_box_inside_arena", world, { minutes: 0.02 }), failsWith("no_spot"));
  assert.ok(!closed(world));
});

test("a refused move ends the task without another", async () => {
  const world = createWorld({ boxes: [{ ...at(50), angle: 40 }] });
  let refused = 0;
  world.beforeMove = (steps) => {
    if (refused) refused++;
    if (steps[0].shift) {
      refused++;
      throw new TaskError("refused", "RUA refused: out of reach");
    }
  };
  await assert.rejects(run("move_box_inside_arena", world), failsWith("refused"));
  assert.equal(refused, 1);
});

test("stopping ends the task and warns about a held box", async () => {
  const world = createWorld({ boxes: [{ ...at(50), angle: 40 }] });
  const stopping = new AbortController();
  world.beforeMove = (steps) => {
    if (closed(world) && steps[0].joints) stopping.abort();
  };
  await assert.rejects(run("move_box_inside_arena", world, { signal: stopping.signal }), (error) => {
    assert.match(error.message, /may still hold a box/);
    return failsWith("stopped")(error);
  });
  assert.notEqual(world.moves.at(-1).gripper, 1);
});

test("nothing moves until it is confirmed, taught, ready and open", async () => {
  const world = createWorld({ boxes: [at(50)] });
  const move = (options) => run("move_box_inside_arena", world, options);
  await assert.rejects(move({ confirm: async () => false }), failsWith("declined"));
  await assert.rejects(move({ setup: { look: [] } }), failsWith("setup"));
  await assert.rejects(move({ setup: { ...setup, look: setup.look.slice(1) } }), failsWith("setup"));
  const arm = { ...world.arm, state: async () => ({ state: "paused", reason: "Stopped by operator." }) };
  await assert.rejects(move({ arm }), failsWith("not_ready"));
  const shut = createWorld({ start: { gripper: 0.4 } });
  await assert.rejects(run("move_box_inside_arena", shut), failsWith("not_ready"));
  assert.deepEqual([...world.moves, ...shut.moves], []);
});

test("an arm below its working height rises before it moves sideways", async () => {
  const world = createWorld({ boxes: [{ ...at(50), angle: 40 }], start: { z: 60 } });
  await run("find_boxes", world);
  assert.deepEqual(world.moves[0], { shift: { x: 0, y: 0, z: 60 } });
});

test("taught poses are filled in so that no joint turns over 15 degrees", () => {
  const stops = planStops(setup.look);
  assert.equal(stops.length, 9);
  for (let i = 1; i < stops.length; i++)
    for (const name in stops[i].joints)
      assert.ok(Math.abs(stops[i].joints[name] - stops[i - 1].joints[name]) <= 15);
});
