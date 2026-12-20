import { TaskError } from "../tasks/errors.js";
import { checkOpen, lookOverhead, runTask, transfer, withTaskSession } from "../tasks/tasks.js";
import { inventory } from "./inventory.js";

export const commands = {
  "box-in": (options) => runTask("move_box_inside_arena", options),
  "box-out": (options) => runTask("move_box_outside_arena", options),
  "boxes-in": (options) => moveAll(options, "in", "put_all_boxes_on_arena"),
  "boxes-out": (options) => moveAll(options, "out", "move_all_boxes_outside_arena"),
};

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
