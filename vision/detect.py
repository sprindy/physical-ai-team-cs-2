"""Find likely LED carton faces independently in overhead and wrist images."""
import argparse
import json
import subprocess
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import cv2
import numpy as np


def detect(image):
    """Estimate a printed face from its red end stripe and white/blue panel."""
    height, width = image.shape[:2]
    h, s, v = cv2.split(cv2.cvtColor(image, cv2.COLOR_BGR2HSV))
    red = (((h < 10) | (h > 170)) & (s > 125) & (v > 155)).astype(np.uint8)
    blue = ((h >= 85) & (h <= 125) & (s > 55) & (v > 85)).astype(np.uint8)
    white = ((s < 65) & (v > 155)).astype(np.uint8)
    radius = max(1, round(min(height, width) / 165))
    kernel = np.ones((2 * radius + 1,) * 2, np.uint8)
    stripes = cv2.morphologyEx(red, cv2.MORPH_CLOSE, kernel)
    candidates = []
    # Small, compressed wrist frames often lose saturation along the band.
    faded = (((h < 12) | (h > 165)) & (s > 65) & (v > 140)).astype(np.uint8)
    masks = [red, stripes]
    if min(height, width) <= 300:
        for shape in [(7, 1), (1, 7)]:
            masks.append(cv2.morphologyEx(faded, cv2.MORPH_OPEN, np.ones(shape, np.uint8)))
    contours = [
        contour for mask in masks
        for contour in cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)[0]
    ]
    channels = cv2.merge([faded, white, blue])
    for contour in contours:
        rect = cv2.minAreaRect(contour)
        short, long = sorted(rect[1])
        if long < max(16, min(height, width) * .075) or not .025 * long <= short <= .22 * long:
            continue
        corners = cv2.boxPoints(rect)
        axis = max((corners[1] - corners[0], corners[2] - corners[1]), key=np.linalg.norm)
        center = np.array(rect[0], np.float32)
        edge = np.array([center - axis / 2, center + axis / 2])
        # Test both directions because cartons can face either way.
        for sign in (-1, 1):
            normal = sign * np.array([-axis[1], axis[0]])
            face = np.vstack((edge, edge[::-1] + normal))
            transform = cv2.getPerspectiveTransform(
                face, np.float32([[0, 0], [63, 0], [63, 63], [0, 63]])
            )
            panel = cv2.warpPerspective(channels, transform,
                                        (64, 94), flags=cv2.INTER_NEAREST)
            if panel[:6, :, 0].mean() < .18 or panel[9:64, :, 1].mean() < .22:
                continue
            cyan = max(panel[35:64, :, 2].mean(), panel[64:, :, 2].mean())
            if cyan < .055:
                continue
            x, y, w, h_box = cv2.boundingRect(face)
            box = [max(0, x), max(0, y), min(width, x+w), min(height, y+h_box)]
            candidates.append((float(min(cyan, .10)) * long, box))
    # Suppress fragments of the same stripe, keeping the strongest panel.
    boxes = []
    for _, box in sorted(candidates, reverse=True):
        x, y, x2, y2 = box
        if any(a <= (x+x2)/2 <= c and b <= (y+y2)/2 <= d for a,b,c,d in boxes):
            continue
        boxes.append(box)
    return boxes


def analyze(role, source, robot, folder):
    """Take a new snapshot or read a local image. Never reuse previous files."""
    stamp = None
    try:
        if robot:
            path = folder / f"{role}.jpg"
            result = subprocess.run(
                ["rua", "camera", "snapshot", source, "--robot", robot, "--out", str(path)],
                capture_output=True, check=True, timeout=20,
            )
            stamp = json.loads(result.stdout).get("captured_at_unix_ns")
            if stamp is not None and abs(time.time_ns() - int(stamp)) > 5_000_000_000:
                return {"status": "stale"}
        else:
            path = Path(source)
        image = cv2.imread(str(path))
        if image is None:
            return {"status": "unreadable"}
        if np.max(image) < 12:
            return {"status": "black_frame"}
        boxes = detect(image)
        for x, y, x2, y2 in boxes:
            cv2.rectangle(image, (x, y), (x2-1, y2-1), (0, 240, 0), 2)
        if not cv2.imwrite(str(folder / f"{role}-detections.jpg"), image):
            return {"status": "write_failed"}
        return {
            "status": "ok",
            "captured_at_unix_ns": stamp,
            "size_wh": list(image.shape[1::-1]),
            "boxes_xyxy": boxes,
        }
    except subprocess.CalledProcessError as exc:
        return {"status": "capture_failed", "exit_code": exc.returncode}
    except (subprocess.TimeoutExpired, OSError, ValueError, cv2.error) as exc:
        return {"status": "error", "reason": type(exc).__name__}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--robot", help="RUA robot ID or location")
    mode.add_argument("--images", nargs=2, metavar=("OVERHEAD", "WRIST"))
    parser.add_argument("--overhead", default="overhead")
    parser.add_argument("--wrist", default="host5_arm17_wrist")
    parser.add_argument("--out", type=Path, default=Path("recordings"))
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    folder = Path(tempfile.mkdtemp(prefix="boxes-", dir=args.out))
    sources = args.images or (args.overhead, args.wrist)
    if args.robot and sources[0] == sources[1]:
        parser.error("choose two different cameras")
    with ThreadPoolExecutor(max_workers=2) as pool:
        pending = {
            role: pool.submit(analyze, role, source, args.robot, folder)
            for role, source in zip(("overhead", "wrist"), sources)
        }
        views = {role: task.result() for role, task in pending.items()}
    report = json.dumps({"directory": str(folder), "views": views}, indent=2)
    (folder / "detections.json").write_text(report + "\n")
    print(report)
    return 0 if all(view["status"] == "ok" for view in views.values()) else 1


if __name__ == "__main__":
    raise SystemExit(main())
