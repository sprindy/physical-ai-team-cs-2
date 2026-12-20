import assert from "node:assert/strict";
import { test } from "node:test";
import { sessionDisplay } from "../public/view.js";
import { projectSession } from "../lib/project.mjs";

test("session panel excludes disconnected clients and never attributes commands", () => {
  const session = projectSession({
    phase: { state: "active" },
    started_unix_nano: "1000000",
    clients: [{ client: "A" }, { client: "B", disconnected_unix_nano: "1" }],
  });
  assert.equal(sessionDisplay(session).names, "A");
  assert.match(sessionDisplay(session).note, /sender unknown/);
  session.clients.push("C");
  assert.equal(sessionDisplay(session).names, "A · C");
});

test("missing or ended sessions clear old names", () => {
  assert.equal(sessionDisplay(null).names, "Unknown");
  assert.equal(sessionDisplay({ state: "ended", clients: ["A"] }).names, "No active session");
  assert.equal(sessionDisplay({ state: "active", clients: [] }).names, "Nobody connected");
});
