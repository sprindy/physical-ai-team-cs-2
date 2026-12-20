import test from "node:test";
import assert from "node:assert/strict";
import { fuse, transform } from "../fusion.js";
import { cameraRole, frameTimes, fullPad } from "../dashboard.js";

const corners = [
  { x: 10, y: 10 },
  { x: 110, y: 10 },
  { x: 110, y: 110 },
  { x: 10, y: 110 },
];
const box = (id, x, y, angle = 0) => ({
  id,
  x,
  y,
  angle,
  length: 25,
  zone: "in",
});
const boxes = [box(1, 20, 30), box(2, 70, 80), box(3, 135, 40)];
const shot = (items = boxes) => ({
  frame: { corners, unit: 20, boxes: items },
  received: 5000,
});
test("perspective transform aligns corners and reverses an interior point", () => {
  const tilted = [
    { x: 21, y: 30 },
    { x: 80, y: 23 },
    { x: 105, y: 91 },
    { x: 13, y: 86 },
  ];
  const map = transform(corners, tilted);
  corners.forEach((p, i) =>
    assert.ok(
      Math.hypot(map(p).x - tilted[i].x, map(p).y - tilted[i].y) < 1e-6,
    ),
  );
  const p = transform(tilted, corners)(map(boxes[0]));
  assert.ok(Math.hypot(p.x - 20, p.y - 30) < 1e-6);
  assert.equal(
    transform(
      corners,
      corners.map(() => corners[0]),
    )(p),
    null,
  );
});
test("rotated wrist maps to phone IDs without duplicating a third carton", () => {
  const wrist = shot([
    box(7, 90, 20, Math.PI / 2),
    box(6, 40, 70, Math.PI / 2),
  ]);
  const result = fuse(shot(), wrist, 5100);
  assert.deepEqual(result.links, [
    { id: 1, wristId: 7 },
    { id: 2, wristId: 6 },
  ]);
  assert.equal(result.frame.boxes.length, 3);
  assert.equal(result.frame.boxes[2].paired, undefined);
});
test("fusion weights timing quality and flags conflicting zones", () => {
  const phone = shot(),
    wrist = shot([{ ...boxes[0], x: 25, zone: "out" }, boxes[1]]);
  const estimated = fuse(phone, wrist, 5100);
  assert.equal(estimated.frame.boxes[0].x, 21);
  assert.equal(estimated.frame.boxes[0].zone, "edge");
  assert.match(estimated.message, /estimated/);
  phone.captured = wrist.captured = 4900;
  assert.equal(fuse(phone, wrist, 5100).frame.boxes[0].x, 21.75);
  assert.equal(phone.frame.boxes[0].x, 20);
});
test("stale, missing or unsynchronized inputs cannot contribute pairs", () => {
  assert.equal(fuse(shot(), shot(), 9000).source, "None");
  assert.equal(fuse(null, shot(), 5100).source, "Wrist");
  for (const wrist of [
    null,
    { ...shot(), received: 4100 },
    { ...shot(), captured: 1000 },
    { ...shot(), captured: NaN },
    { ...shot(), frame: null },
  ]) {
    assert.equal(fuse(shot(), wrist, 5100).source, "iPhone");
  }
  assert.equal(
    fuse({ ...shot(), captured: 5000 }, { ...shot(), captured: 4100 }, 5200)
      .links.length,
    0,
  );
});
test("ambiguous or crowded detections cannot establish orientation", () => {
  const radial = shot([box(1, 25, 60), box(2, 95, 60, Math.PI)]);
  assert.match(fuse(radial, radial, 5100).message, /ambiguous/);
  assert.equal(
    fuse(shot(), shot([boxes[0], box(5, 21, 30), boxes[1]]), 5100).links.length,
    0,
  );
});
test("stream selection, clipped pad and timing headers", () => {
  assert.equal(cameraRole("host5_arm17_wrist"), "wrist");
  assert.equal(cameraRole("overhead"), "phone");
  assert.equal(cameraRole("side"), null);
  assert.ok(!fullPad(shot().frame, 111, 120));
  assert.ok(fullPad(shot().frame, 120, 120));
  assert.deepEqual(
    frameTimes(
      new Headers({
        "x-captured-at-unix-ns": "1700000000000000000",
        "x-frame-age-ms": "50",
      }),
      100,
    ),
    { received: 50, captured: 1700000000000 },
  );
  assert.equal(frameTimes(new Headers()).captured, null);
});
