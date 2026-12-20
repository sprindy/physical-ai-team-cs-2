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
function carton(points, unit, sample, preview) {
  const ratios = preview ? [1.2, 1.45, 1.7, 1.95, 0.72, 0.85, 0.97] : [1.2, 1.45, 1.7, 1.95];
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
      for (const ratio of ratios) {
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
        if (white < (ratio < 1 ? 9 : 18) || blue < 5) continue;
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

// Measured on this table from both cameras: the pad reads 18 to 43 and the
// arm's shadow 50 to 130. A higher limit joins the shadow to the pad, which
// then has no outline, and makes shadowed table pass for pad in a close view.
const isDark = (r, g, b) => Math.max(r, g, b) < 50;

// The carton's printed colors. White is 1 and blue is 2 in `colors`.
function cartonMasks({ data, width, height }) {
  const size = width * height;
  const red = new Uint8Array(size),
    colors = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    const r = data[4 * i],
      g = data[4 * i + 1],
      b = data[4 * i + 2];
    // The arm's camera washes a brightly lit stripe out to pink: measured
    // there from (217, 105, 133) to (252, 197, 216), always bluer than green.
    red[i] =
      (r > 140 && r > 1.55 * g && r > 1.28 * b) ||
      (r > 170 && r - g > 45 && r - b > 28 && b >= g);
    if (Math.min(r, g, b) > 158) colors[i] = 1;
    if (b > 140 && b > r * 1.24 && b > g * 1.025) colors[i] = 2;
  }
  return { red, colors };
}

// Cartons of about the given size, best first, each with its red pixels.
function cartons(image, unit, preview = false) {
  const { width, height } = image;
  const { red, colors } = cartonMasks(image);
  const sample = (x, y) =>
    x >= 0 && x < width - 1 && y >= 0 && y < height - 1
      ? colors[Math.round(y) * width + Math.round(x)]
      : 0;
  const found = [];
  for (const points of components(red, width, 0.065 * unit * unit)) {
    if (points.length > 0.7 * unit * unit) continue;
    const box = carton(points, unit, sample, preview);
    if (box) found.push({ box, points });
  }
  found.sort((a, b) => b.box.score - a.box.score);
  const distinct = [];
  for (const next of found)
    if (distinct.every(({ box }) => distance(next.box, box) > 0.85 * unit))
      distinct.push(next);
  return distinct;
}

// Only the dashboard opts into partial cartons and inferred pad edges.
export function locate(image, { preview = false } = {}) {
  const { data, width, height } = image;
  const size = width * height;
  const dark = new Uint8Array(size);
  for (let i = 0; i < size; i++)
    dark[i] = isDark(data[4 * i], data[4 * i + 1], data[4 * i + 2]);
  const surfaces = components(dark, width, size * 0.035);
  let pad = surfaces
    .map(padOutline)
    .filter(Boolean)
    .sort((a, b) => b.area - a.area)[0];
  if (preview && (
    !pad ||
    pad.corners.some(
      (p) => p.x < 2 || p.y < 2 || p.x >= width - 2 || p.y >= height - 2,
    )
  )) {
    pad = surfaces
      .map((points) => robustPad(points, width, height))
      .filter(Boolean)
      .sort((a, b) => b.area - a.area)[0];
  }
  if (!pad) return null;
  const unit = Math.sqrt(pad.area) * 0.2;
  const boxes = cartons(image, unit, preview).map(({ box }) => {
    const clearance = Math.min(
      ...pad.corners.map((p, i) => {
        const next = pad.corners[(i + 1) % 4];
        return cross(p, next, box) / distance(p, next);
      }),
    );
    box.zone =
      Math.abs(clearance) < unit * 0.15 ? "edge" : clearance > 0 ? "in" : "out";
    return box;
  });
  if (pad.estimated && boxes.length < 2) return null;
  return { corners: pad.corners, boxes: boxes.slice(0, 5), unit };
}

// Share of the given image points that are in view, and of those, how many are
// dark like the pad, light like the table or colored like a printed carton.
function inspect({ data, width, height }, points) {
  let seen = 0,
    dark = 0,
    light = 0,
    colored = 0;
  for (const point of points) {
    const x = Math.round(point.x),
      y = Math.round(point.y);
    if (x < 0 || x >= width || y < 0 || y >= height) continue;
    const i = 4 * (y * width + x);
    const r = data[i],
      g = data[i + 1],
      b = data[i + 2];
    const most = Math.max(r, g, b),
      least = Math.min(r, g, b);
    seen++;
    if (isDark(r, g, b)) dark++;
    else if (most - least > 0.35 * most) colored++;
    else if (least > 120) light++;
  }
  const share = (count) => (seen ? count / seen : 0);
  return {
    visible: seen / points.length,
    dark: share(dark),
    light: share(light),
    colored: share(colored),
  };
}

// Maps -1..1 along a rectangle's length and width to the image.
function placeIn({ x, y, angle, length, width }, along, across) {
  const u = Math.cos(angle),
    v = Math.sin(angle);
  const a = (along * length) / 2,
    b = (across * width) / 2;
  return { x: x + a * u - b * v, y: y + a * v + b * u };
}

// What fills a rectangle of the image. Use it to check that a spot is clear.
export function surface(image, rect) {
  const points = [];
  for (let i = -15; i <= 15; i++)
    for (let j = -15; j <= 15; j++) points.push(placeIn(rect, i / 15, j / 15));
  return inspect(image, points);
}

// The center and direction of the red stripe. Its pixels give a much steadier
// angle than the coarse fit, which still decides which way the carton faces.
function stripeOf(points, angle) {
  const n = points.length;
  const x = points.reduce((sum, p) => sum + p.x, 0) / n,
    y = points.reduce((sum, p) => sum + p.y, 0) / n;
  let xx = 0,
    xy = 0,
    yy = 0;
  for (const p of points) {
    xx += (p.x - x) ** 2;
    xy += (p.x - x) * (p.y - y);
    yy += (p.y - y) ** 2;
  }
  const spread = Math.hypot(xx - yy, 2 * xy);
  const across = Math.atan2(2 * xy, xx - yy) / 2 + Math.PI / 2;
  const turn = Math.atan2(Math.sin(across - angle), Math.cos(across - angle));
  const nearest = turn - Math.PI * Math.round(turn / Math.PI);
  // A stripe seen with the carton's side is not a clean line, so check both agree.
  const clean = spread > 0.6 * (xx + yy) && Math.abs(nearest) < Math.PI / 9;
  return { x, y, angle: clean ? angle + nearest : angle };
}

// Find cartons in a close view that need not show the pad. `unit` sets the
// expected size, 0.8 of the printed red stripe's length in pixels, so the camera
// must look from one known height. The zone comes from the surface just around
// each carton, and is "unknown" when too little of that is in view.
export function locateBoxes(image, unit) {
  return cartons(image, unit).map(({ box: fit, points }) => {
    const { angle, ...stripe } = stripeOf(points, fit.angle);
    const box = { ...fit, angle };
    const rim = {
      ...box,
      length: box.length + 0.7 * unit,
      width: box.width + 0.7 * unit,
    };
    const around = [];
    for (let i = -10; i <= 10; i++)
      for (const side of [-1, 1])
        around.push(placeIn(rim, i / 10, side), placeIn(rim, side, i / 10));
    const rimSurface = inspect(image, around);
    const { visible, dark } = rimSurface;
    return {
      ...box,
      // Steadier between frames than the center, which comes from a coarse fit.
      stripe,
      around: rimSurface,
      zone:
        visible < 0.6 ? "unknown" : dark >= 0.55 ? "in" : dark <= 0.25 ? "out" : "edge",
    };
  });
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

// Trim sparse protrusions (wires and the wrist touching the pad) before
// fitting an oriented rectangle. Sample uniformly to bound per-frame cost.
function robustPad(points, width, height) {
  const sample = points.filter(
    (_, i) => i % Math.ceil(points.length / 750) === 0,
  );
  const border = points.filter(
    (p) => p.x < 2 || p.y < 2 || p.x >= width - 2 || p.y >= height - 2,
  );
  // A narrow cable may reach the image edge. Reject broad clipped surfaces.
  if (border.length > Math.sqrt(points.length) * 0.45) return null;
  const trim = Math.floor(sample.length * (border.length ? 0.035 : 0.022));
  let best;
  for (let deg = -45; deg < 45; deg += 3) {
    const c = Math.cos((deg * Math.PI) / 180),
      s = Math.sin((deg * Math.PI) / 180);
    const xs = sample.map((p) => p.x * c + p.y * s).sort((a, b) => a - b);
    const ys = sample.map((p) => p.y * c - p.x * s).sort((a, b) => a - b);
    const l = xs[trim],
      r = xs.at(-1 - trim),
      t = ys[trim],
      b = ys.at(-1 - trim);
    const area = (r - l) * (b - t);
    if (best && best.area <= area) continue;
    const corners = [
      [l, t],
      [r, t],
      [r, b],
      [l, b],
    ].map(([x, y]) => ({ x: x * c - y * s, y: x * s + y * c }));
    best = { area, corners, estimated: true, aspect: (r - l) / (b - t) };
  }
  if (
    best.aspect < 0.48 ||
    best.aspect > 2.1 ||
    points.length < best.area * 0.42 ||
    best.corners.some(
      (p) => p.x < 2 || p.y < 2 || p.x >= width - 2 || p.y >= height - 2,
    )
  )
    return null;
  return best;
}

// Locate the visible dark forearm entering from the frame boundary. The
// contrasting white housing near its inner end helps exclude black cables.
// This estimates a link axis in pixels, never the gripper tip or depth.
export function findArm({ data, width, height }) {
  const size = width * height;
  const mask = new Uint8Array(size);
  for (let i = 0; i < size; i++)
    mask[i] = Math.max(data[4 * i], data[4 * i + 1], data[4 * i + 2]) < 48;
  const edge = (p) => Math.min(p.x, p.y, width - 1 - p.x, height - 1 - p.y);
  for (const pts of components(mask, width, size * 0.012).sort(
    (a, b) => b.length - a.length,
  )) {
    if (pts.length > size * 0.16 || !pts.some((p) => edge(p) < 3)) continue;
    const mean = (fn) => pts.reduce((sum, p) => sum + fn(p), 0) / pts.length;
    const x = mean((p) => p.x),
      y = mean((p) => p.y);
    const xx = mean((p) => (p.x - x) ** 2),
      yy = mean((p) => (p.y - y) ** 2);
    const xy = mean((p) => (p.x - x) * (p.y - y));
    const angle = Math.atan2(2 * xy, xx - yy) / 2;
    const u = Math.cos(angle),
      v = Math.sin(angle);
    const spread = Math.hypot(xx - yy, 2 * xy) / (xx + yy);
    if (spread < 0.48 || spread > 0.965) continue;
    const sorted = pts
      .map((p) => (p.x - x) * u + (p.y - y) * v)
      .sort((a, b) => a - b);
    const ends = [0.04, 0.96]
      .map((q) => {
        const d = sorted[Math.floor(q * sorted.length)];
        return { x: x + d * u, y: y + d * v };
      })
      .sort((a, b) => edge(a) - edge(b));
    const [base, inner] = ends;
    const length = distance(base, inner);
    if (length < Math.min(width, height) * 0.22 || edge(inner) < length * 0.24)
      continue;
    let white = 0;
    for (let i = -6; i <= 6; i++)
      for (let j = -6; j <= 6; j++) {
        const a = Math.round(inner.x + i * length * 0.05),
          b = Math.round(inner.y + j * length * 0.05);
        if (a < 0 || a >= width || b < 0 || b >= height) continue;
        const k = 4 * (b * width + a);
        if (Math.min(data[k], data[k + 1], data[k + 2]) > 155) white++;
      }
    if (white >= 28) return { base, inner };
  }
  return null;
}
