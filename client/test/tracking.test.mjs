import assert from "node:assert/strict";
import { test } from "node:test";
import { locate, assignIds } from "../public/tracking.js";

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
