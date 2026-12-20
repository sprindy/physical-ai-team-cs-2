// One set of upstream polls, shared by every viewer. Polls run only while
// somebody is watching, so load on RUA doesn't depend on the audience size.
import { setTimeout as sleep } from "node:timers/promises";
import {
  parseJointRanges,
  projectArm,
  projectJob,
  projectLimits,
  projectSession,
} from "./project.mjs";

// How often viewers get new readings and pictures. RUA limits how much one
// network may ask, so this is slower than the arm could report. The page is
// told the pace and works out from it what counts as old.
export const REFRESH_MS = 2_000;
const STATUS_EVERY = 5; // The slower facts are read once in this many readings.
const FRAME_RETRY_MS = 2_000;
const FRAME_LINGER_MS = 3_000;
const FRAME_WAIT_MS = 5_000;

/** Runs `step` at a steady pace, never overlapping itself. */
function createLoop(step, intervalMs) {
  let wanted = false;
  let busy = false;
  let timer;
  async function tick() {
    if (busy) return; // Restarted mid-step: the running step carries on the loop.
    busy = true;
    const started = performance.now();
    await step();
    busy = false;
    const rest = intervalMs - (performance.now() - started);
    if (wanted) timer = setTimeout(tick, Math.max(0, rest));
  }
  return {
    start() {
      wanted = true;
      void tick();
    },
    stop() {
      wanted = false;
      clearTimeout(timer);
    },
  };
}

export function createRobotFeed({
  api,
  robot,
  refreshMs = REFRESH_MS,
  statusRefreshMs = STATUS_EVERY * refreshMs,
  errorAfterMs = 2.5 * refreshMs,
}) {
  const root = `/v1/robots/${encodeURIComponent(robot.id)}`;
  const freshForMs = Math.max(2_500, 3 * refreshMs);
  const listeners = new Set();
  const samples = new Map(); // arm -> { stamp, at }: when its feedback last changed
  const ranges = new Map(); // arm -> joint ranges
  let record = robot;
  let telemetry = null;
  let status = null;
  let readAt = -Infinity;

  function publish(event, data) {
    for (const listener of listeners) listener(event, data);
  }

  async function pollState() {
    try {
      const state = await api.json(`${root}/state`);
      const now = performance.now();
      for (const arm of state.arms)
        if (samples.get(arm.arm)?.stamp !== arm.sampled_unix_nano)
          samples.set(arm.arm, { stamp: arm.sampled_unix_nano, at: now });
      telemetry = {
        error: null,
        arms: state.arms.map((arm) => projectArm(arm, state.joint_names)),
        limits: projectLimits(state),
      };
      readAt = now;
    } catch (error) {
      // One lost request isn't worth alarming everyone about.
      const brief = performance.now() - readAt < errorAfterMs;
      telemetry = {
        arms: [],
        limits: null,
        ...telemetry,
        error: brief ? null : error.message,
      };
    }
    const now = performance.now();
    for (const arm of telemetry.arms) {
      const sample = samples.get(arm.id);
      arm.sampleAgeMs = sample?.stamp ? Math.round(now - sample.at) : null;
      arm.freshForMs = freshForMs;
    }
    publish("telemetry", telemetry);
  }

  async function loadRanges(arms) {
    await Promise.allSettled(
      arms
        .filter(({ role }) => !ranges.has(role))
        .map(async ({ role }) => {
          const path = `${root}/model/${encodeURIComponent(role)}/robot.urdf`;
          const urdf = await (await api.get(path)).text();
          ranges.set(role, parseJointRanges(urdf));
        }),
    );
  }

  async function pollStatus() {
    // A part that can't be read is null, so the page can say it's unknown.
    const read = (path, project) =>
      api.json(root + path).then(project).catch(() => null);
    const [latest, controller, session, recording, job] = await Promise.all([
      read("", (value) => value),
      read("/controller", ({ phase, reason }) => ({
        phase,
        reason: reason ?? null,
      })),
      read("/session", projectSession),
      read("/recording/status", ({ state }) => state),
      read("/job-runs/latest", (run) => ({ run: projectJob(run) })),
      loadRanges(record.arms),
    ]);
    // RUA sends null cameras when it couldn't list them, not when there are none.
    if (latest)
      record = { ...latest, cameras: latest.cameras ?? record.cameras };
    status = {
      name: record.alias ?? record.location_name ?? record.id,
      readiness: latest?.readiness ?? null,
      reserved: latest?.reservation === "reserved",
      cameras: (record.cameras ?? []).map(({ name, available }) => ({
        name,
        available,
      })),
      controller,
      session,
      recording,
      job,
      ranges: Object.fromEntries(ranges),
      refreshMs,
      statusRefreshMs,
    };
    publish("status", status);
  }

  const loops = [
    createLoop(pollState, refreshMs),
    createLoop(pollStatus, statusRefreshMs),
  ];

  return {
    root,
    hasCamera: (name) =>
      (record.cameras ?? []).some((camera) => camera.name === name),
    /** The cameras as last listed, without asking RUA again. */
    cameras: () => record.cameras ?? [],
    /** The table's height in mm as RUA last gave it, or null if it hasn't. */
    tableHeight: () => telemetry?.limits?.tableHeight ?? null,
    /** Calls `listener(event, data)` until the returned function is called. */
    subscribe(listener) {
      listeners.add(listener);
      if (listeners.size === 1) {
        // Anything kept from the last audience is out of date.
        telemetry = status = null;
        readAt = -Infinity;
        samples.clear();
        for (const loop of loops) loop.start();
      } else {
        if (status) listener("status", status);
        if (telemetry) listener("telemetry", telemetry);
      }
      publish("watching", listeners.size);
      return () => {
        if (!listeners.delete(listener)) return;
        if (listeners.size === 0) for (const loop of loops) loop.stop();
        else publish("watching", listeners.size);
      };
    },
  };
}

/**
 * Run two independent camera polls at most, shared by all viewers. RUA
 * allows four camera requests at once per robot and agents need them too.
 */
export function createCameraHub({
  api,
  root,
  refreshMs = REFRESH_MS,
  retryMs = FRAME_RETRY_MS,
  lingerMs = FRAME_LINGER_MS,
  waitMs = FRAME_WAIT_MS,
}) {
  const cameras = new Map();
  let active = 0;
  const queue = [];
  let lastId = 0;

  async function capture(camera) {
    const started = performance.now();
    let result;
    try {
      const response = await api.get(
        `${root}/cameras/${encodeURIComponent(camera.name)}`,
      );
      const jpeg = Buffer.from(await response.arrayBuffer());
      const stamp = response.headers.get("x-captured-at-unix-ns");
      camera.nextAt = started + refreshMs;
      if (stamp && stamp === camera.frame?.stamp) return; // Nothing new yet.
      camera.frame = { id: String(++lastId), jpeg, stamp, receivedAt: performance.now() };
      result = { frame: camera.frame };
    } catch (error) {
      camera.nextAt = performance.now() + retryMs;
      camera.frame = null;
      result = { error: error.message };
    }
    for (const wake of camera.waiting) wake(result);
  }

  async function poll(camera) {
    // Transfer a free request slot directly to the next queued camera.
    while (camera.waiting.size || performance.now() <= camera.wantedAt + lingerMs) {
      if (active < 2) active++;
      else await new Promise((resolve) => queue.push(resolve));
      try {
        if (!camera.waiting.size && performance.now() > camera.wantedAt + lingerMs) break;
        await capture(camera);
      } finally {
        if (queue.length) queue.shift()();
        else active--;
      }
      await sleep(Math.max(0, camera.nextAt - performance.now()));
    }
    cameras.delete(camera.name);
  }

  return {
    /** Resolves with `{ frame }`, `{ error }`, or null if nothing newer came. */
    async next(name, seenId, { signal } = {}) {
      let camera = cameras.get(name);
      if (!camera) {
        camera = { name, frame: null, nextAt: 0, waiting: new Set() };
        cameras.set(name, camera);
      }
      camera.wantedAt = performance.now();
      if (!camera.polling) {
        camera.polling = true;
        void poll(camera);
      }
      if (camera.frame && camera.frame.id !== seenId)
        return { frame: camera.frame };
      return new Promise((resolve) => {
        const finish = (result) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", giveUp);
          camera.waiting.delete(finish);
          resolve(result);
        };
        const giveUp = () => finish(null);
        const timer = setTimeout(giveUp, waitMs);
        signal?.addEventListener("abort", giveUp, { once: true });
        camera.waiting.add(finish);
      });
    },
  };
}
