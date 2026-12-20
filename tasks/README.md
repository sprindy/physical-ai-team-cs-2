# Arena box tasks

What the robot does with the boxes on the table. Four tasks can be run. The others in [`task_catalog.json`](task_catalog.json) repeat them.

| Task | What it does |
| --- | --- |
| `find_boxes` | Looks with the arm camera. If it sees no box, sweeps until it does. |
| `find_boxes_outside_arena` | The same, until it sees a box outside the arena. |
| `move_box_inside_arena` | Finds a box outside, picks it up and puts it on a clear part of the arena. |
| `move_box_outside_arena` | Finds a box inside, picks it up and puts it on clear table. |

The arm camera finds and lines up on boxes. The `overhead` phone only decides where to look first, and everything works without it. Both use [`../object-detection`](../object-detection/README.md), and every move goes through [`../controller`](../controller/README.md).

> **Tested in simulation only.** Detection was also checked on two photos of the arena. Real arm camera pictures, grip, reach and timing are TBD.

See [cmds/](../cmds/README.md) for the single-box shortcuts and multi-box
commands. The multi-box commands require an overhead view to verify progress.

## Set up

You need Node.js 24 and a controller with the HTTP API and the `shift` move.

```sh
cd tasks
npm ci
npm test
```

To practice, start the controller without `--live` in one terminal. The key is any text of 16 or more characters.

```sh
export CONTROLLER_KEY="choose-a-long-key"
cd controller && npm start -- --api
```

Then run a find task on a photo in another. It shows the steps, not reach or grip.

```sh
export CONTROLLER_KEY="choose-a-long-key"
cd tasks
node run.js find_boxes --setup setup.example.json \
  --image ../box_arena_photos/two_boxes_on_black_tablet_arena.jpeg
```

## Teach the robot once

The dashboard does this from one box with **Learn from a box** on its
[Mission tab](../client/README.md#run-a-mission). The lessons below are the
same ones, typed in a terminal.

Start the controller with `npm run live`, follow its safety steps and type `enable`. Move the arm by typing phrases there, such as `shift z -20` or `turn shoulder_pan 5 deg`. Keep the claw pointing straight down. Results go to `setup.json`.

1. **Grip.** Put a box on the table, centered between the open jaws at the height to grip it. Measure the arena's thickness in mm. The arm then goes straight up 100 mm and takes a picture, and you enter the length of the box's red stripe in pixels.

   ```sh
   node run.js teach grasp --live --pad 8
   ```

2. **Places to look from.** At that same height, move to one end of the area and run this. Repeat at the other end and anywhere between that needs its own pose. The sweep goes straight from each pose to the next, stopping at least every 15°, so check that whole path is clear. Some stops must look at clear arena and some at clear table, because those become the places to put boxes down.

   ```sh
   node run.js teach look --live
   ```

   One arc only sees boxes near it. If boxes can be closer or further out, teach a second arc that comes back at another reach. `--reset` starts the list again.

3. **Phone (optional).** Hold the claw over the middle of the arena, then enter where the arm's base is in the phone's picture. Repeat if the phone or the arena moves.

   ```sh
   node run.js teach overhead --live
   ```

## Run a task

```sh
node run.js move_box_inside_arena --live
```

It asks once before moving. Ctrl+C stops the arm. `--minutes` sets how long it keeps looking, 5 by default. The result is one line of JSON, and the exit code is 0 only if the task succeeded.

A task ends at the first refused, limited or uncertain move and never retries. If the claw may hold a box, it stays closed. Tasks can't turn the motors on or off. Only type `park` in the controller after checking the jaws are empty and the return path is clear.

## What it can't see

- A box must show its red stripe, white panel and blue end. Boxes lying on another side are often missed, in one photo 4 of 5. "Not found" doesn't mean the table is empty.
- A spot only counts as clear if it shows no printed colors. In our photos that also ruled out the boxes the detector missed.
- Boxes on the arena's edge, partly out of view or too close together to grip are left alone and reported.
- There is no obstacle detection. Keep hands, cables and tall objects out of the sweep.

## Shared scene model

- **Arena**: the black tablet used in `box_arena_photos/Black_Tablet_is_the_Arena.jpeg`.
- **Inside arena**: a box is fully supported by the arena surface.
- **Outside arena**: a box is fully off the arena surface.
- **Box**: a visible LED-product box with a cardboard top and sides. Ignore cables, tablets, people, and unrelated objects.
- **Count**: count each box once, even if it appears in multiple views or is partly occluded.

Before motion, the scene layer must report:

```text
arena: {visible, polygon_or_bounds, confidence}
boxes: [{id, position, orientation, inside_arena, confidence, graspable}]
```

A motion step may run only when the camera view is fresh, the target box and destination are visible, the path is clear, and the target is unambiguous.

## Repeated tasks

The [command runner](../cmds/README.md) implements the two all-box tasks. Moving exactly N boxes is still planned.

| Task | Human example | Result |
| --- | --- | --- |
| `put_all_boxes_on_arena` | "Put all boxes on the arena" | Every detected box is placed fully inside the arena. |
| `move_n_boxes_outside_arena` | "Move two boxes outside of the arena" | Exactly the requested number of boxes is placed fully outside the arena. |
| `move_all_boxes_outside_arena` | "Move all boxes outside the arena" | Every detected box is placed fully outside the arena. |

## Safety and clarification rules

1. Never infer millimetres from pixels or from a single ambiguous image. The tasks line up by making small moves and watching the picture, and take heights from the arm's reported position. Only a calibrated `position` from the detector may be used as a coordinate.
2. Do not move a box that is partially hidden, unstable, touching an object, or not clearly graspable.
3. Stop and ask for clarification if:
   - the arena cannot be identified confidently;
   - a target count differs from the number of visible boxes;
   - `N` boxes are not enough for a valid outside-arena count;
   - two boxes overlap and cannot be distinguished;
   - there is no known safe inside or outside destination pose;
   - an attempted grasp fails or a box shifts unexpectedly.
4. Process one box at a time.
5. Re-observe after each placement and verify the final state.
6. Leave the motors disabled after a task unless the human explicitly requests continued motion.

## Execution state

Every task uses a common state machine:

```text
OBSERVE -> VALIDATE -> PLAN -> CONFIRM -> PICK -> VERIFY_PICK -> PLACE -> VERIFY_PLACE -> OBSERVE_FINAL
```

`CONFIRM` is mandatory for instructions that change the arena state. For an unambiguous and low-risk demo, confirmation can be a task status shown to the human before the first motion. If uncertainty is present, pause and request human input instead.

### Follow a task from another program

`runTask` and `withTaskSession` take two optional functions, which the [dashboard](../client/README.md#run-a-mission) uses to show a task as it runs.

- `stage(name)` is called as each step of a transfer starts: `observe`, `align`, `pick`, `carry`, `place`, `verify`. `OBSERVE` to `PLAN` above are `observe` and `align`. The two `VERIFY` states are checks inside `pick`, `carry` and `verify`.
- `progress({ moved, left, total, counts })` is called by the all-box commands with the overhead count before the first box and after each one.

An error that ends a task has a `code`. Its `holding` is true if the claw may still hold a box.
