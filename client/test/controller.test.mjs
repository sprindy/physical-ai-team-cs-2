import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createCommands } from "../lib/commands.mjs";
import { phraseFor } from "../public/view.js";

// Runs the real controller code in practice mode, so a change on either side
// that breaks the other fails here. Needs `npm ci` in ../controller first.
const load = (file) => import(`../../controller/src/${file}`);
const code = await Promise.all([load("controller.ts"), load("socket.ts"), load("motion.ts")]).catch(() => null);

test("every command the real controller lists can be sent to it", { skip: !code && "controller not installed" }, async (t) => {
  const [{ Controller }, { listen }, { speedLimits }] = code;
  const directory = await mkdtemp(join(tmpdir(), "arm-"));
  const controller = new Controller(speedLimits(1));
  const close = await listen(join(directory, ".rua-dry.sock"), (text) => controller.command(text, true));
  t.after(async () => {
    close();
    await rm(directory, { recursive: true });
  });
  const dashboard = createCommands({ directory });
  const { mode, state, commands } = await dashboard.list();
  assert.deepEqual({ mode, state }, { mode: "dry", state: "ready" });
  assert.ok(commands.length > 0);

  const sent = commands.map((command) =>
    dashboard.run({ command: phraseFor(command, command.input?.default), mode: "dry" }),
  );
  await new Promise((resolve) => {
    dashboard.subscribe(() => sent.every((entry) => entry.state !== "running") && resolve());
  });
  for (const entry of sent)
    assert.match(entry.detail, /^Practice only, nothing moved/, entry.command);
});
