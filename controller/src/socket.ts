import { createConnection, createServer, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { once } from "node:events";

// Separate destinations keep a dry-run sender from ever reaching a live arm.
export function address(live: boolean) {
  return fileURLToPath(new URL(live ? "../.rua-live.sock" : "../.rua-dry.sock", import.meta.url));
}

export type Reply = { ok: true; result: unknown } | { ok: false; error: string };

export async function listen(path: string, execute: (text: string) => Promise<unknown>) {
  const peers = new Set<Socket>();
  const server = createServer((socket) => {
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
          const text: unknown = JSON.parse(line);
          if (typeof text !== "string" || text.length > 256 || /[\n\r]/.test(text))
            throw new Error("Send one short phrase.");
          reply({ ok: true, result: await execute(text) });
        } catch (error) {
          reply({ ok: false, error: String(error) });
        }
      })();
    });
  });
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

export function send(path: string, phrase: string): Promise<Reply> {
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
