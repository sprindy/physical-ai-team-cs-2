#!/usr/bin/env node
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { networkInterfaces } from "node:os";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { createApp } from "./lib/app.mjs";
import { openArm } from "./lib/arm.mjs";
import { createCommands } from "./lib/commands.mjs";
import { createCameraHub, createRobotFeed, REFRESH_MS } from "./lib/feeds.mjs";
import { createMissions, MISSIONS } from "./lib/missions.mjs";
import { createInterpreter } from "./lib/voice.mjs";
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
  --arm <role>           Which arm to open, if the robot has several
  --controller-api <url> Use a controller that is already running, in place of
                         opening the arm from here (CONTROLLER_API). It is
                         started with npm run live, on http://127.0.0.1:8796
  --setup <file>         What the arm was taught. Default: ../tasks/setup.json
  --no-local-control     Ask for the control key on this computer too. Use it
                         behind a proxy that passes requests on as localhost
  --voice-model <name>   Local Ollama model that works out spoken commands the
                         dashboard doesn't know the words of (VOICE_MODEL).
                         Default: qwen3.5:4b. Use "off" for known words only
  --refresh <seconds>    How often to ask RUA for readings and pictures
                         (REFRESH_SECONDS). Default: ${REFRESH_MS / 1000}. Raise it if RUA
                         answers that there are too many requests
  --help                 Show this help

Signs in with RUA_API_TOKEN if set, otherwise with your saved rua CLI login.
The dashboard opens the arm itself with that login, and the Mission tab turns
the motors on and off. CONTROLLER_KEY, if set, is the control key the task
terminal uses to teach the arm. Otherwise a new one is printed at each start.
With --controller-api, missions need that controller's control key instead:
set CONTROLLER_KEY to it, or paste it into the tab.`;

/**
 * Closes the connection that `rua connect` keeps open on this computer, if
 * there is one. RUA lets one client hold the robot, and the missions need it.
 * Returns whether one was closed.
 */
async function disconnectCli(apiUrl, robot) {
  const { stdout } = await promisify(execFile)(
    "rua",
    ["disconnect", "--api-url", apiUrl, "--robot", robot],
    { timeout: 15_000 },
  );
  return JSON.parse(stdout).disconnected === true;
}

async function main() {
  const { values } = parseArgs({
    allowNegative: true,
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
      "controller-api": { type: "string", default: process.env.CONTROLLER_API },
      arm: { type: "string" },
      setup: { type: "string" },
      "local-control": { type: "boolean", default: true },
      "voice-model": { type: "string", default: process.env.VOICE_MODEL || "qwen3.5:4b" },
      refresh: { type: "string", default: process.env.REFRESH_SECONDS || String(REFRESH_MS / 1000) },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) return console.log(HELP);

  const refreshMs = Number(values.refresh) * 1000;
  if (!(refreshMs >= 1_000 && refreshMs <= 60_000))
    throw new Error("--refresh must be 1 to 60 seconds.");
  const apiUrl = values["api-url"];
  const api = createApi({ apiUrl, getToken: createCredentials({ apiUrl }) });
  const robot = await waitForRobot(api, values.robot, {
    onRetry: (error) => console.error(`${error.message} Retrying.`),
  });
  const feed = createRobotFeed({ api, robot, refreshMs });
  const cameras = createCameraHub({ api, root: feed.root, refreshMs });
  const { host, key } = values;
  // An empty key, as from an unset shell variable, would let everyone in.
  const controlKey =
    values["control-key"] || randomBytes(12).toString("base64url");
  const localOnly = isLoopback(host);
  const commands = createCommands({ directory: values.controller });
  const controllerKey = process.env.CONTROLLER_KEY?.trim() ?? "";
  // Unless told to use a controller that is already running, open the arm here.
  let arm = null;
  if (!values["controller-api"])
    try {
      arm = await openArm({ robot: robot.id, arm: values.arm, controlKey: controllerKey, log: console.log });
      console.log(`Opened the arm: ${arm.name}. Its motors are switched from the Mission tab.`);
      // The task terminal teaches the arm through the same controller.
      console.log(
        `To teach it, in tasks/: ${controllerKey ? "use the same CONTROLLER_KEY" : `export CONTROLLER_KEY=${arm.keys.control}`}${
          arm.isUsualPort ? "" : `, and add --api ${arm.url}`
        }`,
      );
    } catch (error) {
      console.error(`Couldn't open the arm from here. ${error.message}`);
      console.error("Missions will look for a controller started with npm run live instead.");
    }
  const missions = createMissions({
    api,
    robot,
    listCameras: feed.cameras,
    tableMm: feed.tableHeight,
    releaseArm: () => disconnectCli(apiUrl, robot.id),
    controllerUrl: arm?.url ?? (values["controller-api"] ?? "http://127.0.0.1:8796").replace(/\/+$/, ""),
    controllerKey: arm?.keys.control ?? controllerKey,
    operatorKey: arm?.keys.operator,
    setupFile: values.setup,
    log: console.log,
  });

  const localControl = values["local-control"];
  const voice = createInterpreter({
    missions: MISSIONS,
    model: values["voice-model"] === "off" ? "" : values["voice-model"],
  });
  const app = createApp({ feed, cameras, commands, missions, voice, controlKey, key, localOnly, localControl });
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
    console.log(
      localControl
        ? `  This computer, control: ${link("localhost", view)}`
        : `  Watch, this computer:   ${link("localhost", view)}`,
    );
    if (!localOnly)
      for (const name of hosts)
        console.log(`  Watch, share this:      ${link(name, view)}`);
    if (!localControl) console.log(`  Control, this computer: ${link("localhost", control)}`);
    if (!localOnly)
      for (const name of hosts)
        console.log(`  Control, other devices: ${link(name, control)}`);
    console.log("Control links can move the arm. Give them only to people you trust.");
    void voice.status().then(({ model, ready, problem }) =>
      console.log(
        ready
          ? `Voice commands: known words, and ${model} through Ollama for the rest.`
          : `Voice commands: known words only. ${model ? problem : "No model is set."}`,
      ),
    );
    if (!arm)
      console.log(
        controllerKey
          ? "Missions use the control key in CONTROLLER_KEY."
          : "Missions need the controller's control key. Paste it into the Mission tab, or set CONTROLLER_KEY.",
      );
    if (!key && !localOnly)
      console.log("Anyone on this network can watch, including the camera.");
  });
  // A mission left running would keep moving the arm with nobody able to follow it.
  // Leaving doesn't turn the motors off: that needs the arm parked first.
  const leave = (code) => {
    if (arm?.isPowered())
      console.error("The motors may still be on. Start the dashboard again and park the arm, or use: rua disable");
    void missions
      .close()
      .then(() => arm?.close())
      .catch(() => {})
      .finally(() => process.exit(code));
  };
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => leave(0));
  // In Node.js 24, fetch sets a socket option on a connection the other side has
  // already reset, and throws outside the request. The request still fails as it
  // should, so that one error must not end the dashboard in the middle of a
  // mission. Anything else ends it as before, after stopping the mission.
  process.on("uncaughtException", (error) => {
    if (error?.syscall === "setTypeOfService")
      return console.error("A connection was reset as it opened. Carrying on.");
    console.error(error);
    leave(1);
  });
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
