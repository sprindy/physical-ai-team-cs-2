// The arm, through the local API of ../controller. The controller checks every
// move and owns the motors. Nothing here can turn them on or off.
import { randomUUID } from "node:crypto";
import { TaskError } from "./errors.js";

const START_WITHIN_MS = 4_000;
// Degrees per second for the arm's joints. The controller's own default is 8,
// which makes one box take minutes. It allows up to 30.
export const TASK_SPEED = 20;

export function connectArm({ url = "http://127.0.0.1:8796", key, mode, speed = TASK_SPEED }) {
  async function ask(method, path, body, timeoutMs = 20_000) {
    let response, reply;
    try {
      response = await fetch(url + path, {
        method,
        headers: { "x-control-key": key, ...(body && { "content-type": "application/json" }) },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      reply = await response.json();
    } catch {
      throw new TaskError("unreachable", "No answer from the arm controller. Start it with --api.");
    }
    if (!response.ok)
      throw new TaskError(reply.error?.code ?? "refused", reply.error?.message ?? "Refused.");
    return reply;
  }

  const stop = () => ask("POST", "/v1/stop");

  return {
    async state() {
      const state = await ask("GET", "/v1/state");
      if (state.mode !== mode)
        throw new TaskError("wrong_mode", `The controller is ${state.mode}, and this task is ${mode}.`);
      return state;
    },

    /** Runs steps in order and returns the result, or throws if any fell short. */
    async move(steps) {
      const id = randomUUID();
      let entry;
      try {
        entry = await ask("POST", "/v1/moves", {
          mode,
          id,
          expires: Date.now() + START_WITHIN_MS,
          steps,
          speed,
        });
        while (entry.state === "running")
          entry = await ask("GET", `/v1/requests/${id}?wait=20`, undefined, 30_000);
      } catch (error) {
        // A restarted controller no longer knows the move. Either way, it may be
        // running with nobody watching it.
        if (!["unreachable", "not_found"].includes(error.code)) throw error;
        const stopped = await stop().then(
          () => "The arm was told to stop.",
          () => "The stop didn't get through either. Use the physical power cutoff if it moves.",
        );
        throw new TaskError("uncertain", `Lost the arm controller during a move. ${stopped}`);
      }
      if (entry.state === "failed") throw new TaskError(entry.error.code, entry.error.message);
      return entry.result;
    },

    stop,
  };
}
