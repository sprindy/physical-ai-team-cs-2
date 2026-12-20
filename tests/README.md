# Camera feedback

Watch the robot from a second terminal while someone runs the controller.
The script only calls `rua observation`. It never enables, moves or stops the arm.

## Setup

Run these commands from the team repository root with Python 3.11+ and the
[RUA CLI](https://github.com/Hebbian-Robotics/rua/blob/main/cli/README.md).
Use `rua auth login` if you haven't signed in yet.

```sh
python3 -m venv tests/.venv
tests/.venv/bin/python -m pip install -r tests/requirements.txt
rua camera list --robot host5-robot17
```

## Watch

Use the camera name returned by RUA. This example samples the wrist three times.

```sh
tests/.venv/bin/python tests/camera_feedback.py --robot host5-robot17 \
  --camera host5_arm17_wrist --count 3
```

Each JSON line includes arm state and the percentage of pixels that changed
since the previous frame. The first frame has no baseline. Lighting and wrist
motion can change this number even when the object stays still.

## Check a goal

Start [Ollama](https://ollama.com/download) with `OLLAMA_NO_CLOUD=1 ollama serve` in another
terminal if needed. Download the model once with `ollama pull qwen3.5:4b`.

```sh
tests/.venv/bin/python tests/camera_feedback.py --robot host5-robot17 \
  --camera host5_arm17_wrist --goal "A box is visible between the jaws"
```

With `--goal`, local Qwen compares the previous and current images and reports
`met`, `not_met` or `unclear`, evidence and a suggested check. Review the images
before acting. A model verdict applies to the captured scene and may be wrong.
`age_seconds` shows the age of the oldest current image when the answer arrives.
If Qwen reports a blocked view, the loop always returns `unclear`. The wrist
prompt describes robot 17's white fingers and dark pads at the bottom of the
image. Adjust `wrist_hint` for a different gripper or camera mounting.

For the [box demo](../README.md), add `--camera overhead` when that feed is
available and try `--goal "The box is fully inside DROP and the jaws are empty"`.

- Use Ctrl+C to end the loop. `--interval 2` waits two seconds after each check.
- Use `--model qwen3.5:9b` if you have downloaded the larger model.
- Use `--save tests/runs/trial1` for a new folder with JPEGs and feedback per
  step. By default the script discards the temporary JPEGs after reading them.
- If an image is missing, over five seconds old or has a repeated timestamp,
  check the feed and restart. Camera and arm timestamps can differ.

Run offline tests with `tests/.venv/bin/python -m unittest discover -s tests`.
