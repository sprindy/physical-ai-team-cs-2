# Arena box tasks

These tasks describe what the robot should do after it receives a natural-language instruction and observes the tabletop.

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

## Basic tasks

| Task | Human example | Result |
| --- | --- | --- |
| `put_all_boxes_on_arena` | "Put all boxes on the arena" | Every detected box is placed fully inside the arena. |
| `move_n_boxes_outside_arena` | "Move two boxes outside of the arena" | Exactly the requested number of boxes is placed fully outside the arena. |
| `move_all_boxes_outside_arena` | "Move all boxes outside the arena" | Every detected box is placed fully outside the arena. |

## Safety and clarification rules

1. Never infer millimetres from pixels or from a single ambiguous image.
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
