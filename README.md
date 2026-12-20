# physical-ai-team-cs-2

Starter repository for **Team CS-2** at the [Physical AI Hackathon by Hebbian Robotics & OpenAI](https://luma.com/8lkh4gy4?tk=tL6yGo) using the **SO-101** robot arm and **Hebbian RUA (`hebbian-rua==0.3.0`)**.

## Safety First

- Verify workspace clearance around the SO-101 arm before enabling torque or running motion.
- Keep the physical power cutoff accessible at all times.
- Support the arm before disabling torque immediately (`--disable` safely returns the arm to its rest pose before turning torque off).
- Always start with `--status-only` to confirm live telemetry before powering motors.

## Prerequisites

- Python 3.12+ and [`uv`](https://docs.astral.sh/uv/getting-started/installation/)
- Optional: [`jq`](https://jqlang.org/download/) for exporting short-lived RUA Cloud tokens

Install dependencies:

```sh
uv sync
```

## 1. Connect to Your Robot

### Option A — Assigned Arm on Hebbian RUA Cloud

Sign in with the bundled `rua` CLI, select your assigned robot, and export connection variables:

```sh
uv run rua auth login
uv run rua arms robots
uv run rua select <ROBOT_ID>
uv run rua state
```

Then export the session values (or copy `.env.example` to `.env`):

```sh
export RUA_API_URL="<API_URL_FROM_LOGIN>"
export RUA_ROBOT="<ROBOT_ID>"
export RUA_API_TOKEN="$(uv run rua auth token --api-url "$RUA_API_URL" | jq -er '.access_token')"
```

### Option B — Local SO-101 Station (or MuJoCo Simulator)

If you are running the RUA server locally on `http://127.0.0.1:8792`, no token is needed—just start the station and run the demos directly.

## 2. Activate & Test the Robot (`demos/activate_robot.py`)

1. **Read-only telemetry check** (no motor torque):

   ```sh
   uv run demos/activate_robot.py --status-only
   ```

2. **Activate torque only** (holds current pose without moving):

   ```sh
   uv run demos/activate_robot.py --enable-only
   ```

3. **Full activation demo** (enables torque, previews a safe pose, moves gently, and waves the gripper):

   ```sh
   uv run demos/activate_robot.py --x 0.18 --y 0.0 --z 0.16 --speed 0.25
   ```

   Add `--rehome` to return to the saved rest pose afterward, or `--disable` to return home and turn off motor torque.

## 3. Run the OpenAI Robot-Use Agent (`demos/openai_agent_demo.py`)

Set `OPENAI_API_KEY` in `.env` (or export it in your shell), then start with a stationary observation prompt:

```sh
uv run demos/openai_agent_demo.py "Describe what you see and report the current arm pose. Keep the arm still."
```

Once verified, give it a live physical task:

```sh
uv run demos/openai_agent_demo.py --camera wrist "Open and close the gripper twice to wave hello."
```
