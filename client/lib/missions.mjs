// The game loop. Runs one box command from its first look to a verified end,
// through ../cmds and ../tasks, and tells every viewer where it is. One mission
// runs at a time. It never retries a move and can't turn the motors on or off:
// the controller owns the arm, and whoever supervises it owns the power.
import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

const SIM_STEP_MS = 300; // A simulated move takes this long, so people can follow it.
const PROMPT_MS = 120_000;
const INSPECT_EVERY_MS = 5_000;
// RUA limits how often a network may ask. A mission waits a second between
// looks for a fresh picture, and longer for one to come.
const CAMERA_TIMING = { pollMs: 1_000, giveUpMs: 20_000 };
const STILL_FRAME_MS = 1_000;
const KEEP_LOG = 80;
const KEEP_HISTORY = 6;

export const MISSIONS = [
  {
    name: "boxes-in",
    title: "Fill the arena",
    detail: "Puts every box that is outside onto the arena, one at a time.",
    to: "in",
    batch: true,
  },
  {
    name: "boxes-out",
    title: "Clear the arena",
    detail: "Takes every box off the arena, one at a time.",
    to: "out",
    batch: true,
  },
  {
    name: "box-in",
    title: "One box in",
    detail: "Puts one outside box onto the arena.",
    to: "in",
    batch: false,
  },
  {
    name: "box-out",
    title: "One box out",
    detail: "Takes one box off the arena.",
    to: "out",
    batch: false,
  },
];

/** A request that can't be carried out as sent, with the HTTP status to answer. */
export class MissionError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// The task code needs Node.js 24 and `npm --prefix tasks ci`. Loading it only
// when a mission needs it keeps the rest of the dashboard free of both.
export async function loadToolkit() {
  const [cmds, simulation, arm, setup, vision] = await Promise.all([
    import("../../cmds/commands.js"),
    import("../../cmds/simulation.js"),
    import("../../tasks/arm.js"),
    import("../../tasks/setup.js"),
    import("../../tasks/vision.js"),
  ]);
  return {
    commands: cmds.commands,
    simulate: simulation.simulate,
    connectArm: arm.connectArm,
    readSetup: setup.readSetup,
    checkSetup: setup.checkSetup,
    openCameras: vision.openCameras,
    pickCameras: vision.pickCameras,
    encode: vision.encode,
  };
}

const failure = (code, message) => Object.assign(new Error(message), { code });

/**
 * One request to the controller, answered with its status and JSON. Not fetch:
 * in Node.js 24 that throws outside the request when a connection is reset as
 * it opens, which a controller that has stopped answering does.
 */
function askController(url, { method = "GET", headers = {}, body, timeoutMs = 2_000 } = {}) {
  return new Promise((resolve, reject) => {
    const sent = request(url, { method, headers, agent: false, timeout: timeoutMs }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => (text += chunk));
      response.on("error", reject);
      response.on("end", () => {
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {}
        resolve({ status: response.statusCode, json });
      });
    });
    sent.on("timeout", () => sent.destroy(failure("ETIMEDOUT", "The controller took too long to answer.")));
    sent.on("error", reject);
    sent.end(body);
  });
}

/** What the page shows once a command has ended well, whichever command it was. */
function summarize(result, mission) {
  if (mission.batch) {
    const { outcome, from, to, moved, total, counts } = result;
    return { outcome, from, to, moved, total, counts };
  }
  const seen = result.overhead;
  const count = (zone) => seen.filter((found) => found === zone).length;
  return {
    outcome: result.outcome,
    from: result.from,
    to: result.to,
    moved: 1,
    total: seen ? seen.length : null,
    counts: seen ? { in: count("in"), out: count("out") } : null,
  };
}

/**
 * `api` and `robot` are the dashboard's own view of RUA, used for the cameras.
 * Without them only a rehearsal on the simulated table runs, which the tests and
 * the API use. `controllerKey` is the control key of ../controller, which can
 * move and stop the arm but not power it. It can also be given later, with setKey.
 * `listCameras` returns the cameras the dashboard already knows of, so that
 * checking what a mission needs costs RUA nothing. With `operatorKey`, which the
 * dashboard has only for an arm it opened itself, the page can also turn the
 * motors on and park the arm.
 */
export function createMissions({
  api = null,
  robot = null,
  listCameras = () => [],
  controllerUrl = "http://127.0.0.1:8796",
  controllerKey = "",
  operatorKey = "",
  setupFile,
  toolkit = loadToolkit,
  simStepMs = SIM_STEP_MS,
  promptMs = PROMPT_MS,
  inspectEveryMs = INSPECT_EVERY_MS,
  log: tell = () => {},
} = {}) {
  const listeners = new Set();
  const frames = new Map(); // camera -> { id, jpeg }, drawn by the simulation
  const watching = new Set();
  let lastFrame = 0;
  let tools = null;
  let key = controllerKey; // Can also be pasted into the page, as it changes with each controller start.
  let run = null; // The mission running now, or the last one until it is dismissed.
  let history = [];
  let inspected = null;
  let inspectedAt = -Infinity;

  const isActive = () => Boolean(run && !run.ended);

  function snapshot() {
    if (!run) return { state: "idle", history };
    const { view } = run;
    const ended = view.endedAt ?? Date.now();
    return {
      ...view,
      prompt: view.prompt && {
        ...view.prompt,
        leftMs: Math.max(0, Math.round(run.promptUntil - performance.now())),
      },
      elapsedMs: ended - view.startedAt,
      simulated: frames.size > 0,
      history,
    };
  }

  function publish() {
    const state = snapshot();
    for (const listener of listeners) listener("mission", state);
  }

  function note(current, text) {
    const { view } = current;
    view.log = [...view.log, { at: Date.now(), text }].slice(-KEEP_LOG);
  }

  function change(current, fields) {
    Object.assign(current.view, fields);
    publish();
  }

  function load() {
    tools ??= toolkit().catch((error) => {
      tools = null; // Installing the dependencies fixes it without a restart.
      tell(`[mission] The task code didn't load. ${error.message}`);
      throw failure("toolkit", "The task code didn't load. Run once: npm --prefix tasks ci");
    });
    return tools;
  }

  function showFrame(name, jpeg) {
    frames.set(name, { id: String(++lastFrame), jpeg });
    for (const wake of watching) wake();
  }

  function clearFrames() {
    frames.clear();
    for (const wake of watching) wake();
  }

  async function readController() {
    try {
      const { status, json } = await askController(`${controllerUrl}/v1/state`);
      if (status === 200 && json) return { state: json };
      return { problem: json?.error?.message ?? "It answered, but not with the arm's state." };
    } catch (error) {
      // Nothing listening is the usual case. Anything else holds the port.
      return {
        problem:
          error.code === "ECONNREFUSED"
            ? `Not running. Start it in controller/ with: npm run live, then type enable in its terminal.`
            : `Something holds ${controllerUrl} but doesn't answer. A controller that was suspended or lost its terminal does that. End that process, then start it again in controller/ with: npm run live`,
      };
    }
  }

  /** Everything a live mission needs, each with what to do when it's missing. */
  async function inspect(kit) {
    const checks = [];
    const add = (id, label, ok, detail, needs = "all") =>
      checks.push({ id, label, ok: Boolean(ok), detail, needs });

    const { state, problem } = await readController();
    const live = state?.mode === "live";
    if (!state) add("controller", "Arm controller", false, problem);
    else if (!live)
      add(
        "controller",
        "Arm controller",
        false,
        "Running in practice mode, which can't grip a box. Use the simulation, or restart it with: npm run live",
      );
    else add("controller", "Arm controller", true, `Live on ${state.robot ?? "the arm"}.`);

    if (live) {
      if (robot && state.robot && state.robot !== robot.id)
        add(
          "robot",
          "Same robot",
          false,
          `The controller drives ${state.robot}, but this dashboard watches ${robot.id}.`,
        );
      const ready = state.state === "ready";
      // The page has the buttons only for an arm the dashboard opened itself.
      const [turnOn, carryOn] = operatorKey
        ? ["Turn them on below, with the area clear and someone at the power cutoff.", "resume below."]
        : [
            "Type enable in the controller's terminal while someone supervises the arm.",
            "type resume in the controller's terminal.",
          ];
      add(
        "arm",
        "Arm",
        ready,
        ready
          ? "Motors on and idle."
          : state.state === "off"
            ? `Motors off. ${turnOn}`
            : state.state === "paused"
              ? `Paused. ${state.reason ?? ""} Check the arm, then ${carryOn}`.replace(/\s+/g, " ")
              : "Busy with another move.",
      );
      if (ready) {
        const open = state.gripper >= 0.8;
        add(
          "claw",
          "Claw",
          open,
          open ? "Open." : "Not open. Check that it is empty, then open it from the Commands tab.",
        );
      }
    }

    add(
      "key",
      "Control key",
      key,
      key
        ? "Set."
        : "Paste the control key that the controller printed when it started. It changes at each start, unless both were started with the same CONTROLLER_KEY.",
    );

    let setup = null;
    try {
      setup = await kit.readSetup(setupFile);
      kit.checkSetup(setup);
      add("setup", "Taught poses", true, `Grip and ${setup.look.length} poses to look from.`);
    } catch (error) {
      setup = null;
      add(
        "setup",
        "Taught poses",
        false,
        `${error.message} (in tasks/). The arm has to be shown its grip and where to look once. See "Teach the robot once" in tasks/README.md.`,
      );
    }

    const robotId = state?.robot ?? robot?.id;
    if (!api || !robotId)
      add("wrist", "Arm camera", false, "This dashboard isn't connected to a robot's cameras.");
    else
      try {
        const names = kit.pickCameras(listCameras());
        add("wrist", "Arm camera", true, `${names.wrist} is live.`);
        add(
          "overhead",
          "Overhead phone",
          names.overhead,
          names.overhead
            ? "Streaming."
            : "No camera named overhead is streaming. The all-box commands need it to count boxes.",
          "batch",
        );
      } catch (error) {
        add("wrist", "Arm camera", false, error.message);
      }

    const arm = live && key ? kit.connectArm({ url: controllerUrl, key, mode: "live" }) : null;
    return { checks, arm, setup, robotId, readiness: live ? state.state : null };
  }

  const blocks = (check, mission) =>
    !check.ok && (check.needs === "all" || (check.needs === "batch" && mission.batch));

  async function openLive(kit, current) {
    const { checks, arm, setup, robotId } = await inspect(kit);
    const blocker = checks.find((check) => blocks(check, current.mission));
    if (blocker) throw failure("preflight", `${blocker.label}: ${blocker.detail}`);
    const cameras = await kit.openCameras({ robot: robotId, api, timing: CAMERA_TIMING });
    return { arm, cameras, setup };
  }

  /** The cmds simulator, slowed down and drawn so that it can be watched. */
  async function openSimulation(kit, current) {
    const world = kit.simulate(current.view.name);
    const draw = async () => {
      showFrame("wrist", kit.encode(world.wristPicture()));
      const overhead = await world.cameras.overhead();
      if (overhead) showFrame("overhead", kit.encode(overhead));
    };
    await draw();
    note(current, "Simulation only. No robot is connected and nothing moves.");
    return {
      ...world,
      arm: {
        state: () => world.arm.state(),
        stop: () => world.arm.stop(),
        async move(steps) {
          const result = await world.arm.move(steps);
          await draw();
          await sleep(simStepMs, undefined, { signal: current.abort.signal });
          return result;
        },
      },
    };
  }

  /** Puts a yes-or-no question to whoever holds the control link. Silence is a no. */
  function ask(current, prompt) {
    const { signal } = current.abort;
    if (signal.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const settle = (yes, text) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", stopped);
        current.settle = null;
        if (text) note(current, text);
        change(current, { prompt: null, state: "running" });
        resolve(yes);
      };
      const stopped = () => settle(false);
      const timer = setTimeout(() => settle(false, "Nobody answered in time."), promptMs);
      signal.addEventListener("abort", stopped, { once: true });
      current.settle = settle;
      current.promptUntil = performance.now() + promptMs;
      note(current, prompt.kind === "drop" ? "Waiting for a yes before lowering the box." : "Waiting for a yes before moving.");
      change(current, { state: "waiting", prompt: { id: randomUUID(), ...prompt } });
    });
  }

  function finish(current, state, fields) {
    if (current.ended) return;
    current.ended = true;
    const { view, mission } = current;
    Object.assign(view, { state, prompt: null, endedAt: Date.now(), ...fields });
    const text = view.error?.message ?? `${view.result?.moved ?? 0} moved.`;
    note(current, state === "done" ? "Done." : text);
    history = [
      {
        id: view.id,
        name: view.name,
        title: mission.title,
        mode: view.mode,
        state,
        moved: view.progress?.moved ?? 0,
        at: view.endedAt,
        text,
      },
      ...history,
    ].slice(0, KEEP_HISTORY);
    inspectedAt = -Infinity; // Whatever ended it has probably changed what can run.
    tell(`[mission] ${view.name} (${view.mode}) ${state}. ${text}`);
    publish();
  }

  async function execute(current) {
    const { view, abort, mission } = current;
    const live = view.mode === "live";
    try {
      const kit = await load();
      const context = live ? await openLive(kit, current) : await openSimulation(kit, current);
      abort.signal.throwIfAborted();
      current.stopArm = () => context.arm.stop();
      change(current, { state: "running" });
      const result = await kit.commands[view.name]({
        ...context,
        signal: abort.signal,
        minutes: current.minutes,
        say: (text) => {
          note(current, text);
          publish();
        },
        stage: (stage) => change(current, { stage }),
        progress: (progress) => change(current, { progress }),
        // The first move of a real arm always waits for someone who can see it.
        confirm: live
          ? (stops, counts) => ask(current, { kind: "start", stops, counts: counts ?? null })
          : undefined,
        confirmDrop: view.askDrop ? (zone) => ask(current, { kind: "drop", zone }) : undefined,
      });
      const summary = summarize(result, mission);
      if (!mission.batch)
        view.progress = { moved: 1, left: 0, total: summary.total, counts: summary.counts };
      finish(current, "done", { result: summary, stage: null });
    } catch (error) {
      const holding = Boolean(error?.holding);
      if (abort.signal.aborted)
        return finish(current, "stopped", {
          error: {
            code: "stopped",
            message: `Stopped.${holding ? " The claw may still hold a box." : ""}`,
            holding,
          },
        });
      if (typeof error?.code !== "string") tell(`[mission] ${error?.stack ?? error}`);
      finish(current, "failed", {
        error: {
          code: typeof error?.code === "string" ? error.code : "error",
          message: error?.message ?? String(error),
          holding,
        },
      });
    }
  }

  async function inspectNow() {
    try {
      const { checks, readiness } = await inspect(await load());
      return { simulation: true, checks, readiness };
    } catch (error) {
      return {
        simulation: false,
        readiness: null,
        checks: [{ id: "toolkit", label: "Task code", ok: false, detail: error.message, needs: "all" }],
      };
    }
  }

  return {
    isActive,

    /** The missions, where the current one is, and what a live one still needs. */
    async list() {
      const now = performance.now();
      if (now - inspectedAt > inspectEveryMs) {
        inspectedAt = now;
        inspected = inspectNow();
      }
      const { simulation, checks, readiness } = await inspected;
      return {
        missions: MISSIONS,
        state: snapshot(),
        simulation,
        // Whether the page may switch the motors, and what the arm is doing now.
        power: { can: Boolean(operatorKey), state: readiness },
        live: {
          ok: !checks.some((check) => !check.ok && check.needs === "all"),
          batch: !checks.some((check) => !check.ok),
          checks,
        },
      };
    },

    /**
     * Starts a mission and returns at once. Follow it in the `mission` events.
     * Repeating an `id` returns the mission it started.
     */
    start({ mission: name, mode, id, askDrop, minutes }) {
      const mission = MISSIONS.find((known) => known.name === name);
      if (!mission) throw new MissionError(400, "No such mission.");
      if (mode !== "live" && mode !== "simulation")
        throw new MissionError(400, 'Set mode to "live" or "simulation".');
      if (id != null && (typeof id !== "string" || !id || id.length > 64))
        throw new MissionError(400, "The id must be text of up to 64 characters.");
      if (askDrop != null && typeof askDrop !== "boolean")
        throw new MissionError(400, "Set askDrop to true or false.");
      const length = minutes ?? (mission.batch ? 10 : 5);
      if (!Number.isFinite(length) || length <= 0 || length > 30)
        throw new MissionError(400, "Minutes must be a number up to 30.");
      if (id != null && run?.view.id === id) return snapshot();
      if (isActive()) throw new MissionError(409, "A mission is already running. Stop it first.");

      clearFrames();
      const live = mode === "live";
      run = {
        mission,
        minutes: length,
        abort: new AbortController(),
        ended: false,
        settle: null,
        stopArm: null,
        promptUntil: 0,
        view: {
          id: id ?? randomUUID(),
          name,
          title: mission.title,
          to: mission.to,
          batch: mission.batch,
          mode,
          // A carried box hides the spot from the arm camera, so a real drop is
          // checked by a person unless whoever starts it says otherwise.
          askDrop: askDrop ?? live,
          state: "starting",
          stage: null,
          progress: mission.batch ? null : { moved: 0, left: 1, total: null, counts: null },
          prompt: null,
          log: [],
          result: null,
          error: null,
          stop: null,
          startedAt: Date.now(),
          endedAt: null,
        },
      };
      tell(`[mission] ${name} (${mode}) started.`);
      publish();
      void execute(run);
      return snapshot();
    },

    answer({ prompt, yes }) {
      if (typeof yes !== "boolean") throw new MissionError(400, "Answer with yes set to true or false.");
      if (!isActive() || !run.settle || run.view.prompt?.id !== prompt)
        throw new MissionError(409, "That question is no longer open.");
      run.settle(yes, yes ? "Confirmed." : "Declined.");
      return snapshot();
    },

    /**
     * Takes the controller's control key from whoever holds the control link. A
     * move with nothing in it tells a wrong key (403) from a right one (400), and
     * is refused before it reaches the arm either way.
     */
    async setKey(given) {
      const text = typeof given === "string" ? given.trim() : "";
      if (text.length < 16 || text.length > 128 || /\s/.test(text))
        throw new MissionError(400, "Paste the control key exactly as the controller printed it.");
      if (isActive()) throw new MissionError(409, "Stop the mission first.");
      const status = await askController(`${controllerUrl}/v1/moves`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-control-key": text },
        body: "{}",
      }).then(
        (answer) => answer.status,
        () => null, // No controller to ask. The list says so.
      );
      if (status === 403)
        throw new MissionError(
          400,
          "That isn't the control key of the controller that is running. Copy it again from its terminal.",
        );
      key = text;
      inspectedAt = -Infinity;
      return snapshot();
    },

    /**
     * Turns the motors on, carries on after a pause, or parks the arm and turns
     * them off. Only for an arm the dashboard opened itself. The controller
     * checks each of these as it does from its own terminal.
     */
    async power(action) {
      if (!["enable", "resume", "park"].includes(action)) throw new MissionError(400, "No such action.");
      if (!operatorKey)
        throw new MissionError(409, "The motors of this arm are switched from the controller's terminal.");
      if (isActive()) throw new MissionError(409, "Stop the mission first.");
      const ask = (path, options) =>
        askController(controllerUrl + path, { timeoutMs: 40_000, ...options }).catch(() => {
          throw new MissionError(502, "The controller didn't answer. Look at the arm before trying again.");
        });
      let pause;
      if (action === "resume") {
        pause = (await ask("/v1/state")).json?.pause?.id;
        if (!pause) throw new MissionError(409, "The arm isn't paused.");
      }
      const id = randomUUID();
      let answer = await ask(`/v1/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-operator-key": operatorKey },
        body: JSON.stringify({ mode: "live", id, expires: Date.now() + 4_000, ...(pause && { pause }) }),
      });
      // Parking returns home first, which takes a while.
      for (let waits = 0; answer.json?.state === "running" && waits < 6; waits++)
        answer = await ask(`/v1/requests/${id}?wait=20`);
      inspectedAt = -Infinity;
      tell(`[power] ${action}: ${answer.json?.error?.message ?? answer.json?.result ?? answer.json?.state}`);
      if (answer.json?.state === "running")
        throw new MissionError(504, "Still going after two minutes. Look at the arm.");
      if (answer.status >= 300 || answer.json?.state !== "done")
        throw new MissionError(409, answer.json?.error?.message ?? "The controller refused.");
      return { message: String(answer.json.result ?? "Done.") };
    },

    /** Ends the mission and asks the arm to stop. Safe to call at any time. */
    async stop(reason = "Stop requested.") {
      const current = run;
      if (!current || current.ended || current.abort.signal.aborted) return snapshot();
      note(current, reason);
      current.abort.abort();
      publish();
      if (current.stopArm)
        try {
          const { message } = (await current.stopArm()) ?? {};
          current.view.stop = "confirmed";
          note(current, message ?? "Stop confirmed.");
        } catch (error) {
          current.view.stop = "unconfirmed";
          note(current, `STOP NOT CONFIRMED. Use the physical power cutoff if the arm moves. ${error.message}`);
        }
      publish();
      return snapshot();
    },

    /** Clears a finished mission from everyone's page. */
    dismiss() {
      if (isActive()) throw new MissionError(409, "Stop the mission first.");
      run = null;
      clearFrames();
      publish();
      return snapshot();
    },

    /**
     * The simulation's picture from a camera, or null if there is none. Waits a
     * moment for a newer one than `seen`, then sends the same again: a scene
     * that stands still is still what the camera shows.
     */
    async frame(name, seen, { signal } = {}) {
      if (frames.get(name)?.id === seen)
        await new Promise((resolve) => {
          const done = () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", done);
            watching.delete(done);
            resolve();
          };
          const timer = setTimeout(done, STILL_FRAME_MS);
          signal?.addEventListener("abort", done, { once: true });
          watching.add(done);
        });
      return frames.get(name) ?? null;
    },

    subscribe(listener) {
      listeners.add(listener);
      listener("mission", snapshot());
      return () => listeners.delete(listener);
    },

    /** Before the dashboard exits: a mission nobody can follow must not carry on. */
    async close() {
      if (!isActive()) return;
      await Promise.race([this.stop("The dashboard is closing."), sleep(3_000)]);
    },
  };
}
