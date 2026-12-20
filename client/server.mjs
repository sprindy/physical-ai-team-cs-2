#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { networkInterfaces } from "node:os";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createApp } from "./lib/app.mjs";
import { createCommands } from "./lib/commands.mjs";
import { createCameraHub, createRobotFeed } from "./lib/feeds.mjs";
import { createMissions } from "./lib/missions.mjs";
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
  --controller-api <url> The controller's HTTP API, which missions move the arm
                         through (CONTROLLER_API). Default: http://127.0.0.1:8796
  --setup <file>         What the arm was taught. Default: ../tasks/setup.json
  --help                 Show this help

Signs in with RUA_API_TOKEN if set, otherwise with your saved rua CLI login.
Missions also need the controller's control key. Set CONTROLLER_KEY to it, or
paste it into the Mission tab.`;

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
      "controller-api": {
        type: "string",
        default: process.env.CONTROLLER_API || "http://127.0.0.1:8796",
      },
      setup: { type: "string" },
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
  const controllerKey = process.env.CONTROLLER_KEY?.trim() ?? "";
  const missions = createMissions({
    api,
    robot,
    controllerUrl: values["controller-api"].replace(/\/+$/, ""),
    controllerKey,
    setupFile: values.setup,
    log: console.log,
  });

  const app = createApp({ feed, cameras, commands, missions, controlKey, key, localOnly });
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
    console.log(
      controllerKey
        ? "Missions use the control key in CONTROLLER_KEY."
        : "Missions need the controller's control key. Paste it into the Mission tab, or set CONTROLLER_KEY.",
    );
    if (!key && !localOnly)
      console.log("Anyone on this network can watch, including the camera.");
  });
  // A mission left running would keep moving the arm with nobody able to follow it.
  for (const signal of ["SIGINT", "SIGTERM"])
    process.once(signal, () => void missions.close().finally(() => process.exit(0)));
  // In Node.js 24, fetch sets a socket option on a connection the other side has
  // already reset, and throws outside the request. The request still fails as it
  // should, so that one error must not end the dashboard in the middle of a
  // mission. Anything else ends it as before, after stopping the mission.
  process.on("uncaughtException", (error) => {
    if (error?.syscall === "setTypeOfService")
      return console.error("A connection was reset as it opened. Carrying on.");
    console.error(error);
    void missions.close().finally(() => process.exit(1));
  });
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
