# Detect LED cartons in two camera views

This read-only OpenCV tool looks for the red stripe and white/blue panel on
our LED cartons. It estimates visible printed faces, not full 3D boxes.
It has no arm commands and needs no model server.

From the repository root, with Python 3.12 and a signed-in RUA CLI on PATH:

```sh
uv venv vision/.venv --python 3.12
uv pip install --python vision/.venv/bin/python 'opencv-python-headless>=4.9' 'numpy>=1.26'
rua camera list --robot host5-robot17
vision/.venv/bin/python vision/detect.py --robot host5-robot17
```

Start the phone stream as [overhead](../README.md#1-check-the-assigned-arm-and-camera).
Override camera names with `--overhead NAME --wrist NAME`.
For local images and unit tests, no robot or login is needed.

```sh
vision/.venv/bin/python vision/detect.py --images overhead.jpg wrist.jpg
vision/.venv/bin/python -m unittest vision.test_detect
```

Each run saves annotated JPEGs and detections.json in a new ignored
`recordings/boxes-*` directory. Keep images private. Each view reports its own
width, height and rectangles [left, top, right, bottom] in pixels from the top
left, with right and bottom exclusive. An empty list means no candidate passed
the filters. A nonzero exit reports an unavailable or invalid view while
preserving results for the other camera. A timestamp more than five seconds
from local time is rejected. A null timestamp means freshness is unknown,
which can happen on phone streams.

Snapshots are requested concurrently but are not synchronized. The same carton
can appear in both views. Do not add counts or use these pixels as robot
coordinates. Glare, small or hidden labels, similarly colored packaging and
camera angle can cause misses or false positives. Verify the overlays before
using them for any subsequent calibration work.
