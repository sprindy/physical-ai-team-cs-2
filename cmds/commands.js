import { TaskError } from "../tasks/errors.js";
import { KINDS } from "../tasks/feel.js";
import { checkOpen, examine, feelInHand, lookOverhead, runTask, transfer, withTaskSession } from "../tasks/tasks.js";
import { inventory } from "./inventory.js";

// The round this table plays: a box with something inside is hazardous and
// belongs on the arena. An empty one is safe and stays outside.
const SIDE = { hard: "in", soft: "out" };

export const commands = {
  "box-in": (options) => runTask("move_box_inside_arena", options),
  "box-out": (options) => runTask("move_box_outside_arena", options),
  "boxes-in": (options) => moveAll(options, "in", "put_all_boxes_on_arena"),
  "boxes-out": (options) => moveAll(options, "out", "move_all_boxes_outside_arena"),
  "hazards-in": (options) => sortAll(options),
  "box-check": (options) => feelOne(options, "check_box"),
  // What the arm compares every other box with. The caller saves `feel` in the setup.
  "feel-empty": (options) => teachInHand(options, "soft"),
  "feel-full": (options) => teachInHand(options, "hard"),
};

const zonesIn = (frame) => frame && frame.boxes.map((seen) => seen.zone);

/**
 * Teaches how a kind of box feels from one held between the open jaws by hand.
 * The claw closes on it and opens again, and nothing else moves.
 */
async function teachInHand(options, teach) {
  const reading = await feelInHand(options);
  options.say?.(`That is how ${KINDS[teach]} feels.`);
  const feel = { ...options.setup?.feel, [teach]: reading };
  return { task: "teach_feel", outcome: "taught", kind: teach, reading, feel, from: null, to: null, overhead: null };
}

/** Picks one box up, feels it and puts it back. With `teach`, that is how its kind feels. */
async function feelOne(options, task, teach = null) {
  return withTaskSession(options, async (run) => {
    const { kind, sure, reading, from, frame } = await examine(run, { judge: !teach });
    await checkOpen(run);
    if (teach) {
      run.say(`That is how ${KINDS[teach]} feels.`);
      const feel = { ...run.setup.feel, [teach]: reading };
      return { task, outcome: "taught", kind: teach, reading, feel, from, to: from, overhead: zonesIn(frame) };
    }
    run.say(kind === "hard" ? "Hazardous. It belongs on the arena." : "Safe. It belongs outside.");
    return { task, outcome: "checked", kind, sure, reading, from, to: from, overhead: zonesIn(frame) };
  });
}

/** Feels every box once. Hazardous ones go onto the arena and safe ones off it. */
async function sortAll(options) {
  options.stage?.("observe");
  let frame = await lookOverhead(options);
  let counts = inventory(frame);
  const total = counts.in + counts.out;
  const found = { hard: 0, soft: 0 };
  let checked = 0;
  let moved = 0;
  // `moved` and `left` count the boxes checked, which is what this round works through.
  const report = () =>
    options.progress?.({
      moved: checked, left: total - checked, total, counts, hazards: found.hard, safe: found.soft,
    });
  report();
  const confirm = options.confirm && ((stops) => options.confirm(stops, counts));
  return withTaskSession({ ...options, confirm }, async (run) => {
    if (confirm) {
      frame = await lookOverhead(run);
      const fresh = inventory(frame);
      if (fresh.in !== counts.in || fresh.out !== counts.out)
        throw new TaskError("changed", "The box counts changed during confirmation. Nothing moved.");
    }
    while (checked < total) {
      if (performance.now() >= run.deadline)
        throw new TaskError("timeout", "Search time expired before the next pickup.");
      run.say(`${total - checked} of ${total} boxes left to check.`);
      const { kind, from, to, frame: after } = await examine(run, { sideFor: (felt) => SIDE[felt], overview: frame });
      const next = inventory(after);
      const crossed = from === to ? 0 : 1;
      // The count must show what the arm just did, and nothing else.
      if (next[from] !== counts[from] - crossed || next[to] !== counts[to] + crossed)
        throw new TaskError("progress", "The box count doesn't match what the arm just did. Check the scene.");
      frame = after;
      counts = next;
      found[kind]++;
      moved += crossed;
      checked++;
      report();
    }
    await checkOpen(run);
    if (counts.in !== found.hard || counts.out !== found.soft)
      throw new TaskError("progress", "The boxes aren't where their kind belongs. Check the scene.");
    run.say(`${found.hard} hazardous on the arena, ${found.soft} safe outside. Stopping.`);
    return {
      task: "contain_hazards", outcome: "complete",
      checked, moved, hazards: found.hard, safe: found.soft, total, counts,
    };
  });
}

async function moveAll(options, to, task) {
  const from = to === "in" ? "out" : "in";
  options.stage?.("observe");
  let frame = await lookOverhead(options);
  let counts = inventory(frame);
  const total = counts.in + counts.out;
  // Whoever watches, such as the dashboard, hears the count before and after each box.
  const report = (moved) => options.progress?.({ moved, left: counts[from], total, counts });
  report(0);
  const confirm = options.confirm && ((stops) => options.confirm(stops, counts));
  return withTaskSession({ ...options, confirm }, async (run) => {
    if (confirm) {
      // The scene may have changed while the operator checked the count.
      frame = await lookOverhead(run);
      const fresh = inventory(frame);
      if (fresh.in !== counts.in || fresh.out !== counts.out)
        throw new TaskError("changed", "The box counts changed during confirmation. Nothing moved.");
    }
    let moved = 0;
    while (counts[from] > 0) {
      if (performance.now() >= run.deadline)
        throw new TaskError("timeout", "Search time expired before the next pickup.");
      run.say(`${counts[from]} of ${total} boxes left to move ${to}.`);
      frame = await transfer(run, to, frame);
      const next = inventory(frame);
      // A missed detection or failed placement must never count as progress.
      if (next[from] !== counts[from] - 1 || next[to] !== counts[to] + 1)
        throw new TaskError("progress", "Expected exactly one box to change sides. Check the scene.");
      counts = next;
      report(++moved);
    }
    await checkOpen(run);
    run.say(`All ${total} boxes ${to === "in" ? "inside" : "outside"}. Stopping.`);
    return { task, outcome: "complete", from, to, moved, total, counts };
  });
}
