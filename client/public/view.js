// Pure wording and geometry, kept apart from the DOM so it can be tested.

export const humanize = (name) => {
  const text = name.replaceAll("_", " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
};

const STALE_AFTER_MS = 2_500;

export function isStale(arm) {
  return (
    arm.mode === "disconnected" || // RUA keeps re-sending the last reading.
    arm.sampleAgeMs === null ||
    arm.sampleAgeMs > STALE_AFTER_MS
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

// Approximate tabletop units from the team's reference photo. Never send these
// coordinates to the controller. Y runs toward the viewer, Z points up.
export function projectBoxes(degrees) {
  const yaw = degrees * Math.PI / 180;
  const cos = Math.cos(yaw), sin = Math.sin(yaw);
  const depth = (x, y) => x * sin + y * cos;
  const project = (x, y, z = 0) => [
    500 + 83 * (x * cos - y * sin),
    426 + 49 * depth(x, y) - 67 * z,
  ];
  const boxes = [
    [-3.45, -1.8], [-1.3, -1.05], [1.05, -.35], [3.35, -1.1], [-1, 2.25],
  ].map(([x, y], index) => {
    const flat = index === 4;
    const w = flat ? 1.04 : .63, h = flat ? 1.26 : 2.08;
    const layer = (z) => [[-w,-.63],[w,-.63],[w,.63],[-w,.63]]
      .map(([dx, dy]) => project(x + dx, y + dy, z));
    return {
      id: index + 1, flat, depth: depth(x, y),
      base: layer(0), stripe: layer(.13), rim: layer(h - .22),
      top: layer(h), center: project(x, y, h),
    };
  });
  return { project, boxes: boxes.sort((a, b) => a.depth - b.depth) };
}
