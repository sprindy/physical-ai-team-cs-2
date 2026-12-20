// Talks to the RUA API. This module only ever sends GET requests. Anything that
// moves the arm goes through the controller instead, in commands.mjs.
import { execFile } from "node:child_process";
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

// Node gives each address 250 ms to connect, which crowded Wi-Fi often misses.
setDefaultAutoSelectFamilyAttemptTimeout(2_000);

const RUA_RELEASE = "0.3.0"; // The release whose HTTP contract this client follows.
const TOKEN_PATTERN = /^[A-Za-z0-9._~+/-]+=*$/;
const REFRESH_EARLY_MS = 60_000;
const REREAD_AFTER_MS = 5_000;
const PAUSE_MS = 5_000; // RUA counts each network's requests over about this long.
const LONGEST_PAUSE_MS = 60_000;
const LIMITED =
  "RUA is limiting requests from this network. The dashboard is waiting before it asks again.";

export class UpstreamError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function isLoopback(hostname) {
  return ["localhost", "127.0.0.1", "[::1]", "::1"].includes(hostname);
}

async function readCliToken(apiUrl) {
  let stdout;
  try {
    ({ stdout } = await promisify(execFile)(
      "rua",
      ["auth", "token", "--api-url", apiUrl],
      { timeout: 20_000 },
    ));
  } catch (error) {
    if (error.code === "ENOENT")
      throw new UpstreamError(
        401,
        "The rua CLI isn't installed. Install it, or set RUA_API_TOKEN.",
      );
    // The CLI also fails without a network, so this one is worth retrying.
    throw new UpstreamError(
      0,
      "Couldn't sign in to RUA. Check the network, or run: rua auth login",
    );
  }
  const { access_token: token, expires_at: expiresAt } = JSON.parse(stdout);
  return { token, expiresAt: expiresAt * 1000 };
}

/**
 * Returns `getToken(rejected?)`. Pass a token the API refused to force a new one.
 * CLI tokens last minutes, so they are refreshed early and shared by all callers.
 */
export function createCredentials({
  apiUrl,
  env = process.env,
  readToken = readCliToken,
  now = Date.now,
}) {
  const { protocol, hostname } = new URL(apiUrl);
  if (protocol !== "https:" && !isLoopback(hostname))
    throw new Error("The API URL must use https unless it is on this computer.");
  if (env.RUA_API_TOKEN) {
    if (!TOKEN_PATTERN.test(env.RUA_API_TOKEN))
      throw new Error("RUA_API_TOKEN is not a valid bearer token.");
    return async () => env.RUA_API_TOKEN;
  }
  if (isLoopback(hostname)) return async () => null;

  let cached = null;
  let failure = null;
  let pending = null;
  let rereadAt = 0;

  function refresh() {
    pending ??= readToken(apiUrl)
      .then(
        (next) => {
          if (!TOKEN_PATTERN.test(next.token ?? ""))
            throw new UpstreamError(401, "The rua CLI returned an invalid token.");
          cached = next;
          failure = null;
        },
      )
      .catch((error) => {
        failure = error;
      })
      .finally(() => {
        rereadAt = now() + REREAD_AFTER_MS;
        pending = null;
      });
    return pending;
  }

  return async function getToken(rejected) {
    if (cached && cached.token === rejected) cached = null;
    const waiting = now() < rereadAt;
    if (cached && cached.expiresAt > now()) {
      // Keep using a valid token while its replacement is on the way.
      if (!waiting && cached.expiresAt - REFRESH_EARLY_MS <= now())
        void refresh();
      return cached.token;
    }
    if (failure && waiting) throw failure;
    await refresh();
    if (cached && cached.expiresAt > now()) return cached.token;
    throw failure ?? new UpstreamError(401, "The rua CLI returned an expired token.");
  };
}

async function explain(response) {
  if (response.status === 401)
    return "RUA rejected the sign-in. Run: rua auth login";
  const body = await response.text().catch(() => "");
  try {
    const { detail } = JSON.parse(body);
    if (typeof detail === "string") return detail;
  } catch {}
  return `RUA answered with HTTP ${response.status}.`;
}

/**
 * RUA allows each network only so many requests at once and in a few seconds,
 * and a station on a small computer answers slowly. So at most `parallel`
 * requests are on their way at a time, and after a refusal for too many,
 * nothing is sent for a while, longer each time it happens again.
 */
export function createApi({ apiUrl, getToken, parallel = 2, pauseMs: firstPauseMs = PAUSE_MS }) {
  const { origin } = new URL(apiUrl);
  const waiting = [];
  let onTheWay = 0;
  let pauseMs = 0;
  let pausedUntil = 0;

  async function takeTurn() {
    if (onTheWay < parallel) onTheWay++;
    else await new Promise((resolve) => waiting.push(resolve));
  }
  function endTurn() {
    if (waiting.length) waiting.shift()();
    else onTheWay--;
  }
  const checkPause = () => {
    if (performance.now() < pausedUntil) throw new UpstreamError(429, LIMITED);
  };

  async function send(path, timeoutMs, token) {
    const headers = { "x-rua-client-version": RUA_RELEASE };
    if (token) headers.authorization = `Bearer ${token}`;
    try {
      return await fetch(origin + path, {
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new UpstreamError(
        0,
        error.name === "TimeoutError"
          ? "RUA took too long to answer."
          : `Couldn't reach the RUA service (${error.cause?.code ?? error.message}).`,
      );
    }
  }

  async function get(path, { timeoutMs = 8_000 } = {}) {
    checkPause();
    await takeTurn();
    try {
      checkPause(); // It may have started while this waited for its turn.
      const token = await getToken();
      let response = await send(path, timeoutMs, token);
      if (response.status === 401 && token) {
        await response.body?.cancel();
        response = await send(path, timeoutMs, await getToken(token));
      }
      if (response.status === 429) {
        await response.body?.cancel();
        pauseMs = Math.min(LONGEST_PAUSE_MS, Math.max(firstPauseMs, pauseMs * 2));
        pausedUntil = performance.now() + pauseMs;
        throw new UpstreamError(429, LIMITED);
      }
      if (!response.ok)
        throw new UpstreamError(response.status, await explain(response));
      pauseMs = 0;
      // The answer counts as on its way until all of it is here.
      return new Response(await response.arrayBuffer(), {
        status: response.status,
        headers: response.headers,
      });
    } catch (error) {
      if (error instanceof UpstreamError) throw error;
      throw new UpstreamError(0, "RUA's answer was cut off.");
    } finally {
      endTurn();
    }
  }

  async function json(path) {
    const response = await get(path);
    try {
      return await response.json();
    } catch {
      throw new UpstreamError(0, "RUA's answer was cut off.");
    }
  }

  return { get, json };
}

/** Picks a robot by ID, alias or location, or the only one available. */
export async function findRobot(api, wanted) {
  const robots = await api.json("/v1/robots");
  const matches = wanted
    ? robots.filter((robot) =>
        [robot.id, robot.alias, robot.location_name].includes(wanted),
      )
    : robots;
  if (matches.length === 1) return matches[0];
  const listing = robots
    .map((robot) => `  ${robot.id}  ${robot.alias ?? robot.location_name ?? ""}`)
    .join("\n");
  if (robots.length === 0)
    throw new Error("No robots are assigned to this account.");
  throw new Error(
    `${wanted ? `"${wanted}" matches ${matches.length} robots` : "Several robots are available"}. Pass --robot with one of these IDs:\n${listing}`,
  );
}

/** Like `findRobot`, but waits out network trouble and server outages. */
export async function waitForRobot(api, wanted, { onRetry, retryMs = 2_000 }) {
  for (;;) {
    try {
      return await findRobot(api, wanted);
    } catch (error) {
      const temporary =
        error instanceof UpstreamError &&
        (error.status === 0 || error.status === 429 || error.status >= 500);
      if (!temporary) throw error;
      onRetry(error);
      await sleep(retryMs);
    }
  }
}
