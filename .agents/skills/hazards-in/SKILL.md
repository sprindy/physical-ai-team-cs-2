---
name: hazards-in
description: Sort every box by feel in the CS-2 arena: hazardous boxes, with something inside, onto the arena and safe, empty ones off it. Use for a sorting task or rehearsal.
---

# Contain the hazards

Run `node cmds/run.js hazards-in` from the repository root for a rehearsal
or unspecified mode. Label the result as simulation.

For explicitly authorized physical work, follow the [live checklist](../../../cmds/README.md#live-checklist).
The arm must have been taught both kinds of box first, with `feel-empty` and
`feel-full`. Use `node cmds/run.js hazards-in --live` once with a supervised arm
and a clear overhead view of all boxes. Leave the count check and every drop
confirmation to the operator. Never pipe answers or enable motors.

The runner feels each box once. A box with something inside is hazardous and
goes onto the arena. An empty one is safe and goes off it, or back down where
it was. Expect task `contain_hazards` and outcome `complete`. Report mode,
checked, hazards, safe, moved and final counts. On a failure or uncertain
observation, report the reason and any held-box warning. Never retry, release
or park automatically.
