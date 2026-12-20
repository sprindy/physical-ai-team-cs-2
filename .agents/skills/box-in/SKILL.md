---
name: box-in
description: Move one box from outside the fixed arena border onto the black tablet inside the border with the CS-2 SO-101. Use for a single outside-to-inside transfer or an offline rehearsal.
---

# Move one box inside the arena

Work from the repository root. For a rehearsal or an unspecified mode, run
`node cmds/run.js box-in`. If jpeg-js is missing, install the task dependencies
with `npm --prefix tasks ci`. Report this as simulation only.

For an explicitly requested physical transfer, follow the [live checklist](../../../cmds/README.md#live-checklist).
Use `node cmds/run.js box-in --live` only with a supervised, taught arm.
Leave both terminal confirmations to the operator. If no operator can interact
with the terminal, provide the command for them to run. Never pipe answers,
enable motors, or substitute a simulated result for a live one.

Expect one `move_box_inside_arena` result with `outcome: moved`, `from: out`
and `to: in`. Report the mode and outcome. On refusal, interruption or
uncertainty, report the reason and whether the claw may still hold a box.
Do not retry, open the claw or park automatically.
