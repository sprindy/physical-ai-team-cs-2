// Relays commands to the team's arm controller (../controller) over its local
// socket. The controller lists its own commands, checks every phrase and owns
// the arm, so a command added there shows up here without changes.
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";

const SOCKETS = { live: ".rua-live.sock", dry: ".rua-dry.sock" };
const LOOKUP_TIMEOUT_MS = 3_000;
const REPLY_TIMEOUT_MS = 135_000; // The controller's own client waits this long.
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

/** Sends one phrase on an open socket and returns the controller's result. */
function talk(socket, phrase, timeoutMs) {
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
    socket.write(`${JSON.stringify(phrase)}\n`);
  });
}

/**
 * Reads the controller's help text. Its "Motion" line lists the commands, as in
 * `open | lift [5–30 mm]`, and a sentence starting with a name describes it.
 */
export function parseHelp(help) {
  const sections = {};
  const prose = [];
  for (const line of String(help).split("\n")) {
    const [, name, text] = /^(\S+)\s{2,}(.+)$/.exec(line) ?? [];
    if (name) sections[name.toLowerCase()] = text;
    else prose.push(line);
  }
  const sentences = prose.join(" ").split(/(?<=\.)\s+/);
  const commands = (sections.motion ?? "").split("|").flatMap((part) => {
    const [, name, hint] = /^\s*([^[\]]+?)\s*(?:\[(.+)\])?\s*$/.exec(part) ?? [];
    if (!name) return [];
    const [, min, max, unit] =
      /^(\d+)\s*[–-]\s*(\d+)\s*(\S*)$/.exec(hint ?? "") ?? [];
    return {
      name,
      description:
        sentences.find((s) => s.toLowerCase().startsWith(`${name} `)) ?? "",
      input: !hint
        ? null
        : min
          ? { hint, min: Number(min), max: Number(max), unit }
          : { hint },
    };
  });
  return { commands, example: sections.sequence ?? "" };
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

export function createCommands({ directory, checkEveryMs = CHECK_EVERY_MS }) {
  const listeners = new Set();
  const known = {}; // mode -> the commands of the controller process last seen
  let recent = [];
  let checked = null;
  let checkedAt = -Infinity;

  function changed() {
    for (const listener of listeners) listener("activity", recent);
  }

  async function look(mode) {
    const path = join(directory, SOCKETS[mode]);
    // The controller prints every phrase it gets in the operator's terminal, so
    // ask for help once per controller start and otherwise only check it's there.
    const { ino, ctimeMs } = await stat(path);
    const socket = await connect(path);
    const version = `${ino} ${ctimeMs}`;
    if (known[mode]?.version === version) socket.destroy();
    else {
      const help = await talk(socket, "help", LOOKUP_TIMEOUT_MS);
      known[mode] = { version, ...parseHelp(help) };
    }
    const { commands, example } = known[mode];
    return { mode, commands, example };
  }

  async function open(modes) {
    for (const mode of modes)
      try {
        return { mode, socket: await connect(join(directory, SOCKETS[mode])) };
      } catch {}
    throw new Error("The controller isn't running.");
  }

  async function send(entry, modes) {
    try {
      const { mode, socket } = await open(modes);
      entry.mode = mode;
      entry.detail = summarize(
        await talk(socket, entry.command, REPLY_TIMEOUT_MS),
      );
      entry.state = "done";
    } catch (error) {
      entry.state = "failed";
      entry.detail = error.message;
    }
    changed();
  }

  return {
    /** What can be sent now. `mode` is null when no controller is running. */
    list() {
      const now = performance.now();
      if (now - checkedAt > checkEveryMs) {
        checkedAt = now;
        checked = look("live")
          .catch(() => look("dry"))
          .catch(() => ({ mode: null, commands: [], example: "" }));
      }
      return checked;
    },

    /**
     * Starts a command and returns its activity entry without waiting for it.
     * Repeating an `id` returns the first entry, so a retry never runs twice.
     */
    run({ command, mode, id = randomUUID() }) {
      const text = typeof command === "string" ? command.trim() : "";
      if (!text || text.length > 256 || /[\r\n]/.test(text))
        throw new CommandError("Send one command of up to 256 characters.");
      if (typeof id !== "string" || id.length > 64)
        throw new CommandError("The id must be text of up to 64 characters.");
      // Stop goes to whichever controller is running, live first. Anything else
      // goes only to the mode the sender saw, so practice can't turn live.
      const stopping = text.toLowerCase() === "stop";
      if (!stopping && !Object.hasOwn(SOCKETS, mode ?? ""))
        throw new CommandError('Set mode to "live" or "dry".');
      const repeated = recent.find((entry) => entry.id === id);
      if (repeated) return repeated;
      const entry = {
        id,
        command: text,
        mode: stopping ? null : mode,
        state: "running",
        detail: "",
        at: Date.now(),
      };
      recent = [entry, ...recent].slice(0, KEEP_RECENT);
      changed();
      void send(entry, stopping ? ["live", "dry"] : [mode]);
      return entry;
    },

    subscribe(listener) {
      listeners.add(listener);
      listener("activity", recent);
      return () => listeners.delete(listener);
    },
  };
}
