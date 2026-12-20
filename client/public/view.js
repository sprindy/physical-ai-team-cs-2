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
