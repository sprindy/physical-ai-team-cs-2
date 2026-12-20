import { describe, maxActions } from "./actions.ts";
import { parseCommands } from "./commands.ts";

// Optional free-form interpretation. A suggestion is printed for review.
// A model never sees credentials or device state and cannot send any command.
const templates = ["open", "close", "lift", "wave"];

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
