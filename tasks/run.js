#!/usr/bin/env node
import { parseArgs } from "node:util";
import { openOperator } from "./operator.js";
import { TaskError } from "./errors.js";
import { saveSetup, setupPath } from "./setup.js";
import { runTask, tasks } from "./tasks.js";
import { lessons } from "./teach.js";

const HELP = `Usage: node run.js <task> --live
       node run.js <find task> --image <photo>     Practice with a dry-run controller
       node run.js teach grasp --live --pad <mm> [--rise 100]
       node run.js teach look --live [--reset]
       node run.js teach overhead --live [--base X,Y]

Tasks: ${Object.keys(tasks).join(", ")}

  --minutes <n>    Give up looking after this long. Default: 5
  --setup <file>   What was taught. Default: setup.json here
  --wrist <name>   Arm camera, if there are several
  --api <url>      Controller API. Default: http://127.0.0.1:8796

Set CONTROLLER_KEY to the control key of the controller. Ctrl+C stops the arm.`;

async function main() {
  const { values, positionals } = parseArgs({
    options: {
      live: { type: "boolean", default: false },
      image: { type: "string" },
      minutes: { type: "string", default: "5" },
      setup: { type: "string", default: setupPath },
      wrist: { type: "string" },
      api: { type: "string" },
      pad: { type: "string" },
      rise: { type: "string" },
      reset: { type: "boolean" },
      base: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
  });
  const [name, lesson] = positionals;
  const teach = name === "teach" ? lessons[lesson] : undefined;
  if (values.help || !(teach || Object.hasOwn(tasks, name ?? ""))) {
    console.log(HELP);
    if (!values.help) process.exitCode = 1;
    return;
  }
  const { live } = values;
  if (live === Boolean(values.image)) throw new TaskError("usage", "Pass either --live or --image.");
  if (!live && !name.startsWith("find"))
    throw new TaskError("usage", "One photo can't show a box being moved. Practice with a find task.");
  const { arm, cameras, setup, robot, say, ask, yes, signal, minutes } = await openOperator(values);
  if (teach) {
    const { pad, rise, reset, base } = values;
    await saveSetup(await teach({ arm, cameras, setup, ask, say, pad, rise, reset, base }), values.setup);
    say(`Saved to ${values.setup}`);
    return;
  }
  const confirm = async (stops) => {
    say(`${name} on ${robot}. The arm will sweep ${stops} places${name.startsWith("move") ? " and move one box" : ""}.`);
    return yes("Is the area clear, with someone at the power cutoff?");
  };
  try {
    const result = await runTask(name, {
      arm,
      cameras,
      setup,
      signal,
      minutes,
      say,
      confirm: live ? confirm : undefined,
    });
    console.log(JSON.stringify(result));
  } finally {
    if (live) say("Motors may still be on. Only park with empty jaws and a clear return path.");
  }
}

main().catch((error) => {
  if (error.name === "AbortError") console.error("Stopped.");
  else console.error(error instanceof TaskError ? error.message : (error.stack ?? String(error)));
  process.exitCode = 1;
});
