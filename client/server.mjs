#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { networkInterfaces } from "node:os";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createApp } from "./lib/app.mjs";
import { createCommands } from "./lib/commands.mjs";
import { createCameraHub, createRobotFeed } from "./lib/feeds.mjs";
import { createApi, createCredentials, isLoopback, waitForRobot } from "./lib/upstream.mjs";

const HELP = `Web dashboard for a RUA robot. Anyone with the link can watch.
Only people with the control link can send commands.

Usage: node server.mjs [options]

  --robot <name>         Robot ID, alias or location (RUA_ROBOT). Default: your only robot
  --api-url <url>        RUA API (RUA_API_URL). Default: https://api.hebbianrobotics.com
  --port <number>        Port to listen on (PORT). Default: 8795
  --host <address>       Address to listen on (HOST). Default: 0.0.0.0, the whole network.
                         Use 127.0.0.1 to keep it on this computer
  --key <text>           Only let in people whose link has this key (VIEW_KEY)
  --control-key <text>   Key for the control link (CONTROL_KEY). Default: a new one each start
  --controller <folder>  Arm controller to send commands to. Default: ../controller
  --help                 Show this help

Signs in with RUA_API_TOKEN if set, otherwise with your saved rua CLI login.`;

async function main() {
  const { values } = parseArgs({
    options: {
      robot: { type: "string", default: process.env.RUA_ROBOT },
      "api-url": {
        type: "string",
        default: process.env.RUA_API_URL || "https://api.hebbianrobotics.com",
      },
      port: { type: "string", default: process.env.PORT || "8795" },
      host: { type: "string", default: process.env.HOST || "0.0.0.0" },
      key: { type: "string", default: process.env.VIEW_KEY },
      "control-key": { type: "string", default: process.env.CONTROL_KEY },
      controller: {
        type: "string",
        default: fileURLToPath(new URL("../controller", import.meta.url)),
      },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) return console.log(HELP);

  const apiUrl = values["api-url"];
  const api = createApi({ apiUrl, getToken: createCredentials({ apiUrl }) });
  const robot = await waitForRobot(api, values.robot, {
    onRetry: (error) => console.error(`${error.message} Retrying.`),
  });
  const feed = createRobotFeed({ api, robot });
  const cameras = createCameraHub({ api, root: feed.root });
  const { host, key } = values;
  // An empty key, as from an unset shell variable, would let everyone in.
  const controlKey =
    values["control-key"] || randomBytes(12).toString("base64url");
  const localOnly = isLoopback(host);
  const commands = createCommands({ directory: values.controller });

  const app = createApp({ feed, cameras, commands, controlKey, key, localOnly });
  app.on("error", (error) => {
    console.error(
      error.code === "EADDRINUSE"
        ? `Port ${values.port} is in use. Pass --port with another number.`
        : error.message,
    );
    process.exit(1);
  });
  app.listen(Number(values.port), host, () => {
    const { port } = app.address();
    const hosts = Object.values(networkInterfaces())
      .flat()
      .filter(({ family, internal }) => family === "IPv4" && !internal)
      .map(({ address }) => address);
    const link = (name, keys) => {
      const fragment = new URLSearchParams(keys).toString();
      return `http://${name}:${port}/${fragment && `#${fragment}`}`;
    };
    const view = key ? { key } : {};
    const control = { ...view, control: controlKey };
    console.log(`Watching ${robot.alias ?? robot.location_name ?? robot.id}`);
    console.log(`  Watch, this computer:   ${link("localhost", view)}`);
    if (!localOnly)
      for (const name of hosts)
        console.log(`  Watch, share this:      ${link(name, view)}`);
    console.log(`  Control, this computer: ${link("localhost", control)}`);
    if (!localOnly)
      for (const name of hosts)
        console.log(`  Control, other devices: ${link(name, control)}`);
    console.log("Control links can move the arm. Give them only to people you trust.");
    if (!key && !localOnly)
      console.log("Anyone on this network can watch, including the camera.");
  });
  for (const signal of ["SIGINT", "SIGTERM"])
    process.once(signal, () => process.exit(0));
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
