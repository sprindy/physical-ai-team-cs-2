import { checkActions, lift, maxActions, so101Joints, turn, type Action } from "./actions.ts";
import { ArmError } from "./errors.ts";

// The phrases people and the dashboard send. Terminal commands for power and
// recovery are handled in controller.ts, outside both language and the socket.
export type Command = {
  name: string;
  description: string;
  /** A number sent after the name, as in "lift 20 mm". */
  input?: { min: number; max: number; default: number; unit: string };
  /** Listed once per joint, as in "turn wrist_roll". */
  perJoint?: boolean;
  /** Understood and shown in help, but not offered as a button. */
  unlisted?: boolean;
  pattern: RegExp;
  actions: (match: RegExpExecArray) => Action[];
};

const claw = "(?: (?:the )?(?:claw|gripper|jaws))?";
const angle = String.raw`([a-z]\w*) (?:(?:to|by) )?(-?\d{1,3}(?:\.\d+)?)(?: ?(?:degrees|deg|°))?`;
const angles = `((?: ${angle})+)`;

const distance = String.raw`([xyz]) (-?\d{1,3}(?:\.\d+)?)(?: ?mm)?`;

function readPairs(text: string, pair: string, what: string): Record<string, number> {
  const pairs = [...text.matchAll(new RegExp(` ${pair}`, "g"))];
  // "a 10 deg 20" could also be read as a joint called deg. Never run part of it.
  if (pairs.map(([whole]) => whole).join("") !== text)
    throw new ArmError("invalid", `Give each ${what} one value.`);
  const values = Object.fromEntries(pairs.map(([, name, value]) => [name, Number(value)]));
  if (Object.keys(values).length !== pairs.length)
    throw new ArmError("invalid", `Name each ${what} once.`);
  return values;
}
const readAngles = (text: string) => readPairs(text, angle, "joint");

// The one place to add a phrase. Parsing, help and the dashboard's buttons all
// come from this list. A new kind of movement also needs a case in motion.ts.
export const commands: Command[] = [
  {
    name: "open",
    description: "Opens the claw fully.",
    pattern: new RegExp(`^open${claw}$`),
    actions: () => [{ gripper: 1 }],
  },
  {
    name: "close",
    description: "Closes the claw fully.",
    pattern: new RegExp(`^close${claw}$`),
    actions: () => [{ gripper: 0 }],
  },
  {
    name: "cycle",
    description: "Closes the claw, then opens it.",
    pattern: new RegExp(`^cycle${claw}$`),
    actions: () => [{ gripper: 0 }, { gripper: 1 }],
  },
  {
    name: "lift",
    description: "Goes straight up, then back down.",
    input: lift,
    pattern:
      /^(?:lift|raise|move up|up|vertical|straight vertical line)(?: (?:the )?(?:arm|gripper))?(?: (?:by )?(\d{1,2}(?:\.\d)?)\s*(mm|cm))?$/,
    actions: ([, distance, unit]) => {
      if (!distance) return [{ lift: lift.default }];
      // 1.1 * 10 is 11.000000000000002, which isn't a whole number.
      return [{ lift: Number((Number(distance) * (unit === "cm" ? 10 : 1)).toFixed(3)) }];
    },
  },
  {
    name: "wave",
    description: "Rolls the wrist 8° each way, then returns.",
    pattern: /^wave(?: (?:the )?(?:wrist|arm|hello))?$/,
    actions: () => [{ wave: true }],
  },
  {
    name: "turn",
    description: "Turns this joint from where it was last sent.",
    input: turn,
    perJoint: true,
    pattern: new RegExp(`^turn${angles}$`),
    actions: ([, text]) => [{ turn: readAngles(text) }],
  },
  {
    name: "set",
    description: 'Moves joints to exact angles, as in "set elbow_flex -12 wrist_roll 30".',
    unlisted: true,
    pattern: new RegExp(`^set${angles}$`),
    actions: ([, text]) => [{ joints: readAngles(text) }],
  },
  {
    name: "shift",
    description: 'Moves the claw straight by up to 100 mm per axis and stays, as in "shift x 10 z -20".',
    unlisted: true,
    pattern: new RegExp(`^shift((?: ${distance})+)$`),
    actions: ([, text]) => [{ shift: readPairs(text, distance, "axis") }],
  },
];

export const example = "close and open the claw, then lift 2 cm";

/** The commands as data, for programs such as the dashboard. */
export function listCommands(joints: readonly string[] = so101Joints) {
  return commands
    .filter((command) => !command.unlisted)
    .flatMap(({ name, description, input, perJoint }) =>
      (perJoint ? joints.map((joint) => `${name} ${joint}`) : [name]).map((full) => ({
        name: full,
        description,
        input: input ?? null,
      })),
    );
}

const normalize = (input: string) =>
  input
    .toLowerCase()
    .trim()
    .replace(/[.!?]+$/, "")
    .replace(/\u2212/g, "-")
    .replace(/\s+/g, " ")
    .replace(/^(?:(?:could|can|would) you )?(?:please )?/, "")
    .replace(/ (?:please|for me)$/, "");

/** Stop is recognized on its own, before parsing, deadlines or the busy check. */
export const isStop = (input: unknown) =>
  typeof input === "string" &&
  /^(?:emergency )?stop(?: (?:now|it|moving|the arm))?$/.test(normalize(input));

function parsePart(part: string): Action[] {
  for (const command of commands) {
    const match = command.pattern.exec(part);
    if (match) return command.actions(match);
  }
  const names = commands.map((command) => command.name).join(", ");
  throw new ArmError("invalid", `Unknown action "${part}". Try one of these: ${names}.`);
}

export function parseCommands(input: string): Action[] {
  if (input.length > 256 || /[\r\n]/.test(input))
    throw new ArmError("invalid", "Use one short command line.");
  const normal = normalize(input);
  const onlyClaw = /[ ,]+(?:\(only the claw\)|only the claw|claw only)$/;
  const parts = normal
    .replace(onlyClaw, "")
    .split(/\s*,\s*(?:(?:and )?then |and )?| (?:and then|then|and) /);
  const actions = parts.flatMap(parsePart);
  if (onlyClaw.test(normal) && actions.some((action) => !("gripper" in action)))
    throw new ArmError("invalid", "Claw-only requests cannot include an arm move.");
  if (actions.length > maxActions)
    throw new ArmError("invalid", `Use at most ${maxActions} actions.`);
  return checkActions(actions);
}
