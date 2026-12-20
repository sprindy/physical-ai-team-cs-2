import { z } from "zod";
import { ArmError } from "./errors.ts";

// What the arm can be asked to do. Phrases and the HTTP API both produce these,
// and motion.ts turns them into one RUA job. Angles are in degrees.
export type Action =
  | { joints: Record<string, number> }
  | { turn: Record<string, number> }
  | { gripper: number }
  | { lift: number }
  | { shift: { x?: number; y?: number; z?: number } }
  | { wave: true };

export const maxActions = 6;
export const lift = { min: 5, max: 30, default: 30, unit: "mm" };
/** Along each axis of the arm's reported tool position, in one move. */
export const shift = { min: -100, max: 100, unit: "mm" };
export const turn = { min: -30, max: 30, default: 5, unit: "deg" };
/** The SO-101's joints, for dry runs. A live arm reports its own. */
export const so101Joints = [
  "shoulder_pan",
  "shoulder_lift",
  "elbow_flex",
  "wrist_flex",
  "wrist_roll",
];

const named = (angle: z.ZodNumber) =>
  z
    .record(z.string(), angle)
    .refine((angles) => Object.keys(angles).length > 0, "Name at least one joint.");
const along = z.number().min(shift.min).max(shift.max).optional();
const step = z
  .strictObject({
    joints: named(z.number()).optional(),
    turn: named(z.number().min(turn.min).max(turn.max)).optional(),
    gripper: z.number().min(0).max(1).optional(),
    lift: z.int().min(lift.min).max(lift.max).optional(),
    shift: z
      .strictObject({ x: along, y: along, z: along })
      .refine((by) => Object.values(by).some(Boolean), "Give a distance along x, y or z.")
      .optional(),
    wave: z.literal(true).optional(),
  })
  .refine(
    (value) => Object.keys(value).length === 1,
    "Give each step exactly one of joints, turn, gripper, lift, shift or wave.",
  );
const steps = z.array(step).min(1, "Give at least one step.").max(maxActions);

/** Reports the first problem in plain words, with where it is. */
export function check<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const [{ path, message }] = result.error.issues;
  throw new ArmError("invalid", path.length ? `${path.join(".")}: ${message}` : message);
}

export const checkActions = (value: unknown) => check(steps, value) as Action[];

const angles = (values: Record<string, number>) =>
  Object.entries(values)
    .map(([name, degrees]) => `${name} ${degrees}`)
    .join(" ");

/** The actions as one readable line. */
export function describe(actions: Action[]): string {
  return actions
    .map((action) => {
      if ("joints" in action) return `set ${angles(action.joints)}`;
      if ("turn" in action) return `turn ${angles(action.turn)}`;
      if ("lift" in action) return `lift ${action.lift} mm`;
      if ("shift" in action) return `shift ${angles(action.shift)} mm`;
      if ("wave" in action) return "wave";
      if (action.gripper === 1) return "open";
      if (action.gripper === 0) return "close";
      return `open the claw to ${Math.round(action.gripper * 100)}%`;
    })
    .join(" then ");
}
