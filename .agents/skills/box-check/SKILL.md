---
name: box-check
description: Pick up one box in the CS-2 arena, tell by feel whether something is inside and put it back. Use to check a single box or to try the feel readings.
---

# Check one box

Run `node cmds/run.js box-check` from the repository root for a rehearsal
or unspecified mode. Label the result as simulation.

For explicitly authorized physical work, follow the [live checklist](../../../cmds/README.md#live-checklist).
The arm must have been taught both kinds of box first, with `feel-empty` and
`feel-full`. Use `node cmds/run.js box-check --live` once with a supervised arm.
Leave the confirmation to the operator. Never pipe answers or enable motors.

The arm picks one box up, feels it and puts it back where it was. Expect task
`check_box` and outcome `checked`. Report mode, `kind` (`hard` is hazardous,
with something inside, and `soft` is safe and empty), `sure` and the reading.
On a failure, report the reason and any held-box warning. Never retry, release
or park automatically.
