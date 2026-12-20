# Two-camera pad tracking

Open the [dashboard](../client/README.md). Aim the overhead iPhone and one
wrist camera at the entire dark pad on a light table. Leave a margin around
all four corners. Both views need at least two of the same cartons with
visible red and blue ends. Keep the scene still while comparing views.

White rings and shared numbers indicate matches. The map uses iPhone IDs
and keeps unmatched iPhone detections. It omits unmatched wrist detections
to avoid duplicates. If the phone loses the pad, the map can switch to the
wrist perspective and its temporary IDs. Without a usable view it clears.

## Implementation

- dashboard.js analyzes decoded frames locally using the shared detector.
  It accepts overhead and the first active wrist or *_wrist stream.
- fusion.js tries four corner rotations and projects wrist detections into
  phone pixels using the pad plane. It checks position, size and red-to-blue
  direction, rejecting ambiguous pairs and near-tied orientations.
- Samples expire after four seconds. The maximum pair gap is 800 ms.
  When both capture timestamps exist, the wrist contributes 35% of the
  center estimate. Otherwise the dashboard estimates arrival times using
  server frame ages and reduces the wrist weight to 20%. These weights
  are heuristics. Arrival time cannot detect all upstream buffering.
- Purple includes disagreement about pad membership. Carton height,
  oblique views and motion can introduce projection errors. The 3D view
  illustrates height. It provides no measured depth or robot coordinates
  and sends no movement commands.

Run from the repository root with Node 20.3 or newer.

```sh
npm --prefix camera-fusion test
npm --prefix client test
```
