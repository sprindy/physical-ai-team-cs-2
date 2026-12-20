// Only these templates can generate motion. Terminal commands for power and
// recovery are handled separately, outside both language and socket inputs.
export const templates = ["open", "close", "lift", "wave"] as const;
export type Action = { kind: "open" | "close" | "wave" } | { kind: "lift"; mm: number };
export const maxActions = 6;

export function describe(actions: Action[]): string {
  return actions.map((a) => (a.kind === "lift" ? "lift " + a.mm + " mm" : a.kind)).join(" then ");
}

function parsePart(part: string): Action[] {
  const claw = /^(open|close|cycle)(?: (?:the )?(?:claw|gripper|jaws))?$/.exec(part);
  if (claw) {
    if (claw[1] === "cycle") return [{ kind: "close" }, { kind: "open" }];
    return [{ kind: claw[1] === "open" ? "open" : "close" }];
  }
  if (/^wave(?: (?:the )?(?:wrist|arm|hello))?$/.test(part)) return [{ kind: "wave" }];
  const lift =
    /^(?:lift|raise|move up|up|vertical|straight vertical line)(?: (?:the )?(?:arm|gripper))?(?: (?:by )?(\d{1,2}(?:\.\d)?)\s*(mm|cm))?$/.exec(
      part,
    );
  if (lift) {
    const mm = lift[1] ? Number(lift[1]) * (lift[2] === "cm" ? 10 : 1) : 30;
    if (!Number.isInteger(mm) || mm < 5 || mm > 30)
      throw new Error("Lift must be 5 to 30 whole millimetres.");
    return [{ kind: "lift", mm }];
  }
  throw new Error('Unknown action "' + part + '". Try open, close, cycle, lift 2 cm or wave.');
}

export function parseCommands(input: string): Action[] {
  if (input.length > 256 || /[\r\n]/.test(input)) throw new Error("Use one short command line.");
  const normal = input
    .toLowerCase()
    .trim()
    .replace(/[.!?]+$/, "")
    .replace(/\s+/g, " ")
    .replace(/^(?:(?:could|can|would) you )?(?:please )?/, "")
    .replace(/ (?:please|for me)$/, "");
  const onlyClaw = /[ ,]+(?:\(only the claw\)|only the claw|claw only)$/;
  const parts = normal
    .replace(onlyClaw, "")
    .split(/\s*,\s*(?:(?:and )?then |and )?| (?:and then|then|and) /);
  const actions = parts.flatMap(parsePart);
  if (onlyClaw.test(normal) && actions.some((a) => a.kind !== "open" && a.kind !== "close"))
    throw new Error("Claw-only requests cannot include an arm move.");
  if (!actions.length || actions.length > maxActions) throw new Error("Use at most six actions.");
  return actions;
}

// Optional free-form interpretation. A suggestion is printed for review.
// A model never sees credentials or device state and cannot send any command.
export async function suggest(model: string, input: string, signal: AbortSignal): Promise<string> {
  if (!input.trim() || input.length > 512) throw new Error("Give one short instruction.");
  const format = {
    type: "object",
    additionalProperties: false,
    required: ["actions"],
    properties: {
      actions: { type: "array", maxItems: maxActions, items: { type: "string", enum: templates } },
    },
  };
  const response = await fetch("http://127.0.0.1:11434/api/chat", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      stream: false,
      format,
      options: { temperature: 0 },
      messages: [
        {
          role: "system",
          content:
            "Translate the user's exact intent to actions. open and close control the claw only. lift goes 30 mm up and back. wave rolls the wrist gently and returns. Use [] for negation, uncertainty, unsupported distances, other motions or power requests.",
        },
        { role: "user", content: input },
      ],
    }),
  });
  if (!response.ok) throw new Error("Local Ollama request failed with HTTP " + response.status);
  const result = (await response.json()) as { message: { content: string } };
  const { actions } = JSON.parse(result.message.content);
  if (
    !Array.isArray(actions) ||
    !actions.length ||
    actions.length > maxActions ||
    !actions.every((a) => templates.includes(a))
  )
    throw new Error("No supported action was suggested.");
  return describe(parseCommands(actions.join(" then ")));
}
