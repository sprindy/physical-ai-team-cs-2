import { createWorld, taught } from "../tasks/test/world.js";

export function simulate(command) {
  if (command === "boxes-in" || command === "boxes-out") return batchScene(command === "boxes-out");
  if (command === "hazards-in") return sortScene();
  if (command === "feel-empty" || command === "feel-full") return handScene(command === "feel-full");
  const outside = { x: 160, y: 192, angle: 35 };
  const box = { "box-in": outside, "box-check": { ...outside, hard: true } }[command] ?? { x: 250, y: 30, angle: 70 };
  const world = createWorld({ boxes: [box], phone: true });
  world.setup = taught();
  return world;
}

/** A box held between the open jaws, as someone teaching how it feels holds it. */
export function handScene(hard) {
  // The simulated claw meets a box at grip height, here over the arena.
  const world = createWorld({ boxes: [{ x: 260, y: 0, angle: 0, hard }], start: { z: 28 } });
  world.setup = taught();
  return world;
}

/**
 * An empty box on the arena and, outside, one with something inside and another
 * empty one. Sorting moves the first two across and puts the third back down.
 */
export function sortScene() {
  const radians = (degrees) => (degrees * Math.PI) / 180;
  const at = (angle, reach, hard = false) => ({
    x: reach * Math.cos(radians(angle)), y: reach * Math.sin(radians(angle)), angle, hard,
  });
  const world = createWorld({ boxes: [at(-12, 260), at(45, 250, true), at(-45, 250)], phone: true });
  world.setup = taught([-70, -12, 12, 70]);
  return world;
}

/** Two clear drop sites in the simulated arena, never used for live motion. */
export function batchScene(inside) {
  const radians = (degrees) => (degrees * Math.PI) / 180;
  const boxes = [-1, 1].map((side) => {
    const angle = side * (inside ? 12 : 50);
    const reach = inside ? 260 : 250;
    return { x: reach * Math.cos(radians(angle)), y: reach * Math.sin(radians(angle)), angle };
  });
  const world = createWorld({ boxes, phone: true });
  world.setup = taught([-60, -12, 12, 60]);
  return world;
}
