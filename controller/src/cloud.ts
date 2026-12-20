import { execFile } from "node:child_process";
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { promisify } from "node:util";
import { createRuaApi, parseRobotSelection, type RobotSchemaType } from "hebbian-rua";
import { LiveArm } from "./live.ts";
import type { Limits } from "./motion.ts";

// Node gives each address 250 ms to connect, which crowded Wi-Fi often misses.
setDefaultAutoSelectFamilyAttemptTimeout(2000);

// Fetch credentials privately once per login lifetime, outside the motion loop.
function savedLogin(url: string) {
  let saved: { access_token: string; expires_at: number } | undefined;
  let refreshing: Promise<string> | undefined;
  async function refresh(): Promise<string> {
    try {
      const { stdout } = await promisify(execFile)("rua", ["auth", "token", "--api-url", url], {
        timeout: 10000,
      });
      const token = JSON.parse(stdout);
      if (!token.access_token || !Number.isFinite(token.expires_at)) throw new Error();
      saved = token;
      return token.access_token;
    } catch {
      throw new Error("Run rua auth login in your terminal or provide RUA_API_TOKEN for this API.");
    }
  }
  return async () => {
    if (saved && saved.expires_at * 1000 > Date.now() + 30000) return saved.access_token;
    refreshing ??= refresh().finally(() => {
      refreshing = undefined;
    });
    return refreshing;
  };
}

export function selectArm(robot: RobotSchemaType, requested?: string) {
  const arms = robot.arms.filter((a) => !requested || a.role === requested || a.name === requested);
  if (arms.length !== 1)
    throw new Error("Choose one --arm from " + robot.arms.map((a) => a.role).join(", "));
  return arms[0];
}

export async function openLive(robotName: string, requested: string | undefined, limits: Limits) {
  const url = new URL(process.env.RUA_API_URL || "https://api.hebbianrobotics.com");
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    throw new Error("RUA_API_URL must be an HTTPS origin or a local server.");
  const bearerToken = process.env.RUA_API_TOKEN || (local ? undefined : savedLogin(url.origin));
  const api = createRuaApi(url.origin, { bearerToken, telemetry: false });
  const robot = await api.findRobot(parseRobotSelection(robotName));
  if (!robot.can_control)
    throw new Error("This credential has no control access for the selected robot.");
  if (robot.reservation === "reserved" || ["busy", "maintenance", "blocked"].includes(robot.readiness))
    throw new Error("The selected robot is unavailable. Check with the operator.");
  const selected = selectArm(robot, requested);
  const client = api.openRobot(robot.id);
  try {
    await client.waitUntilConnected();
    const arm = new LiveArm(client, robot.id, selected, limits);
    return {
      arm,
      name: [robot.location_name, robot.id, selected.name, "role", selected.role].join(" "),
    };
  } catch (error) {
    client.close();
    throw error;
  }
}
