---
name: boxes-in
description: Bring all remaining boxes inside the fixed CS-2 arena border one at a time. Use for an all-box task or rehearsal, including a partially completed scene.
---

# Move all boxes inside

Run `node cmds/run.js boxes-in` from the repository root for a rehearsal
or unspecified mode. If jpeg-js is missing, run `npm --prefix tasks ci` first.
Label the result as simulation. Each invocation starts a new scene.

For explicitly authorized physical work, follow the [live checklist](../../../cmds/README.md#live-checklist).
Use `node cmds/run.js boxes-in --live` once with a taught, supervised arm
and a clear overhead view of all boxes. Leave the count check and every
drop confirmation to the operator. If no operator can use the terminal,
provide the command to them. Never pipe answers or enable motors.

The runner handles the loop. It only transfers boxes still outside.
Expect task `put_all_boxes_on_arena`, outcome `complete` and zero boxes
remaining outside. Report mode, moved, total and final counts. Zero moves
is valid when the goal is already met. On a failure or uncertain observation,
report the reason and any held-box warning. Never retry, release or park automatically.
