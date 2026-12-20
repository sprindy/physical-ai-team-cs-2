import { randomUUID } from "node:crypto";
import { describe, so101Joints, type Action } from "./actions.ts";
import {
  checkPause,
  notLate,
  type Arm,
  type ArmReadiness,
  type MoveOptions,
  type Pause,
  type RequestOptions,
  type ResumeOptions,
  type Snapshot,
} from "./arm.ts";
import { ArmError } from "./errors.ts";
import {
  checkDuration,
  degrees,
  estimate,
  plan,
  showRange,
  withArmSpeed,
  type Limits,
  type Range,
} from "./motion.ts";

// The SO-101 model's nominal limits. A real arm's calibrated ones differ.
const ranges: Range[] = [
  { min: -1.91986, max: 1.91986 },
  { min: -1.74533, max: 1.74533 },
  { min: -1.69, max: 1.69 },
  { min: -1.65806, max: 1.65806 },
  { min: -2.74385, max: 2.84121 },
];

/**
 * A pose to practise on, with no robot or network. Moves finish at once, so it
 * never reports busy, collisions or grasps. Only a shift changes the tool position.
 */
export class DryArm implements Arm {
  readonly joints = so101Joints;
  readonly limits: Limits;
  private angles = [0, -1.5, 1.5, -1.1, -1.4];
  private opening = 0.5;
  private on = true;
  private pause: Pause | null = null;
  private readonly tool = { position: [0.165, 0, 0.298], quaternion: [0, 0, 0, 1] };

  constructor(limits: Limits) {
    this.limits = limits;
  }

  get state(): ArmReadiness {
    if (!this.on) return "off";
    return this.pause ? "paused" : "ready";
  }

  /** Plans a job from the practice pose and moves it there. */
  run(actions: Action[], { speed, longest = Infinity }: MoveOptions = {}) {
    const start = {
      arm: "demo",
      names: this.joints,
      joints: this.angles,
      ranges,
      opening: this.opening,
      tool: this.tool,
    };
    const { job, end } = plan(actions, start, withArmSpeed(this.limits, speed));
    const { seconds } = estimate(job, start);
    checkDuration(seconds, longest);
    this.angles = end.joints;
    if (end.tool) this.tool.position = end.tool;
    this.opening = end.opening ?? this.opening;
    return { dryRun: true, actions: describe(actions), seconds: Number(seconds.toFixed(1)), job };
  }

  async execute(actions: Action[], options: MoveOptions = {}) {
    if (!this.on) throw new ArmError("off", "The motors are off. Enable the arm first.");
    if (this.pause) throw new ArmError("paused", `Paused. Resume first. ${this.pause.reason}`);
    notLate(options.expires);
    const result = this.run(actions, options);
    options.accepted?.();
    return result;
  }

  async enable({ expires, accepted }: RequestOptions = {}) {
    if (this.on) throw new ArmError("refused", "The motors are already on.");
    notLate(expires);
    accepted?.();
    this.on = true;
    this.pause = null;
    return "Practice only. The simulated motors are on.";
  }

  async resume({ pause, expires, accepted }: ResumeOptions = {}) {
    checkPause(this.pause, pause);
    if (!this.on) throw new ArmError("off", "The motors are off. Use enable to turn them on.");
    if (!this.pause) throw new ArmError("refused", "The arm is not paused.");
    notLate(expires);
    accepted?.();
    this.pause = null;
    return "Practice only. The simulated arm is ready.";
  }

  async park({ expires, accepted }: RequestOptions = {}) {
    notLate(expires);
    accepted?.();
    this.on = false;
    this.pause = null;
    return "Practice only. The simulated motors are off.";
  }

  async stop() {
    if (this.on) this.pause = { id: randomUUID(), reason: "Stopped by operator.", at: Date.now() };
    return "Practice only. Nothing was sent to a real arm.";
  }

  snapshot(): Snapshot {
    return {
      robot: null,
      arm: "demo",
      state: this.state,
      reason: this.on ? (this.pause?.reason ?? null) : "The motors are off.",
      pause: this.pause,
      power: this.on ? "on" : "off",
      joints: this.joints.map((name, i) => ({
        name,
        angle: degrees(this.angles[i]),
        target: degrees(this.angles[i]),
        effort: null,
        ...showRange(ranges[i]),
      })),
      gripper: this.opening,
      toolMm: this.tool.position.map((p) => Math.round(p * 10000) / 10),
      feedbackMs: 0,
      clients: [],
    };
  }
}
