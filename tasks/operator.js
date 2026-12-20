import { createInterface } from "node:readline/promises";
import { connectArm } from "./arm.js";
import { TaskError } from "./errors.js";
import { readSetup, setupPath } from "./setup.js";
import { openCameras, stillCamera } from "./vision.js";

// Shared by the task and command terminals. Only the operator controls power.
export async function openOperator(values) {
  const { live, setup: setupFile = setupPath } = values;
  const say = (text) => console.error(text);
  if (live && !process.stdin.isTTY)
    throw new TaskError("usage", "Live tasks need a terminal with someone watching the arm.");
  const minutes = Number(values.minutes ?? 5);
  if (!Number.isFinite(minutes) || minutes <= 0)
    throw new TaskError("usage", "--minutes must be a finite number above 0.");
  const key = process.env.CONTROLLER_KEY;
  if (!key) throw new TaskError("usage", "Set CONTROLLER_KEY to the key the controller uses.");

  const arm = connectArm({ url: values.api, key, mode: live ? "live" : "dry" });
  const setup = await readSetup(setupFile);
  const { robot } = await arm.state();
  const cameras = live
    ? await openCameras({ robot, wristName: values.wrist })
    : await stillCamera(values.image);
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
  const yes = async (question) => /^(y|yes)$/i.test((await ask(question + " (y/N) ")).trim());
  return { arm, cameras, setup, signal: stopping.signal, minutes, robot, say, ask, yes };
}
