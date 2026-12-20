import type { Action } from "./actions.ts";
import { ArmError } from "./errors.ts";
import type { Limits } from "./motion.ts";

// What the controller needs from an arm, real (live.ts) or simulated (dry.ts).
export type ArmReadiness = "ready" | "busy" | "paused" | "off";
/** Each stop or interruption gets its own ID, so a resume can't clear a newer one. */
export type Pause = { id: string; reason: string; at: number };
export type Snapshot = {
  robot: string | null;
  arm: string;
  state: ArmReadiness;
  /** Why a move would be refused now. */
  reason: string | null;
  pause: Pause | null;
  power: "on" | "off" | "unknown";
  /**
   * Angles in degrees. Limits are null until RUA has reported them. `effort` is
   * the motor's load in percent of its rated load, or null if nothing reports it.
   */
  joints: {
    name: string;
    angle: number | null;
    target: number | null;
    effort: number | null;
    min: number | null;
    max: number | null;
  }[];
  /** 0 is closed and 1 is open. */
  gripper: number | null;
  toolMm: number[] | null;
  feedbackMs: number | null;
  clients: string[];
};

export type RequestOptions = {
  /** Latest time to start, in Unix milliseconds. */
  expires?: number;
  /** Called once the request has passed its checks and can no longer be taken back unseen. */
  accepted?: () => void;
};
export type MoveOptions = RequestOptions & {
  /** Arm speed for this move, in degrees per second. */
  speed?: number;
  /** Refuse a move expected to take longer than this many seconds. */
  longest?: number;
  /** Stop a move that takes longer than this many seconds, whatever was expected. */
  giveUpAfter?: number;
};
export type ResumeOptions = RequestOptions & { pause?: string };

export interface Arm {
  readonly state: ArmReadiness;
  readonly joints: readonly string[];
  readonly limits: Limits;
  snapshot(): Snapshot;
  execute(actions: Action[], options?: MoveOptions): Promise<object>;
  enable(options?: RequestOptions): Promise<string>;
  resume(options?: ResumeOptions): Promise<string>;
  park(options?: RequestOptions): Promise<string>;
  stop(): Promise<string>;
}

export function notLate(expires = Infinity) {
  if (Date.now() > expires)
    throw new ArmError("expired", "This arrived too late, so it was not run.");
}

export function checkPause(current: Pause | null, wanted: string | undefined) {
  if (wanted !== undefined && current?.id !== wanted)
    throw new ArmError(
      "conflict",
      current ? `The arm is paused for another reason now. ${current.reason}` : "The arm is not paused.",
    );
}
