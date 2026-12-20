import { overlaps } from "../tasks/align.js";
import { TaskError } from "../tasks/errors.js";

// The overhead detector labels centers. For a batch, require the estimated
// footprint to agree. The pad outline is convex and ordered by padOutline().
function footprint({ x, y, angle, length, width }) {
  const c = Math.cos(angle), s = Math.sin(angle);
  const a = length / 2, b = width / 2;
  return [[-a, -b], [a, -b], [a, b], [-a, b]].map(([u, v]) => ({
    x: x + u * c - v * s, y: y + u * s + v * c,
  }));
}

function sides(polygon, points) {
  return polygon.map((p, i) => {
    const q = polygon[(i + 1) % polygon.length];
    return points.map((v) => (q.x - p.x) * (v.y - p.y) - (q.y - p.y) * (v.x - p.x));
  });
}

export function inventory(frame) {
  if (!frame) throw new TaskError("camera", "Need a fresh overhead view of the whole arena.");
  const { corners, boxes, width, height } = frame;
  const visible = ({ x, y }) => x >= 2 && y >= 2 && x < width - 2 && y < height - 2;
  if (!corners.every(visible) || !boxes.length)
    throw new TaskError("unclear", "Can't verify the full arena and at least one box.");

  const counts = { in: 0, out: 0 };
  for (const box of boxes) {
    const rect = footprint(box);
    const edges = sides(corners, rect);
    // A separating edge of either polygon proves that they are disjoint.
    const separate = (edge) => edge.every((d) => d < 0);
    const inside = edges.every((edge) => edge.every((d) => d > 0));
    const outside = edges.some(separate) || sides(rect, corners).some(separate);
    const agrees = (box.zone === "in" && inside) || (box.zone === "out" && outside);
    if (!agrees || !rect.every(visible) || boxes.some((b) => b !== box && overlaps(b, box)))
      throw new TaskError("unclear", "A box is clipped, overlapping or too close to the border to verify.");
    counts[box.zone]++;
  }
  return counts;
}
