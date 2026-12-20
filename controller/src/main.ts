import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { openLive } from "./cloud.ts";
import { Controller, help } from "./controller.ts";
import { speedLimits } from "./motion.ts";
import { address, listen, removeAbandoned } from "./socket.ts";

function print(result: unknown) {
  console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
}

async function main() {
  const { values, positionals } = parseArgs({
    options: {
      live: { type: "boolean" },
      socket: { type: "boolean" },
      robot: { type: "string" },
      arm: { type: "string" },
      speed: { type: "string", default: "1" },
      model: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
  });
  if (values.help) {
    console.log(
      `node src/main.ts [--socket] [--speed 1] [--model NAME] ["dry-run phrase"]
node src/main.ts --live --robot ID_OR_ALIAS [--arm ROLE] [--socket] [--speed 1]
--socket accepts local commands from node src/send.ts in the same mode.
--speed scales the joint and claw caps by 0.25–1.5. Default is 1.
` + help,
    );
    return;
  }
  if (values.live && (!values.robot?.trim() || !process.stdin.isTTY || positionals.length))
    throw new Error(
      "Live mode needs an interactive operator terminal and explicit --robot. No startup motions.",
    );
  const limits = speedLimits(Number(values.speed));
  const cloud = values.live ? await openLive(values.robot!, values.arm, limits) : undefined;
  const live = cloud?.arm;
  const control = new Controller(limits, live, values.model);
  if (positionals.length) {
    print(await control.command(positionals.join(" ")));
    return;
  }
  let stopSharing: (() => void) | undefined;
  try {
    if (values.socket) {
      await removeAbandoned(address(!live));
      stopSharing = await listen(address(Boolean(live)), async (command) => {
        // Dashboards ask for this every few seconds. Keep it out of the terminal.
        if (command === "commands") return control.command(command, true);
        console.log("[local client]", JSON.stringify(command));
        const result = await control.command(command, true);
        print(result);
        return result;
      });
      console.log("Local command socket enabled for this user.");
    }
    if (cloud) {
      console.log("LIVE", cloud.name);
      console.log(
        "Check all paths, support at rest, claw clearance and power cutoff. Keep people clear.",
      );
      console.log("Type enable only while supervising. Use park or release supported before quit.");
      console.log("Speed limits in degrees/s", {
        arm: 8 * Number(values.speed),
        claw: 30 * Number(values.speed),
      });
      print(cloud.arm.status());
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
          if (live?.powered || live?.occupied)
            throw new Error("Wait for idle, then park or release supported before leaving.");
          end();
        } else if (line.trim()) print(await control.command(line));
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
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", end);
    process.off("SIGHUP", end);
  } finally {
    stopSharing?.();
    if (live?.powered) {
      console.error(
        "Operator terminal lost. Requesting stop. Arm may remain powered. Inspect and safely disable with RUA.",
      );
      process.exitCode = 1;
    }
    await live?.close();
  }
}
main().catch((error) => {
  console.error(String(error));
  process.exitCode = 1;
});
