// Pure wording and geometry, kept apart from the DOM so it can be tested.

export const humanize = (name) => {
  const text = name.replaceAll("_", " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
};

const STALE_AFTER_MS = 2_500;

export function isStale(arm, status) {
  return (
    arm.sampleAgeMs === null ||
    arm.sampleAgeMs > STALE_AFTER_MS ||
    Boolean(status?.staleArms.includes(arm.id))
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
  if (arm.mode === "faulted")
    return {
      level: "bad",
      title: "Faulted, motors off",
      detail: `${arm.fault ?? "No reason given."} Inspect the arm before clearing the fault.`,
    };
  if (arm.mode === "disconnected")
    return {
      level: "bad",
      title: "Arm not responding",
      detail: "The motors stopped answering. Check the arm's power and USB cable.",
    };
  if (arm.recovery || arm.interlocks.includes("recovery_approval_required"))
    return {
      level: "bad",
      title: "Waiting for recovery approval",
      detail: `${arm.recovery ?? "The arm reconnected."} Support the arm, then approve recovery.`,
    };
  if (isStale(arm, status))
    return {
      level: "warn",
      title: "No fresh feedback",
      detail: "The readings below may be out of date.",
    };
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

// The mat shows millimetres: 700 wide, the view from above over the view from
// the side, both sharing the forward axis. Each view is centred on the base.
export const MAT = { width: 700, above: 500, side: 550, behind: 200, below: 50 };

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
  const place = step === null ? "" : `, step ${step + 1} of ${steps}`;
  return `${humanize(state)}${place}${detail ? `. ${detail}` : ""}`;
}
