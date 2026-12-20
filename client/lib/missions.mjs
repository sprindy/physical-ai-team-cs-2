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

// The round this table plays: a box with something inside is hazardous and
// belongs on the arena. An empty one is safe and stays outside. A mission that
// `feels` tells them apart by how a box feels in the claw, which is taught first.
export const MISSIONS = [
  {
    name: "hazards-in",
    title: "Contain the hazards",
    detail: "Feels every box. Ones with something inside go onto the arena, empty ones off it.",
    to: "in",
    batch: true,
    feels: true,
  },
  {
    name: "box-check",
    title: "Check one box",
    detail: "Picks one box up, says whether something is inside and puts it back.",
    to: null,
    batch: false,
    feels: true,
  },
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

// The cartons on this table, as they lie with the stripe up: 7 cm long, 4 cm
// wide and 6 cm tall. Their height gives the height to grip at, so nobody has
// to show it.
export const BOX_MM = { length: 70, width: 40, height: 60 };
const RISE_MM = 100; // How far above the grip the arm looks from, as in ../../tasks/teach.js.

// Not a box command: the arm learns what the tasks need to know about this
// table, in place of the terminal lessons in ../../tasks/teach.js. It runs like
// a mission, so it can be followed and stopped like one.
const LEARN = {
  name: "learn",
  title: "Learn the grip",
  to: null,
  batch: false,
  skips: ["setup", "overhead"],
};

// The two boxes every other one is compared with. Each runs like a mission, but
// only the claw moves: it closes on a box someone holds between the jaws, and
// opens again. So they need no camera and nothing learned about the table.
const IN_HAND = ["feel", "setup", "wrist", "overhead"];
const TEACH = [
  { name: "feel-empty", title: "Teach an empty box", to: null, batch: false, feels: true, teaches: "soft", inHand: true, skips: IN_HAND },
  { name: "feel-full", title: "Teach a full box", to: null, batch: false, feels: true, teaches: "hard", inHand: true, skips: IN_HAND },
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
  const [cmds, simulation, arm, setup, vision, teach, align, tasks, feel] = await Promise.all([
    import("../../cmds/commands.js"),
    import("../../cmds/simulation.js"),
    import("../../tasks/arm.js"),
    import("../../tasks/setup.js"),
    import("../../tasks/vision.js"),
    import("../../tasks/teach.js"),
    import("../../tasks/align.js"),
    import("../../tasks/tasks.js"),
    import("../../tasks/feel.js"),
  ]);
  return {
    commands: cmds.commands,
    simulate: simulation.simulate,
    connectArm: arm.connectArm,
    readSetup: setup.readSetup,
    saveSetup: setup.saveSetup,
    checkSetup: setup.checkSetup,
    lessons: teach.lessons,
    locateBoxes: vision.locateBoxes,
    surface: vision.surface,
    viewOf: align.viewOf,
    spotOf: tasks.spotOf,
    openCameras: vision.openCameras,
    pickCameras: vision.pickCameras,
    encode: vision.encode,
    feelProblem: feel.feelProblem,
    describeFeel: feel.describe,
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
    const { outcome, from, to, moved, total, counts, checked, hazards, safe } = result;
    return { outcome, from, to, moved, total, counts, ...(mission.feels && { checked, hazards, safe }) };
  }
  const seen = result.overhead;
  const count = (zone) => seen.filter((found) => found === zone).length;
  return {
    outcome: result.outcome,
    from: result.from,
    to: result.to,
    moved: result.from === result.to ? 0 : 1,
    total: seen ? seen.length : null,
    counts: seen ? { in: count("in"), out: count("out") } : null,
    // How the box felt, and what that makes it: "hard" has something inside.
    ...(mission.feels && { kind: result.kind, sure: result.sure ?? null, reading: result.reading }),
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
 * motors on and park the arm. `tableMm` returns the table's height as RUA
 * reports it. `releaseArm` closes another connection of this computer to the
 * robot, such as `rua connect`, and says whether there was one.
 */
export function createMissions({
  api = null,
  robot = null,
  listCameras = () => [],
  tableMm = () => null,
  releaseArm = async () => false,
  boxMm = BOX_MM,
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
      // A dashboard that opened the arm itself switches its motors: a mission
      // turns them on to start, and takes over an arm that an earlier session
      // left on. A pause after a stop still waits for a person.
      const start = startWith(state);
      add(
        "arm",
        "Arm",
        ready || start,
        ready
          ? "Motors on and idle."
          : start === "enable"
            ? "Motors off. A mission turns them on when it starts."
            : start === "resume"
              ? "Motors left on by an earlier session. A mission takes the arm over when it starts."
              : state.state === "off"
                ? "Motors off. Type enable in the controller's terminal while someone supervises the arm."
                : state.state === "paused"
                  ? `Paused. ${state.reason ?? ""} Check the arm, then ${
                      operatorKey ? "resume below." : "type resume in the controller's terminal."
                    }`.replace(/\s+/g, " ")
                  : "Busy with another move.",
      );
      const open = state.gripper >= 0.8;
      add("claw", "Claw", true, open ? "Open." : "Closed. A mission opens it when it starts.");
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
      add("setup", "Grip and view", true, `Learned, with ${setup.look.length} places to look from.`);
    } catch (error) {
      setup = null;
      // Never having learned holds nothing back: the first mission does it.
      const unlearned = error.code === "setup";
      add(
        "setup",
        "Grip and view",
        unlearned,
        unlearned
          ? "Not learned yet. The first mission does that first, from one box under the open claw."
          : error.message,
      );
    }
    const unfelt = kit.feelProblem(setup?.feel);
    add(
      "feel",
      "Feel of the boxes",
      !unfelt,
      unfelt
        ? `${unfelt} Sorting needs both. Use the Teach buttons below, with only that box on the table.`
        : `Taught. Empty: ${kit.describeFeel(setup.feel.soft)}. With something inside: ${kit.describeFeel(setup.feel.hard)}.`,
      "feel",
    );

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
    return {
      checks,
      arm,
      setup,
      robotId,
      readiness: live ? state.state : null,
      start: live ? startWith(state) : null,
    };
  }

  /** How a mission gets a resting arm going, or null if it is ready or needs a person. */
  function startWith(state) {
    if (!operatorKey) return null;
    if (state.state === "off") return "enable";
    // The controller's own words for an arm it found powered when it started.
    if (state.state === "paused" && /^The motors were already on/.test(state.reason ?? "")) return "resume";
    return null;
  }

  /** Asks the controller to switch the motors, and waits for how it went. */
  async function switchMotors(action) {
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
    return String(answer.json.result ?? "Done.");
  }

  const blocks = (check, mission) =>
    !check.ok &&
    !mission.skips?.includes(check.id) &&
    (check.needs === "all" ||
      (check.needs === "batch" && mission.batch) ||
      (check.needs === "feel" && mission.feels));

  async function openLive(kit, current) {
    const { checks, arm, setup, robotId, start } = await inspect(kit);
    const blocker = checks.find((check) => blocks(check, current.mission));
    if (blocker) throw failure("preflight", `${blocker.label}: ${blocker.detail}`);
    const cameras = current.mission.inHand
      ? null
      : await kit.openCameras({ robot: robotId, api, timing: CAMERA_TIMING });
    return { arm, cameras, setup, start };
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
      note(
        current,
        { drop: "Waiting for a yes before lowering the box.", claw: "Waiting for a yes before opening the claw." }[
          prompt.kind
        ] ?? "Waiting for a yes before moving.",
      );
      change(current, { state: "waiting", prompt: { id: randomUUID(), ...prompt } });
    });
  }

  function finish(current, state, fields) {
    if (current.ended) return;
    current.ended = true;
    const { view, mission } = current;
    Object.assign(view, { state, prompt: null, endedAt: Date.now(), ...fields });
    const { result } = view;
    const text =
      view.error?.message ??
      (mission === LEARN
        ? "Learned the grip."
        : mission.teaches
          ? "Taught."
          : !mission.feels
            ? `${result?.moved ?? 0} moved.`
            : mission.batch
              ? `${result?.hazards ?? 0} hazardous, ${result?.safe ?? 0} safe.`
              : result?.kind === "hard" ? "Hazardous." : "Safe.");
    note(current, state === "done" ? "Done." : text);
    history = [
      {
        id: view.id,
        name: view.name,
        title: mission.title,
        mode: view.mode,
        state,
        feels: view.feels,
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
      if (live) await wake(current, context);
      change(current, { state: "running" });
      if (mission === LEARN) {
        const learned = await learn(kit, current, context);
        if (view.park) await park(current);
        return finish(current, "done", { result: learned, stage: null });
      }
      if (live && !context.setup && !mission.inHand) {
        note(current, "First mission on this table. The arm learns from a box under its claw first.");
        await learn(kit, current, context);
        context.setup = await kit.readSetup(setupFile);
        change(current, { stage: null });
      }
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
          ? async (stops, counts) => {
              if (!(await ask(current, { kind: "start", stops, counts: counts ?? null }))) return false;
              await goToStart(current, context);
              return true;
            }
          : undefined,
        confirmDrop: view.askDrop ? (zone) => ask(current, { kind: "drop", zone }) : undefined,
        // Teaching by hand waits for the box to be held in place, and for a
        // hand under it again before the claw lets go.
        hold: live ? (step) => ask(current, { kind: step === "grab" ? "hold" : "release" }) : undefined,
      });
      // Only what a real arm felt is kept. The simulation's numbers are made up.
      // The other kind of box stays as it was taught.
      if (live && result.feel) {
        const saved = await kit.readSetup(setupFile);
        await kit.saveSetup({ ...saved, feel: { ...saved.feel, ...result.feel } }, setupFile);
        inspectedAt = -Infinity;
      }
      const summary = summarize(result, mission);
      if (!mission.batch)
        view.progress = { moved: 1, left: 0, total: summary.total, counts: summary.counts };
      if (live && view.park) await park(current);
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

  /** Turns on the motors of a resting arm, which then holds where it is. */
  async function wake(current, { start }) {
    if (!start) return;
    // RUA lets one client hold the robot. A rua connect left open on this
    // computer would keep the motors from coming on.
    if (await releaseArm().catch(() => false))
      note(current, "Closed this computer's rua connect, as only one client may hold the arm.");
    note(
      current,
      start === "enable"
        ? "Turning the motors on. The arm holds where it is."
        : "Taking over the arm, which was left with its motors on.",
    );
    publish();
    await switchMotors(start).catch((error) => {
      throw failure("power", `The motors didn't come on. ${error.message}`);
    });
  }

  /**
   * Every mission begins the same way, so nobody has to check how the last one
   * left the arm: the claw open, at the place the arm learned its grip from.
   * It goes up before it goes sideways, as a low claw would sweep boxes along.
   */
  async function goToStart(current, { arm, setup }) {
    const { signal } = current.abort;
    const state = await arm.state();
    if (!(state.gripper >= 0.8)) {
      note(current, "Opening the claw.");
      publish();
      await arm.move([{ gripper: 1 }]);
    }
    if (!setup.start) return;
    note(current, "Going to the start position.");
    publish();
    for (let rise = setup.grasp.workMm - state.toolMm[2]; rise > 5; rise -= 100) {
      signal.throwIfAborted();
      await arm.move([{ shift: { x: 0, y: 0, z: Math.round(Math.min(100, rise) * 10) / 10 } }]);
    }
    signal.throwIfAborted();
    await arm.move([{ joints: setup.start.joints }]);
  }

  /**
   * The length in pixels of the red stripe on the one box in view. The detector
   * accepts a range of sizes, and the width it measures for the box is the
   * stripe's length whichever of them it was given.
   */
  function stripeIn(kit, image) {
    const widths = [];
    for (let stripe = 16; stripe <= 0.6 * Math.min(image.width, image.height); stripe += 2) {
      const boxes = kit.locateBoxes(image, 0.8 * stripe);
      if (boxes.length === 1) widths.push(boxes[0].width);
    }
    if (!widths.length)
      throw failure(
        "setup",
        "The arm camera doesn't see one box under the claw. Keep other boxes out of its view, with this one's red stripe facing up.",
      );
    return Math.round(widths.sort((a, b) => a - b)[Math.floor(widths.length / 2)]);
  }

  /**
   * Learns the grip from a box under the open jaws, then where to look from by
   * turning the shoulder each way. The height to grip at comes from the box's
   * size and the table's height, and the box's size in the picture is measured
   * from it. The places to look from are the lesson of ../../tasks/teach.js.
   */
  async function learn(kit, current, { arm, cameras }) {
    const { abort, pad, sweep } = current;
    const say = (text) => {
      note(current, text);
      publish();
    };
    // The box goes between open jaws. Opening them drops whatever they hold.
    if (!((await arm.state()).gripper >= 0.8)) {
      if (!(await ask(current, { kind: "claw" })))
        throw failure("declined", "The claw stayed closed. Nothing moved.");
      await arm.move([{ gripper: 1 }]);
    }
    if (!(await ask(current, { kind: "learn", sweep })))
      throw failure("declined", "Not started. The arm stays where it is.");
    change(current, { stage: "grip" });
    const table = tableMm();
    const gripMm = (table ?? 0) + boxMm.height / 2;
    say(
      `Gripping ${gripMm} mm up, half a box above the table${table === null ? ", taken to be at 0 mm as RUA gives no height" : ""}.`,
    );
    // Straight up or down to where it looks from, wherever the claw was resting.
    for (let left = gripMm + RISE_MM - (await arm.state()).toolMm[2]; Math.abs(left) > 1; ) {
      abort.signal.throwIfAborted();
      const z = Math.round(Math.sign(left) * Math.min(100, Math.abs(left)) * 10) / 10;
      await arm.move([{ shift: { x: 0, y: 0, z } }]);
      left -= z;
    }
    const image = await cameras.wrist(abort.signal);
    const unit = Math.round(0.8 * stripeIn(kit, image) * 10) / 10;
    const boxes = kit.locateBoxes(image, unit);
    if (boxes.length !== 1)
      throw failure("setup", `The arm camera sees ${boxes.length} boxes, not the one under the claw. Check the light and what else is in view.`);
    const view = kit.viewOf(boxes[0]);
    if (kit.surface(image, kit.spotOf({ view, unit })).visible < 0.98)
      throw failure("setup", "The box is too close to the edge of the arm camera's picture to learn from.");
    const workMm = (await arm.state()).toolMm[2];
    say(`Sees the box at ${Math.round(view.x)}, ${Math.round(view.y)} in its picture, from ${workMm} mm up.`);
    let setup = {
      ...(await kit.readSetup(setupFile).catch(() => ({}))),
      grasp: { gripMm, workMm, padMm: pad, unit, picture: { width: image.width, height: image.height }, view },
      look: [],
    };

    change(current, { stage: "look" });
    const { joints } = await arm.state();
    const pan = joints.find(({ name }) => name === "shoulder_pan");
    if (!Number.isFinite(pan?.angle)) throw failure("setup", "The arm isn't reporting its shoulder angle.");
    // Above the box it learned from: where every mission starts.
    const start = { joints: Object.fromEntries(joints.map(({ name, angle }) => [name, angle])) };
    const within = (angle) =>
      Math.round(Math.min((pan.max ?? 180) - 3, Math.max((pan.min ?? -180) + 3, angle)) * 10) / 10;
    const ends = [within(pan.angle + sweep), within(pan.angle - sweep)];
    if (Math.abs(ends[0] - ends[1]) < 20)
      throw failure("setup", "The shoulder can't turn far enough from here to look around.");
    for (const [index, target] of ends.entries()) {
      abort.signal.throwIfAborted();
      say(`Turning to ${index ? "the other" : "one"} end of the sweep.`);
      await arm.move([{ joints: { shoulder_pan: target } }]);
      abort.signal.throwIfAborted();
      setup = await kit.lessons.look({ arm, cameras, setup, say, reset: index === 0 });
    }
    setup = { ...setup, start };
    await kit.saveSetup(setup, setupFile);
    inspectedAt = -Infinity;
    say("Learned. Missions can start.");
    return { outcome: "learned", places: setup.look.length, gripMm: setup.grasp.gripMm, workMm: setup.grasp.workMm };
  }

  /** After a mission that ended well: home, and the motors off until the next one. */
  async function park(current) {
    note(current, "Parking the arm and turning the motors off.");
    change(current, { stage: "park" });
    try {
      await switchMotors("park");
      current.view.parked = true;
      note(current, "Parked. The motors are off.");
    } catch (error) {
      current.view.parked = false;
      note(current, `Couldn't park. ${error.message} The motors are still on.`);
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
          batch: !checks.some((check) => !check.ok && check.needs !== "feel"),
          feel: !checks.some((check) => !check.ok),
          checks,
        },
      };
    },

    /**
     * Starts a mission and returns at once. Follow it in the `mission` events.
     * Repeating an `id` returns the mission it started.
     */
    start({ mission: name, mode, id, askDrop, park, minutes, pad = 8, sweep = 45 }) {
      const mission = name === LEARN.name ? LEARN : [...MISSIONS, ...TEACH].find((known) => known.name === name);
      if (!mission) throw new MissionError(400, "No such mission.");
      if (mission === LEARN) {
        if (mode !== "live") throw new MissionError(400, "The arm learns on the real table only.");
        if (!(pad >= 0 && pad <= 40)) throw new MissionError(400, "Give the arena's thickness in mm, up to 40.");
        if (!(sweep >= 15 && sweep <= 90)) throw new MissionError(400, "Give a sweep of 15 to 90 degrees each way.");
      }
      if (mode !== "live" && mode !== "simulation")
        throw new MissionError(400, 'Set mode to "live" or "simulation".');
      if (id != null && (typeof id !== "string" || !id || id.length > 64))
        throw new MissionError(400, "The id must be text of up to 64 characters.");
      if (askDrop != null && typeof askDrop !== "boolean")
        throw new MissionError(400, "Set askDrop to true or false.");
      if (park != null && typeof park !== "boolean")
        throw new MissionError(400, "Set park to true or false.");
      const length = minutes ?? (mission.batch ? 10 : 5);
      if (!Number.isFinite(length) || length <= 0 || length > 30)
        throw new MissionError(400, "Minutes must be a number up to 30.");
      if (id != null && run?.view.id === id) return snapshot();
      if (isActive()) throw new MissionError(409, "A mission is already running. Stop it first.");

      clearFrames();
      const live = mode === "live";
      run = {
        mission,
        pad,
        sweep,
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
          feels: Boolean(mission.feels),
          teaches: mission.teaches ?? null,
          mode,
          // A carried box hides the spot from the arm camera, so a real drop is
          // checked by a person unless whoever starts it says otherwise.
          askDrop: askDrop ?? live,
          // Motors are off between missions, if this dashboard is the one switching them.
          // Not after teaching by hand: the arm went nowhere, and the next box follows.
          park: live && Boolean(operatorKey) && !mission.inHand && (park ?? true),
          parked: null,
          state: "starting",
          stage: null,
          progress: mission.batch || mission === LEARN ? null : { moved: 0, left: 1, total: null, counts: null },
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
      return { message: await switchMotors(action) };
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
