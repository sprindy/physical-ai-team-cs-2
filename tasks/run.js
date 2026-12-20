#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { connectArm } from "./arm.js";
import { TaskError } from "./errors.js";
import { readSetup, saveSetup, setupPath } from "./setup.js";
import { runTask, tasks } from "./tasks.js";
import { lessons } from "./teach.js";
import { openCameras, stillCamera } from "./vision.js";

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
  if (live && !process.stdin.isTTY)
    throw new TaskError("usage", "Live tasks need a terminal with someone watching the arm.");
  const minutes = Number(values.minutes);
  if (!(minutes > 0)) throw new TaskError("usage", "--minutes must be above 0.");
  const key = process.env.CONTROLLER_KEY;
  if (!key) throw new TaskError("usage", "Set CONTROLLER_KEY to the key the controller uses.");

  const arm = connectArm({ url: values.api, key, mode: live ? "live" : "dry" });
  const setup = await readSetup(values.setup);
  const { robot } = await arm.state();
  const cameras = live
    ? await openCameras({ robot, wristName: values.wrist })
    : await stillCamera(values.image);
  const say = (text) => console.error(text);
  const stopping = new AbortController();
  const interrupt = () => {
    if (stopping.signal.aborted) return;
    say("Stopping.");
    stopping.abort();
    arm.stop().then(
      ({ message }) => say(message),
      (error) => say(`STOP NOT CONFIRMED. Use the physical power cutoff if the arm moves. ${error.message}`),
    );
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  const ask = async (question) => {
    const term = createInterface({ input: process.stdin, output: process.stderr });
    term.on("SIGINT", interrupt);
    try {
      return await term.question(question, { signal: stopping.signal });
    } finally {
      term.close();
    }
  };
  if (teach) {
    const { pad, rise, reset, base } = values;
    await saveSetup(await teach({ arm, cameras, setup, ask, say, pad, rise, reset, base }), values.setup);
    say(`Saved to ${values.setup}`);
    return;
  }
  const confirm = async (stops) => {
    say(`${name} on ${robot}. The arm will sweep ${stops} places${name.startsWith("move") ? " and move one box" : ""}.`);
    return /^y/i.test(await ask("Is the area clear, with someone at the power cutoff? (y/N) "));
  };
  try {
    const result = await runTask(name, {
      arm,
      cameras,
      setup,
      signal: stopping.signal,
      minutes,
      say,
      confirm: live ? confirm : undefined,
    });
    console.log(JSON.stringify(result));
  } finally {
    if (live) say("The motors are still on. When finished, type park in the controller's terminal.");
  }
}

main().catch((error) => {
  if (error.name === "AbortError") console.error("Stopped.");
  else console.error(error instanceof TaskError ? error.message : (error.stack ?? String(error)));
  process.exitCode = 1;
});
