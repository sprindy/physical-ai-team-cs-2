import { randomUUID } from "node:crypto";
import {
  jobSchema,
  type ArmState,
  type Job,
  type MoveGoalSchemaType,
  type PreviewPose,
  type RuaClient,
} from "hebbian-rua";
import type { Action } from "./actions.ts";
import { ArmError } from "./errors.ts";

export type Limits = { arm: number; claw: number };
export type Range = { min: number; max: number };
/** Where a job starts. Angles are in radians, in the order of `names`. */
export type Start = {
  arm: string;
  names: readonly string[];
  /** Where joints stay when nobody names them. */
  joints: number[];
  /** What RUA allows each joint, or null while unknown. RUA checks it again. */
  ranges: Range[] | null;
  opening: number | null;
  tool: { position: number[]; quaternion: number[] } | null;
};
export type Plan = {
  job: Job;
  /** `tool` is the position a shift goes to, in metres. Its joints aren't known yet. */
  end: { joints: number[]; opening: number | null; tool?: number[] };
  /** Joints nobody named that must move slightly to be inside their range. */
  adjusted: string[];
};

export const radians = (degrees: number) => (degrees * Math.PI) / 180;
export const degrees = (angle: number) => Number(((angle * 180) / Math.PI).toFixed(1));

/** The most a single move may ask for, in degrees per second. */
export const maxArmSpeed = 30;
// The SO-101 may rest this far outside its range. RUA still refuses such goals.
const restTolerance = radians(2);
// Commanded and measured angles differ by up to 2.9° once a move has settled.
const settledTolerance = radians(3);
const waveAngle = radians(8);
// Shown angles are rounded to 0.1°, so one read at a limit may be this far past it.
const rounding = radians(0.0501);

export function speedLimits(speed: number): Limits {
  if (!Number.isFinite(speed) || speed < 0.25 || speed > 1.5)
    throw new Error("--speed must be a multiplier from 0.25 to 1.5.");
  return { arm: radians(8 * speed), claw: radians(30 * speed) };
}

export function startupLimits(speed?: string, fast = false): Limits {
  if (fast && speed !== undefined)
    throw new Error("Choose either --fast or --speed.");
  const limits = speedLimits(Number(speed ?? "1"));
  return fast ? withArmSpeed(limits, 12) : limits;
}

/** Replaces the arm's speed for one move. The claw keeps its own. */
export function withArmSpeed(limits: Limits, speed?: number): Limits {
  if (speed === undefined) return limits;
  if (!Number.isFinite(speed) || speed <= 0 || speed > maxArmSpeed)
    throw new ArmError("invalid", `Speed must be above 0 and at most ${maxArmSpeed} deg/s.`);
  return { ...limits, arm: radians(speed) };
}

// Faster moves ramp up in the same time as the default 8°/s one. Without this,
// acceleration and not speed would decide how long a small edit takes.
const armMotion = (speed: number) => ({
  max_joint_speed: speed,
  max_joint_acceleration: Math.max(radians(24), speed * 3),
  max_joint_jerk: Math.max(radians(100), speed * 12.5),
});

/**
 * The angles to keep for joints nobody names. The last commanded ones stop small
 * settling errors from adding up, unless the arm has been moved away from them.
 */
export function restingJoints({ measured_joints, commanded_joints }: ArmState): number[] {
  const near =
    commanded_joints?.length === measured_joints.length &&
    commanded_joints.every((q, i) => Math.abs(q - measured_joints[i]) <= settledTolerance);
  return [...(near ? commanded_joints : measured_joints)];
}

// Rounded inward, so an angle shown as allowed always is.
export const showRange = ({ min, max }: Range) => ({
  min: Math.ceil(((min * 180) / Math.PI) * 10 - 1e-6) / 10,
  max: Math.floor(((max * 180) / Math.PI) * 10 + 1e-6) / 10,
});

function outside({ names, ranges }: Start, index: number, reason: string) {
  const range = showRange(ranges![index]);
  return new ArmError(
    "outside_limits",
    `${reason} ${names[index]} must stay between ${range.min} and ${range.max} deg.`,
    "no",
    { joint: names[index], ...range },
  );
}

/** Turns actions into one RUA job. Later steps build on earlier ones. */
export function plan(actions: Action[], start: Start, speed: Limits): Plan {
  const { arm, names, ranges, tool } = start;
  const steps: Job["steps"] = [];
  const adjusted: string[] = [];
  let joints = [...start.joints];
  let opening = start.opening;
  let inside = false;
  let edited = false;
  let reached: number[] | undefined;

  const move = (goal: MoveGoalSchemaType, via: MoveGoalSchemaType[] = []) => {
    steps.push({
      arms: {
        [arm]: {
          kind: "move",
          goal,
          waypoints: via.map((at) => ({ at })),
          ...armMotion(speed.arm),
        },
      },
    });
  };
  // RUA refuses a goal with any joint out of range, even one nobody named.
  const bringInside = (given: readonly string[] = []) => {
    if (inside) return;
    inside = true;
    ranges?.forEach(({ min, max }, i) => {
      const nearest = Math.min(max, Math.max(min, joints[i]));
      if (nearest === joints[i] || given.includes(names[i])) return;
      if (Math.abs(nearest - joints[i]) > restTolerance)
        throw outside(start, i, `${names[i]} is at ${degrees(joints[i])} deg.`);
      adjusted.push(
        `${names[i]} moves from ${degrees(joints[i])} to ${degrees(nearest)} deg to be inside its range.`,
      );
      joints[i] = nearest;
    });
  };
  const goTo = (index: number, goal: number) => {
    const range = ranges?.[index];
    const nearest = range ? Math.min(range.max, Math.max(range.min, goal)) : goal;
    if (Math.abs(goal - nearest) > rounding)
      throw outside(start, index, `${degrees(goal)} deg is out of range.`);
    joints[index] = nearest;
  };
  const setJoints = (values: Record<string, number>, relative: boolean) => {
    bringInside(relative ? [] : Object.keys(values));
    joints = [...joints];
    for (const [name, value] of Object.entries(values)) {
      const index = names.indexOf(name);
      if (index < 0)
        throw new ArmError("invalid", `Unknown joint "${name}". Use one of ${names.join(", ")}.`);
      goTo(index, radians(value) + (relative ? joints[index] : 0));
    }
    edited = true;
    move({ kind: "joints", joints });
  };

  /** Points up to 5 mm apart on a straight line from the tool, keeping its orientation. */
  const straight = ({ position, quaternion }: NonNullable<Start["tool"]>, by: number[]) => {
    const count = Math.ceil(Math.hypot(...by) / 5);
    return Array.from(
      { length: count },
      (_, i): MoveGoalSchemaType => ({
        kind: "pose",
        position: position.map((p, axis) => p + (by[axis] * (i + 1)) / (count * 1000)),
        orientation: { kind: "quaternion", quaternion },
      }),
    );
  };

  for (const action of actions) {
    if ("joints" in action) setJoints(action.joints, false);
    else if ("turn" in action) setJoints(action.turn, true);
    else if ("gripper" in action) {
      opening = action.gripper;
      steps.push({
        arms: { [arm]: { kind: "gripper", gripper_opening: opening, max_joint_speed: speed.claw } },
      });
    } else if ("lift" in action) {
      if (edited)
        throw new ArmError(
          "invalid",
          "Send a lift after a joint move as a separate move. Its starting point isn't known yet.",
        );
      if (!tool) throw new ArmError("unavailable", "Missing tool pose.");
      bringInside();
      const line = straight(tool, [0, 0, action.lift]);
      const via = line.slice(0, -1);
      move(line[line.length - 1], via);
      move({ kind: "joints", joints }, via.reverse());
    } else if ("shift" in action) {
      if (actions.length > 1)
        throw new ArmError(
          "invalid",
          "Send a shift as a separate move. Where its joints end up isn't known until it has run.",
        );
      if (!tool) throw new ArmError("unavailable", "Missing tool pose.");
      const by = [action.shift.x ?? 0, action.shift.y ?? 0, action.shift.z ?? 0];
      const line = straight(tool, by);
      move(line[line.length - 1], line.slice(0, -1));
      reached = tool.position.map((p, axis) => p + by[axis] / 1000);
    } else {
      bringInside();
      const wrist = names.indexOf("wrist_roll");
      if (wrist < 0) throw new ArmError("invalid", "No wrist_roll joint on this arm.");
      const rest = joints[wrist];
      for (const offset of [waveAngle, -waveAngle, 0]) {
        joints = [...joints];
        goTo(wrist, rest + offset);
        move({ kind: "joints", joints });
      }
    }
  }
  return { job: jobSchema.parse({ steps }), end: { joints, opening, tool: reached }, adjusted };
}

const keyOf = (point: MoveGoalSchemaType) => JSON.stringify(point);

/** Every point a job passes through, per step. Claw steps have none. */
function* pathOf(job: Job, arm: string) {
  for (const step of job.steps) {
    const action = step.arms[arm];
    yield action.kind === "move"
      ? { action, points: [...(action.waypoints ?? []).map((w) => w.at), action.goal] }
      : { action, points: [] };
  }
}

/**
 * Previews all distinct Cartesian targets in a single read and returns their
 * joints. Replies describe independent endpoints, so this checks that a lift or
 * shift is continuous. RUA checks plain joint moves by itself.
 */
export async function preview(
  client: Pick<RuaClient, "previewPoses">,
  job: Job,
  start: Start,
  signal: AbortSignal,
): Promise<Map<string, number[]>> {
  const poses = new Map<string, { id: string; pose: PreviewPose }>();
  for (const { action, points } of pathOf(job, start.arm))
    for (const point of points)
      if (action.kind === "move" && point.kind === "pose" && !poses.has(keyOf(point)))
        poses.set(keyOf(point), {
          id: randomUUID(),
          pose: {
            position: point.position,
            orientation: point.orientation,
            max_joint_speed: action.max_joint_speed,
            max_joint_acceleration: action.max_joint_acceleration,
            max_joint_jerk: action.max_joint_jerk,
          },
        });
  const projected = new Map<string, number[]>();
  if (!poses.size) return projected;
  const { results } = await client.previewPoses(
    { arm: start.arm, poses: [...poses.values()] },
    AbortSignal.any([signal, AbortSignal.timeout(3500)]),
  );
  for (const [key, target] of poses) {
    const answer = results.find((r) => r.id === target.id)?.answer;
    if (answer?.status !== "projected")
      throw new ArmError("refused", answer?.detail ?? "Incomplete RUA preview.");
    const out = answer.projection.outcome;
    if (out.kind !== "projected" || !out.within_tolerance)
      throw new ArmError("refused", out.reason ?? "Target outside the arm's reach.");
    if (
      out.pose.position_error_meters > 0.001 ||
      (out.pose.orientation_error_radians ?? Infinity) > radians(1)
    )
      throw new ArmError("refused", "Preview of the straight line exceeds 1 mm or 1 degree of error.");
    projected.set(key, out.pose.joints);
  }
  let last = start.joints;
  let onLine = false;
  for (const { points } of pathOf(job, start.arm))
    for (const point of points) {
      const next = point.kind === "pose" ? projected.get(keyOf(point))! : point.joints;
      const lifting = point.kind === "pose" || onLine;
      if (
        next.length !== last.length ||
        next.some((q, i) => !Number.isFinite(q) || (lifting && Math.abs(q - last[i]) > radians(6)))
      )
        throw new ArmError("refused", "Preview would make a large jump between positions.");
      last = next;
      onLine = point.kind === "pose";
    }
  return projected;
}

/** Seconds from rest to rest over `distance`, with limited speed, acceleration and jerk. */
export function travelTime(distance: number, speed: number, acceleration: number, jerk: number) {
  if (distance <= 0) return 0;
  const flat = acceleration ** 2 / jerk; // Above this speed, acceleration reaches its limit.
  const ramp = (v: number) => (v >= flat ? v / acceleration + acceleration / jerk : 2 * Math.sqrt(v / jerk));
  if (distance >= speed * ramp(speed)) return distance / speed + ramp(speed);
  const peak = (Math.sqrt(flat ** 2 + 4 * acceleration * distance) - flat) / 2;
  return 2 * ramp(peak >= flat ? peak : Math.cbrt((distance * Math.sqrt(jerk)) / 2) ** 2);
}

/**
 * How long a job should take, and how long to wait before calling it lost. RUA
 * slows a lagging move to 30% of its speed and allows 2 s for it to settle.
 */
export function estimate(job: Job, start: Start, projected = new Map<string, number[]>()) {
  let seconds = 0;
  let patience = 10;
  let joints = start.joints;
  let opening = start.opening;
  for (const { action, points } of pathOf(job, start.arm)) {
    let travel = 0;
    if (action.kind === "move") {
      let section = 0; // The furthest any joint goes between two points.
      for (const point of points) {
        const next = point.kind === "joints" ? point.joints : projected.get(keyOf(point));
        // Without a preview, as in a dry run, 5 mm of lift is about 2 degrees.
        const distance = next ? Math.max(...next.map((q, i) => Math.abs(q - joints[i]))) : radians(2);
        section = Math.max(section, distance);
        joints = next ?? joints;
      }
      const speed = action.max_joint_speed!;
      const acceleration = action.max_joint_acceleration!;
      const jerk = action.max_joint_jerk!;
      // RUA passes waypoints with half the acceleration and jerk, at a speed that
      // depends on how far apart they are.
      const passing =
        0.5 * Math.min(Math.sqrt(acceleration * section), Math.cbrt(jerk * section ** 2));
      travel =
        points.length === 1
          ? travelTime(section, speed, acceleration, jerk)
          : travelTime(section * points.length, Math.min(speed, passing), acceleration / 2, jerk / 2);
    } else if (action.kind === "gripper") {
      // The SO-101 jaw turns 1.5 rad from closed to open.
      const distance = 1.5 * Math.abs(action.gripper_opening - (opening ?? 1 - action.gripper_opening));
      travel = travelTime(distance, action.max_joint_speed!, 15, 240);
      opening = action.gripper_opening;
    }
    seconds += travel + 0.25;
    patience += travel / 0.3 + 3;
  }
  return { seconds, patience };
}

export function checkDuration(seconds: number, most: number) {
  if (seconds > most)
    throw new ArmError(
      "invalid",
      `This would take about ${Math.ceil(seconds)} s, and the limit is ${most} s. Split it up or raise the speed.`,
    );
}
