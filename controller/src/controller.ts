import {
  commands,
  describe,
  example,
  listCommands,
  parseCommands,
  suggest,
} from "./commands.ts";
import { plan, type Limits, type Pose } from "./motion.ts";
import type { LiveArm } from "./live.ts";

const demo: Pose = {
  arm: "demo",
  measured_joints: [0, -1.5, 1.5, -1.1, -1.4],
  tool: { position: [0.165, 0, 0.298], quaternion: [0, 0, 0, 1] },
};

const usage = ({ name, input }: (typeof commands)[number]) =>
  input ? `${name} [${input.min}–${input.max} ${input.unit}]` : name;

export const help = `Motion      ${commands.map(usage).join(" | ")}
Sequence    ${example}
Control     status | commands | stop (Ctrl+C) | help | quit
Terminal    enable | resume | park | release supported
Language    ask <request> with --model <local Ollama model>
${commands.map((c) => `${c.name.padEnd(12)}${c.description}`).join("\n")}
Park opens the claw, returns home and restores the opening before power-off.
Only use release supported when the arm is physically supported.`;

export class Controller {
  readonly live?: LiveArm;
  readonly limits: Limits;
  readonly model?: string;
  private asking?: AbortController;

  constructor(limits: Limits, live?: LiveArm, model?: string) {
    this.live = live;
    this.limits = limits;
    this.model = model;
  }

  async command(input: string, remote = false): Promise<unknown> {
    const text = input.trim().toLowerCase();
    const live = this.live;
    if (text === "status") return live?.status() ?? "Dry run. No robot connected.";
    if (text === "stop" || text === "stop now" || text === "emergency stop") {
      this.asking?.abort();
      return live ? live.stop() : "Dry run. Stopped.";
    }
    if (text === "help") return help;
    // What a dashboard needs to offer these commands, and whether they'd run now.
    if (text === "commands")
      return { state: live?.state ?? "ready", commands: listCommands(), example };
    if (!remote) {
      if (text.startsWith("ask ")) {
        if (!this.model) throw new Error("Start with --model NAME to use local Ollama.");
        if (this.asking) throw new Error("A suggestion is already pending.");
        this.asking = new AbortController();
        try {
          const proposed = await suggest(this.model, input.trim().slice(4), this.asking.signal);
          return "Suggestion only. Review, then type the command to run it\n" + proposed;
        } finally {
          this.asking = undefined;
        }
      }
      if (live) {
        if (text === "enable") return live.enable();
        if (text === "resume") return live.resume();
        if (text === "park") return live.disable(false);
        if (text === "release supported") return live.disable(true);
      }
    }
    const actions = parseCommands(input);
    if (live) return live.execute(actions);
    return { dryRun: true, actions: describe(actions), job: plan(actions, demo, 4, this.limits) };
  }
}
