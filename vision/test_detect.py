import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import cv2
import numpy as np

from vision.detect import analyze, detect


def scene():
    image = np.full((240, 320, 3), 55, dtype=np.uint8)
    for x in [30, 180]:
        image[60:130, x:x+70] = 255
        image[60:66, x:x+70] = (0, 0, 230)
        image[110:130, x:x+70] = (220, 120, 0)
    return image


class DetectionTests(unittest.TestCase):
    def test_two_faces_rotated(self):
        for image in (scene(), cv2.rotate(scene(), cv2.ROTATE_90_CLOCKWISE)):
            boxes = detect(image)
            self.assertEqual(len(boxes), 2)
            for x, y, x2, y2 in boxes:
                self.assertGreater(x2-x, 60)
                self.assertGreater(y2-y, 60)

    def test_red_alone(self):
        image = scene()
        image[110:130] = 255
        self.assertEqual(detect(image), [])

    @patch("vision.detect.subprocess.run")
    def test_missing_phone_still_reports_wrist(self, run):
        def capture(cmd, **kwargs):
            self.assertEqual(cmd[:3], ["rua", "camera", "snapshot"])
            if cmd[3] == "overhead":
                raise subprocess.CalledProcessError(3, cmd)
            cv2.imwrite(cmd[-1], scene())
            return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps({}))

        run.side_effect = capture
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            phone = analyze("overhead", "overhead", "demo", folder)
            wrist = analyze("wrist", "cam", "demo", folder)
            self.assertEqual(phone["status"], "capture_failed")
            self.assertIsNone(wrist["captured_at_unix_ns"])
            self.assertEqual(len(wrist["boxes_xyxy"]), 2)

    @patch("vision.detect.subprocess.run")
    def test_stale(self, run):
        run.return_value.stdout = '{"captured_at_unix_ns": 1}'
        self.assertEqual(analyze("wrist", "cam", "demo", Path("."))["status"], "stale")

    def test_black_frame(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "black.jpg"
            cv2.imwrite(str(path), np.zeros_like(scene()))
            self.assertEqual(analyze("overhead", path, None, path.parent)["status"], "black_frame")
