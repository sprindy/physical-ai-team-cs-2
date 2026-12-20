// Projective alignment of two views of the same flat, unmarked pad.
// All coordinates are image estimates. No motion or robot-frame calibration.
const MAX_AGE = 4000;
const MAX_SKEW = 800;
const gap = (p, q) => Math.hypot(p.x - q.x, p.y - q.y);

// Homogeneous mapping of (0,0), (1,0), (1,1), (0,1) to the pad perimeter.
function squareToQuad([a, b, c, d]) {
  const dx = a.x - b.x + c.x - d.x,
    dy = a.y - b.y + c.y - d.y;
  const det = (b.x - c.x) * (d.y - c.y) - (d.x - c.x) * (b.y - c.y);
  if (Math.abs(det) < 1e-6) return null;
  const g = (dx * (d.y - c.y) - dy * (d.x - c.x)) / det;
  const h = ((b.x - c.x) * dy - (b.y - c.y) * dx) / det;
  return [
    b.x - a.x + g * b.x,
    d.x - a.x + h * d.x,
    a.x,
    b.y - a.y + g * b.y,
    d.y - a.y + h * d.y,
    a.y,
    g,
    h,
    1,
  ];
}

function inverse([a, b, c, d, e, f, g, h, i]) {
  // Overall scale cancels during perspective division.
  return [
    e * i - f * h,
    c * h - b * i,
    b * f - c * e,
    f * g - d * i,
    a * i - c * g,
    c * d - a * f,
    d * h - e * g,
    b * g - a * h,
    a * e - b * d,
  ];
}

function project(m, p) {
  if (!p) return null;
  const z = m[6] * p.x + m[7] * p.y + m[8];
  if (!Number.isFinite(z) || Math.abs(z) < 1e-7) return null;
  return {
    x: (m[0] * p.x + m[1] * p.y + m[2]) / z,
    y: (m[3] * p.x + m[4] * p.y + m[5]) / z,
  };
}

export function transform(from, to) {
  const src = squareToQuad(from),
    dst = squareToQuad(to);
  if (!src || !dst) return () => null;
  const inv = inverse(src);
  return (point) => project(dst, project(inv, point));
}

function match(phone, wrist, offset) {
  const corners = phone.corners.map((_, i) => phone.corners[(i + offset) % 4]);
  const warp = transform(wrist.corners, corners);
  const pairs = [];
  for (const box of wrist.boxes) {
    const center = warp(box);
    const end = warp({
      x: box.x + (Math.cos(box.angle) * box.length) / 2,
      y: box.y + (Math.sin(box.angle) * box.length) / 2,
    });
    if (!center || !end) continue;
    const angle = Math.atan2(end.y - center.y, end.x - center.x);
    for (const ref of phone.boxes) {
      const distance = gap(ref, center) / phone.unit;
      const ratio = (2 * gap(center, end)) / ref.length;
      // Red-to-blue direction resolves rotations that centers alone cannot.
      if (
        distance > 0.6 ||
        ratio < 0.48 ||
        ratio > 2 ||
        Math.cos(angle - ref.angle) < 0.7
      )
        continue;
      pairs.push({ ref, box, center, distance });
    }
  }
  // Require a unique partner on both sides. A crowded pair is not evidence.
  const unique = pairs.filter(
    (p) => !pairs.some((q) => p !== q && (p.ref === q.ref || p.box === q.box)),
  );
  return {
    pairs: unique,
    error: unique.reduce((sum, p) => sum + p.distance, 0),
  };
}

export function valid(sample, now) {
  return (
    sample &&
    Number.isFinite(sample.received) &&
    now - sample.received >= 0 &&
    now - sample.received < MAX_AGE &&
    (sample.captured == null ||
      (Number.isFinite(sample.captured) &&
        now - sample.captured >= -1000 &&
        now - sample.captured < MAX_AGE))
  );
}

export function fuse(phone, wrist, now) {
  const single = (message, sample = phone, source = "iPhone") => ({
    frame: sample?.frame ?? null,
    source,
    message,
    links: [],
  });
  if (!valid(phone, now) || !phone.frame) {
    if (valid(wrist, now) && wrist.frame)
      return single(
        "Wrist only · show the full pad to the iPhone",
        wrist,
        "Wrist",
      );
    return single("Waiting for a clear view of the pad", null, "None");
  }
  if (!valid(wrist, now) || !wrist.frame)
    return single("iPhone only · wrist needs a fresh view of the whole pad");
  const timed = phone.captured != null && wrist.captured != null;
  const key = timed ? "captured" : "received";
  const skew = Math.abs(phone[key] - wrist[key]);
  if (skew > MAX_SKEW) return single("iPhone only · frames too far apart");
  const [best, second] = [0, 1, 2, 3]
    .map((i) => match(phone.frame, wrist.frame, i))
    .sort((a, b) => b.pairs.length - a.pairs.length || a.error - b.error);
  if (best.pairs.length < 2)
    return single("iPhone only · need two shared cartons");
  if (
    best.pairs.length === second.pairs.length &&
    second.error - best.error < 0.25
  )
    return single("iPhone only · ambiguous pad orientation");
  const links = best.pairs.map(({ ref, box }) => ({
    id: ref.id,
    wristId: box.id,
  }));
  const boxes = phone.frame.boxes.map((ref) => {
    const pair = best.pairs.find((p) => p.ref === ref);
    if (!pair) return ref;
    const weight = timed ? 0.35 : 0.2;
    const x = ref.x + weight * (pair.center.x - ref.x);
    const y = ref.y + weight * (pair.center.y - ref.y);
    // Avoid asserting membership if the two views disagree across an edge.
    const zone = ref.zone === pair.box.zone ? ref.zone : "edge";
    return { ...ref, x, y, zone, paired: true };
  });
  return {
    frame: { ...phone.frame, boxes },
    source: "Both",
    links,
    message:
      links.length +
      " paired · " +
      Math.round(skew) +
      " ms " +
      (timed ? "capture gap" : "arrival gap (estimated)"),
  };
}
