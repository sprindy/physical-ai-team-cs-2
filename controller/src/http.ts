import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { check, checkActions, describe } from "./actions.ts";
import { notLate } from "./arm.ts";
import { isStop, parseCommands } from "./commands.ts";
import type { Controller } from "./controller.ts";
import { ArmError, messageOf, type Code } from "./errors.ts";
import { degrees, maxArmSpeed } from "./motion.ts";
import { explain, Requests } from "./requests.ts";

// The same arm as the terminal and the socket, for the dashboard's server, agents
// and apps on this computer. Nothing here talks to RUA or decides what is safe.
export type ApiMode = "live" | "dry";
export type Keys = { control: string; operator: string };

const maxBody = 4 * 1024;
const maxUnsent = 64 * 1024;
const maxListeners = 16; // Open event streams, and separately requests waiting for a result.
const longestWait = 30;
const furthestExpiry = 10_000;
const updateEvery = 200;
const heartbeatEvery = 15_000;

const statuses: Record<Code, number> = {
  invalid: 400,
  forbidden: 403,
  not_found: 404,
  not_allowed: 405,
  busy: 409,
  off: 409,
  paused: 409,
  conflict: 409,
  expired: 409,
  stopped: 409,
  wrong_mode: 409,
  too_large: 413,
  outside_limits: 422,
  refused: 422,
  limited: 422,
  uncertain: 502,
  unavailable: 503,
  starting: 503,
  too_many: 503,
  stop_unconfirmed: 504,
};

const common = {
  mode: z.enum(["live", "dry"]),
  id: z.string().regex(/^[\w.:-]{1,64}$/, "Use 1 to 64 letters, digits, dots, colons or dashes."),
  expires: z.number(),
};
const moveBody = z
  .strictObject({
    ...common,
    speed: z.number().positive().max(maxArmSpeed).optional(),
    steps: z.unknown().optional(),
    phrase: z.string().optional(),
  })
  .refine(
    ({ steps, phrase }) => (steps === undefined) !== (phrase === undefined),
    "Give either steps or a phrase.",
  );
const powerBody = z.strictObject(common);
const resumeBody = z.strictObject({ ...common, pause: z.string() });

/** Reads the keys, making any that aren't set. An empty one would let anyone in. */
export function readKeys(env: NodeJS.ProcessEnv) {
  const read = (name: string) => {
    const given = env[name]?.trim();
    if (given && given.length < 16) throw new Error(`${name} needs at least 16 characters.`);
    return { key: given || randomBytes(18).toString("base64url"), generated: !given };
  };
  const control = read("CONTROLLER_KEY");
  const operator = read("CONTROLLER_OPERATOR_KEY");
  if (control.key === operator.key)
    throw new Error("CONTROLLER_KEY and CONTROLLER_OPERATOR_KEY must be different.");
  return { control, operator };
}

const digest = (text: string) => createHash("sha256").update(text).digest();
const hasKey = (request: IncomingMessage, header: string, key: string) => {
  const given = request.headers[header];
  return typeof given === "string" && given !== "" && timingSafeEqual(digest(given), digest(key));
};

function send(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  let body = "";
  for await (const chunk of request.setEncoding("utf8")) {
    body += chunk;
    if (body.length > maxBody) throw new ArmError("too_large", "That request is too long.");
  }
  try {
    return JSON.parse(body, (key, value) => {
      if (key === "__proto__") throw new Error(); // Would be dropped without a word later.
      return value;
    });
  } catch {
    throw new ArmError("invalid", "Send one JSON object.");
  }
}

export function createApi({
  mode,
  keys,
  log = () => {},
}: {
  mode: ApiMode;
  keys: Keys;
  log?: (text: string) => void;
}) {
  const requests = new Requests();
  const streams = new Map<ServerResponse, { sent: string; at: number }>();
  let controller: Controller | undefined;
  let waiting = 0;
  let updates: NodeJS.Timeout | undefined;

  function connected() {
    if (!controller) throw new ArmError("starting", "The controller is still starting.");
    return controller;
  }

  function state() {
    const { arm } = connected();
    return {
      mode,
      ...arm.snapshot(),
      speed: { default: degrees(arm.limits.arm), max: maxArmSpeed },
      request: requests.latest,
      now: Date.now(),
    };
  }

  // Browsers add these to requests from other sites, and a site that points its own
  // name at this computer still sends that name.
  function checkOrigin({ headers }: IncomingMessage) {
    const host = headers.host?.replace(/:\d+$/, "") ?? "";
    const site = headers["sec-fetch-site"] ?? "none";
    if (
      !["localhost", "127.0.0.1", "[::1]"].includes(host) ||
      headers.origin !== undefined ||
      !["none", "same-origin"].includes(String(site))
    )
      throw new ArmError("forbidden", "Only programs on this computer can use this API.");
  }

  async function stop(response: ServerResponse) {
    log("[api] stop");
    const message = await connected().stop();
    log(`[api] ${message}`);
    send(response, 200, { mode, message });
  }

  async function start(path: string, request: IncomingMessage, response: ServerResponse) {
    const given = await readBody(request);
    if (isStop((given as { phrase?: unknown } | null)?.phrase)) return stop(response);
    const schema = path === "/v1/moves" ? moveBody : path === "/v1/resume" ? resumeBody : powerBody;
    const body: z.infer<typeof powerBody> & { speed?: number; steps?: unknown; phrase?: string; pause?: string } =
      check<z.infer<typeof powerBody>>(schema, given);
    const { id, expires, speed, pause } = body;
    if (body.mode !== mode)
      throw new ArmError("wrong_mode", `This controller is ${mode}, and the request was for ${body.mode}.`);
    const { arm } = connected();
    const kind = path.slice("/v1/".length);
    const actions =
      kind !== "moves"
        ? []
        : body.phrase === undefined
          ? checkActions(body.steps)
          : parseCommands(body.phrase);
    if (!requests.get(id)) {
      notLate(expires);
      if (expires > Date.now() + furthestExpiry)
        throw new ArmError("invalid", `expires can be at most ${furthestExpiry / 1000} s ahead.`);
      // Someone who gave up doesn't expect the arm to move now. After this computer
      // was asleep, Node sees that they left a moment later than what they sent.
      await sleep(20);
      if (response.destroyed) return;
    }
    const run = (accepted: () => void): Promise<unknown> => {
      const options = { expires, accepted };
      if (kind === "enable") return arm.enable(options);
      if (kind === "park") return arm.park(options);
      if (kind === "resume") return arm.resume({ ...options, pause });
      return connected().move(actions, { ...options, speed });
    };
    const known = requests.get(id);
    const description = kind === "moves" ? describe(actions) : kind;
    const entry = await requests.start(
      {
        id,
        kind: kind === "moves" ? "move" : kind,
        request: description,
        asked: JSON.stringify([kind, actions, speed, pause]),
      },
      run,
    );
    if (!known) {
      log(`[api] ${description}`);
      void requests.get(id)?.finished.then(() => {
        const outcome = entry.error ? `Failed. ${entry.error.message}` : "Done.";
        log(`[api] ${description}: ${outcome}`);
      });
    }
    send(response, 202, { mode, ...entry });
  }

  async function result(id: string, url: URL, response: ServerResponse) {
    const stored = requests.get(id);
    if (!stored)
      throw new ArmError(
        "not_found",
        "No such request. It never ran, or the controller has restarted or forgotten it since. Check the arm.",
        "unknown",
      );
    const seconds = Math.min(longestWait, Number(url.searchParams.get("wait") ?? 0));
    if (stored.entry.state === "running" && seconds > 0) {
      if (waiting >= maxListeners) throw new ArmError("too_many", "Too many requests are waiting.");
      const left = new AbortController();
      const leave = () => left.abort();
      response.once("close", leave);
      waiting++;
      try {
        const timeout = sleep(seconds * 1000, undefined, { signal: left.signal });
        await Promise.race([stored.finished, timeout.catch(() => undefined)]);
      } finally {
        waiting--;
        response.off("close", leave);
        leave();
      }
      if (response.destroyed) return;
    }
    send(response, 200, { mode, ...stored.entry });
  }

  // Every event is the whole state, so a slow reader that misses some loses nothing.
  function update() {
    const { now, feedbackMs, ...rest } = state();
    const current = JSON.stringify(rest);
    for (const [stream, last] of streams) {
      if (stream.writableLength > maxUnsent) continue;
      if (last.sent !== current) {
        stream.write(`event: state\ndata: ${JSON.stringify({ ...rest, feedbackMs, now })}\n\n`);
        streams.set(stream, { sent: current, at: now });
      } else if (now - last.at > heartbeatEvery) {
        stream.write(":\n\n");
        streams.set(stream, { sent: current, at: now });
      }
    }
  }

  function stream(response: ServerResponse) {
    connected();
    if (streams.size >= maxListeners) throw new ArmError("too_many", "Too many open event streams.");
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    streams.set(response, { sent: "", at: 0 });
    response.once("close", () => {
      streams.delete(response);
      if (streams.size) return;
      clearInterval(updates);
      updates = undefined;
    });
    updates ??= setInterval(update, updateEvery);
    update();
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    response.setHeader("x-content-type-options", "nosniff");
    checkOrigin(request);
    const url = new URL(request.url ?? "/", "http://controller");
    const path = url.pathname;
    const operator = hasKey(request, "x-operator-key", keys.operator);
    const control = hasKey(request, "x-control-key", keys.control);
    const needs = (allowed: boolean, header: string) => {
      if (!allowed) throw new ArmError("forbidden", `This needs a valid ${header} header.`);
    };
    const posts = ["/v1/stop", "/v1/moves", "/v1/enable", "/v1/resume", "/v1/park"];
    const reads = ["/v1/state", "/v1/commands", "/v1/events"];
    const id = /^\/v1\/requests\/([\w.:-]{1,64})$/.exec(path)?.[1];
    if (!posts.includes(path) && !reads.includes(path) && !id)
      throw new ArmError("not_found", "Not found.");
    if (request.method !== (posts.includes(path) ? "POST" : "GET"))
      throw new ArmError("not_allowed", "That method isn't supported here.");
    if (path === "/v1/stop") {
      needs(control || operator, "x-control-key or x-operator-key");
      return stop(response);
    }
    if (path === "/v1/moves") {
      needs(control, "x-control-key");
      return start(path, request, response);
    }
    if (posts.includes(path)) {
      needs(operator, "x-operator-key");
      return start(path, request, response);
    }
    if (id) return result(id, url, response);
    if (path === "/v1/events") return stream(response);
    send(response, 200, path === "/v1/state" ? state() : { mode, ...connected().listing() });
  }

  const server = createServer(
    { requestTimeout: 5_000, headersTimeout: 5_000, connectionsCheckingInterval: 1_000 },
    (request, response) => {
      handle(request, response).catch((error) => {
        if (request.method === "POST") log(`[api] ${request.url}: ${messageOf(error)}`);
        if (response.headersSent) return response.destroy();
        const code: Code = error instanceof ArmError ? error.code : "uncertain";
        // The rest of a refused body isn't read, so this connection can't be reused.
        if (!request.complete) response.setHeader("connection", "close");
        send(response, statuses[code], { mode, ...explain(error) });
      });
    },
  );

  return {
    /** Takes the port before the arm is opened, so a second controller fails early. */
    async listen(port: number) {
      server.listen(port, "127.0.0.1");
      try {
        await once(server, "listening");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EADDRINUSE")
          throw new Error(`Port ${port} is in use. Is another controller running? Or pass --port.`);
        throw error;
      }
      const address = server.address();
      return typeof address === "object" && address ? address.port : port;
    },
    attach(ready: Controller) {
      controller = ready;
    },
    close() {
      clearInterval(updates);
      server.close();
      server.closeAllConnections();
    },
  };
}
