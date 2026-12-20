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

## Run the box commands

From the repository root with Node.js 24, install the task dependencies once.
Each command below starts a fresh simulation without a robot or credentials.

```sh
npm --prefix tasks ci
node cmds/run.js boxes-in
node cmds/run.js boxes-out
```

`boxes-in` moves all remaining outside boxes onto the tablet. `boxes-out`
clears it. Both move one box at a time and verify the count after each drop.
Use `box-in` or `box-out` for a single transfer.

See [cmds/](cmds/README.md) for commands, tests and the supervised live checklist.
[tasks/](tasks/README.md) provides the underlying search, pickup and placement
operations. Physical grip and reach with this setup remain TBD.

## Run it all from the dashboard

The [dashboard](client/README.md#run-a-mission) runs the same box commands from
its Mission tab, with the cameras, the detected arena and boxes, each step and
the result on one page. It can simulate them or run them on the arm.

```sh
npm --prefix tasks ci
npm --prefix controller ci
export CONTROLLER_KEY="choose-a-long-key"
cd controller && npm run live        # terminal 1, then type: enable
cd client && npm start               # terminal 2, same CONTROLLER_KEY
```

Open the Control link it prints. Try **Simulation** first. For **Real arm**,
[teach the station](tasks/README.md#teach-the-robot-once) once, keep someone at
the power cutoff and follow the checklist on the page.

| Part | What it does |
| --- | --- |
| [client/](client/README.md) | Dashboard: missions, live views and single commands |
| [cmds/](cmds/README.md) | The four box commands and how a batch stops |
| [tasks/](tasks/README.md) | Finding, lining up, picking and placing one box |
| [object-detection/](object-detection/README.md), [camera-fusion/](camera-fusion/README.md) | Finding the arena and the boxes in camera pictures |
| [controller/](controller/README.md) | The only part that moves the arm, through RUA |

## Detect and place a box with RUA Cloud

**Goal** — Codex looks at a camera image, finds a box on **A** or **B**
and uses the SO-101 to place it fully inside **DROP**. You measure each
spot once, so the camera only needs to tell which spot holds the box.

Use a light box that fits between the open jaws. Tape two box-sized
outlines and a larger DROP square on the table within reach. Label them
outside the outlines so the box can't hide the letters.

### 1. Check the assigned arm and camera

Install the [RUA CLI](https://github.com/Hebbian-Robotics/rua/blob/main/cli/README.md#install-and-run-the-cli) and
[sign in to RUA Cloud](https://github.com/Hebbian-Robotics/rua/blob/main/docs/cloud-quickstart.md#connect-with-the-cli) with
`rua auth login` if needed. Replace `ROBOT_ID` with your assigned robot's
ID from `rua arms robots`.

```sh
rua select ROBOT_ID
rua state
rua describe
rua camera list
```

Check for fresh feedback and note the arm name (`ARM` below). Replace
`overhead` with your fixed camera's name. To [use a phone](https://github.com/Hebbian-Robotics/rua/blob/main/docs/cameras.md#add-a-phone),
run `rua camera invite overhead`, open the private link on the phone,
select **Start streaming** and check `rua camera list` again.

```sh
rua observation --camera overhead --output "$(mktemp -d)"
```

Open the JPEG at the path printed by the CLI. Check that you can see all three spots and the jaws.
If you can't tell when the box lifts, add a side view for the grasp check.

### 2. Rehearse once with the spots empty

**Before motion** — Start from a supported rest pose. Have one operator
supervise with hands and cables clear and the physical power cutoff within
reach. To interrupt motion, run `rua stop ARM` to brake and hold. Stop the
agent too so it can't send another job.

1. Open the [cloud viewer](https://github.com/Hebbian-Robotics/rua/blob/main/docs/cloud-quickstart.md#open-the-viewer) on the same
   robot. In [Manual](https://github.com/Hebbian-Robotics/rua/blob/main/docs/so101-manual-control.md#controls), check that the model
   matches the arm. Select **Connect & Enable**, then **Set goal to current position**.
2. Center the open jaws above each mark. Lower in small steps to grasp
   height, keeping the fingertips off the table. Open **Motion options**,
   use **Preview coordinates** and check physical clearance before each **Move to goal**.
3. Record `tool.position_mm` from `rua state` at both heights. Use the same
   jaw orientation at both. Raise high enough for the box to clear the route
   before moving sideways.

| Mark | Above the box [x, y, z] mm | Grasp or release [x, y, z] mm | Approach and jaw yaw |
| --- | --- | --- | --- |
| A | | | |
| B | | | |
| DROP | | | |

With empty jaws and a clear path home, select **Disable & Disconnect**.
Wait for **disabled** before placing a box.

### 3. Detect first, then move one box

Codex can use the [rua-cli skill](https://github.com/Hebbian-Robotics/rua/blob/main/cli/README.md#agent-skill)
from the RUA checkout. To run Codex in this team project, install the skill
here once.

```sh
npx skills add Hebbian-Robotics/rua --skill rua-cli
```

Give Codex the completed table, robot ID, arm name and camera names.
Test this prompt with no box, then with one centered on A or B
and aligned with the jaws.

> Use the rua-cli skill. Only take a fresh observation and open the JPEG.
> Which pickup spot contains a centered box? Is DROP empty? If the view is
> unclear, say what you can't see. Leave the motors disabled.

Expect “no box” first, then the correct letter. Check the image yourself.
Only send the next prompt with the box in place and the route clear.

> Use rua-cli and my measured poses. Recheck the image. Proceed only with
> one centered box and an empty DROP. Never infer millimetres from pixels.
> Connect, enable the named arm and preview each move with the tested
> orientation. Open, approach from above, lower, then close in a separate
> step. Check the grasp, lift slightly and verify the box lifted with the
> jaws before carrying. Raise to clearance, move above DROP, lower to the
> release pose, open and retreat upward. Verify in a fresh image that the
> box is fully inside DROP and the jaws are empty. On uncertainty, slippage
> or a refused, limited or incomplete command, stop and report without retrying.
> Leave shutdown to me.

**Finish** — Once the jaws are empty and the path home is clear, run
`rua disable ARM`. It opens the jaws and returns home before switching
off the motors. Confirm **disabled** with `rua state`, then run `rua disconnect`.

**Two boxes** — Mark and measure DROP 1 and DROP 2. Replace the one-box
condition in the motion prompt with “Move only the centered box on A to
DROP 1 if DROP 1 is empty. Leave B alone.” Repeat for B and DROP 2 after
checking the first placement.

## Two-camera LED box detection

[Run the read-only detector](vision/README.md) on overhead and wrist snapshots to get annotated images and pixel coordinates.
