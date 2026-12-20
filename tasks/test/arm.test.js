// Against the real controller in practice mode, where it has the API and shift.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { connectArm } from "../arm.js";
import { runTask } from "../tasks.js";
import { taught } from "./world.js";

const controller = new URL("../../controller/", import.meta.url);
const skip =
  existsSync(new URL("src/http.ts", controller)) && existsSync(new URL("node_modules/zod", controller))
    ? false
    : "needs the controller's HTTP API and its packages (npm ci)";

async function practice(t) {
  const load = (name) => import(new URL(`src/${name}.ts`, controller));
  const [{ createApi }, { Controller }, { speedLimits }] = await Promise.all(
    ["http", "controller", "motion"].map(load),
  );
  const key = "practice-control-key";
  const api = createApi({ mode: "dry", keys: { control: key, operator: "practice-operator-key" } });
  const port = await api.listen(0);
  api.attach(new Controller(speedLimits(1)));
  t.after(() => api.close());
  return { url: `http://127.0.0.1:${port}`, key };
}

test("moves, refusals and stops work with the controller", { skip }, async (t) => {
  const { url, key } = await practice(t);
  const arm = connectArm({ url, key, mode: "dry" });
  const [x, y, z] = (await arm.state()).toolMm;
  await arm.move([{ shift: { x: 12.5, y: -3, z: -100 } }]);
  assert.deepEqual((await arm.state()).toolMm, [x + 12.5, y - 3, z - 100]);
  await arm.move([{ joints: { shoulder_pan: 20 } }, { turn: { wrist_roll: -5 } }, { gripper: 0 }]);
  const state = await arm.state();
  assert.equal(state.joints[0].angle, 20);
  assert.equal(state.gripper, 0);

  await assert.rejects(arm.move([{ shift: { z: 101 } }]), { code: "invalid" });
  await assert.rejects(arm.move([{ joints: { elbow_flex: 170 } }]), { code: "outside_limits" });
  await assert.rejects(connectArm({ url, key, mode: "live" }).state(), { code: "wrong_mode" });
  await assert.rejects(connectArm({ url, key: "wrong", mode: "dry" }).move([{ gripper: 1 }]), { code: "forbidden" });
  await arm.stop();
  await assert.rejects(arm.move([{ gripper: 1 }]), { code: "paused" });
});

test("a sweep runs on the controller in practice", { skip }, async (t) => {
  const arm = connectArm({ ...(await practice(t)), mode: "dry" });
  const setup = taught();
  const { picture } = setup.grasp;
  const blank = { ...picture, data: new Uint8ClampedArray(picture.width * picture.height * 4).fill(220) };
  const cameras = { wrist: async () => blank, overhead: async () => null };
  await assert.rejects(runTask("find_boxes", { arm, cameras, setup, minutes: 0.005 }), { code: "not_found" });
  const { toolMm, joints } = await arm.state();
  assert.equal(toolMm[2], setup.grasp.workMm);
  assert.ok(Math.abs(joints[0].angle) <= 60);
});

/** Sends one move to a controller that answers as given, and returns what it was asked. */
async function lostMove(t, answer) {
  const asked = [];
  const server = createServer((request, response) => {
    asked.push(request.url.replace(/requests.*/, "requests"));
    if (request.url === "/v1/stop") return response.end("{}");
    answer(request, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const arm = connectArm({ url: `http://127.0.0.1:${server.address().port}`, key: "k", mode: "live" });
  await assert.rejects(arm.move([{ gripper: 0 }]), (error) => {
    assert.equal(error.code, "uncertain");
    assert.match(error.message, /told to stop/);
    return true;
  });
  return asked;
}

test("losing the controller during a move asks for a stop and isn't retried", async (t) => {
  assert.deepEqual(await lostMove(t, (request) => request.socket.destroy()), ["/v1/moves", "/v1/stop"]);
});

test("a controller that restarted during a move is also told to stop", async (t) => {
  const asked = await lostMove(t, (request, response) => {
    if (request.url === "/v1/moves") return response.end('{"state":"running"}');
    response.statusCode = 404;
    response.end('{"error":{"code":"not_found","message":"No such request."},"moved":"unknown"}');
  });
  assert.deepEqual(asked, ["/v1/moves", "/v1/requests", "/v1/stop"]);
});
