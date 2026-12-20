// Records what only the operator can show: how a box looks between the jaws, safe
// poses to look from, and which way the overhead phone faces.
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { viewOf } from "./align.js";
import { TaskError } from "./errors.js";
import { encode, locate, locateBoxes, surface } from "./vision.js";
import { isClear, spotOf } from "./tasks.js";

const recordings = fileURLToPath(new URL("../recordings/", import.meta.url));
const azimuthOf = ([x, y]) => Math.round((Math.atan2(y, x) * 1800) / Math.PI) / 10;

async function savePicture(image, name) {
  await mkdir(recordings, { recursive: true });
  const path = join(recordings, `${name}-${Date.now()}.jpg`);
  await writeFile(path, encode(image));
  return path;
}

const number = (text, what) => {
  const value = Number(text);
  if (String(text ?? "").trim() === "" || !Number.isFinite(value))
    throw new TaskError("setup", `Give ${what} as a number.`);
  return value;
};

async function ready(arm) {
  const state = await arm.state();
  if (state.state !== "ready") throw new TaskError("not_ready", `The arm is ${state.state}. ${state.reason ?? ""}`);
  return state;
}

/** With a box between the open jaws at grip height. Raises the arm once. */
async function grasp({ arm, cameras, setup, ask, say, rise = 100, pad, save = savePicture }) {
  const padMm = number(pad, "the pad's thickness in mm with --pad");
  const riseMm = number(rise, "--rise");
  if (riseMm < 60 || riseMm > 100) throw new TaskError("setup", "--rise must be 60 to 100 mm.");
  const { toolMm, gripper } = await ready(arm);
  if (!(gripper >= 0.8)) throw new TaskError("not_ready", "Open the claw first.");
  say(`The claw is at ${toolMm[2]} mm. It will go straight up ${riseMm} mm.`);
  if (!/^y/i.test(await ask("Is a box on the table, centered between the open jaws and clear of them? (y/N) ")))
    throw new TaskError("declined", "Nothing moved.");
  await arm.move([{ shift: { x: 0, y: 0, z: riseMm } }]);
  const image = await cameras.wrist();
  say(`Saved what the arm camera sees: ${await save(image, "grasp")}`);
  const stripe = number(await ask("How long is the box's red stripe in that picture, in pixels? "), "the length");
  const unit = Math.round(0.8 * stripe * 10) / 10;
  const boxes = locateBoxes(image, unit);
  if (boxes.length !== 1)
    throw new TaskError("setup", `Found ${boxes.length} boxes in that picture, not 1. Check the stripe, light and view.`);
  const view = viewOf(boxes[0]);
  if (surface(image, spotOf({ view, unit })).visible < 0.98)
    throw new TaskError("setup", "The box is too close to the picture's edge. Try a larger --rise.");
  const { toolMm: raised } = await ready(arm);
  const taught = {
    gripMm: toolMm[2],
    workMm: raised[2],
    padMm,
    unit,
    picture: { width: image.width, height: image.height },
    view,
  };
  say(`Box found at ${Math.round(view.x)}, ${Math.round(view.y)}. The arm will look from ${raised[2]} mm.`);
  // Poses taught for another height no longer show boxes at the right size.
  const keep = Math.abs((setup.grasp?.workMm ?? Infinity) - raised[2]) <= 5;
  if (!keep && setup.look.length) say("The height changed, so teach the poses to look from again.");
  return { ...setup, grasp: taught, look: keep ? setup.look : [] };
}

/** Adds the arm's pose to the sweep. Doesn't move anything. */
async function look({ arm, cameras, setup, say, reset }) {
  if (!setup.grasp) throw new TaskError("setup", "Teach the grip first.");
  const { joints, toolMm } = await ready(arm);
  const off = Math.round(setup.grasp.workMm - toolMm[2]);
  if (Math.abs(off) > 5)
    throw new TaskError("setup", `Go ${off > 0 ? "up" : "down"} ${Math.abs(off)} mm first: shift z ${off}`);
  const pose = {
    joints: Object.fromEntries(joints.map(({ name, angle }) => [name, angle])),
    azimuth: azimuthOf(toolMm),
  };
  const image = await cameras.wrist();
  const boxes = locateBoxes(image, setup.grasp.unit);
  const clear = ["in", "out"].find((zone) => isClear({ image, boxes }, zone, setup.grasp));
  say(`Sees ${boxes.length} boxes (${boxes.map(({ zone }) => zone).join(", ") || "none"}).`);
  say(
    clear
      ? `A box could be put down here, ${clear === "in" ? "on the pad" : "outside the pad"}.`
      : "Not a place to put a box down.",
  );
  const poses = [...(reset ? [] : setup.look), pose];
  say(`${poses.length} pose${poses.length === 1 ? "" : "s"} to look from.`);
  return { ...setup, look: poses };
}

/** With the claw over the middle of the pad. Doesn't move anything. */
async function overhead({ arm, cameras, setup, ask, say, base, save = savePicture }) {
  const { toolMm } = await ready(arm);
  const image = await cameras.overhead();
  if (!image) throw new TaskError("camera", "The overhead camera isn't live.");
  if (!locate(image)) throw new TaskError("camera", "The overhead camera doesn't see the whole pad.");
  say(`Saved what the phone sees: ${await save(image, "overhead")}`);
  const text = base ?? (await ask("Where is the middle of the arm's base in that picture, as X,Y in pixels? "));
  const [x, y] = text.split(",").map((part) => number(part, "the base's X,Y"));
  if (y === undefined) throw new TaskError("setup", "Give the base as X,Y.");
  return {
    ...setup,
    overhead: { base: { x: x / image.width, y: y / image.height }, padAzimuth: azimuthOf(toolMm) },
  };
}

export const lessons = { grasp, look, overhead };
