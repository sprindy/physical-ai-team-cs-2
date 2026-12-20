// A simulated table, pad, cartons and arm. The arm camera's pictures are drawn
// from where the claw is, so tasks run against the real detector. It ignores
// perspective, lighting, reach and contact forces, which only the robot can show.
// A box marked `hard` has something inside: the claw stops wider on it and the
// arm's lifting joints carry more. The numbers are made up, not measured.
import { viewOf } from "../align.js";
import { TaskError } from "../errors.js";
import { locateBoxes } from "../vision.js";

const WORK = 120;
const GRIP = 20;
const PAD_HEIGHT = 8;
const SCALE = 1.4; // Pixels per mm from the working height.
const UNIT = 0.8 * 50 * SCALE;
const CARTON = { length: 75, width: 50 };
const PAD = { x0: 160, x1: 360, y0: -110, y1: 110 };
const LIFTING = ["shoulder_lift", "elbow_flex", "wrist_flex"];
const FEEL = { soft: { opening: 0.4, load: 1.2 }, hard: { opening: 0.5, load: 9 } };
const radians = (degrees) => (degrees * Math.PI) / 180;

export const onPad = ({ x, y }) => x > PAD.x0 && x < PAD.x1 && y > PAD.y0 && y < PAD.y1;

function colorAt(x, y, boxes) {
  for (const box of boxes) {
    const c = Math.cos(radians(box.angle));
    const s = Math.sin(radians(box.angle));
    const along = (x - box.x) * c + (y - box.y) * s;
    const across = -(x - box.x) * s + (y - box.y) * c;
    if (Math.abs(along) > CARTON.length / 2 || Math.abs(across) > CARTON.width / 2) continue;
    if (box.plain) return [200, 120, 60]; // Lying on a side the detector doesn't know.
    const from = along + CARTON.length / 2;
    return from < 8 ? [215, 14, 22] : from > CARTON.length - 16 ? [20, 146, 235] : [245, 245, 245];
  }
  return onPad({ x, y }) ? [30, 30, 30] : [228, 222, 214];
}

/** Looks straight down at (x, y), which appears at `middle` in the picture. */
function draw({ x, y, turn, scale, width, height, middle, boxes }) {
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  const c = Math.cos(radians(turn));
  const s = Math.sin(radians(turn));
  for (let j = 0; j < height; j++)
    for (let i = 0; i < width; i++) {
      const right = (i - middle.x) / scale;
      const up = -(j - middle.y) / scale;
      data.set(colorAt(x + right * c - up * s, y + right * s + up * c, boxes), 4 * (j * width + i));
    }
  return { data, width, height };
}

export function createWorld({ boxes = [], phone = false, start = {} } = {}) {
  const world = {
    boxes: boxes.map((box) => ({ angle: 0, ...box })),
    moves: [],
    pictures: 0,
    stops: 0,
    beforeMove: () => {},
    beforeLook: () => {},
  };
  const joints = { shoulder_pan: 0, shoulder_lift: 0, elbow_flex: 0, wrist_flex: 0, wrist_roll: 0, ...start.joints };
  const tool = { x: 0, y: 0, z: 0 };
  let gripper = start.gripper ?? 1;
  let held = null;

  function follow() {
    if (held) Object.assign(held, { x: tool.x, y: tool.y, angle: joints.shoulder_pan + joints.wrist_roll + held.twist });
  }
  function pose() {
    const reach = 260 + joints.shoulder_lift;
    tool.x = reach * Math.cos(radians(joints.shoulder_pan));
    tool.y = reach * Math.sin(radians(joints.shoulder_pan));
    tool.z = WORK;
    follow();
  }
  pose();
  tool.z = start.z ?? WORK;

  const steps = {
    joints(values) {
      Object.assign(joints, values);
      pose();
    },
    turn(values) {
      for (const [name, by] of Object.entries(values)) joints[name] += by;
      follow();
    },
    shift({ x, y, z }) {
      if (Math.max(Math.abs(x), Math.abs(y), Math.abs(z)) > 100) throw new TaskError("invalid", "Too far.");
      tool.x += x;
      tool.y += y;
      tool.z += z;
      follow();
    },
    gripper(to) {
      if (to === 0) {
        const facing = joints.shoulder_pan + joints.wrist_roll;
        const box = world.boxes.find((candidate) => {
          const height = GRIP + (onPad(candidate) ? PAD_HEIGHT : 0);
          const skew = Math.abs(((((candidate.angle - facing) % 180) + 270) % 180) - 90);
          return (
            Math.hypot(candidate.x - tool.x, candidate.y - tool.y) < 8 &&
            Math.abs(tool.z - height) < 5 &&
            skew < 12
          );
        });
        if (box && !world.slippery) {
          held = box;
          held.twist = box.angle - facing;
          gripper = FEEL[box.hard ? "hard" : "soft"].opening;
          return "contact";
        }
      }
      if (to === 1) held = null;
      gripper = to;
    },
  };

  world.arm = {
    async state() {
      return {
        state: "ready",
        gripper,
        toolMm: [tool.x, tool.y, tool.z],
        joints: Object.entries(joints).map(([name, angle]) => ({
          name,
          angle,
          // Percent of rated load: the arm's own weight, and a third of the box's on each.
          effort: LIFTING.includes(name) ? 4 + (held ? FEEL[held.hard ? "hard" : "soft"].load / 3 : 0) : 0,
        })),
      };
    },
    async move(list) {
      world.beforeMove(list, world);
      let outcome = "completed";
      for (const step of list) {
        world.moves.push(step);
        const [[kind, value]] = Object.entries(step);
        outcome = steps[kind](value) ?? outcome;
      }
      return { outcome };
    },
    async stop() {
      world.stops++;
      return { message: "Stop confirmed." };
    },
  };
  world.wristPicture = () =>
    draw({
      x: tool.x,
      y: tool.y,
      // The camera is bolted on at an odd angle that tasks must not rely on.
      turn: joints.shoulder_pan + joints.wrist_roll + 37,
      scale: SCALE,
      width: 320,
      height: 240,
      middle: { x: 168, y: 126 },
      boxes: world.boxes,
    });
  world.cameras = {
    async wrist(signal) {
      signal?.throwIfAborted();
      world.pictures++;
      world.beforeLook(world);
      return world.wristPicture();
    },
    async overhead() {
      if (!phone) return null;
      return draw({ x: 210, y: 0, turn: -90, scale: 0.8, width: 480, height: 400, middle: { x: 240, y: 200 }, boxes: world.boxes });
    },
  };
  world.drop = () => {
    held = null;
    gripper = 0;
  };
  return world;
}

/** What the operator would teach in this world. */
export function taught(angles = [-60, 60]) {
  const world = createWorld({ boxes: [{ x: 260, y: 0, angle: 0 }] });
  const [box] = locateBoxes(world.wristPicture(), UNIT);
  const at = (pan) => ({
    joints: { shoulder_pan: pan, shoulder_lift: 0, elbow_flex: 0, wrist_flex: 0, wrist_roll: 0 },
    azimuth: pan,
  });
  return {
    grasp: {
      gripMm: GRIP,
      workMm: WORK,
      padMm: PAD_HEIGHT,
      unit: UNIT,
      picture: { width: 320, height: 240 },
      view: viewOf(box),
    },
    look: angles.map(at),
    feel: structuredClone(FEEL),
    // The base is 210 mm left of the picture's middle, which is 168 pixels.
    overhead: { base: { x: 0.5, y: (200 + 168) / 400 }, padAzimuth: 0 },
  };
}
