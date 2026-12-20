// Camera pictures, ready for ../object-detection. This module only reads.
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import jpeg from "jpeg-js";
import { createApi, createCredentials } from "../client/lib/upstream.mjs";
import { locate, locateBoxes, surface } from "../object-detection/tracking.js";
import { TaskError } from "./errors.js";

const LONGEST_SIDE = 640; // The dashboard looks for boxes at this size too.

/** Shrinks to at most 640 pixels, averaging so that thin stripes survive. */
export function shrink({ data, width, height }, longest = LONGEST_SIDE) {
  const ratio = Math.min(1, longest / Math.max(width, height));
  if (ratio === 1) return { data, width, height };
  const w = Math.round(width * ratio);
  const h = Math.round(height * ratio);
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    const top = Math.floor((y * height) / h);
    const bottom = Math.max(top + 1, Math.floor(((y + 1) * height) / h));
    for (let x = 0; x < w; x++) {
      const left = Math.floor((x * width) / w);
      const right = Math.max(left + 1, Math.floor(((x + 1) * width) / w));
      const sum = [0, 0, 0];
      for (let j = top; j < bottom; j++)
        for (let i = left; i < right; i++)
          for (let c = 0; c < 3; c++) sum[c] += data[4 * (j * width + i) + c];
      const count = (bottom - top) * (right - left);
      const at = 4 * (y * w + x);
      for (let c = 0; c < 3; c++) out[at + c] = sum[c] / count;
      out[at + 3] = 255;
    }
  }
  return { data: out, width: w, height: h };
}

export function decode(bytes) {
  try {
    return shrink(jpeg.decode(bytes, { useTArray: true, maxMemoryUsageInMB: 256 }));
  } catch (error) {
    throw new TaskError("camera", `The camera picture can't be read. ${error.message}`);
  }
}

export const encode = ({ data, width, height }) =>
  jpeg.encode({ data: Buffer.from(data), width, height }, 90).data;

/**
 * Returns a picture taken after this call. The arm must already be still. The
 * first picture may have been on its way since before the arm stopped, so this
 * waits for one at least `settleMs` newer.
 */
export async function freshFrame(
  fetchFrame,
  { signal, settleMs = 1_000, pollMs = 1_000, giveUpMs = 20_000 } = {},
) {
  const started = performance.now();
  const first = await fetchFrame();
  for (;;) {
    signal?.throwIfAborted();
    const waited = performance.now() - started;
    if (waited > giveUpMs)
      throw new TaskError("camera", "The camera picture isn't changing. Check that it is live.");
    await sleep(pollMs, undefined, { signal });
    const next = await fetchFrame();
    // Phones may not say when a picture was taken. A live one still changes a little.
    const newer =
      first.stamp && next.stamp
        ? Number(BigInt(next.stamp) - BigInt(first.stamp)) / 1e6 >= settleMs
        : performance.now() - started >= settleMs && !next.jpeg.equals(first.jpeg);
    if (newer) return next;
  }
}

/** The arm camera and the overhead phone among a robot's cameras, as RUA lists them. */
export function pickCameras(cameras, wristName) {
  const live = cameras.filter(({ available }) => available).map(({ name }) => name);
  const wrists = live.filter((name) => (wristName ? name === wristName : /(^|_)wrist$/.test(name)));
  if (wrists.length !== 1)
    throw new TaskError(
      "camera",
      `${wrists.length ? "Several arm cameras are" : "No arm camera is"} live. ${
        wrists.length ? "Pass --wrist with one of these" : "Live cameras"
      }: ${(wrists.length ? wrists : live).join(", ") || "none"}.`,
    );
  return { wrist: wrists[0], overhead: live.find((name) => name === "overhead") ?? null };
}

/** The live cameras of one robot, read through the RUA API. */
export async function openCameras({ robot, wristName, env = process.env, api, timing }) {
  const apiUrl = env.RUA_API_URL || "https://api.hebbianrobotics.com";
  api ??= createApi({ apiUrl, getToken: createCredentials({ apiUrl, env }) });
  const root = `/v1/robots/${encodeURIComponent(robot)}`;
  const names = pickCameras((await api.json(root)).cameras ?? [], wristName);
  const fetchFrame = (name) => async () => {
    const response = await api.get(`${root}/cameras/${encodeURIComponent(name)}`);
    return {
      jpeg: Buffer.from(await response.arrayBuffer()),
      stamp: response.headers.get("x-captured-at-unix-ns"),
    };
  };
  const look = async (name, signal) =>
    decode((await freshFrame(fetchFrame(name), { signal, ...timing })).jpeg);
  return {
    names,
    wrist: (signal) => look(names.wrist, signal),
    /** Null without the phone. It only points the arm, so tasks work without it. */
    async overhead(signal) {
      if (!names.overhead) return null;
      try {
        return await look(names.overhead, signal);
      } catch (error) {
        signal?.throwIfAborted();
        return null;
      }
    },
  };
}

/** Practice only: the same saved picture wherever the arm is. */
export async function stillCamera(path) {
  const image = decode(await readFile(path));
  return { names: { wrist: path, overhead: null }, wrist: async () => image, overhead: async () => null };
}

export { locate, locateBoxes, surface };
