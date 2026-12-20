"""Watch RUA cameras and optionally check a visible goal with local Qwen."""

import argparse
import json
import math
import subprocess
import time
from dataclasses import dataclass
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Literal

import cv2
import httpx
import numpy as np
import ollama
from pydantic import BaseModel, Field, StrictBool


@dataclass
class Frame:
    timestamp: int
    jpeg: bytes
    gray: np.ndarray

    def change_percent(self, previous: "Frame | None") -> float | None:
        if previous is None or previous.gray.shape != self.gray.shape:
            return None
        difference = cv2.absdiff(previous.gray, self.gray)
        return round(100 * float(np.mean(difference > 25)), 2)


class Feedback(BaseModel, extra="forbid"):
    view_clear: StrictBool
    status: Literal["met", "not_met", "unclear"]
    evidence: str = Field(min_length=1)
    suggestion: str = Field(min_length=1)

    @classmethod
    def from_reply(cls, text: str) -> "Feedback":
        text = text.strip()
        if text.startswith("```") and text.endswith("```"):
            text = text[3:-3].removeprefix("json").strip()
        result = cls.model_validate_json(text)
        if not result.view_clear:
            result.status = "unclear"
        return result


def capture(
    cameras: list[str], robot: str | None, previous: dict[str, Frame]
) -> tuple[dict[str, Frame], dict]:
    """Use the CLI's saved login. Only the read-only observation command is used."""
    with TemporaryDirectory() as folder:
        command = ["rua", "observation", "--raw", "--output", folder]
        if robot:
            command.extend(["--robot", robot])
        for camera in cameras:
            command.extend(["--camera", camera])
        result = subprocess.run(command, check=True, stdout=subprocess.PIPE, timeout=30)
        observation = json.loads(result.stdout)
        if observation.get("status") != "observation_captured":
            raise ValueError("RUA could not capture the observation")
        frames = {}
        for name in cameras:
            info = observation["cameras"].get(name)
            if not info:
                raise ValueError(f"{name}: missing camera")
            stamp = int(info.get("captured_at_unix_ns") or 0)
            if abs(time.time_ns() - stamp) > 5_000_000_000:
                raise ValueError(f"{name}: missing or stale camera timestamp")
            if name in previous and stamp <= previous[name].timestamp:
                raise ValueError(f"{name}: camera timestamp did not advance")
            jpeg = Path(info["path"]).read_bytes()
            gray = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_GRAYSCALE)
            if gray is None:
                raise ValueError(f"{name}: unreadable image")
            frames[name] = Frame(stamp, jpeg, cv2.GaussianBlur(gray, (5, 5), 0))

    arms = {
        arm["arm"]: {
            "mode": arm["mode"],
            "fault": arm.get("fault"),
            "gripper_opening": arm["gripper_opening"],
            "sampled_unix_nano": arm["sampled_unix_nano"],
        }
        for arm in observation["state"]["arms"]
    }
    return frames, arms


def assess(
    client: ollama.Client,
    model: str,
    goal: str,
    previous: dict[str, Frame],
    current: dict[str, Frame],
    arms: dict,
) -> Feedback:
    labels, images = [], []
    for when, frames in [("previous", previous), ("current", current)]:
        for name, frame in frames.items():
            labels.append(f"{when} {name}")
            images.append(frame.jpeg)
    openings = {name: arm["gripper_opening"] for name, arm in arms.items()}
    wrist_hint = ""
    if any("wrist" in name for name in current):
        wrist_hint = (
            "The two white fingers with dark pads at the bottom of this wrist "
            "view are the robot gripper. Ignore distant background activity.\n"
        )
    prompt = (
        f"Images in order: {', '.join(labels)}. Use previous views only for comparison. "
        f"Jaw opening (0 closed, 1 open): {openings}. This cannot prove a grasp. "
        f"{wrist_hint}"
        f"Is this statement true in the CURRENT view? {goal}\n"
        "Answer only about that statement. Set view_clear to false if the relevant "
        "area is hidden. Choose status met for yes, not_met for no, unclear when "
        "uncertain. No motion commands. Return a single JSON object with this "
        "schema: {evidence: string, view_clear: boolean, status: string, "
        "suggestion: string}. Be brief and suggest a visual check for the operator."
    )
    # Some Ollama builds lack structured output support. Validate the JSON here.
    response = client.chat(
        model=model,
        messages=[{"role": "user", "content": prompt, "images": images}],
        think=False,
        options={"temperature": 0, "num_ctx": 4096, "num_predict": 200},
    )
    return Feedback.from_reply(response.message.content or "")


def watch(args: argparse.Namespace, client: ollama.Client) -> None:
    previous = {}
    if args.save:
        args.save.mkdir(parents=True)
    step = 0
    while not args.count or step < args.count:
        step += 1
        frames, arms = capture(args.camera, args.robot, previous)
        report = {
            "step": step,
            "arms": arms,
            "cameras": {
                name: {
                    "captured_at_unix_ns": str(frame.timestamp),
                    "change_percent": frame.change_percent(previous.get(name)),
                }
                for name, frame in frames.items()
            },
        }
        if args.goal:
            feedback = assess(client, args.model, args.goal, previous, frames, arms)
            report.update(
                goal=args.goal, model=args.model, feedback=feedback.model_dump()
            )
        oldest = min(frame.timestamp for frame in frames.values())
        report["age_seconds"] = round((time.time_ns() - oldest) / 1e9, 2)
        if args.save:
            folder = args.save / f"{step:04}"
            folder.mkdir()
            for index, (name, frame) in enumerate(frames.items()):
                filename = f"{index:03}.jpg"
                (folder / filename).write_bytes(frame.jpeg)
                report["cameras"][name]["file"] = filename
            (folder / "feedback.json").write_text(json.dumps(report, indent=2) + "\n")
        print(json.dumps(report), flush=True)
        previous = frames
        if step != args.count:
            time.sleep(args.interval)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--camera", action="append", required=True, help="Repeat for more views"
    )
    parser.add_argument("--robot", help="Defaults to the CLI selection or only robot")
    parser.add_argument("--goal", help="Visible condition to check with local Ollama")
    parser.add_argument("--model", default="qwen3.5:4b")
    parser.add_argument("--count", type=int, default=0, help="0 watches until Ctrl+C")
    parser.add_argument(
        "--interval", type=float, default=1, help="Seconds between checks"
    )
    parser.add_argument(
        "--save", type=Path, help="New directory for JPEGs and feedback"
    )
    args = parser.parse_args()
    if args.count < 0 or not math.isfinite(args.interval) or args.interval < 0:
        parser.error("--count and --interval must be nonnegative")
    try:
        with ollama.Client(
            host="http://127.0.0.1:11434",
            timeout=90,
            trust_env=False,
            follow_redirects=False,
        ) as client:
            watch(args, client)
    except KeyboardInterrupt:
        pass
    except (
        OSError,
        ValueError,
        KeyError,
        cv2.error,
        httpx.HTTPError,
        subprocess.SubprocessError,
        ollama.ResponseError,
    ) as error:
        parser.exit(1, f"Camera feedback stopped: {error}\n")


if __name__ == "__main__":
    main()
