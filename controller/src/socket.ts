import { createConnection, createServer, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { rm } from "node:fs/promises";
import { isStop } from "./commands.ts";

// Separate destinations keep a dry-run sender from ever reaching a live arm.
export function address(live: boolean) {
  return fileURLToPath(new URL(live ? "../.rua-live.sock" : "../.rua-dry.sock", import.meta.url));
}

// Send a phrase on its own, or with a time after which it must not run. Without
// one, a phrase sent to a suspended controller would move the arm on wake-up. A
// stop is never too late.
export type Request = string | { command: string; expires: number };
export type Reply = { ok: true; result: unknown } | { ok: false; error: string };

function readRequest(line: string) {
  const request: unknown = JSON.parse(line);
  const { command, expires } =
    typeof request === "object" && request !== null
      ? (request as { command?: unknown; expires?: unknown })
      : { command: request, expires: undefined };
  if (typeof command !== "string" || command.length > 256 || /[\n\r]/.test(command))
    throw new Error("Send one short phrase.");
  if (isStop(command) || command === request) return { command };
  if (typeof expires !== "number") throw new Error("Expires must be a time in milliseconds.");
  if (Date.now() > expires) throw new Error("This arrived too late, so it was not run.");
  return { command, expires };
}

// A crash leaves the socket file behind. That blocks the next start, and tells a
// dashboard the arm may need attention. Remove it only if nothing is listening.
export async function removeAbandoned(path: string) {
  const abandoned = await new Promise<boolean>((resolve) => {
    const probe = createConnection(path, () => {
      probe.destroy();
      resolve(false);
    });
    probe.once("error", (error: NodeJS.ErrnoException) => resolve(error.code === "ECONNREFUSED"));
  });
  if (abandoned) await rm(path, { force: true });
}

export async function listen(
  path: string,
  execute: (text: string, expires?: number) => Promise<unknown>,
) {
  const peers = new Set<Socket>();
  // A client may close its side once it has asked, and still wait for the answer.
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    peers.add(socket);
    socket.once("close", () => peers.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.setTimeout(3000, () => socket.destroy());
    let line = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      line += chunk;
      if (line.length > 1024) return socket.destroy();
      if (!line.includes("\n")) return;
      socket.removeAllListeners("data");
      socket.setTimeout(0);
      const reply = (value: Reply) => socket.end(JSON.stringify(value) + "\n");
      void (async () => {
        try {
          const { command, expires } = readRequest(line);
          reply({ ok: true, result: await execute(command, expires) });
        } catch (error) {
          reply({ ok: false, error: String(error) });
        }
      })();
    });
  });
  await removeAbandoned(path);
  const old = process.umask(0o077);
  try {
    server.listen(path);
    await once(server, "listening");
  } finally {
    process.umask(old);
  }
  return () => {
    server.close();
    for (const peer of peers) peer.destroy();
  };
}

export function send(path: string, phrase: Request): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    socket.setTimeout(135000, () =>
      socket.destroy(new Error("No reply. Check status and do not replay.")),
    );
    socket.setEncoding("utf8");
    let response = "";
    socket.once("error", reject);
    socket.once("connect", () => socket.write(JSON.stringify(phrase) + "\n"));
    socket.on("data", (chunk) => {
      response += chunk;
    });
    socket.once("end", () => {
      try {
        resolve(JSON.parse(response));
      } catch {
        reject(new Error("Response lost. Check the operator terminal before retrying."));
      }
    });
  });
}
