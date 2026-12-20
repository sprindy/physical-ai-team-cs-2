// Turns what someone said or typed into one of the missions, or a stop. Phrases
// with known words are matched here. Anything else goes to a small local model
// through Ollama, if one runs on this computer. Neither can move the arm: the
// answer is only ever the name of a mission, which the page then starts as a
// click would, with the same checks and the same question before a real arm
// moves. The model sees the phrase and the list of missions, and nothing else.
const OLLAMA = "http://127.0.0.1:11434";
const MODEL_TIMEOUT_MS = 20_000; // A model that isn't loaded yet takes a while.
const LONGEST = 200;

const has = (text, words) => new RegExp(`\\b(${words})\\b`).test(text);

/**
 * The mission a phrase names, by its words alone. Returns `{ action }` when it
 * is clear, and null when the words don't settle it.
 */
export function matchWords(said) {
  const text = said.toLowerCase().replace(/[^a-z0-9']+/g, " ").trim();
  // A stop wins over everything else in the phrase, as it is the safe reading.
  if (has(text, "stop|halt|freeze|abort|cancel|emergency")) return { action: "stop" };
  // A request not to do something must never start it.
  if (has(text, "don't|dont|do not|never|not|no")) return { action: "none" };
  const start = (mission) => ({ action: "start", mission });

  const every = has(text, "all|every|everything|each|boxes|them");
  const one = has(text, "one|this|that|it|single|a box|the box");
  const asks = has(text, "is|are|which|whether|what|what's|whats");
  const feels =
    has(text, "check|checking|inspect|test|feel|probe|squeeze|examine|scan|weigh") ||
    (asks && has(text, "box|boxes|inside|empty|full|safe"));
  const sorts = has(
    text,
    "sort|sorting|separate|separating|split|classify|triage|contain|containing|quarantine|hazard|hazards|hazardous|danger|dangerous|unsafe|risky",
  );
  if (feels || sorts) return start(one && !every ? "box-check" : sorts || every ? "hazards-in" : "box-check");

  const inside = has(text, "in|inside|into|onto|on|fill|filling|load|loading");
  const outside = has(text, "out|outside|off|clear|clearing|empty|emptying|remove|removing|away");
  const about = has(text, "box|boxes|arena|pad|tablet|everything|them|it|one");
  // "Figure out" is no move. Longer phrases need a word for moving something.
  const moves = has(
    text,
    "put|move|bring|take|carry|place|push|get|fill|filling|clear|clearing|empty|emptying|remove|removing|load|loading",
  );
  const brief = text.split(" ").length <= 4;
  if (!about || inside === outside || !(moves || brief)) return null;
  const whole = every || has(text, "fill|filling|clear|clearing|empty|emptying");
  return start(`${whole ? "boxes" : "box"}-${inside ? "in" : "out"}`);
}

/** The one command a model's answer names, whether it came as JSON or as words. */
export function commandIn(content, allowed) {
  const text = String(content).trim().toLowerCase();
  try {
    const { command } = JSON.parse(text);
    if (allowed.includes(command)) return command;
  } catch {}
  const named = allowed.filter((name) => text.includes(name));
  // Two names in one answer is a model that hasn't made up its mind.
  if (named.length !== 1) throw new Error("Not a command.");
  return named[0];
}

/** Whether the phrase asks for a rehearsal on the simulated table. */
export const wantsSimulation = (said) =>
  has(said.toLowerCase(), "simulate|simulated|simulating|simulation|rehearse|rehearsal|pretend|practice|dry run");

/**
 * `missions` are the ones the page offers, each with a name, a title and what it
 * does. `model` is an Ollama model for free-form phrases, or empty for none.
 */
export function createInterpreter({ missions, model = "", url = OLLAMA, fetch = globalThis.fetch }) {
  const names = missions.map(({ name }) => name);
  const format = {
    type: "object",
    additionalProperties: false,
    required: ["command"],
    properties: { command: { type: "string", enum: [...names, "stop", "none"] } },
  };
  const instructions = [
    "You turn one spoken request to a robot arm into exactly one command.",
    "The arm handles small boxes on a table with an arena, which is a dark pad. A box with something inside is hazardous and belongs on the arena. An empty box is safe and belongs outside it.",
    "Commands:",
    ...missions.map(({ name, title, detail }) => `- ${name}: ${title}. ${detail}`),
    "- stop: stop the arm now.",
    "- none: anything else, a request not to do something, or a request you are unsure about.",
    "Answer none rather than guess. Answer with the command's name and nothing else.",
    "Examples:",
    "tidy the table up -> boxes-out",
    "is there anything in this one -> box-check",
    "get the dangerous ones where they belong -> hazards-in",
    "bring the lot back onto the pad -> boxes-in",
    "what is the weather like -> none",
  ].join("\n");

  // Ollama can hold some models to the list of commands, and can tell some not to
  // think aloud first. One that can't do either is asked plainly, and its answer
  // is read for a single command's name. What worked last is tried first.
  const ways = [{ format, think: false }, { think: false }, {}];
  let way = 0;

  async function askModel(said) {
    for (let i = way; i < ways.length; i++) {
      const response = await fetch(`${url}/api/chat`, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model,
          stream: false,
          keep_alive: "30m",
          options: { temperature: 0 },
          ...ways[i],
          messages: [
            { role: "system", content: instructions },
            { role: "user", content: said },
          ],
        }),
      });
      if ([400, 501].includes(response.status) && i + 1 < ways.length) continue;
      if (!response.ok) throw new Error(`Ollama answered ${response.status}.`);
      way = i;
      return commandIn((await response.json()).message.content, format.properties.command.enum);
    }
  }

  const titleOf = (name) => missions.find((mission) => mission.name === name)?.title ?? null;

  return {
    model,

    /** Whether the model can be asked, and if not, what to do about it. */
    async status() {
      if (!model) return { model: null, ready: false, problem: "No model is set." };
      try {
        const response = await fetch(`${url}/api/tags`, { signal: AbortSignal.timeout(2_000) });
        const { models = [] } = await response.json();
        const listed = models.some(({ name }) => name === model || name === `${model}:latest`);
        return listed
          ? { model, ready: true, problem: null }
          : { model, ready: false, problem: `Ollama doesn't have ${model}. Get it with: ollama pull ${model}` };
      } catch {
        return { model, ready: false, problem: "Ollama isn't answering. Start it with: ollama serve" };
      }
    },

    /**
     * What to do about a phrase: `action` is start, stop or none. `by` says
     * whether its words or the model settled it, and `note` is for the page.
     */
    async interpret(given) {
      const heard = typeof given === "string" ? given.trim().replace(/\s+/g, " ") : "";
      if (!heard || heard.length > LONGEST)
        return { heard: heard.slice(0, LONGEST), action: "none", note: "Say or type one short command." };
      const mode = wantsSimulation(heard) ? "simulation" : "live";
      const answer = (found, by, note = "") => ({
        heard,
        by,
        mode,
        mission: null,
        title: found.action === "start" ? titleOf(found.mission) : null,
        note,
        ...found,
      });
      const words = matchWords(heard);
      if (words?.action === "none") return answer(words, "words", "That sounded like a request not to do something.");
      if (words) return answer(words, "words");

      const examples = 'Try "contain the hazards", "check this box", "all boxes in", "clear the arena" or "stop".';
      if (!model) return answer({ action: "none" }, "words", `No command in that. ${examples}`);
      try {
        const command = await askModel(heard);
        if (command === "none") return answer({ action: "none" }, "model", `No command in that. ${examples}`);
        return answer(command === "stop" ? { action: "stop" } : { action: "start", mission: command }, "model");
      } catch (error) {
        const why =
          error.name === "TimeoutError"
            ? `${model} took too long.`
            : error.cause?.code === "ECONNREFUSED"
              ? "Ollama isn't running, so only known words work. Start it with: ollama serve."
              : `${model} gave no usable answer.`;
        return answer({ action: "none" }, "words", `${why} ${examples}`);
      }
    },
  };
}
