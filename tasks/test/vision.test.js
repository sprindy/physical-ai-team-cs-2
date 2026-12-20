import assert from "node:assert/strict";
import { test } from "node:test";
import { decode, encode, freshFrame, openCameras, shrink } from "../vision.js";

const timing = { settleMs: 30, pollMs: 5, giveUpMs: 150 };
const picture = (width = 64, height = 48, shade = 200) => ({
  width,
  height,
  data: new Uint8ClampedArray(width * height * 4).fill(shade),
});

test("a picture from before the arm stopped is never used", async () => {
  let taken = 0;
  const frame = await freshFrame(
    async () => ({ jpeg: Buffer.from([taken]), stamp: String(1_000_000_000n + BigInt(taken++) * 10_000_000n) }),
    timing,
  );
  assert.equal(frame.jpeg[0], 3); // The first one 30 ms newer than the one in flight.
});

test("a stalled camera is an error, with or without capture times", async () => {
  for (const stamp of ["5", null])
    await assert.rejects(
      freshFrame(async () => ({ jpeg: Buffer.from("same"), stamp }), timing),
      /isn't changing/,
    );
  let n = 0;
  const frame = await freshFrame(async () => ({ jpeg: Buffer.from([n++]), stamp: null }), timing);
  assert.ok(frame.jpeg[0] > 1);
});

test("waiting for a picture ends at once when stopped", async () => {
  const stopping = new AbortController();
  const waiting = freshFrame(async () => ({ jpeg: Buffer.from("same"), stamp: "5" }), {
    signal: stopping.signal,
    giveUpMs: 60_000,
    pollMs: 50_000,
  });
  setTimeout(() => stopping.abort(), 10);
  await assert.rejects(waiting, { name: "AbortError" });
});

test("large pictures shrink evenly and small ones stay as they are", () => {
  const small = picture();
  assert.equal(shrink(small).data, small.data);
  const large = picture(1280, 960, 10);
  for (let i = 0; i < large.data.length; i += 8) large.data.fill(30, i, i + 4);
  const half = shrink(large);
  assert.deepEqual([half.width, half.height, half.data[0]], [640, 480, 20]);
  assert.throws(() => decode(Buffer.from("not a picture")), /can't be read/);
});

function fakeApi(cameras) {
  let taken = 0;
  const asked = [];
  return {
    asked,
    json: async () => ({ cameras }),
    get: async (path) => {
      asked.push(path);
      if (path.endsWith("overhead")) throw new Error("phone is locked");
      return new Response(encode(picture()), {
        headers: { "x-captured-at-unix-ns": String(BigInt(taken++) * 40_000_000n) },
      });
    },
  };
}
const camera = (name, available = true) => ({ name, available });

test("the arm camera is required and the phone is optional", async () => {
  const api = fakeApi([camera("host5_arm17_wrist"), camera("overhead")]);
  const cameras = await openCameras({ robot: "host5-robot17", api, timing });
  assert.equal((await cameras.wrist()).width, 64);
  assert.ok(api.asked[0].endsWith("/v1/robots/host5-robot17/cameras/host5_arm17_wrist"));
  assert.equal(await cameras.overhead(), null);

  const open = (list, wristName) => openCameras({ robot: "r", api: fakeApi(list), wristName });
  await assert.rejects(open([camera("overhead"), camera("wrist", false)]), /No arm camera/);
  await assert.rejects(open([camera("left_wrist"), camera("right_wrist")]), /--wrist/);
  assert.equal((await open([camera("left_wrist"), camera("right_wrist")], "left_wrist")).names.wrist, "left_wrist");
});
