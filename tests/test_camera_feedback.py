"""Offline checks with real JPEGs, a fake RUA command and no model download."""

import io
import json
import subprocess
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import camera_feedback
import cv2
import numpy as np
import ollama


def jpeg(value: int) -> bytes:
    image = np.full((32, 32), value, dtype=np.uint8)
    return cv2.imencode(".jpg", image)[1].tobytes()


class CameraFeedbackTest(unittest.TestCase):
    def setUp(self) -> None:
        self.now = 1_800_000_000_000_000_000
        self.stamp = self.now - 1_000
        self.images = [jpeg(0), jpeg(255)]
        self.feedback = {
            "view_clear": False,
            "status": "unclear",
            "evidence": "No box visible",
            "suggestion": "Check view",
        }

    def observation(self, command: list[str], **kwargs) -> subprocess.CompletedProcess:
        self.assertEqual(command[:4], ["rua", "observation", "--raw", "--output"])
        self.assertEqual(command[5:], ["--robot", "bench", "--camera", "wrist"])
        path = Path(command[4]) / "000.jpg"
        path.write_bytes(self.images.pop(0))
        report = {
            "status": "observation_captured",
            "cameras": {
                "wrist": {"path": str(path), "captured_at_unix_ns": str(self.stamp)}
            },
            "state": {
                "arms": [
                    {
                        "arm": "left",
                        "mode": "holding",
                        "gripper_opening": 0.4,
                        "sampled_unix_nano": str(self.now),
                    }
                ]
            },
        }
        self.stamp += 1
        return subprocess.CompletedProcess(
            command, 0, stdout=json.dumps(report).encode()
        )

    def run_loop(self, *options: str) -> list[dict]:
        argv = [
            "camera_feedback.py",
            "--robot",
            "bench",
            "--camera",
            "wrist",
            "--count",
            "2",
            "--interval",
            "0",
            *options,
        ]
        output = io.StringIO()
        with (
            patch("sys.argv", argv),
            patch("time.time_ns", return_value=self.now),
            patch("subprocess.run", side_effect=self.observation),
            patch.object(ollama.Client, "chat") as self.chat,
            redirect_stdout(output),
        ):
            self.chat.return_value = ollama.ChatResponse(
                message=ollama.Message(
                    role="assistant", content=json.dumps(self.feedback)
                )
            )
            camera_feedback.main()
        return [json.loads(line) for line in output.getvalue().splitlines()]

    def test_changes_and_saved_evidence(self) -> None:
        with TemporaryDirectory() as tmp:
            folder = Path(tmp) / "trial"
            first, second = self.run_loop("--save", str(folder))
            self.chat.assert_not_called()
            self.assertIsNone(first["cameras"]["wrist"]["change_percent"])
            self.assertEqual(second["cameras"]["wrist"]["change_percent"], 100)
            self.assertEqual(second["arms"]["left"]["gripper_opening"], 0.4)
            self.assertEqual((folder / "0001/000.jpg").read_bytes(), jpeg(0))
            self.assertEqual((folder / "0002/000.jpg").read_bytes(), jpeg(255))
            self.assertEqual(
                json.loads((folder / "0002/feedback.json").read_text()), second
            )

    def test_goal_compares_previous_and_current_frames(self) -> None:
        _, second = self.run_loop("--goal", "Box inside DROP")
        self.assertEqual(second["feedback"]["status"], "unclear")
        message = self.chat.call_args.kwargs["messages"][0]
        self.assertIn("Box inside DROP", message["content"])
        self.assertEqual(message["images"], [jpeg(0), jpeg(255)])

    def test_qwen_markdown_reply_is_validated(self) -> None:
        reply = "```json\n" + json.dumps(self.feedback) + "\n```"
        self.assertEqual(camera_feedback.Feedback.from_reply(reply).status, "unclear")
        with self.assertRaises(ValueError):
            camera_feedback.Feedback.from_reply(reply.replace("unclear", "guess"))

    def test_hidden_view_overrides_a_positive_verdict(self) -> None:
        self.feedback["status"] = "met"
        self.assertEqual(
            camera_feedback.Feedback.from_reply(json.dumps(self.feedback)).status,
            "unclear",
        )
        self.feedback["view_clear"] = True
        self.assertEqual(
            camera_feedback.Feedback.from_reply(json.dumps(self.feedback)).status, "met"
        )

    def test_stale_capture_never_reaches_the_model(self) -> None:
        self.stamp -= 6_000_000_000
        with (
            self.assertRaisesRegex(SystemExit, "1"),
            patch("sys.stderr", io.StringIO()),
        ):
            self.run_loop("--goal", "Box inside DROP")
        self.chat.assert_not_called()

    def test_repeated_timestamp_is_rejected(self) -> None:
        with (
            patch("time.time_ns", return_value=self.now),
            patch("subprocess.run", side_effect=self.observation),
        ):
            previous, _ = camera_feedback.capture(["wrist"], "bench", {})
            self.stamp -= 1
            with self.assertRaisesRegex(ValueError, "did not advance"):
                camera_feedback.capture(["wrist"], "bench", previous)

    def test_missing_camera_is_rejected(self) -> None:
        with patch("subprocess.run") as rua:
            rua.return_value.stdout = b'{"status":"observation_captured","cameras":{}}'
            with self.assertRaisesRegex(ValueError, "missing camera"):
                camera_feedback.capture(["wrist"], "bench", {})

    def test_invalid_model_verdict_is_rejected(self) -> None:
        self.feedback["status"] = "guess"
        with (
            self.assertRaisesRegex(SystemExit, "1"),
            patch("sys.stderr", io.StringIO()),
        ):
            self.run_loop("--goal", "Box inside DROP")
        self.assertEqual(self.chat.call_count, 1)
