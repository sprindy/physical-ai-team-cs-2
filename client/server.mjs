#!/usr/bin/env node
import { networkInterfaces } from "node:os";
import { parseArgs } from "node:util";
import { createApp } from "./lib/app.mjs";
import { createCameraHub, createRobotFeed } from "./lib/feeds.mjs";
import { createApi, createCredentials, isLoopback, waitForRobot } from "./lib/upstream.mjs";

const HELP = `Read-only web dashboard for a RUA robot. Anyone with the link can watch.

Usage: node server.mjs [options]

  --robot <name>   Robot ID, alias or location (RUA_ROBOT). Default: your only robot
  --api-url <url>  RUA API (RUA_API_URL). Default: https://api.hebbianrobotics.com
  --port <number>  Port to listen on (PORT). Default: 8795
  --host <address> Address to listen on (HOST). Default: 0.0.0.0, the whole network.
                   Use 127.0.0.1 to keep it on this computer
  --key <text>     Only let in people whose link has this key (VIEW_KEY)
  --help           Show this help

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
  const localOnly = isLoopback(host);

  const app = createApp({ feed, cameras, key, localOnly });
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
    const fragment = key ? `#key=${encodeURIComponent(key)}` : "";
    console.log(`Watching ${robot.alias ?? robot.location_name ?? robot.id}`);
    console.log(`  This computer: http://localhost:${port}/${fragment}`);
    if (localOnly) return;
    for (const address of Object.values(networkInterfaces()).flat())
      if (address.family === "IPv4" && !address.internal)
        console.log(`  Share this:    http://${address.address}:${port}/${fragment}`);
    if (!key) console.log("Anyone on this network can see the camera.");
  });
  for (const signal of ["SIGINT", "SIGTERM"])
    process.once(signal, () => process.exit(0));
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
