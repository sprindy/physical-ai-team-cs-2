# Object detection

This folder owns the LED carton detector, tracking, camera annotations
and 3D pad view. Run the synthetic tests from the repository root with Node.js
20.3 or later. No package install, camera or robot connection is required.

```sh
npm --prefix object-detection test
```

## Integration

The [fusion module](../camera-fusion/README.md) calls the detector for
each camera and uses `setupScene` and `drawOverlay` from `scene.js` to
render the results. Detection runs locally without robot commands.

For detector changes, edit `tracking.js` and add cases in `test/`.
`locate({data, width, height})` accepts RGBA pixels and returns null if no pad
is found. Otherwise it returns pad corners, a scale estimate and up to five
boxes. Each box has a center (x, y) in input pixels, an angle in radians,
estimated length and width in pixels, a ranking score and a zone
(`in`, `edge`, `out`). `assignIds(frame, previous)` adds temporary IDs.
Change drawing and rotation in `scene.js`. Keep the integration stable so
dashboard and controller work can proceed independently.

### Close views and robot tasks

The [robot tasks](../tasks/README.md) use two more functions, which don't need
the pad's outline in view.

- `locateBoxes(image, unit)` finds cartons of a known size. `unit` is 0.8 of the
  red stripe's length in pixels, so look from one known height. Boxes also have
  `stripe`, the stripe's center, and `around`, the surface beside the box. The
  zone comes from that surface and can also be `unknown` near the picture's edge.
- `surface(image, {x, y, angle, length, width})` returns how much of a rectangle
  is `visible`, `dark`, `light` and `colored`, each from 0 to 1.

**Planned:** once the overhead view is calibrated, `locate()` can add
`position: {x, y}` to each box, in mm in the same frame as the controller's
`toolMm`. The tasks already go straight to a box that has one.

### Track the five LED boxes

Keep the entire dark rectangular pad and the red and blue ends of the cartons
visible against a light tabletop. The browser analyzes each decoded camera
frame locally. Matching numbers identify the same detection on the video and
in the rotatable 3D view. Reset restores the camera-facing orientation.

- Green means the estimated center is on the target pad. Amber means outside.
  Purple indicates a center within roughly 3% of the pad’s characteristic
  length (square root of its image area) from an edge.
- Missing detections disappear. The map clears when neither camera
  provides a usable pad view. Frames expire after four seconds.
- The model estimates center positions relative to the pad in image space.
  Height is illustrative. Perspective, occlusion, lighting, dark objects and
  similar packaging can affect the result. Numbers may change after crossing
  or occlusion. An inside center does not establish full containment or safe
  robot clearance. These estimates never control the arm.
