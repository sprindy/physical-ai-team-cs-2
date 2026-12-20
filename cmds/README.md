# Box commands

From the repository root, use Node.js 24 and run `npm --prefix tasks ci`
once. The commands reuse the task dependencies. No additional install is needed.

| Command | Codex skill | What moves |
| --- | --- | --- |
| `node cmds/run.js boxes-in` | [`$boxes-in`](../.agents/skills/boxes-in/SKILL.md) | Every box still outside the tablet, one at a time |
| `node cmds/run.js boxes-out` | [`$boxes-out`](../.agents/skills/boxes-out/SKILL.md) | Every box still on the tablet, one at a time |
| `node cmds/run.js box-in` | [`$box-in`](../.agents/skills/box-in/SKILL.md) | One outside box onto the tablet |
| `node cmds/run.js box-out` | [`$box-out`](../.agents/skills/box-out/SKILL.md) | One inside box onto clear table |

The dashboard's [Mission tab](../client/README.md#run-a-mission) runs the same
four commands on the arm and shows each step and the result.

**Simulation is the default.** Each invocation starts a fresh scene with
two boxes for a batch or one for a single transfer. Run `npm --prefix cmds test`
for offline tests, including both directions in the same scene. The simulator
uses synthetic images and the real detector. Physical reach, contact forces,
camera placement and grip reliability remain TBD.

## Hazardous and safe boxes

The round this table plays: a box with something inside is hazardous and
belongs on the arena. An empty one is safe and stays outside.

| Command | What it does |
| --- | --- |
| `hazards-in` | Feels every box once. Hazardous ones go onto the arena, safe ones off it. A box already on its side is put back down where it was |
| `box-check` | Picks one box up, says which kind it is and puts it back |
| `feel-empty`, `feel-full` | Teach how each kind feels, from a box you hold between the open jaws. The claw closes on it and opens again, and nothing else moves. Run both once per table, live. `hazards-in` and `box-check` refuse to start without them |

The arm tells the kinds apart by feel (`../tasks/feel.js`). While it holds a
box at the working height it reads where the claw stopped on it, and how much
the load on the shoulder, elbow and wrist motors rose compared with the empty
claw. RUA derives that load from each motor's current. It reports none for the
claw's own motor, so the claw's stopping point stands in for squeeze pressure.
A box counts as hazardous when it reads nearer the taught full box than the
taught empty one, and a tie counts as hazardous. Only readings that differ
between the two taught boxes are used: at least 4% of the claw's travel, or
1.5% of rated load.

`hazards-in` never feels a box twice. It remembers where it put each one down,
in the arm's own millimetres, and passes over a box it sees there.

**TBD on the real arm:** how far apart an empty and a full carton read, and
whether the load reading is steady enough to use. The simulated numbers are
made up. `box-check` prints each reading, so try it on both kinds first.

## How the loop stops

[commands.js](commands.js) checks the overhead view before the first move and
after each placement. [inventory.js](inventory.js) checks the estimated box
footprints against the fixed tablet border. For every remaining source box,
the [task code](../tasks/tasks.js) searches once through the taught stops,
aligns with the wrist camera, picks, carries, releases and checks placement.

A successful transfer must reduce the source count by one and increase the
destination count by one. Already complete scenes require zero moves.
Missing views, zero detections, uncertain edges, changed totals, failed
grasps and unavailable destinations end the command with an error.
The detector can miss boxes. The operator must verify the initial counts.

Progress goes to stderr. Success writes one JSON line to stdout. For example,

```json
{"skill":"boxes-in","mode":"simulation","task":"put_all_boxes_on_arena","outcome":"complete","from":"out","to":"in","moved":2,"total":2,"counts":{"in":2,"out":0}}
```

## Live checklist

1. Follow the [controller instructions](../controller/README.md#operate-robot17)
   and [teach this station](../tasks/README.md#teach-the-robot-once). Check
   the robot, wrist feed, joint limits, clear sweep and return paths, empty
   open jaws and physical cutoff. Set `CONTROLLER_KEY` for the HTTP API.
2. For either batch command, keep all four tablet corners and every box
   visible to the `overhead` camera. The detector handles up to five boxes.
   Have enough reachable, clear drop sites for the whole batch.
3. For an authorized physical run, append `--live` to one command above in an
   interactive terminal. Verify the direction and counts before confirming.
   `--setup FILE`, `--api URL`, `--wrist NAME` and `--minutes N` are live options.
   The search deadline defaults to five minutes across the whole command.
4. Recheck the destination before each descent. The carried box can obscure
   the wrist camera. Decline if the spot is occupied, unclear or crosses the
   border. Declining ends the command with the claw closed. Ctrl+C requests
   a stop. Inspect uncertain outcomes before giving further commands.
5. Completion ends the motion sequence. The operator still controls power.
   Inspect the placement and jaws. Only park with empty jaws and a clear return path.
