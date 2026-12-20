// Turns RUA's SI payloads into the small, display-ready records browsers get.
// Fields are picked one by one so nothing else from the API reaches a viewer.

const round = (value, digits) =>
  Number.isFinite(value) ? Number(value.toFixed(digits)) : null;
const degrees = (radians, digits = 1) =>
  Number.isFinite(radians) ? round((radians * 180) / Math.PI, digits) : null;
const millimetres = (meters) =>
  Number.isFinite(meters) ? round(meters * 1000, 1) : null;

function projectCommand(record) {
  if (!record) return null;
  const { phase } = record;
  return {
    label: record.label,
    result:
      phase.kind === "finished" ? phase.completion.outcome : phase.kind,
    detail: phase.completion?.detail ?? phase.detail ?? null,
  };
}

export function projectArm(arm, jointNames) {
  const { tool } = arm;
  return {
    id: arm.arm,
    mode: arm.mode,
    fault: arm.fault,
    trip: arm.active_trip,
    recovery: arm.recovery_issue?.detail ?? null,
    interlocks: arm.interlocks.map(({ kind }) => kind),
    activeCommand: projectCommand(arm.active_command),
    lastCommand: projectCommand(arm.last_command),
    controller: arm.controller,
    joints: jointNames.map((name, index) => ({
      name,
      angle: degrees(arm.measured_joints[index]),
      target: degrees(arm.commanded_joints?.[index]),
      speed: degrees(arm.measured_joint_velocities[index]),
      effort: round(arm.measured_joint_efforts[index], 2),
    })),
    gripper: round(arm.gripper_opening, 3),
    tool: tool && {
      position: tool.position.map(millimetres),
      fromDown: degrees(tool.orientation.radians_from_down),
      jawYaw: degrees(tool.orientation.jaw_yaw_radians),
      points: tool.model_points.map((point) => point.map(millimetres)),
    },
  };
}

export function projectLimits(state) {
  return {
    profile: state.robot,
    maxJointSpeed: degrees(state.max_joint_speed, 0),
    tableHeight: millimetres(state.surface_guard?.surface_height_meters),
    tableLeeway: millimetres(state.surface_guard?.leeway_meters),
  };
}

export function projectSession(session) {
  if (!session) return { state: "none", clients: [] };
  return {
    state: session.phase.state,
    startedAt: Number(BigInt(session.started_unix_nano) / 1_000_000n),
    clients: session.clients
      .filter((client) => !client.disconnected_unix_nano)
      .map((client) => client.client),
  };
}

export function projectJob(run) {
  if (!run) return null;
  const { state, step, failure } = run.phase;
  return {
    state,
    step: step ?? failure?.step ?? null,
    steps: run.requested_steps.length,
    detail: failure?.detail ?? null,
  };
}

/** Joint ranges in degrees, read from the URDF the robot serves. */
export function parseJointRanges(urdf) {
  const ranges = {};
  for (const [, attributes, body] of urdf.matchAll(
    /<joint\b([^>]*[^/])>([\s\S]*?)<\/joint>/g,
  )) {
    const name = /\bname="([^"]+)"/.exec(attributes)?.[1];
    const limit = /<limit\b[^>]*>/.exec(body)?.[0] ?? "";
    const lower = degrees(Number(/\blower="([^"]+)"/.exec(limit)?.[1]));
    const upper = degrees(Number(/\bupper="([^"]+)"/.exec(limit)?.[1]));
    if (name && lower !== null && upper !== null && lower < upper)
      ranges[name] = [lower, upper];
  }
  return ranges;
}
