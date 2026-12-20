import { locate, assignIds } from "./tracking.js";

const palette = { in: "#73efba", out: "#ffbf68", edge: "#e5c2ff" };

function polygon(ctx, points, fill, stroke = fill) {
  ctx.beginPath();
  for (const { x, y } of points) ctx.lineTo(x, y);
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.strokeStyle = stroke;
  ctx.stroke();
}

function label(ctx, box, { x, y }, radius) {
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fillStyle = "#112628";
  ctx.fill();
  ctx.strokeStyle = palette[box.zone];
  ctx.lineWidth = radius * 0.14;
  ctx.stroke();
  ctx.fillStyle = "white";
  ctx.font = "bold " + radius * 1.3 + "px system-ui";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(box.id, x, y);
}

function drawScene(ctx, frame, degrees) {
  const angle = (degrees * Math.PI) / 180;
  const c = Math.cos(angle),
    s = Math.sin(angle);
  const { corners, boxes, unit } = frame;
  const origin = {
    x: corners.reduce((sum, p) => sum + p.x, 0) / 4,
    y: corners.reduce((sum, p) => sum + p.y, 0) / 4,
  };
  const rotate = ({ x, y }) => ({
    x: c * (x - origin.x) - s * (y - origin.y),
    y: s * (x - origin.x) + c * (y - origin.y),
  });
  const points = [...corners, ...boxes].map(rotate);
  const xs = points.map((p) => p.x),
    ys = points.map((p) => p.y);
  const midX = (Math.min(...xs) + Math.max(...xs)) / 2;
  const midY = (Math.min(...ys) + Math.max(...ys)) / 2;
  const scale = Math.min(
    900 / (Math.max(...xs) - Math.min(...xs) + 2 * unit),
    610 / (0.82 * (Math.max(...ys) - Math.min(...ys)) + 2 * unit),
  );
  function project(p, z = 0) {
    const { x, y } = rotate(p);
    return {
      x: 500 + (x - midX) * scale,
      y: 367 + (0.82 * (y - midY) - z) * scale,
    };
  }
  ctx.lineWidth = 3;
  polygon(
    ctx,
    corners.map((p) => project(p, -0.1 * unit)),
    "#071819",
  );
  polygon(
    ctx,
    corners.map((p) => project(p)),
    "#145445",
    "#73efba",
  );
  const ordered = [...boxes].sort((a, b) => rotate(a).y - rotate(b).y);
  for (const box of ordered) {
    const u = Math.cos(box.angle),
      v = Math.sin(box.angle);
    const layer = (z) =>
      [
        [-1, -1],
        [1, -1],
        [1, 1],
        [-1, 1],
      ].map(([i, j]) => {
        const a = (i * box.length) / 2,
          b = (j * box.width) / 2;
        return project(
          { x: box.x + a * u - b * v, y: box.y + a * v + b * u },
          z * unit,
        );
      });
    const base = layer(0),
      top = layer(0.33);
    ctx.lineWidth = 1;
    for (let i = 0; i < 4; i++) {
      const j = (i + 1) % 4;
      if (base[i].x > base[j].x)
        polygon(
          ctx,
          [base[i], base[j], top[j], top[i]],
          ["#bccacb", "#1878b1", "#f3eede", "#b53743"][i],
          "#102923",
        );
    }
    polygon(ctx, top, palette[box.zone], "#102923");
  }
  for (const box of ordered) label(ctx, box, project(box, 0.33 * unit), 19);
  ctx.textAlign = "center";
  ctx.font = "600 24px system-ui";
  for (const [zone, title, x] of [
    ["in", "On pad", 200],
    ["edge", "Near edge", 500],
    ["out", "Outside", 800],
  ]) {
    ctx.fillStyle = palette[zone];
    ctx.fillText(
      title + "  " + boxes.filter((box) => box.zone === zone).length,
      x,
      704,
    );
  }
}

export function setupTracking(canvas, slider, reset, status) {
  const ctx = canvas.getContext("2d");
  const buffer = document.createElement("canvas");
  const pixels = buffer.getContext("2d", { willReadFrequently: true });
  let frame = null;
  let message = "Waiting for iPhone";
  let overlay;
  function draw() {
    ctx.fillStyle = "#102923";
    ctx.fillRect(0, 0, 1000, 750);
    if (frame) {
      drawScene(ctx, frame, Number(slider.value));
      status.textContent = frame.boxes.length + " / 5 located";
    } else {
      ctx.fillStyle = "#e0f4ee";
      ctx.textAlign = "center";
      ctx.font = "500 32px system-ui";
      ctx.fillText(message, 500, 375);
      status.textContent = "No estimate";
    }
  }
  slider.addEventListener("input", draw);
  reset.addEventListener("click", () => {
    slider.value = slider.defaultValue;
    draw();
  });
  let start;
  canvas.addEventListener("pointerdown", (event) => {
    start = { x: event.clientX, yaw: Number(slider.value) };
    canvas.setPointerCapture(event.pointerId);
  });
  canvas.addEventListener("pointermove", (event) => {
    if (!start || !canvas.hasPointerCapture(event.pointerId)) return;
    const angle =
      start.yaw + ((event.clientX - start.x) * 360) / canvas.clientWidth;
    slider.value = String(((((angle + 540) % 360) + 360) % 360) - 180);
    draw();
  });
  canvas.addEventListener("lostpointercapture", () => {
    start = null;
  });
  function clear(reason) {
    overlay?.remove();
    overlay = null;
    frame = null;
    message = reason;
    draw();
  }
  function update(image) {
    const ratio = 640 / Math.max(image.naturalWidth, image.naturalHeight);
    buffer.width = Math.round(image.naturalWidth * ratio);
    buffer.height = Math.round(image.naturalHeight * ratio);
    pixels.drawImage(image, 0, 0, buffer.width, buffer.height);
    const found = locate(
      pixels.getImageData(0, 0, buffer.width, buffer.height),
    );
    if (!found) return clear("Keep the full dark pad in view");
    frame = assignIds(found, frame);
    if (!overlay) {
      overlay = document.createElement("canvas");
      overlay.className = "pad-overlay";
      overlay.setAttribute("aria-hidden", "true");
      image.after(overlay);
    }
    overlay.width = buffer.width;
    overlay.height = buffer.height;
    const ink = overlay.getContext("2d");
    ink.lineWidth = 2;
    polygon(ink, frame.corners, "#73efba10", "#73efba");
    for (const box of frame.boxes)
      label(ink, box, box, Math.max(9, Math.min(15, frame.unit * 0.32)));
    draw();
  }
  draw();
  return { update, clear };
}
