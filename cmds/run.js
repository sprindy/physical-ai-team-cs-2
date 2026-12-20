#!/usr/bin/env node
import { parseArgs } from "node:util";
import { TaskError } from "../tasks/errors.js";
import { openOperator } from "../tasks/operator.js";
import { saveSetup } from "../tasks/setup.js";
import { commands } from "./commands.js";

const HELP = `Usage: node cmds/run.js <command> [--live] [--setup FILE] [--api URL] [--wrist NAME] [--minutes N]

  boxes-in   Bring every outside box onto the tablet.
  boxes-out  Take every remaining box off the tablet.
  box-in     Bring one box onto the tablet.
  box-out    Take one box off the tablet.
  hazards-in Feel every box. Ones with something inside go onto the tablet,
             empty ones off it.
  box-check  Pick one box up, say whether something is inside and put it back.
  feel-empty Teach how an empty box feels, from one you hold between the jaws.
  feel-full  Teach how a box with something inside feels, likewise.

Commands simulate by default. Live runs need CONTROLLER_KEY, a taught arm
and an operator at the terminal. The all-box commands also need overhead video.
hazards-in and box-check need both feel commands run once on this table.`;

async function main() {
  const { values, positionals } = parseArgs({
    options: {
      live: { type: "boolean" },
      setup: { type: "string" },
      api: { type: "string" },
      wrist: { type: "string" },
      minutes: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
  });
  const [skill] = positionals;
  if (values.help || positionals.length !== 1 || !Object.hasOwn(commands, skill)) {
    console.error(HELP);
    if (!values.help) process.exitCode = 1;
    return;
  }
  if (!values.live) {
    if (Object.keys(values).length) throw new TaskError("usage", "Offline commands take no options.");
    const { simulate } = await import("./simulation.js");
    console.error("SIMULATION ONLY. No robot connection.");
    const result = await commands[skill]({ ...simulate(skill), say: console.error, minutes: 0.1 });
    console.log(JSON.stringify({ skill, mode: "simulation", ...result }));
    return;
  }

  const operator = await openOperator(values);
  const { robot, say, yes } = operator;
  const confirm = (stops, counts) => {
    say(`${skill} on ${robot}. Up to ${stops} places per sweep.`);
    if (counts) {
      say(`Detected ${counts.in} inside and ${counts.out} outside.`);
      return yes("Do the counts cover EVERY box (up to 5), with clear paths and someone at the cutoff?");
    }
    return yes("Pick up one box? Check the path is clear and someone is at the power cutoff.");
  };
  const confirmDrop = (zone) => {
    const where = zone === "in" ? "inside" : "outside";
    return yes(`Can you see the entire drop spot clear and fully ${where} the border? Lower and release?`);
  };
  try {
    // Teaching by hand: the claw closes on a box someone holds, and opens again.
    const hold = (step) =>
      yes(
        step === "grab"
          ? "Hold the box between the open jaws, clear of the table, and let go once the claw has closed. Close it now?"
          : "Is a hand under the box? Open the claw?",
      );
    const result = await commands[skill]({ ...operator, confirm, confirmDrop, hold });
    if (result.feel) {
      await saveSetup({ ...operator.setup, feel: result.feel }, values.setup);
      say("Saved how that box feels.");
    }
    console.log(JSON.stringify({ skill, mode: "live", ...result }));
  } finally {
    say("Motors may still be on. Only park with empty jaws and a clear return path.");
  }
}

main().catch((error) => {
  console.error(error.name === "AbortError" ? "Stopped." : error.message);
  process.exitCode = 1;
});
