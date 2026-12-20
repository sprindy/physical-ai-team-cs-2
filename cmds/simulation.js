import { createWorld, taught } from "../tasks/test/world.js";

export function simulate(command) {
  if (command === "boxes-in" || command === "boxes-out") return batchScene(command === "boxes-out");
  const box = command === "box-in" ? { x: 160, y: 192, angle: 35 } : { x: 250, y: 30, angle: 70 };
  const world = createWorld({ boxes: [box], phone: true });
  world.setup = taught();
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
