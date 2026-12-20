import assert from "node:assert/strict";
import { test } from "node:test";
import { runTask } from "../tasks.js";
import { lessons } from "../teach.js";
import { createWorld, onPad, taught } from "./world.js";

const quiet = { say: () => {}, save: async () => "picture.jpg" };
const answers = (...list) => async () => list.shift();
const lesson = (name, world, options) =>
  lessons[name]({ arm: world.arm, cameras: world.cameras, setup: { look: [] }, ...quiet, ...options });

test("a robot taught step by step can then move a box", async () => {
  // Outside the pad, 80 degrees round, with the box between the jaws at grip height.
  const round = { shoulder_pan: 80 };
  const x = 260 * Math.cos((80 * Math.PI) / 180);
  const y = 260 * Math.sin((80 * Math.PI) / 180);
  const world = createWorld({ boxes: [{ x, y, angle: 80 }], start: { joints: round, z: 20 } });
  let setup = await lesson("grasp", world, { pad: "8", ask: answers("y", "70") });
  assert.deepEqual(world.moves, [{ shift: { x: 0, y: 0, z: 100 } }]);
  const expected = taught().grasp;
  for (const name of ["gripMm", "workMm", "padMm", "unit"]) assert.equal(setup.grasp[name], expected[name]);
  assert.ok(Math.hypot(setup.grasp.view.x - 168, setup.grasp.view.y - 126) < 6);

  for (const pan of [-60, 60]) {
    await world.arm.move([{ joints: { shoulder_pan: pan } }]);
    setup = await lesson("look", world, { setup });
  }
  assert.deepEqual(setup.look.map(({ azimuth }) => azimuth), [-60, 60]);

  const phone = createWorld({ phone: true });
  setup = await lesson("overhead", phone, { setup, ask: answers("240, 368") });
  assert.deepEqual(setup.overhead, taught().overhead);
  assert.deepEqual(phone.moves, []);

  const table = createWorld({ boxes: [{ x: 160, y: 190, angle: 110 }], phone: true });
  await runTask("move_box_inside_arena", { arm: table.arm, cameras: table.cameras, setup, minutes: 0.2 });
  assert.ok(onPad(table.boxes[0]));
});

test("teaching the grip moves nothing until the operator agrees", async () => {
  const world = createWorld({ boxes: [{ x: 260, y: 0 }], start: { z: 20 } });
  await assert.rejects(lesson("grasp", world, { ask: answers("y", "70") }), /--pad/);
  await assert.rejects(lesson("grasp", world, { pad: "8", rise: "300", ask: answers("y") }), /60 to 100/);
  await assert.rejects(lesson("grasp", world, { pad: "8", ask: answers("") }), /Nothing moved/);
  assert.deepEqual(world.moves, []);
  await assert.rejects(lesson("grasp", world, { pad: "8", ask: answers("y", "20") }), /not 1/);
});

test("poses must be at the taught height, and a new height clears them", async () => {
  const setup = taught();
  await assert.rejects(lesson("look", createWorld(), { setup: { look: [] } }), /grip first/);
  await assert.rejects(lesson("look", createWorld({ start: { z: 100 } }), { setup }), /shift z 20/);
  assert.equal((await lesson("look", createWorld(), { setup, reset: true })).look.length, 1);
  const world = createWorld({ boxes: [{ x: 260, y: 0 }], start: { z: 35 } });
  const again = await lesson("grasp", world, { setup, pad: "8", ask: answers("y", "70") });
  assert.deepEqual([again.grasp.workMm, again.look], [135, []]);
  assert.deepEqual(again.overhead, setup.overhead);
});
