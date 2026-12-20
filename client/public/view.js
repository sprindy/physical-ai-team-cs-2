// Pure wording and geometry, kept apart from the DOM so it can be tested.

export const humanize = (name) => {
  const text = name.replaceAll("_", " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
};

const STALE_AFTER_MS = 2_500;

// The dashboard says how long its readings stay fresh, as it knows how often it asks.
export function isStale(arm) {
  return (
    arm.mode === "disconnected" || // RUA keeps re-sending the last reading.
    arm.sampleAgeMs === null ||
    arm.sampleAgeMs > (arm.freshForMs ?? STALE_AFTER_MS)
  );
}

/** Problems that affect the whole page, worst first, or null. */
export function describeLink({ connected, refused, telemetry, status }) {
  if (refused)
    return {
      level: "bad",
      title: "This link needs its access key",
      detail: "Ask whoever shared it for the full link, including the part after #.",
    };
  if (!connected)
    return {
      level: "bad",
      title: "Dashboard disconnected",
      detail: "The computer running the dashboard isn't answering. Retrying.",
    };
  if (telemetry?.error)
    return {
      level: "bad",
      title: "Can't read the robot",
      detail: telemetry.error,
    };
  const phase = status?.controller?.phase;
  if (phase && !["online", "unmanaged"].includes(phase))
    return {
      level: "bad",
      title: "Robot controller offline",
      detail:
        status.controller.reason ??
        `The controller is ${humanize(phase).toLowerCase()}.`,
    };
  return null;
}

/** One arm's state in a sentence someone can act on. */
export function describeArm(arm, status) {
  // RUA also reports lost feedback as a fault, so this can't promise the motors
  // are off.
  if (arm.mode === "faulted")
    return {
      level: "bad",
      title: "Faulted",
      detail: `${(arm.fault ?? "No reason given").replace(/\.$/, "")}. The motors may still be on. Inspect the arm before clearing the fault.`,
    };
  if (arm.recovery || arm.interlocks.includes("recovery_approval_required"))
    return {
      level: "bad",
      title: "Waiting for recovery approval",
      detail: `${arm.recovery ?? "The arm reconnected."} Support the arm, then approve recovery.`,
    };
  if (arm.mode === "disconnected")
    return {
      level: "bad",
      title: "Arm not responding",
      detail: "The motors stopped answering. Check the arm's power and USB cable.",
    };
  if (isStale(arm))
    return {
      level: "warn",
      title: "No fresh feedback",
      detail: "The readings below may be out of date.",
    };
  if (arm.fault)
    return { level: "bad", title: "Hardware fault", detail: arm.fault };
  if (arm.trip)
    return { level: "warn", title: "Motion blocked", detail: arm.trip };
  if (arm.interlocks.length > 0)
    return {
      level: "warn",
      title: "Motion blocked",
      detail: `${arm.interlocks.map(humanize).join(", ")}.`,
    };
  switch (arm.mode) {
    case "moving":
      return {
        level: "good",
        title: "Moving",
        detail: arm.activeCommand
          ? `Running ${arm.activeCommand.label}.`
          : "Keep clear of the arm.",
      };
    case "holding": {
      const { session } = status ?? {};
      const alone = session && session.clients.length === 0;
      return alone
        ? {
            level: "warn",
            title: "Holding, nobody connected",
            detail: "The motors are on, but no one is connected to the robot.",
          }
        : {
            level: "good",
            title: "Holding position",
            detail: "The motors are on and the arm is ready.",
          };
    }
    case "disabled":
      return { level: "idle", title: "Motors off", detail: "The arm is disabled." };
    case "reconnected":
      return {
        level: "warn",
        title: "Reconnected, motors off",
        detail: "Enable the arm again to use it.",
      };
    default:
      return { level: "idle", title: humanize(arm.mode), detail: "" };
  }
}

/** The headline for a robot that lists no arm, so the page still has one. */
export const describeNoArm = () => ({
  level: "idle",
  title: "No arm reported",
  detail: "RUA lists no arm for this robot.",
});

/** Where an angle sits in its range, from 0 to 1, and whether it's outside. */
export function placeInRange(angle, range) {
  if (angle === null || !range) return null;
  const [lower, upper] = range;
  const share = (angle - lower) / (upper - lower);
  return {
    share: Math.min(1, Math.max(0, share)),
    outside: share < 0 || share > 1,
  };
}

export function formatNumber(value, digits = 1) {
  if (value === null || value === undefined) return "No data";
  // Avoid "-0.0", which reads as a tiny negative movement.
  const text = value.toFixed(digits);
  return (Number(text) === 0 ? (0).toFixed(digits) : text).replace("-", "\u2212");
}

// The mat is drawn in millimetres: the view from above over the view from the
// side, sharing the forward axis. Both fit an SO-101's full reach, about 440 mm.
export const MAT = { width: 1000, above: 900, side: 600, behind: 450, below: 50 };

export function drawOnMat(points) {
  const [baseX, baseY] = points[0].map((value) => Math.round(value / 50) * 50);
  const x = (point) => MAT.behind + point[0] - baseX;
  return {
    above: points.map((p) => [x(p), MAT.above / 2 - (p[1] - baseY)]),
    side: points.map((p) => [x(p), MAT.above + MAT.side - MAT.below - p[2]]),
  };
}

export function describeJob(job) {
  if (job === null) return "Unknown";
  if (!job.run) return "None yet";
  const { state, step, steps, detail } = job.run;
  // Interactive jobs have no planned steps to count.
  const place = step === null || steps === 0 ? "" : `, step ${step + 1} of ${steps}`;
  return `${humanize(state)}${place}${detail ? `. ${detail}` : ""}`;
}

/** Says what the Commands tab can do right now. `control` is null if unknown. */
export function describeControl(control) {
  if (!control)
    return { level: "idle", text: "Looking for the arm's controller." };
  if (!control.mode)
    return {
      level: "idle",
      text: "The arm's controller isn't running. Start it with --socket on the computer running this dashboard.",
    };
  if (control.state === "silent")
    return control.mode === "live"
      ? {
          level: "bad",
          text: "The live controller isn't answering. Check the arm, and use the power cutoff if it's moving. Then restart the controller.",
        }
      : { level: "idle", text: "The practice controller isn't answering. Restart it." };
  if (!control.canSend)
    return {
      level: "idle",
      text: "You can watch. To send commands, open the control link printed where the dashboard was started.",
    };
  if (control.mode === "dry")
    return { level: "good", text: "Practice. Commands are checked, but nothing moves." };
  switch (control.state) {
    case "off":
      return {
        level: "idle",
        text: "Live, but the arm isn't enabled. Type enable in the controller's terminal while someone supervises the arm.",
      };
    case "paused":
      return {
        level: "warn",
        text: "Paused. Check the arm, then type resume in the controller's terminal.",
      };
    case "busy":
      return { level: "warn", text: "Live. The arm is busy, so wait or use Stop." };
    default:
      return { level: "warn", text: "Live. These commands move the real arm, so keep people clear." };
  }
}

/** Builds what to send for a command, with its value if it takes one. */
export const phraseFor = ({ name, input }, value) =>
  input ? `${name} ${value} ${input.unit}` : name;

// Keep the overhead and wrist views in predictable positions across reconnects.
export function cameraViews(cameras) {
  const rank = ({ name }) =>
    name === "overhead" ? 0 : /(^|_)wrist$/.test(name) ? 1 : 2;
  return [...cameras].sort((a, b) => rank(a) - rank(b));
}

export function sessionDisplay(session) {
  if (!session) return { names: "Unknown", note: "Waiting for session data" };
  if (["none", "ended"].includes(session.state))
    return { names: "No active session", note: "No connected clients" };
  const clients = session.clients;
  if (!clients.length)
    return { names: "Nobody connected", note: "No connected clients" };
  return {
    names: clients.join(" · "),
    note: `${clients.length} connected · Command sender unknown`,
  };
}

// The arm's origin is the robot base. Camera pixels have no metric transform.
export function trackedPose(arm, elapsed) {
  const point = (p) => Array.isArray(p) && p.length === 3 && p.every(Number.isFinite);
  if (!arm || !Number.isFinite(arm.sampleAgeMs) || !Number.isFinite(elapsed) ||
      isStale({ ...arm, sampleAgeMs: arm.sampleAgeMs + elapsed })) return null;
  const { points, position } = arm.tool ?? {};
  if (!point(position) || !Array.isArray(points) || points.length < 2 || !points.every(point))
    return null;
  return { points, position };
}

export function drawArmTracker(canvas, arm, elapsed) {
  const ctx = canvas.getContext("2d");
  const pose = trackedPose(arm, elapsed);
  ctx.fillStyle = "#102923";
  ctx.fillRect(0, 0, 800, 600);
  ctx.textAlign = "center";
  ctx.font = "500 30px system-ui";
  ctx.fillStyle = "#d9ede5";
  if (!pose) {
    ctx.fillText("Waiting for arm feedback", 400, 300);
    return null;
  }
  const { points, position } = pose;
  const origin = [0, 0, 0];
  const foot = [position[0], position[1], 0];
  const project = ([x, y, z]) => [.82*x - .56*y, .26*x + .37*y - .86*z];
  const scale = Math.min(1, ...[...points, foot, position].map(p => {
    const [x, y] = project(p);
    return Math.min(310 / (Math.abs(x) || 1), (y < 0 ? 355 : 134) / (Math.abs(y) || 1));
  }));
  function screen(p) {
    const [x, y] = project(p);
    return [360 + scale*x, 410 + scale*y];
  }
  function path(vertices, color, width) {
    ctx.beginPath();
    for (const p of vertices) ctx.lineTo(...screen(p));
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.stroke();
  }
  function dot(p, radius, color) {
    ctx.beginPath();
    ctx.arc(...screen(p), radius, 0, Math.PI*2);
    ctx.fillStyle = color;
    ctx.fill();
  }
  ctx.lineCap = ctx.lineJoin = "round";
  for (let n = -300; n <= 300; n += 50) {
    path([[n,-300,0],[n,300,0]], "#25473e", 2);
    path([[-300,n,0],[300,n,0]], "#25473e", 2);
  }
  for (const [i, label] of ["X","Y","Z"].entries()) {
    const tip = [0,0,0];
    tip[i] = 300;
    path([origin,tip], "#80b7a6", 3);
    ctx.fillStyle = "#bddece";
    const [x,y] = screen(tip);
    ctx.fillText(label, x - 17, y - 12);
  }
  ctx.setLineDash([8,10]);
  path([foot,position], "#79f3cc", 4);
  ctx.setLineDash([]);
  dot(foot, 9, "#79f3cc");
  const links = [origin,...points];
  path(links, "#09201c", 34);
  path(links, "#ffc83d", 20);
  for (const p of links) {
    dot(p, 18, "#fff3c7");
    dot(p, 10, "#17382e");
  }
  dot(position, 23, "#79f3cc");
  dot(position, 10, "#103328");
  return position.map((v,i) => "XYZ"[i] + " " + Math.round(v)).join("  ·  ");
}

// The steps of moving one box, in the order ../../tasks reports them. The Mission
// tab goes around them once per box.
export const MISSION_STAGES = [
  ["observe", "Look", "Looking for"],
  ["align", "Line up", "Lining up with"],
  ["pick", "Pick", "Picking up"],
  // Only a mission that tells boxes apart by how they feel has this step.
  ["feel", "Feel", "Feeling"],
  ["carry", "Carry", "Carrying"],
  ["place", "Place", "Putting down"],
  ["verify", "Verify", "Checking"],
];

const SIDE = { in: "on the arena", out: "off the arena" };
const boxes = (count) => (count === 1 ? "1 box" : `${count} boxes`);
const KINDS = { soft: "an empty box", hard: "a box with something inside" };

/** How a box felt in the claw, as the arm measured it. */
export function feelWords(reading) {
  if (!reading) return "no reading";
  const claw = `the claw stopped ${Math.round(reading.opening * 100)}% open`;
  return Number.isFinite(reading.load) ? `${claw} and the lifting load rose by ${reading.load}%` : claw;
}

/** Minutes and seconds, as on a stopwatch. */
export function formatDuration(milliseconds) {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** Boxes moved so far and how many the mission set out to move, or null if unknown. */
export function missionProgress({ progress }) {
  if (!progress) return null;
  const goal = progress.moved + progress.left;
  return { moved: progress.moved, goal, share: goal ? progress.moved / goal : 1 };
}

/** The Mission tab's headline, whatever the mission is doing. */
export function describeMission(mission) {
  const simulated = mission.mode === "simulation";
  const tally = missionProgress(mission);
  switch (mission.state) {
    case "starting":
      return {
        level: "idle",
        title: "Getting ready",
        detail: simulated
          ? "Laying out the simulated table."
          : "Checking the arm, the cameras and the taught poses.",
      };
    case "waiting":
      return {
        level: "warn",
        title: "Waiting for your go",
        detail:
          mission.prompt?.kind === "drop"
            ? "The arm is holding a box above its spot."
            : "Nothing has moved yet.",
      };
    case "running": {
      const other = { grip: "Learning the grip", look: "Learning where to look", park: "Parking the arm" }[mission.stage];
      if (other || mission.name === "learn")
        return {
          level: "good",
          title: other ?? "Getting the arm ready",
          detail: "The real arm is moving. Keep clear of it.",
        };
      const doing = MISSION_STAGES.find(([id]) => id === mission.stage)?.[2];
      const which = !tally
        ? "the boxes"
        : tally.goal > 1
          ? `box ${Math.min(tally.moved + 1, tally.goal)} of ${tally.goal}`
          : "the box";
      return {
        level: "good",
        title: !doing ? "Starting" : !tally ? "Counting the boxes" : `${doing} ${which}`,
        detail: simulated
          ? "Simulation. Nothing is moving on the real arm."
          : "The real arm is moving. Keep clear of it.",
      };
    }
    case "done": {
      const rest = mission.parked ? " The arm is parked with its motors off." : "";
      if (mission.name === "learn")
        return {
          level: "good",
          title: "Learned",
          detail: `The arm knows its grip height and ${mission.result.places} places to look from. Missions can start.${rest}`,
        };
      if (mission.teaches)
        return {
          level: "good",
          title: "Taught",
          detail: `The arm knows how ${KINDS[mission.teaches]} feels: ${feelWords(mission.result.reading)}.${rest}`,
        };
      if (mission.feels && !mission.batch) {
        const hazard = mission.result.kind === "hard";
        const close = mission.result.sure === false ? ", though it was a close call" : "";
        return {
          level: hazard ? "warn" : "good",
          title: hazard ? "Hazardous" : "Safe",
          detail: `${hazard ? "Something is inside this box" : "This box is empty"}${close}: ${feelWords(mission.result.reading)}. It is back where it was.${rest}`,
        };
      }
      if (mission.feels) {
        const { total, hazards, safe, moved } = mission.result;
        return {
          level: "good",
          title: "Hazards contained",
          detail: `Felt ${boxes(total)}: ${hazards} hazardous, now on the arena, and ${safe} safe, outside it. ${
            moved ? `${boxes(moved)} had to move.` : "None had to move."
          }${rest}`,
        };
      }
      const { moved, total, to } = mission.result;
      const where = SIDE[to];
      const detail = !mission.batch
        ? `Moved one box ${to === "in" ? "onto" : "off"} the arena and checked where it landed.`
        : moved === 0
          ? `Nothing to move. All ${boxes(total)} were already ${where}.`
          : `Moved ${boxes(moved)}, checking the count after each. All ${total} are ${where}.`;
      return { level: "good", title: "Mission complete", detail: detail + rest };
    }
    case "stopped":
      return { level: "warn", title: "Stopped", detail: mission.error.message };
    case "failed":
      return { level: "bad", title: "Ended early", detail: mission.error.message };
    default:
      return {
        level: "idle",
        title: "Ready for a mission",
        detail:
          "A box with something inside is hazardous and belongs on the arena. An empty one is safe and stays outside. Choose what the arm should do, or say it.",
      };
  }
}

const NEXT = {
  stopped: "The arm is paused where it stopped. Check it, then type resume in the controller's terminal.",
  declined: "Start again once the table is ready.",
  preflight: "Nothing moved. Fix it, then start again.",
  toolkit: "Nothing moved.",
  missed: "Check the box and the table, then open the claw from the Commands tab.",
  slipped: "Support the box, open the claw from the Commands tab and put the box back by hand.",
  misplaced: "Set the box fully on its side of the border by hand, then start again.",
  lost: "Keep the boxes still while the arm lines up, then start again.",
  align: "Check the arm camera's view and the light on the box, then start again.",
  crowded: "Move the boxes a jaw's width apart, then start again.",
  not_found: "Check that every box shows its red stripe, white panel and blue end, within the arm's sweep.",
  no_spot: "Clear some room on that side, then start again.",
  camera: "Check that the cameras are live, with the whole arena in the overhead view.",
  unclear: "Keep all four corners of the arena and every box in the overhead view, apart from each other and off the border.",
  changed: "Leave the table alone between the count and the start, then start again.",
  progress: "Compare the table with the overhead view before starting again.",
  timeout: "Start again to move the boxes that are left.",
  height: "Check the arm's reach and the taught heights before starting again.",
  limited: "RUA cut a move short. Check the arm's reach and the taught poses before starting again.",
  refused: "RUA refused a move. Check the arm's reach and the taught poses before starting again.",
  setup: "Teach the station first, as described in tasks/README.md.",
  feel: "Teach the arm an empty box and one with something inside, with the Teach buttons on this tab, then start again.",
  forbidden: "Nothing moved. Restart the dashboard with CONTROLLER_KEY set to the controller's control key.",
  wrong_mode: "Restart the controller with npm run live.",
  power:
    "Only one client can hold the robot. Disconnect the RUA viewer or rua connect if one is connected, then start again.",
};
const LOOK_NOW =
  "Look at the arm now and use the power cutoff if it is moving. Then check the controller's terminal.";
const NOT_READY =
  "Check the controller's terminal. The arm has to be enabled, resumed and idle.";
for (const code of ["unreachable", "uncertain", "stop_unconfirmed"]) NEXT[code] = LOOK_NOW;
for (const code of ["not_ready", "off", "paused", "busy"]) NEXT[code] = NOT_READY;

/** What to do once a mission has ended, or an empty string if there is nothing. */
export function missionAdvice({ state, mode, error, stop, parked }) {
  if (state === "done")
    return mode === "live" && !parked
      ? "The motors still hold the arm. Park it from this tab when you're finished, with the jaws empty and the way home clear."
      : "";
  if (!error) return "";
  if (mode === "simulation") return "Simulation only. Nothing happened on the real arm.";
  const advice = [
    stop === "unconfirmed" ? LOOK_NOW : (NEXT[error.code] ?? "Check the arm and the table before starting again."),
  ];
  if (error.holding && error.code !== "slipped")
    advice.push("Support the box before opening the claw from the Commands tab.");
  return advice.join(" ");
}

/** The question a mission is waiting on, and what each answer does. */
export function describePrompt({ kind, counts, stops, zone, sweep }, { mode, feels, teaches }) {
  if (kind === "hold")
    return {
      title: `Is ${KINDS[teaches] ?? "the box"} between the jaws?`,
      text: "Hold it between the open jaws, clear of the table. Let go as soon as the claw has closed, so that the arm feels its weight. Nothing else moves.",
      yes: "Close the claw",
      no: "Cancel",
    };
  if (kind === "release")
    return {
      title: "Open the claw?",
      text: "It has felt the box. Put a hand under it first.",
      yes: "Open it",
      no: "Keep it closed",
    };
  if (kind === "claw")
    return {
      title: "Open the claw?",
      text: "It is closed, and the box goes between open jaws. Opening it drops whatever it holds.",
      yes: "Open it",
      no: "Cancel",
    };
  if (kind === "learn")
    return {
      title: "Is a box under the claw?",
      text: `Put one box on the table beside the arena, under the open jaws so that they would close on it, with the claw pointing straight down and no other box near. The arm then moves to 12 cm above the table and turns ${sweep}° each way to choose where to look from. That turn has to pass over both the arena and clear table. Keep it clear, with someone at the power cutoff.`,
      yes: "Learn from it",
      no: "Cancel",
    };
  if (kind === "drop")
    return {
      title: "Lower and release the box?",
      text: `Check that the whole spot under it is clear and fully ${zone === "in" ? "on the arena" : "outside the arena"}.${
        mode === "simulation" ? "" : " The carried box hides it from the arm camera."
      }`,
      yes: "Release",
      no: "Keep it closed",
    };
  const seen = counts
    ? `The overhead camera counts ${counts.in} on the arena and ${counts.out} outside, which must be every box on the table.`
    : teaches
      ? `The arm will pick up the box it finds, feel it and put it back. The only box on the table has to be ${KINDS[teaches]}.`
      : feels
        ? "The arm will pick one box up to feel it, and put it back."
        : "The arm will move one box.";
  return {
    title: "Start moving?",
    text: `${seen} First the claw opens and the arm goes to its start position. Then it sweeps up to ${stops} places, so keep its path clear and someone at the power cutoff.`,
    yes: "Start",
    no: "Cancel",
  };
}

/** Why a mission can't start now, or an empty string if it can. */
export function describeLaunch(control, mission, mode) {
  if (!control) return "Looking for the mission runner.";
  if (!control.canSend)
    return "This page can only watch. To run a mission, open the dashboard on the computer that runs it, or use the control link it printed when it started. That link changes at each start.";
  const failing = control.live.checks.find(
    ({ ok, needs }) =>
      !ok && (needs === "all" || (needs === "batch" && mission.batch) || (needs === "feel" && mission.feels)),
  );
  if (!control.simulation) return failing?.detail ?? "The task code didn't load.";
  if (mode === "live" && failing) return `${failing.label}: ${failing.detail}`;
  return "";
}
