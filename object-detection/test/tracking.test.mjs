import assert from "node:assert/strict";
import { test } from "node:test";
import { findArm, locate, locateBoxes, surface, assignIds } from "../tracking.js";

function scene(centers, pad = true) {
  const width = 360,
    height = 240;
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  function paint(x, y, w, h, rgb) {
    for (let j = y; j < y + h; j++)
      for (let i = x; i < x + w; i++) data.set(rgb, 4 * (j * width + i));
  }
  if (pad) paint(120, 30, 170, 180, [30, 30, 30]);
  for (const [x, y] of centers) {
    paint(x - 26, y - 16, 52, 32, [245, 245, 245]);
    paint(x - 26, y - 16, 5, 32, [215, 14, 22]);
    paint(x + 16, y - 16, 10, 32, [20, 146, 235]);
  }
  return { width, height, data };
}

test("five visible boxes with two on the pad", () => {
  const frame = locate(
    scene([
      [50, 45],
      [50, 115],
      [50, 185],
      [190, 80],
      [245, 150],
    ]),
  );
  assert.equal(frame.boxes.length, 5);
  assert.equal(frame.boxes.filter((b) => b.zone === "in").length, 2);
  assert.equal(frame.boxes.filter((b) => b.zone === "out").length, 3);
});

test("missing pad or boxes never populate a reference layout", () => {
  assert.equal(locate(scene([[150, 150]], false)), null);
  assert.deepEqual(locate(scene([])).boxes, []);
});

test("center near pad boundary has a separate state", () => {
  assert.equal(locate(scene([[120, 120]])).boxes[0].zone, "edge");
});

test("small changes in position preserve IDs and a lost carton disappears", () => {
  const first = assignIds(
    locate(
      scene([
        [50, 45],
        [190, 80],
      ]),
    ),
  );
  const next = assignIds(locate(scene([[191, 82]])), first);
  assert.equal(next.boxes.length, 1);
  assert.equal(next.boxes[0].id, 2);
});

// Cartons drawn at an angle: 52 by 32 pixels, so the red stripe gives a unit of 26.
function closeView(cartons, { padTo = 0, width = 320, height = 240 } = {}) {
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      let rgb = x < padTo ? [30, 30, 30] : [228, 222, 214];
      for (const { x: cx, y: cy, degrees = 0 } of cartons) {
        const a = (degrees * Math.PI) / 180;
        const along = (x - cx) * Math.cos(a) + (y - cy) * Math.sin(a) + 26;
        const across = (y - cy) * Math.cos(a) - (x - cx) * Math.sin(a) + 16;
        if (along < 0 || along > 52 || across < 0 || across > 32) continue;
        rgb = along < 6 ? [215, 14, 22] : along > 41 ? [20, 146, 235] : [245, 245, 245];
      }
      data.set(rgb, 4 * (y * width + x));
    }
  return { width, height, data };
}

test("a close view finds cartons without the pad's outline", () => {
  const image = closeView([{ x: 70, y: 80 }, { x: 160, y: 170 }, { x: 250, y: 80 }], { padTo: 160 });
  const zones = locateBoxes(image, 26)
    .sort((a, b) => a.x - b.x)
    .map((box) => box.zone);
  assert.deepEqual(zones, ["in", "edge", "out"]);
  assert.deepEqual(locateBoxes(closeView([]), 26), []);
  // A carton cut off by the picture can't be placed on either side.
  assert.notEqual(locateBoxes(closeView([{ x: 22, y: 12 }]), 26)[0]?.zone, "in");
});

test("a close view measures the angle to within two degrees", () => {
  for (let degrees = 0; degrees < 360; degrees += 13) {
    const [box] = locateBoxes(closeView([{ x: 160, y: 120, degrees }]), 26);
    const off = ((((box.angle * 180) / Math.PI - degrees + 180) % 360) + 360) % 360 - 180;
    assert.ok(Math.abs(off) < 2, `${degrees} was read as ${degrees + off}`);
  }
});

test("a surface tells pad, table and cartons apart, and what is out of view", () => {
  const image = closeView([{ x: 240, y: 120 }], { padTo: 160 });
  const at = (x, y) => surface(image, { x, y, angle: 0.3, length: 50, width: 30 });
  assert.equal(at(80, 120).dark, 1);
  assert.equal(at(220, 40).light, 1);
  assert.ok(at(240, 120).colored > 0.1);
  const half = at(160, 60);
  assert.ok(half.dark > 0.3 && half.light > 0.3);
  assert.ok(at(0, 0).visible < 0.4);
});

test("edge-connected forearm can be tracked independently of the pad", () => {
  const frame = scene([], false);
  assert.equal(findArm(frame), null);
  for (let y = 145; y < 240; y++) {
    for (let x = 42; x < 74; x++)
      frame.data.set([12, 12, 12, 255], 4 * (y * frame.width + x));
  }
  const arm = findArm(frame);
  assert.ok(arm && arm.inner.y < 160 && arm.base.y > 230);
  assert.equal(locate(frame, { preview: true }), null);
});

test("a narrow dark connection to the pad does not hide cartons", () => {
  const frame = scene([
    [190, 80],
    [245, 150],
  ]);
  for (let y = 108; y < 115; y++)
    for (let x = 0; x < 120; x++)
      frame.data.set([10, 10, 10, 255], 4 * (y * frame.width + x));
  const result = locate(frame, { preview: true });
  assert.equal(result.boxes.length, 2);
  assert.ok(result.corners.every((p) => p.x > 100));
});
