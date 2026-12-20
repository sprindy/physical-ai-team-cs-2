// What the operator taught: heights, the view of a box between the jaws, the
// poses to look from and which way the phone faces. See teach.js.
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { between } from "./align.js";
import { TaskError } from "./errors.js";

export const setupPath = fileURLToPath(new URL("setup.json", import.meta.url));
const WIDEST_STEP = 15; // Degrees any joint turns between two pictures.

export async function readSetup(path = setupPath) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { look: [] };
    throw error;
  }
  try {
    return { look: [], ...JSON.parse(text) };
  } catch {
    throw new TaskError("setup", `${path} isn't valid JSON.`);
  }
}

export const saveSetup = (setup, path = setupPath) =>
  writeFile(path, `${JSON.stringify(setup, null, 2)}\n`);

export function checkSetup({ grasp, look }) {
  const numbers = grasp && [
    ...["gripMm", "workMm", "padMm", "unit"].map((name) => grasp[name]),
    ...["x", "y", "angle", "length", "width", "offset"].map((name) => grasp.view?.[name]),
    ...["width", "height"].map((name) => grasp.picture?.[name]),
  ];
  if (!numbers?.every(Number.isFinite))
    throw new TaskError("setup", "The grip isn't taught yet. Run: node run.js teach grasp --live");
  if (look.length < 2)
    throw new TaskError(
      "setup",
      `Teach at least two poses to look from (${look.length} so far). Run: node run.js teach look --live`,
    );
}

/** Every place to stop and look, filling in between the taught poses. */
export function planStops(look) {
  const stops = [look[0]];
  for (const [i, to] of look.slice(1).entries()) {
    const from = look[i];
    const names = Object.keys(to.joints);
    const widest = Math.max(...names.map((name) => Math.abs(to.joints[name] - from.joints[name])));
    const count = Math.max(1, Math.ceil(widest / WIDEST_STEP));
    for (let step = 1; step <= count; step++) {
      const mix = (a, b) => Math.round((a + ((b - a) * step) / count) * 10) / 10;
      stops.push({
        joints: Object.fromEntries(names.map((name) => [name, mix(from.joints[name], to.joints[name])])),
        azimuth: mix(from.azimuth, from.azimuth + between(from.azimuth, to.azimuth)),
      });
    }
  }
  return stops;
}
