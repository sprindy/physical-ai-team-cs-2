# physical-ai-team-cs-2

[Hackathon event](https://luma.com/8lkh4gy4?tk=tL6yGo)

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
