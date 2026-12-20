import { maxActions, type Action } from "./actions.ts";
import type { Arm, MoveOptions } from "./arm.ts";
import { commands, example, isStop, listCommands, parseCommands } from "./commands.ts";
import { DryArm } from "./dry.ts";
import type { LiveArm } from "./live.ts";
import type { Limits } from "./motion.ts";
import { suggest } from "./suggest.ts";

// The dashboard gives up on a reply after 135 s, while a move keeps going. These
// leave room for RUA to slow a move down and for a stop to be confirmed.
const longestPhrase = 90;
const phraseTimeout = 120;

const usage = ({ name, input, perJoint }: (typeof commands)[number]) =>
  [name, perJoint && "<joint>", input && `[${input.min}–${input.max} ${input.unit}]`]
    .filter(Boolean)
    .join(" ");

export const help = `Motion      ${commands.map(usage).join(" | ")}
Sequence    ${example} (up to ${maxActions} actions)
Control     status | commands | stop (Ctrl+C) | help | quit
Terminal    enable | resume | park | release supported | clear fault
Language    ask <request> with --model <local Ollama model>
${commands.map((c) => `${c.name.padEnd(12)}${c.description}`).join("\n")}
Park opens the claw, returns home and restores the opening before power-off.
Only use release supported when the arm is physically supported.`;

/** Sends phrases, typed moves and operator commands to one arm, or to a practice one. */
export class Controller {
  readonly live?: LiveArm;
  readonly arm: Arm;
  readonly model?: string;
  private readonly dry?: DryArm;
  private asking?: AbortController;

  constructor(limits: Limits, live?: LiveArm, model?: string) {
    this.live = live;
    if (!live) this.dry = new DryArm(limits);
    this.arm = live ?? this.dry!;
    this.model = model;
  }

  /** What a dashboard needs to offer the phrases, and whether they'd run now. */
  listing() {
    // Practice phrases always run, whatever the API did to the simulated arm.
    return {
      state: this.live?.state ?? "ready",
      commands: listCommands(this.arm.joints),
      example,
    };
  }

  stop() {
    this.asking?.abort();
    return this.arm.stop();
  }

  move(actions: Action[], options: MoveOptions = {}) {
    return this.arm.execute(actions, options);
  }

  /**
   * A phrase from any local program. It can move, stop and read the arm, but
   * never turn the motors on or off, or resume after a stop.
   */
  async command(input: string, { expires }: { expires?: number } = {}): Promise<unknown> {
    if (isStop(input)) {
      if (this.live) return this.stop();
      this.asking?.abort();
      return "Dry run. Stopped.";
    }
    const text = input.trim().toLowerCase();
    if (text === "status") return this.live?.snapshot() ?? "Dry run. No robot connected.";
    if (text === "help") return help;
    if (text === "commands") return this.listing();
    const actions = parseCommands(input);
    if (this.dry) return this.dry.run(actions, { longest: longestPhrase });
    const result = await this.live!.execute(actions, {
      expires,
      longest: longestPhrase,
      giveUpAfter: phraseTimeout,
    });
    // The dashboard shows only the time of a result with one, so say the rest.
    return result.note
      ? `Finished in ${(result.executionMs / 1000).toFixed(1)} s. ${result.note}`
      : result;
  }

  /** A line typed in the operator terminal, which can also control power. */
  async operator(input: string): Promise<unknown> {
    const text = input.trim().toLowerCase();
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
    if (this.live) {
      if (text === "enable") return this.live.enable();
      if (text === "resume") return this.live.resume();
      if (text === "park") return this.live.park();
      if (text === "release supported") return this.live.release();
      if (text === "clear fault") return this.live.clearFault();
    }
    return this.command(input);
  }
}
