import assert from "node:assert/strict";
import { test } from "node:test";
import { MISSIONS } from "../lib/missions.mjs";
import { createInterpreter, matchWords } from "../lib/voice.mjs";

test("known words name a mission, and a stop or a no always wins", () => {
  const heard = (text) => {
    const { action, mission } = matchWords(text) ?? {};
    return mission ?? action ?? null;
  };
  for (const [text, wanted] of [
    ["Contain the hazards.", "hazards-in"],
    ["sort the boxes", "hazards-in"],
    ["which boxes are hazardous?", "hazards-in"],
    ["check this box", "box-check"],
    ["is this one safe", "box-check"],
    ["put all the boxes in", "boxes-in"],
    ["Clear the arena", "boxes-out"],
    ["put one box on the arena", "box-in"],
    ["take a box off the pad", "box-out"],
    ["stop sorting the boxes", "stop"],
    ["don't clear the arena", "none"],
    ["boxes out", "boxes-out"],
    ["could you figure out what to do with them", null],
    ["tidy up", null],
    ["what time is it", null],
  ])
    assert.equal(heard(text), wanted, text);
});

test("the local model is asked only about phrases the words don't settle", async () => {
  const asked = [];
  const answers = { "tidy up please": "boxes-out", "make me a coffee": "none", "do something": "launch" };
  const fetch = async (url, { body }) => {
    const request = JSON.parse(body);
    asked.push(request);
    const said = request.messages.at(-1).content;
    return Response.json({ message: { content: JSON.stringify({ command: answers[said] }) } });
  };
  const voice = createInterpreter({ missions: MISSIONS, model: "qwen3.5:4b", fetch });

  const known = await voice.interpret("  Simulate   clearing the arena ");
  assert.deepEqual(
    [known.heard, known.action, known.mission, known.title, known.mode, known.by],
    ["Simulate clearing the arena", "start", "boxes-out", "Clear the arena", "simulation", "words"],
  );
  assert.equal((await voice.interpret("STOP")).action, "stop");
  assert.equal(asked.length, 0);

  const free = await voice.interpret("tidy up please");
  assert.deepEqual([free.action, free.mission, free.mode, free.by], ["start", "boxes-out", "live", "model"]);
  // The model sees the phrase and the missions, and may answer only with one of them.
  assert.deepEqual(asked[0].format.properties.command.enum, [...MISSIONS.map(({ name }) => name), "stop", "none"]);
  assert.equal(asked[0].think, false);
  assert.equal((await voice.interpret("make me a coffee")).action, "none");
  assert.equal((await voice.interpret("do something")).action, "none", "an answer off the list starts nothing");

  const offline = createInterpreter({
    missions: MISSIONS,
    model: "qwen3.5:4b",
    fetch: async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    },
  });
  const unheard = await offline.interpret("tidy up please");
  assert.equal(unheard.action, "none");
  assert.match(unheard.note, /ollama serve/);
  assert.equal((await offline.interpret("all boxes in")).mission, "boxes-in", "known words need no model");
  assert.equal((await createInterpreter({ missions: MISSIONS }).interpret("x".repeat(300))).action, "none");
});
