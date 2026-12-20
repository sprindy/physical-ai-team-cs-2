// The geometry of lining the claw up with a box, in picture pixels and degrees.
// No camera or arm here.
const radians = (degrees) => (degrees * Math.PI) / 180;
const degrees = (angle) => (angle * 180) / Math.PI;

export const apart = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

/** Degrees from one angle in degrees to another, from -180 up to 180. */
export const between = (from, to) => ((((to - from + 180) % 360) + 360) % 360) - 180;

/** Degrees a box must turn in the picture. A half turn looks the same to the claw. */
export function turnBetween(from, to) {
  const turn = between(degrees(from), degrees(to));
  return turn > 90 ? turn - 180 : turn <= -90 ? turn + 180 : turn;
}

/** What to remember about a box that sits right between the jaws. */
export function viewOf(box) {
  const along = (p) => p.x * Math.cos(box.angle) + p.y * Math.sin(box.angle);
  return {
    x: box.x,
    y: box.y,
    angle: box.angle,
    length: box.length,
    width: box.width,
    offset: along(box) - along(box.stripe),
  };
}

/**
 * A box's center, worked out from its red stripe. That moves smoothly between
 * pictures, while the detector's own center jumps by a few millimetres.
 */
export const centerOf = ({ stripe, angle }, view) => ({
  x: stripe.x + view.offset * Math.cos(angle),
  y: stripe.y + view.offset * Math.sin(angle),
});

/** The box nearest to where it should be now, or null if none is within reach. */
export function follow(boxes, expected, view, reach) {
  const near = boxes
    .map((box) => ({ box, gap: apart(centerOf(box, view), expected) }))
    .sort((a, b) => a.gap - b.gap)[0];
  return near && near.gap <= reach ? near.box : null;
}

/** How the picture moves, in pixels per mm, from one test move along each axis. */
export const learnMap = (alongX, alongY, mm) => ({
  xx: alongX.x / mm,
  yx: alongX.y / mm,
  xy: alongY.x / mm,
  yy: alongY.y / mm,
});

export const apply = (map, { x, y }) => ({
  x: map.xx * x + map.xy * y,
  y: map.yx * x + map.yy * y,
});

/** The same map after the camera has turned and the picture with it. */
export function turnMap(map, turn) {
  const c = Math.cos(radians(turn));
  const s = Math.sin(radians(turn));
  return {
    xx: c * map.xx - s * map.yx,
    yx: s * map.xx + c * map.yx,
    xy: c * map.xy - s * map.yy,
    yy: s * map.xy + c * map.yy,
  };
}

/**
 * The move in mm that shifts the picture by this much, at most `most` long. Null
 * if the test moves didn't shift it in two distinct directions.
 */
export function moveFor(map, pixels, most) {
  const det = map.xx * map.yy - map.xy * map.yx;
  const size = Math.hypot(map.xx, map.yx) * Math.hypot(map.xy, map.yy);
  if (!(Math.abs(det) > 0.5 * size) || size < 1e-6) return null;
  const x = (map.yy * pixels.x - map.xy * pixels.y) / det;
  const y = (map.xx * pixels.y - map.yx * pixels.x) / det;
  const scale = Math.min(1, most / Math.hypot(x, y));
  const round = (value) => Math.round(value * scale * 10) / 10;
  return { x: round(x), y: round(y) };
}

/** A rectangle grown by this much along and across. */
export const grow = (rect, along, across) => ({
  ...rect,
  length: rect.length + along,
  width: rect.width + across,
});

/** Whether two rectangles share any area. */
export function overlaps(a, b) {
  const axes = [a.angle, a.angle + Math.PI / 2, b.angle, b.angle + Math.PI / 2];
  const half = (rect, axis) =>
    (Math.abs(rect.length * Math.cos(axis - rect.angle)) +
      Math.abs(rect.width * Math.sin(axis - rect.angle))) /
    2;
  return axes.every((axis) => {
    const gap = Math.abs((b.x - a.x) * Math.cos(axis) + (b.y - a.y) * Math.sin(axis));
    return gap < half(a, axis) + half(b, axis);
  });
}
