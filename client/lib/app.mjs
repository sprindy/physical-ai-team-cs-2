// The HTTP side: static files, the live event stream, camera frames, commands
// and missions.
import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { CommandError, isStop } from "./commands.mjs";
import { MissionError } from "./missions.mjs";
import { isLoopback } from "./upstream.mjs";

const FILES = {
  "/camera-fusion/dashboard.js": ["../../camera-fusion/dashboard.js", "text/javascript; charset=utf-8"],
  "/camera-fusion/fusion.js": ["../../camera-fusion/fusion.js", "text/javascript; charset=utf-8"],
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/commands.js": ["commands.js", "text/javascript; charset=utf-8"],
  "/dom.js": ["dom.js", "text/javascript; charset=utf-8"],
  "/mission.js": ["mission.js", "text/javascript; charset=utf-8"],
  "/object-detection/tracking.js": ["../../object-detection/tracking.js", "text/javascript; charset=utf-8"],
  "/object-detection/scene.js": ["../../object-detection/scene.js", "text/javascript; charset=utf-8"],
  "/view.js": ["view.js", "text/javascript; charset=utf-8"],
  "/voice.js": ["voice.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
  "/icon.svg": ["icon.svg", "image/svg+xml"],
};
const PUBLIC = new URL("../public/", import.meta.url);
const MAX_UNSENT_BYTES = 64 * 1024;
const MAX_COMMAND_BYTES = 2 * 1024;
const POSTS = ["/api/commands", "/api/mission", "/api/voice"];

const digest = (text) => createHash("sha256").update(text).digest();
const sameKey = (given, wanted) => timingSafeEqual(digest(given), digest(wanted));

/**
 * Anyone who can reach it can watch, unless `key` is set. Sending a command or
 * running a mission always needs `controlKey`, in a header other websites can't
 * send. `localOnly` refuses other host names, so a website can't read it
 * through DNS rebinding. Without `missions` there is no game loop to run.
 *
 * With `localControl`, a page opened on this computer as localhost needs no
 * key, since the key changes at each start and whoever sits here started it.
 * Another website still can't use that: it can't send the header, and through
 * DNS rebinding it would send its own host name.
 *
 * `voice` works out which mission a spoken or typed phrase asks for. It starts
 * nothing: the page does that, as it would after a click.
 */
export function createApp({
  feed,
  cameras,
  commands,
  missions = null,
  voice = null,
  controlKey,
  key = null,
  localOnly = false,
  localControl = false,
}) {
  const isHere = ({ socket, headers }) =>
    ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(socket.remoteAddress) &&
    isLoopback(headers.host?.replace(/:\d+$/, ""));
  function canSend(request) {
    const given = request.headers["x-control-key"];
    if (given === undefined) return false;
    return sameKey(given, controlKey) || (localControl && isHere(request));
  }

  function refusal(request, url) {
    const sending = request.method === "POST" && POSTS.includes(url.pathname);
    if (request.method !== "GET" && !sending) return [405, "Not supported."];
    const host = request.headers.host?.replace(/:\d+$/, "");
    if (localOnly && !isLoopback(host))
      return [403, "Open this dashboard on localhost."];
    if (
      key &&
      url.pathname.startsWith("/api/") &&
      !sameKey(url.searchParams.get("key") ?? "", key)
    )
      return [401, "This link is missing its access key."];
    if (sending && !canSend(request))
      return [403, "Sending commands needs the control link."];
    return null;
  }

  function sendLive(request, response) {
    // Queued behind another request on its connection, it could never be sent.
    if (!response.socket) return request.socket.destroy();
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    });
    const send = (event, data) => {
      // A slow viewer skips readings instead of falling behind.
      if (event === "telemetry" && response.writableLength > MAX_UNSENT_BYTES)
        return;
      response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const subscriptions = [feed.subscribe(send), commands.subscribe(send)];
    if (missions) subscriptions.push(missions.subscribe(send));
    response.on("close", () => {
      for (const unsubscribe of subscriptions) unsubscribe();
    });
  }

  async function sendFrame(name, url, response) {
    if (!feed.hasCamera(name)) return sendText(response, 404, "No such camera.");
    const closed = new AbortController();
    response.on("close", () => closed.abort());
    const result = await cameras.next(name, url.searchParams.get("after"), {
      signal: closed.signal,
    });
    if (response.destroyed) return;
    if (!result) return response.writeHead(204).end();
    if (result.error) return sendText(response, 503, result.error);
    response.writeHead(200, {
      "content-type": "image/jpeg",
      "content-length": result.frame.jpeg.length,
      "cache-control": "no-store",
      "x-frame-id": result.frame.id,
      ...(Number.isFinite(result.frame.receivedAt)
        ? { "x-frame-age-ms": Math.round(performance.now() - result.frame.receivedAt) }
        : {}),
      ...(/^\d{18,20}$/.test(result.frame.stamp)
        ? { "x-captured-at-unix-ns": result.frame.stamp }
        : {}),
    });
    response.end(result.frame.jpeg);
  }

  /** The JSON object in a request, or null once it has been refused. */
  async function readBody(request, response) {
    let body = "";
    for await (const chunk of request.setEncoding("utf8")) {
      body += chunk;
      if (body.length > MAX_COMMAND_BYTES) {
        sendText(response, 413, "That request is too long.");
        return null;
      }
    }
    return JSON.parse(body) ?? {};
  }

  // A simulated camera answers like a real one, so the page shows both alike.
  async function sendSimulatedFrame(name, url, response) {
    const closed = new AbortController();
    response.on("close", () => closed.abort());
    const frame = await missions.frame(name, url.searchParams.get("after"), {
      signal: closed.signal,
    });
    if (response.destroyed) return;
    if (!frame) return sendText(response, 404, "No simulation is showing.");
    response.writeHead(200, {
      "content-type": "image/jpeg",
      "content-length": frame.jpeg.length,
      "cache-control": "no-store",
      "x-frame-id": frame.id,
      "x-frame-age-ms": 0,
    });
    response.end(frame.jpeg);
  }

  async function runMission(request, response) {
    const wanted = await readBody(request, response);
    if (!wanted) return;
    try {
      if (wanted.action === "start") {
        // As with a command: someone who gave up doesn't expect the arm to move.
        await sleep(20);
        if (response.destroyed) return;
        return sendJson(response, 202, missions.start(wanted));
      }
      if (wanted.action === "answer") return sendJson(response, 200, missions.answer(wanted));
      if (wanted.action === "dismiss") return sendJson(response, 200, missions.dismiss());
      if (wanted.action === "key") return sendJson(response, 200, await missions.setKey(wanted.key));
      if (["enable", "resume", "park"].includes(wanted.action))
        return sendJson(response, 200, await missions.power(wanted.action));
      if (wanted.action === "stop")
        return sendJson(response, 200, await missions.stop("Stopped from the dashboard."));
      sendText(response, 400, "Set action to start, answer, stop, dismiss, key, enable, resume or park.");
    } catch (error) {
      if (!(error instanceof MissionError)) throw error;
      sendText(response, error.status, error.message);
    }
  }

  async function hear(request, response) {
    const wanted = await readBody(request, response);
    if (!wanted) return;
    sendJson(response, 200, await voice.interpret(wanted.text));
  }

  async function runCommand(request, response) {
    const wanted = await readBody(request, response);
    if (!wanted) return;
    // A stop ends the mission too, or its next move would follow the stop. Any
    // other command would move the arm between a mission's own moves.
    if (isStop(wanted.command)) void missions?.stop("Stopped from the Commands tab.");
    else if (missions?.isActive())
      return sendText(response, 409, "A mission is running. Stop it before sending other commands.");
    // Someone who gave up doesn't expect the arm to move now. After this computer
    // was frozen, Node sees that they left a moment later than what they sent.
    if (!isStop(wanted.command)) {
      await sleep(20);
      if (response.destroyed) return;
    }
    let entry;
    try {
      entry = commands.run(wanted);
    } catch (error) {
      if (error instanceof CommandError)
        return sendText(response, 400, error.message);
      throw error;
    }
    sendJson(response, 202, entry);
  }

  function sendJson(response, status, value) {
    response.writeHead(status, {
      "content-type": "application/json",
      "cache-control": "no-store",
    });
    response.end(JSON.stringify(value));
  }

  function sendText(response, status, text) {
    response.writeHead(status, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    });
    response.end(text);
  }

  async function handle(request, response) {
    response.setHeader("x-content-type-options", "nosniff");
    response.setHeader("referrer-policy", "no-referrer");
    response.setHeader(
      "content-security-policy",
      "default-src 'self'; img-src 'self' blob:; frame-ancestors 'none'",
    );
    const url = new URL(request.url, "http://dashboard");
    const refused = refusal(request, url);
    if (refused) return sendText(response, ...refused);
    if (Object.hasOwn(FILES, url.pathname)) {
      const [file, type] = FILES[url.pathname];
      const body = await readFile(new URL(file, PUBLIC));
      response.writeHead(200, {
        "content-type": type,
        "cache-control": "no-cache",
      });
      return response.end(body);
    }
    if (url.pathname === "/api/access") return response.writeHead(204).end();
    if (url.pathname === "/api/live") return sendLive(request, response);
    if (url.pathname === "/api/commands")
      return request.method === "POST"
        ? runCommand(request, response)
        : sendJson(response, 200, {
            ...(await commands.list()),
            canSend: canSend(request),
            now: Date.now(),
          });
    if (missions && url.pathname === "/api/mission")
      return request.method === "POST"
        ? runMission(request, response)
        : sendJson(response, 200, {
            ...(await missions.list()),
            canSend: canSend(request),
          });
    if (voice && url.pathname === "/api/voice" && request.method === "POST")
      return hear(request, response);
    const simulated = /^\/api\/mission\/frames\/([^/]+)$/.exec(url.pathname)?.[1];
    if (missions && simulated)
      return sendSimulatedFrame(decodeURIComponent(simulated), url, response);
    const camera = /^\/api\/cameras\/([^/]+)$/.exec(url.pathname)?.[1];
    if (camera) return sendFrame(decodeURIComponent(camera), url, response);
    return sendText(response, 404, "Not found.");
  }

  return createServer((request, response) => {
    handle(request, response).catch(() => {
      if (!response.headersSent) sendText(response, 400, "Bad request.");
      else response.destroy();
    });
  });
}
