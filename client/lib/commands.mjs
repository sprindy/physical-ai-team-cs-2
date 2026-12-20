// Relays commands to the team's arm controller (../controller) over its local
// socket. The controller answers "commands" with what it can do, checks every
// phrase and owns the arm, so a command added there shows up here by itself.
import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { join } from "node:path";

const SOCKETS = { live: ".rua-live.sock", dry: ".rua-dry.sock" };
const NAMES = { live: "live", dry: "practice" };
const LOOKUP_TIMEOUT_MS = 3_000;
const REPLY_TIMEOUT_MS = 135_000; // The controller's own client waits this long.
const START_WITHIN_MS = 4_000;
const KEEP_RECENT = 20;
const CHECK_EVERY_MS = 1_000;

export class CommandError extends Error {}

function connect(path) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

/** Sends one request on an open socket and returns the controller's result. */
function talk(socket, message, timeoutMs) {
  return new Promise((resolve, reject) => {
    let text = "";
    const lost = (why) =>
      reject(new Error(`${why} Check the arm before sending it again.`));
    socket.setEncoding("utf8");
    socket.setTimeout(timeoutMs, () => {
      lost("The controller didn't answer.");
      socket.destroy();
    });
    socket.on("data", (chunk) => (text += chunk));
    socket.on("error", () => lost("The controller's answer was lost."));
    socket.on("close", () => {
      let reply;
      try {
        reply = JSON.parse(text);
      } catch {
        return lost("The controller's answer was lost.");
      }
      if (reply.ok) resolve(reply.result);
      else reject(new Error(String(reply.error).replace(/^Error: /, "")));
    });
    socket.write(`${JSON.stringify(message)}\n`);
  });
}

/** Puts a controller result into one line for the activity list. */
export function summarize(result) {
  if (result === null || typeof result !== "object") return String(result ?? "Done.");
  if (result.dryRun) return `Practice only, nothing moved: ${result.actions}.`;
  if (Number.isFinite(result.executionMs))
    return `Finished in ${(result.executionMs / 1000).toFixed(1)} s.`;
  return Object.entries(result)
    .filter(([, value]) => value !== null && typeof value !== "object")
    .map(([name, value]) => `${name} ${value}`)
    .join(", ");
}

export const isStop = (command) =>
  typeof command === "string" && command.trim().toLowerCase() === "stop";

export function createCommands({ directory, checkEveryMs = CHECK_EVERY_MS }) {
  const listeners = new Set();
  const used = new Map(); // id -> entry, so a retry never runs twice
  let recent = [];
  let checked = null;
  let checkedAt = -Infinity;

  const path = (mode) => join(directory, SOCKETS[mode]);

  function changed() {
    for (const listener of listeners) listener("activity", recent);
  }

  async function look() {
    const nothing = { mode: null, state: null, commands: [], example: "" };
    for (const mode of ["live", "dry"])
      try {
        const socket = await connect(path(mode));
        const { state, commands, example } = await talk(
          socket,
          "commands",
          LOOKUP_TIMEOUT_MS,
        );
        return { mode, state, commands, example };
      } catch (error) {
        // No socket file means it was never started or was closed properly. Any
        // other trouble with the live one must not look like practice mode.
        if (error.code === "ENOENT") continue;
        return { ...nothing, mode, state: "silent" };
      }
    return nothing;
  }

  async function open(modes) {
    for (const mode of modes)
      try {
        return { mode, socket: await connect(path(mode)) };
      } catch (error) {
        if (error.code !== "ENOENT")
          throw new Error(`The ${NAMES[mode]} controller stopped unexpectedly.`);
      }
    throw new Error("The controller isn't running.");
  }

  async function send(entry, modes, message) {
    try {
      const { mode, socket } = await open(modes);
      entry.mode = mode;
      const result = await talk(socket, message, REPLY_TIMEOUT_MS);
      entry.detail =
        mode === "dry" && isStop(entry.command)
          ? "Practice only. Nothing was sent to the real arm."
          : summarize(result);
      entry.state = "done";
    } catch (error) {
      entry.state = "failed";
      entry.detail = error.message;
    }
    checkedAt = -Infinity; // The controller's state has probably changed.
    changed();
  }

  return {
    /**
     * What can be sent now. `mode` is null when no controller is running, and
     * `state` says whether it would accept a command, as the controller put it.
     */
    list() {
      const now = performance.now();
      if (now - checkedAt > checkEveryMs) {
        checkedAt = now;
        checked = look();
      }
      return checked;
    },

    /**
     * Starts a command and returns its activity entry without waiting for it.
     * Repeating an `id` returns the first entry. `expires` is the latest time, in
     * this computer's milliseconds, that a move may start.
     */
    run({ command, mode, id, expires }) {
      const text = typeof command === "string" ? command.trim() : "";
      if (!text || text.length > 256 || /[\r\n]/.test(text))
        throw new CommandError("Send one command of up to 256 characters.");
      if (id != null && (typeof id !== "string" || id.length > 64))
        throw new CommandError("The id must be text of up to 64 characters.");
      const stopping = isStop(text);
      if (!stopping && !Object.hasOwn(SOCKETS, mode ?? ""))
        throw new CommandError('Set mode to "live" or "dry".');

      const repeated = used.get(id);
      if (repeated?.command === text) return repeated;
      if (repeated && !stopping)
        throw new CommandError("That id was used for another command.");

      const now = Date.now();
      if (!stopping && expires != null) {
        if (!Number.isFinite(expires))
          throw new CommandError("Expires must be a time in milliseconds.");
        if (now > expires)
          throw new CommandError("This arrived too late, so it was not run.");
      }
      const entry = {
        id: repeated ? randomUUID() : (id ?? randomUUID()),
        command: text,
        mode: stopping ? null : mode,
        state: "running",
        detail: "",
        at: now,
      };
      used.set(entry.id, entry);
      recent = [entry, ...recent].slice(0, KEEP_RECENT);
      changed();
      // A stop never expires and goes to whichever controller runs, live first.
      // Someone who saw "live" must not be told a practice stop worked. Moves go
      // only to the mode the sender saw.
      if (stopping)
        void send(entry, mode === "live" ? ["live"] : ["live", "dry"], text);
      else
        void send(entry, [mode], {
          command: text,
          expires: Math.min(expires ?? Infinity, now + START_WITHIN_MS),
        });
      return entry;
    },

    subscribe(listener) {
      listeners.add(listener);
      listener("activity", recent);
      return () => listeners.delete(listener);
    },
  };
}
