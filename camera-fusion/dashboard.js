import { locate, assignIds } from "../object-detection/tracking.js";
import { setupScene, drawOverlay } from "../object-detection/scene.js";
import { fuse, valid } from "./fusion.js";

export function cameraRole(name) {
  if (name === "overhead") return "phone";
  if (/(^|_)wrist$/.test(name)) return "wrist";
  return null;
}

// Capture clocks may be missing on phone streams. Never mix arrival and capture clocks.
export function frameTimes(headers, now = Date.now()) {
  const stamp = headers.get("x-captured-at-unix-ns");
  const age = Number(headers.get("x-frame-age-ms") ?? 0);
  return {
    received: now - age,
    captured: stamp === null ? null : Number(stamp) / 1e6,
  };
}

export function fullPad(found, width, height) {
  return found?.corners.every(
    ({ x, y }) => x >= 2 && y >= 2 && x < width - 2 && y < height - 2,
  );
}

export function setupFusion(canvas, slider, reset, status, summary) {
  const display = setupScene(canvas, slider, reset, status);
  const buffer = document.createElement("canvas");
  const pixels = buffer.getContext("2d", { willReadFrequently: true });
  const samples = new Map();
  function discard(role) {
    samples.get(role)?.overlay?.remove();
    samples.delete(role);
  }
  function render() {
    const now = Date.now();
    for (const [role, s] of samples) {
      if (!valid(s, now)) discard(role);
    }
    const result = fuse(samples.get("phone"), samples.get("wrist"), now);
    display(result.frame);
    summary.textContent = result.message;
    summary.dataset.paired = String(result.links.length > 0);
    for (const [role, s] of samples) {
      if (!s.frame) continue;
      const wrist = role === "wrist" && result.source !== "Wrist";
      const boxes = wrist
        ? s.frame.boxes.flatMap((box) => {
            const pair = result.links.find((link) => link.wristId === box.id);
            return pair ? [{ ...box, id: pair.id, paired: true }] : [];
          })
        : s.frame.boxes.map((box) => ({
            ...box,
            paired: result.links.some((link) => link.id === box.id),
          }));
      drawOverlay(s.overlay, { ...s.frame, boxes });
    }
  }
  function clear(name, image) {
    if (!name) {
      for (const role of samples.keys()) discard(role);
    } else {
      const role = cameraRole(name);
      if (samples.get(role)?.image !== image) return;
      discard(role);
    }
    render();
  }
  function update(name, image, times) {
    const role = cameraRole(name);
    if (!role) return;
    let old = samples.get(role);
    if (old && old.image !== image) {
      // Do not alternate between multiple arms' wrist streams.
      if (Date.now() - old.received < 4000) return;
      discard(role);
      old = null;
    }
    const ratio = 640 / Math.max(image.naturalWidth, image.naturalHeight);
    buffer.width = Math.round(image.naturalWidth * ratio);
    buffer.height = Math.round(image.naturalHeight * ratio);
    pixels.drawImage(image, 0, 0, buffer.width, buffer.height);
    const found = locate(
      pixels.getImageData(0, 0, buffer.width, buffer.height),
    );
    const frame = fullPad(found, buffer.width, buffer.height)
      ? assignIds(found, old?.frame)
      : null;
    const overlay = old?.overlay ?? document.createElement("canvas");
    if (!old) {
      overlay.className = "pad-overlay";
      overlay.setAttribute("aria-hidden", "true");
      image.after(overlay);
    }
    overlay.width = buffer.width;
    overlay.height = buffer.height;
    samples.set(role, { image, frame, overlay, ...times });
    render();
  }
  render();
  return { update, clear };
}
