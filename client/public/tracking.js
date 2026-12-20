// Image-space estimates for the CS-2 tabletop only. No robot coordinates.
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const cross = (a, b, c) =>
  (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);

// Eight-connected components. Reuse the pixel indices as the flood-fill queue.
function components(mask, width, minimum) {
  const result = [];
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue;
    const queue = [i];
    mask[i] = 0;
    for (let k = 0; k < queue.length; k++) {
      const p = queue[k],
        x = p % width;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const j = p + dy * width + dx;
          if (x + dx >= 0 && x + dx < width && mask[j]) {
            mask[j] = 0;
            queue.push(j);
          }
        }
      }
    }
    if (queue.length >= minimum)
      result.push(
        queue.map((p) => ({ x: p % width, y: Math.floor(p / width) })),
      );
  }
  return result;
}

// Fit a quadrilateral around the visible dark surface, bridging carton occlusions.
function padOutline(points) {
  function chain(sorted) {
    const out = [];
    for (const p of sorted) {
      while (out.length > 1 && cross(out.at(-2), out.at(-1), p) <= 0) out.pop();
      out.push(p);
    }
    return out.slice(0, -1);
  }
  points.sort((a, b) => a.x - b.x || a.y - b.y);
  const hull = chain(points).concat(chain(points.reverse()));
  while (hull.length > 4) {
    const areas = hull.map((p, i) =>
      cross(hull.at(i - 1), p, hull[(i + 1) % hull.length]),
    );
    hull.splice(areas.indexOf(Math.min(...areas)), 1);
  }
  if (hull.length !== 4) return null;
  const sides = hull.map((p, i) => distance(p, hull[(i + 1) % 4]));
  const area =
    (cross(hull[0], hull[1], hull[2]) + cross(hull[0], hull[2], hull[3])) / 2;
  const fill = points.length / area;
  if (
    fill < 0.42 ||
    fill > 1.15 ||
    Math.max(...sides) > 2.1 * Math.min(...sides)
  )
    return null;
  if (area < 0.8 * Math.max(sides[0], sides[2]) * Math.max(sides[1], sides[3]))
    return null;
  return { corners: hull, area };
}

// Locate the printed red end stripe, then search both normal directions
// for the white label and blue end cap. Units scale with the pad size.
function carton(points, unit, sample) {
  let best = null;
  for (let deg = 0; deg < 360; deg += 5) {
    const angle = (deg * Math.PI) / 180;
    const u = Math.cos(angle),
      v = Math.sin(angle);
    const rows = new Map();
    for (const { x, y } of points) {
      const row = Math.round((x * u + y * v) / (unit * 0.16));
      const along = y * u - x * v;
      if (!rows.has(row)) rows.set(row, { lo: along, hi: along, sum: 0, n: 0 });
      const r = rows.get(row);
      r.lo = Math.min(r.lo, along);
      r.hi = Math.max(r.hi, along);
      r.sum += x * u + y * v;
      r.n++;
    }
    for (const { lo, hi, sum, n } of rows.values()) {
      const span = hi - lo;
      if (span < unit * 0.62 || span > unit * 1.6 || n < 0.035 * unit * unit)
        continue;
      const x = (u * sum) / n - (v * (lo + hi)) / 2,
        y = (v * sum) / n + (u * (lo + hi)) / 2;
      for (const ratio of [1.2, 1.45, 1.7, 1.95]) {
        const length = unit * ratio;
        let white = 0,
          blue = 0;
        for (let i = 1; i <= 10; i++) {
          for (let j = -4; j <= 4; j++) {
            const t = (length * i) / 10,
              s = (span * j) / 10;
            const color = sample(x + u * t - v * s, y + v * t + u * s);
            if (i < 8 && color === 1) white++;
            if (i >= 8 && color === 2) blue++;
          }
        }
        if (white < 18 || blue < 5) continue;
        const score =
          white + 2 * blue + (30 * span) / unit + (120 * n) / (unit * unit);
        if (!best || score > best.score)
          best = {
            x: x + (u * length) / 2,
            y: y + (v * length) / 2,
            angle,
            length,
            width: span,
            score,
          };
      }
    }
  }
  return best;
}

export function locate({ data, width, height }) {
  const size = width * height;
  const dark = new Uint8Array(size),
    red = new Uint8Array(size),
    colors = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    const r = data[4 * i],
      g = data[4 * i + 1],
      b = data[4 * i + 2];
    dark[i] = Math.max(r, g, b) < 85;
    red[i] = r > 140 && r > 1.55 * g && r > 1.28 * b;
    if (Math.min(r, g, b) > 158) colors[i] = 1;
    if (b > 140 && b > r * 1.24 && b > g * 1.025) colors[i] = 2;
  }
  const pad = components(dark, width, size * 0.035)
    .map(padOutline)
    .filter(Boolean)
    .sort((a, b) => b.area - a.area)[0];
  if (!pad) return null;
  const unit = Math.sqrt(pad.area) * 0.2;
  const sample = (x, y) =>
    x >= 0 && x < width - 1 && y >= 0 && y < height - 1
      ? colors[Math.round(y) * width + Math.round(x)]
      : 0;
  const boxes = [];
  for (const points of components(red, width, 0.065 * unit * unit)) {
    if (points.length > 0.7 * unit * unit) continue;
    const box = carton(points, unit, sample);
    if (!box) continue;
    const clearance = Math.min(
      ...pad.corners.map((p, i) => {
        const next = pad.corners[(i + 1) % 4];
        return cross(p, next, box) / distance(p, next);
      }),
    );
    box.zone =
      Math.abs(clearance) < unit * 0.15 ? "edge" : clearance > 0 ? "in" : "out";
    boxes.push(box);
  }
  boxes.sort((a, b) => b.score - a.score);
  const distinct = [];
  for (const box of boxes)
    if (distinct.every((other) => distance(box, other) > 0.85 * unit))
      distinct.push(box);
  return { corners: pad.corners, boxes: distinct.slice(0, 5), unit };
}

// Match nearby centers first. Labels help compare views, not identify products.
export function assignIds(frame, previous) {
  const unused = new Set([1, 2, 3, 4, 5]);
  const pairs = frame.boxes.flatMap((box) =>
    (previous?.boxes ?? []).map((old) => ({
      box,
      id: old.id,
      gap: distance(old, box),
    })),
  );
  for (const { box, id, gap } of pairs.sort((a, b) => a.gap - b.gap)) {
    if (gap < frame.unit * 1.5 && !box.id && unused.delete(id)) box.id = id;
  }
  for (const box of [...frame.boxes].sort((a, b) => a.x - b.x)) {
    if (!box.id) {
      box.id = unused.values().next().value;
      unused.delete(box.id);
    }
  }
  return frame;
}
