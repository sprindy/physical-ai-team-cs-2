import { randomUUID } from "node:crypto";
import {
  jobSchema,
  type Job,
  type ArmState,
  type PreviewPose,
  type RuaClient,
  type MoveGoalSchemaType,
} from "hebbian-rua";
import type { Action } from "./commands.ts";

export type Pose = Pick<ArmState, "arm" | "measured_joints"> & {
  tool: { position: number[]; quaternion: number[] } | null;
};
export type Limits = { arm: number; claw: number };
export const radians = (degrees: number) => (degrees * Math.PI) / 180;

export function speedLimits(speed: number): Limits {
  if (!Number.isFinite(speed) || speed < 0.25 || speed > 1.5)
    throw new Error("--speed must be a multiplier from 0.25 to 1.5.");
  return { arm: radians(8 * speed), claw: radians(30 * speed) };
}

export function plan(actions: Action[], state: Pose, wrist: number, speed: Limits): Job {
  const steps: Job["steps"] = [];
  const home = { kind: "joints" as const, joints: [...state.measured_joints] };
  const move = (goal: MoveGoalSchemaType, via: MoveGoalSchemaType[] = []) => {
    steps.push({
      arms: {
        [state.arm]: {
          kind: "move",
          goal,
          waypoints: via.map((at) => ({ at })),
          max_joint_speed: speed.arm,
          max_joint_acceleration: radians(24),
          max_joint_jerk: radians(100),
        },
      },
    });
  };
  for (const action of actions) {
    switch (action.kind) {
      case "open":
      case "close":
        steps.push({
          arms: {
            [state.arm]: {
              kind: "gripper",
              gripper_opening: action.kind === "open" ? 1 : 0,
              max_joint_speed: speed.claw,
            },
          },
        });
        break;
      case "lift": {
        if (!state.tool) throw new Error("Missing tool pose.");
        const {
          position: [x, y, z],
          quaternion,
        } = state.tool;
        const count = Math.ceil(action.mm / 5);
        const line = Array.from(
          { length: count },
          (_, i): MoveGoalSchemaType => ({
            kind: "pose",
            position: [x, y, z + (action.mm * (i + 1)) / (count * 1000)],
            orientation: { kind: "quaternion", quaternion },
          }),
        );
        const via = line.slice(0, -1);
        move(line[count - 1], via);
        move(home, via.reverse());
        break;
      }
      case "wave":
        if (wrist < 0 || wrist >= home.joints.length)
          throw new Error("No wrist_roll joint on this arm.");
        for (const angle of [8, -8, 0]) {
          const joints = [...home.joints];
          joints[wrist] += radians(angle);
          move({ kind: "joints", joints });
        }
        break;
    }
  }
  return jobSchema.parse({ steps });
}

// Preview all distinct Cartesian targets in a single read. Replies describe
// independent endpoints. Check continuity in both directions before dispatch.
export async function preview(
  client: Pick<RuaClient, "previewPoses">,
  job: Job,
  start: Pose,
  signal: AbortSignal,
) {
  const poses = new Map<string, { id: string; pose: PreviewPose }>();
  const path: (string | number[])[] = [];
  for (const step of job.steps) {
    const action = step.arms[start.arm];
    if (action.kind !== "move") continue;
    for (const point of [...(action.waypoints ?? []).map((w) => w.at), action.goal]) {
      if (point.kind === "joints") {
        path.push(point.joints);
      } else {
        const key = JSON.stringify(point);
        if (!poses.has(key))
          poses.set(key, {
            id: randomUUID(),
            pose: {
              position: point.position,
              orientation: point.orientation,
              max_joint_speed: action.max_joint_speed,
              max_joint_acceleration: action.max_joint_acceleration,
              max_joint_jerk: action.max_joint_jerk,
            },
          });
        path.push(key);
      }
    }
  }
  if (!poses.size) return;
  const { results } = await client.previewPoses(
    { arm: start.arm, poses: [...poses.values()] },
    AbortSignal.any([signal, AbortSignal.timeout(3500)]),
  );
  if (results.length !== poses.size) throw new Error("Incomplete RUA preview.");
  const projected = new Map<string, number[]>();
  for (const [key, target] of poses) {
    const answer = results.find((r) => r.id === target.id)?.answer;
    if (!answer || answer.status !== "projected") throw new Error(answer?.detail ?? "Missing preview.");
    const out = answer.projection.outcome;
    if (out.kind !== "projected" || !out.within_tolerance)
      throw new Error(out.reason ?? "Target outside the arm's reach.");
    if (
      out.pose.position_error_meters > 0.001 ||
      (out.pose.orientation_error_radians ?? Infinity) > radians(1)
    )
      throw new Error("Vertical preview exceeds 1 mm or 1 degree of error.");
    projected.set(key, out.pose.joints);
  }
  let last = start.measured_joints;
  let previousWasPose = false;
  for (const target of path) {
    const next = typeof target === "string" ? projected.get(target)! : target;
    // The wave has one 16 degree reversal. Limit lift segments including the return.
    const cap = radians(typeof target === "string" || previousWasPose ? 6 : 17);
    if (
      next.length !== last.length ||
      next.some((v, i) => !Number.isFinite(v) || Math.abs(v - last[i]) > cap)
    )
      throw new Error("Preview would make a large jump between consecutive positions.");
    last = next;
    previousWasPose = typeof target === "string";
  }
}
