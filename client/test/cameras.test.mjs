import assert from "node:assert/strict";
import { test } from "node:test";
import { createCameraHub } from "../lib/feeds.mjs";

test("a delayed overhead frame does not stall the wrist or starve another camera", async () => {
  const started = [];
  let release;
  const delayed = new Promise((resolve) => { release = resolve; });
  const api = {
    async get(path) {
      started.push(path);
      if (path.endsWith("/overhead")) await delayed;
      return new Response(path);
    },
  };
  const hub = createCameraHub({ api, root: "", refreshMs: 50, lingerMs: 1, waitMs: 500 });
  const phone = hub.next("overhead");
  const wrist = hub.next("wrist");
  const side = hub.next("side");
  assert.deepEqual(started, ["/cameras/overhead", "/cameras/wrist"]);
  try {
    assert.equal((await wrist).frame.jpeg.toString(), "/cameras/wrist");
    assert.equal((await side).frame.jpeg.toString(), "/cameras/side");
  } finally {
    release();
  }
  assert.equal((await phone).frame.jpeg.toString(), "/cameras/overhead");
});
