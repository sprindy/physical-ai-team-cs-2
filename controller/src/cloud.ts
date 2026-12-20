import { execFile } from "node:child_process";
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { promisify } from "node:util";
import { createRuaApi, parseRobotSelection, type RobotSchemaType } from "hebbian-rua";
import { messageOf } from "./errors.ts";
import { LiveArm } from "./live.ts";
import type { Limits } from "./motion.ts";

// Node gives each address 250 ms to connect, which crowded Wi-Fi often misses.
setDefaultAutoSelectFamilyAttemptTimeout(2000);

type Token = { access_token: string; expires_at: number };
// The CLI returns the same token until a minute before it expires.
const renewEarly = 59_000;
const renewAgain = 10_000;

async function readToken(url: string): Promise<Token> {
  try {
    const { stdout } = await promisify(execFile)("rua", ["auth", "token", "--api-url", url], {
      timeout: 10000,
    });
    const token = JSON.parse(stdout);
    if (!token.access_token || !Number.isFinite(token.expires_at)) throw new Error();
    return token;
  } catch {
    throw new Error("Run rua auth login in your terminal or provide RUA_API_TOKEN for this API.");
  }
}

/**
 * Keeps the CLI's login at hand and renews it in the background, so that a stop
 * never has to wait for the CLI.
 */
export function savedLogin(url: string, read = readToken) {
  let saved: Token | undefined;
  let renewing: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  const left = () => (saved ? saved.expires_at * 1000 - Date.now() : 0);
  function renew() {
    renewing ??= read(url)
      .then((token) => {
        saved = token;
      })
      .finally(() => {
        renewing = undefined;
        clearTimeout(timer);
        const next = Math.min(2 ** 31 - 1, Math.max(renewAgain, left() - renewEarly));
        timer = setTimeout(() => void renew().catch(() => undefined), next).unref();
      });
    return renewing;
  }
  return {
    left,
    async token() {
      if (left() < 5_000) await renew();
      return saved!.access_token;
    },
  };
}

export function selectArm(robot: RobotSchemaType, requested?: string) {
  const arms = robot.arms.filter((a) => !requested || a.role === requested || a.name === requested);
  if (arms.length !== 1)
    throw new Error("Choose one --arm from " + robot.arms.map((a) => a.role).join(", "));
  return arms[0];
}

/** Opens a robot by name, or the only one assigned to this account. */
export async function openLive(
  robotName: string | undefined,
  requested: string | undefined,
  limits: Limits,
  notice: (text: string) => void,
) {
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
  if (process.env.RUA_API_TOKEN)
    notice("Using RUA_API_TOKEN. It can't be renewed here, so the arm is unreachable once it expires.");
  const login = process.env.RUA_API_TOKEN || local ? undefined : savedLogin(url.origin);
  const bearerToken = process.env.RUA_API_TOKEN || login?.token;
  const api = createRuaApi(url.origin, { bearerToken, telemetry: false });
  const robot = await api.findRobot(parseRobotSelection(robotName));
  if (!robot.can_control)
    throw new Error("This credential has no control access for the selected robot.");
  const selected = selectArm(robot, requested);
  const client = api.openRobot(robot.id);
  // A robot that is busy, faulted or offline still needs stop and park to work.
  if (!["disabled", "ready"].includes(robot.readiness))
    notice(`RUA reports the robot as ${robot.readiness}.`);
  try {
    await client.waitUntilConnected();
  } catch (error) {
    notice(`Not connected to the robot yet, still trying. ${messageOf(error)}`);
  }
  const lookup = () => api.getRobot(robot.id);
  return {
    arm: new LiveArm(client, robot.id, selected, limits, { notice, lookup, signedInFor: login?.left }),
    name: [robot.location_name, robot.id, selected.name, "role", selected.role].join(" "),
  };
}
