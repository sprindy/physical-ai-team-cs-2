// The HTTP side: static files, one live event stream, and camera frames.
import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { isLoopback } from "./upstream.mjs";

const FILES = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/view.js": ["view.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
  "/icon.svg": ["icon.svg", "image/svg+xml"],
};
const PUBLIC = new URL("../public/", import.meta.url);
const MAX_UNSENT_BYTES = 64 * 1024;

const digest = (text) => createHash("sha256").update(text).digest();

/**
 * Open to anyone who can reach it, unless `key` is set. `localOnly` refuses
 * other host names, so a website can't read it through DNS rebinding.
 */
export function createApp({ feed, cameras, key = null, localOnly = false }) {
  function refusal(request, url) {
    if (request.method !== "GET") return [405, "This dashboard is read-only."];
    const host = request.headers.host?.replace(/:\d+$/, "");
    if (localOnly && !isLoopback(host))
      return [403, "Open this dashboard on localhost."];
    if (
      key &&
      url.pathname.startsWith("/api/") &&
      !timingSafeEqual(digest(url.searchParams.get("key") ?? ""), digest(key))
    )
      return [401, "This link is missing its access key."];
    return null;
  }

  function sendLive(request, response) {
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    });
    const unsubscribe = feed.subscribe((event, data) => {
      // A slow viewer skips readings instead of falling behind.
      if (event === "telemetry" && response.writableLength > MAX_UNSENT_BYTES)
        return;
      response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    });
    response.on("close", unsubscribe);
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
    });
    response.end(result.frame.jpeg);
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
