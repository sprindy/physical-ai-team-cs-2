# Object detection

This folder owns the overhead LED carton detector, tracking, camera annotations
and 3D pad view. Run the synthetic tests from the repository root with Node.js
20.3 or later. No package install, camera or robot connection is required.

```sh
npm --prefix object-detection test
```

## Integration

The [dashboard](../client/README.md) serves only the two browser modules.
It calls `setupTracking(canvas, slider, reset, status)` from `scene.js`, then
`update(image)` after decoding each overhead image and `clear(reason)` on loss
of the feed. The detector never sends commands or requests camera frames.

For detector changes, edit `tracking.js` and add cases in `test/`.
`locate({data, width, height})` accepts RGBA pixels and returns null if no pad
is found. Otherwise it returns pad corners, a scale estimate and up to five
boxes. Each box has a center (x, y) in input pixels, an angle in radians,
estimated length and width in pixels, a ranking score and a zone
(`in`, `edge`, `out`). `assignIds(frame, previous)` adds temporary IDs.
Change drawing and rotation in `scene.js`. Keep the integration stable so
dashboard and controller work can proceed independently.

### Track the five LED boxes

Keep the entire dark rectangular pad and the red and blue ends of the cartons
visible against a light tabletop. The browser analyzes each decoded overhead
frame locally. Matching numbers identify the same detection on the video and
in the rotatable 3D view. Reset restores the camera-facing orientation.

- Green means the estimated center is on the target pad. Amber means outside.
  Purple indicates a center within roughly 3% of the pad’s characteristic
  length (square root of its image area) from an edge.
- Missing detections disappear. The map clears if the pad is lost, the phone
  disconnects or frames stop arriving for four seconds.
- The model estimates center positions relative to the pad in image space.
  Height is illustrative. Perspective, occlusion, lighting, dark objects and
  similar packaging can affect the result. Numbers may change after crossing
  or occlusion. An inside center does not establish full containment or safe
  robot clearance. These estimates never control the arm.
