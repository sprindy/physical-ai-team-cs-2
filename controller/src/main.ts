import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { openLive } from "./cloud.ts";
import { Controller, help } from "./controller.ts";
import { messageOf } from "./errors.ts";
import { createApi, readKeys } from "./http.ts";
import { degrees, maxArmSpeed, startupLimits } from "./motion.ts";
import { address, listen, removeAbandoned } from "./socket.ts";

function print(result: unknown) {
  console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
}

async function main() {
  const { values, positionals } = parseArgs({
    options: {
      live: { type: "boolean" },
      socket: { type: "boolean" },
      api: { type: "boolean" },
      port: { type: "string", default: "8796" },
      robot: { type: "string" },
      arm: { type: "string" },
      speed: { type: "string" },
      fast: { type: "boolean" },
      model: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
  });
  if (values.help) {
    console.log(
      `node src/main.ts [--socket] [--api] [--speed 1 | --fast] [--model NAME] ["dry-run phrase"]
node src/main.ts --live [--robot ID_OR_ALIAS] [--arm ROLE] [--socket] [--api] [--speed 1 | --fast]
--robot defaults to the only robot assigned to you.
--socket accepts local commands from node src/send.ts in the same mode.
--api serves HTTP on 127.0.0.1, port 8796 or --port.
--fast sets the arm to 12°/s and keeps the claw at 30°/s. Use without --speed.
--speed scales the joint and claw caps by 0.25–1.5. Default is 1.
` + help,
    );
    return;
  }
  if (values.live && (!process.stdin.isTTY || positionals.length))
    throw new Error("Live mode needs an interactive operator terminal. No startup motions.");
  const limits = startupLimits(values.speed, values.fast);
  if (positionals.length) {
    print(await new Controller(limits).command(positionals.join(" ")));
    return;
  }
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("--port must be 0 to 65535.");

  const keys = values.api ? readKeys(process.env) : undefined;
  const api =
    keys &&
    createApi({
      mode: values.live ? "live" : "dry",
      keys: { control: keys.control.key, operator: keys.operator.key },
      log: console.log,
    });
  let live: Awaited<ReturnType<typeof openLive>>["arm"] | undefined;
  let stopSharing: (() => void) | undefined;
  try {
    const apiPort = await api?.listen(port);
    const cloud = values.live
      ? await openLive(values.robot, values.arm, limits, (text) => console.log(text))
      : undefined;
    live = cloud?.arm;
    const control = new Controller(limits, live, values.model);
    api?.attach(control);
    if (values.socket) {
      await removeAbandoned(address(!live));
      stopSharing = await listen(address(Boolean(live)), async (command, expires) => {
        // Dashboards ask for this every few seconds. Keep it out of the terminal.
        if (command === "commands") return control.command(command);
        console.log("[local client]", JSON.stringify(command));
        try {
          const result = await control.command(command, { expires });
          print(result);
          return result;
        } catch (error) {
          console.error("[local client]", String(error));
          throw error;
        }
      });
      console.log("Local command socket enabled for this user.");
    }
    if (keys) {
      const show = ({ key, generated }: typeof keys.control, name: string) =>
        generated ? key : `from ${name}`;
      console.log(`HTTP API        http://127.0.0.1:${apiPort}/v1/state`);
      console.log(`Control key     ${show(keys.control, "CONTROLLER_KEY")}`);
      console.log(`Operator key    ${show(keys.operator, "CONTROLLER_OPERATOR_KEY")}`);
      console.log("The operator key also enables, resumes and parks. Don't give it to agents.");
    }
    if (cloud) {
      console.log("LIVE", cloud.name);
      console.log(
        "Check all paths, support at rest, claw clearance and power cutoff. Keep people clear.",
      );
      console.log("Type enable only while supervising. Use park or release supported before quit.");
      console.log("Speed limits in degrees/s", {
        arm: degrees(limits.arm),
        claw: degrees(limits.claw),
        ...(api ? { "arm, if an API move asks": maxArmSpeed } : {}),
      });
      print(cloud.arm.snapshot());
    } else console.log("DRY RUN   No device or cloud access. Example poses only.");
    console.log(help);
    const term = createInterface({
      input: process.stdin,
      output: process.stdout,
      prompt: live ? "live > " : "dry > ",
    });
    let ending = false;
    function end() {
      if (ending) return;
      ending = true;
      term.close();
    }
    async function handle(line: string) {
      if (ending) return;
      try {
        if (["quit", "exit", "disconnect"].includes(line.trim().toLowerCase())) {
          if (live?.inUse)
            throw new Error("Wait for idle, then park or release supported before leaving.");
          if (live?.power === "on")
            console.log("The motors are still on. Leaving them on, because someone else may be using the arm.");
          end();
        } else if (line.trim()) print(await control.operator(line));
      } catch (error) {
        console.error(String(error));
      }
      if (!ending && process.stdin.isTTY) term.prompt();
    }
    const interrupt = () => {
      void handle("stop");
    };
    term.on("SIGINT", interrupt);
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", end);
    process.on("SIGHUP", end);
    term.on("line", (line) => {
      void handle(line);
    });
    if (process.stdin.isTTY) term.prompt();
    await new Promise<void>((resolve) => term.once("close", resolve));
    ending = true;
    // The signal handlers stay, so that a second signal can't end the process before
    // RUA has the stop sent below.
    // A program that started this may keep its end open, which would keep us running.
    process.stdin.destroy();
  } finally {
    stopSharing?.();
    api?.close();
    if (live?.inUse) {
      console.error(
        "Operator terminal lost. Requesting stop. Arm may remain powered. Inspect and safely disable with RUA.",
      );
      process.exitCode = 1;
    }
    await live?.close();
  }
}
main().catch((error) => {
  console.error(messageOf(error));
  process.exitCode = 1;
});
