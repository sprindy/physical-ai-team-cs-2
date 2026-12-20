# CS2 arm controller

Move one SO-101 from a terminal, the [dashboard](../client), an agent or your own app. The controller keeps one [RUA](https://github.com/Hebbian-Robotics/rua/blob/main/typescript-client/README.md) connection open, so a command skips the setup steps. RUA still plans, checks and runs every move. Each command becomes one RUA job.

## Try it offline

Use Node.js 24 or newer. From the team repository root, run the following once.

```sh
cd controller
npm ci
npm start -- "close and open the claw, then lift 2 cm"
```

Plain `npm start` opens an interactive dry run. It uses a practice pose and never contacts a robot. It checks syntax, joint ranges and the planned job. It cannot show physical reach, collisions or clearance.

| Input | Action |
| --- | --- |
| `open`, `close` | Fully open or close the selected gripper. No arm joint targets. |
| `cycle`, `close and open the claw` | Close and reopen in two ordered steps. |
| `lift`, `lift 15 mm`, `lift 2 cm` | Go up and back. Default 30 mm, range 5–30 whole mm. |
| `wave` | Roll the wrist by +8°, then −8° relative to the starting angle, then return. |
| `turn wrist_roll 5 deg` | Turn a joint by up to 30° either way, from [where it was last sent](#language-and-speed). |
| `set elbow_flex -12 wrist_roll 30` | Move joints to exact angles in degrees, together. |
| `shift x 10 z -20` | Move the claw in a straight line and stay there. Up to 100 mm along each axis of `toolMm`. Send it alone. |
| `status` | Show the arm's state, why it can't move, joint angles and ranges in live mode. |
| `commands` | List the commands as data, for programs such as the dashboard. |
| `stop` or Ctrl+C | Interrupt pending work and request a stop. Motors can keep holding. |

Joints are `shoulder_pan`, `shoulder_lift`, `elbow_flex`, `wrist_flex` and `wrist_roll`. Combine up to six actions with commas, `then` or `and`. An unrecognized clause rejects the phrase. For tasks that depend on contact, issue one action, verify the outcome and then choose the next. A closed claw alone cannot establish a secure grasp.

## Operate robot17

Use the [RUA CLI sign-in](https://github.com/Hebbian-Robotics/rua/blob/main/docs/cloud-quickstart.md) for your account. Check your assignment and coordinate with teammates first.

```sh
rua auth status
rua arms robots
npm run live
```

This selects the only robot assigned to you and accepts commands from the [dashboard](../client), [local programs](#send-commands-from-codex-or-another-terminal) and the [HTTP API](#http-api). Add options after `--`, as in `npm run live -- --speed 0.5`. If you have several robots, add `--robot` with an ID, alias or location. For a robot with several arms, pass `--arm ROLE` or the arm's asset name.

1. Check the displayed robot, role and live state before powering up. Verify calibration and physical clearance, including the elbow, wrist, cables, jaws and return path. Start supported at rest. Supervise beside the physical power cutoff with everyone clear. The controller has no camera-based obstacle detection.
2. In the **operator terminal**, enter `enable`. This starts a recorded session and enables torque to hold the current pose. If someone else is connected, it is refused with `Robot already in use`. Keep the terminal open.
3. Enter one phrase at a time. Additional moves while busy are rejected.
4. With empty jaws and a clear path, type `park`. **This opens the claw, moves the arm home and attempts to restore the starting opening** before turning off torque. RUA returns home at its own speed, up to about 115°/s, whatever `--speed` says. For a claw-only test, use `release supported` instead **only while the arm is physically supported**. This cuts torque in place and an unsupported arm can fall.
5. Both shutdown commands verify disabled feedback and disconnect this client. Type `quit` to exit. Terminal loss can leave the arm powered. Check `rua state --robot ROBOT_ID` and have the operator safely disable it before leaving.

The controller uses your existing CLI login and renews it in the background. `RUA_API_TOKEN` overrides it but can't be renewed, so don't set it to a short-lived token. `RUA_API_URL` defaults to Hebbian Cloud and also supports a local RUA server. Keep credentials outside the repository.

### When something goes wrong

| What you see | What it means | What to do |
| --- | --- | --- |
| `refused` | Nothing moved, unless the message says which steps ran | Fix the request and send it again |
| `limited` | RUA cut the move short to avoid the table or the arm itself | Check the angles reached. The arm is still ready |
| The claw closed on something | The close worked, and RUA can't tell what it met | Check the grasp. The arm is still ready |
| Paused | Someone stopped the arm, a result was uncertain, a teammate joined, or the session ended | Inspect the arm, then `resume`. Nothing is replayed |
| `STOP UNCONFIRMED` | RUA hasn't confirmed the stop | **Use the power cutoff if the arm is moving.** The controller keeps trying and refuses everything else. `release supported` works only while feedback is live |
| The arm reports a fault | RUA can't say whether the motors have power | Inspect the arm, then `clear fault` and `enable`. See [RUA fault recovery](https://github.com/Hebbian-Robotics/rua/blob/main/docs/so101-manual-control.md#recovering-from-a-fault) |
| The motors were already on | A teammate, or a controller that crashed, left them on | Check who is using the arm, then `resume` to take over or `park` |

RUA ends a session after 30 minutes without moves, and the motors stay on. `resume` reconnects. It waits up to 40 seconds for a lost connection to expire. `park` needs live feedback and no fault.

## Send commands from Codex or another terminal

Add `--socket` to allow local commands from processes running as your user on macOS or Linux. This starts a Unix socket in this directory, with separate paths for dry runs and live sessions. Only enable it when you trust other processes running under your account. It opens no network port.

Try the two terminals in dry-run mode first. In the first, run `npm start -- --socket`. In the second, from the same directory, run the following.

```sh
node src/send.ts "close then open"
node src/send.ts "turn wrist_roll 5 deg"
```

For supervised hardware, start the operator terminal with `npm run live`. Follow the same checks and type `enable` there. A local agent can then use the following commands. **The cycle command moves the physical jaws.**

```sh
node src/send.ts --live status
node src/send.ts --live "cycle"
node src/send.ts --live stop
```

The sender prints JSON and exits nonzero on error. The socket can't enable, resume or park. A lost reply means the outcome is uncertain. Inspect the job and feedback before sending any further motion.

## HTTP API

Add `--api` to serve HTTP on `127.0.0.1:8796`, or another `--port`. `npm run live` includes it. Only programs on this computer can reach it, and it refuses requests from websites. Build against a dry run first with `npm start -- --api`.

| Request | Purpose | Key |
| --- | --- | --- |
| `GET /v1/state` | Everything below about the arm, and the server's time as `now` | none |
| `GET /v1/commands` | The phrases the dashboard offers | none |
| `GET /v1/events` | The state as server-sent events, on every change, up to five times a second | none |
| `GET /v1/requests/ID?wait=30` | How a move or power request ended, waiting up to 30 s | none |
| `POST /v1/moves` | Move the arm | `x-control-key` |
| `POST /v1/stop` | Stop. Needs no body and is never too late | either |
| `POST /v1/enable`, `/v1/resume`, `/v1/park` | Motor power | `x-operator-key` |

The keys are printed at each start. To keep them, set `CONTROLLER_KEY` and `CONTROLLER_OPERATOR_KEY` to different values of at least 16 characters. Give agents only the control key, so that they can't restart an arm someone stopped. This prevents accidents, not misuse. A program running as your user can also use the `rua` CLI.

### Move the arm

```sh
export CONTROLLER_KEY='the control key printed at start'
curl http://127.0.0.1:8796/v1/moves -H "x-control-key: $CONTROLLER_KEY" --json '{
  "mode": "dry",
  "id": "pick-1",
  "expires": '$(($(date +%s) * 1000 + 5000))',
  "speed": 20,
  "steps": [{"joints": {"elbow_flex": -12, "wrist_roll": 30}}, {"gripper": 0.4}]
}'
```

| Field | Meaning |
| --- | --- |
| `mode` | `live` or `dry`. Must match the controller, so an app built in a dry run can't move the real arm by accident |
| `id` | Your own unique ID. Sending the same request again returns the first one and doesn't move twice |
| `expires` | Latest time to start, in Unix milliseconds. At most 10 s ahead |
| `steps` | One to six steps, run in order as one RUA job |
| `phrase` | Text as you'd type it, in place of `steps` |
| `speed` | Optional top speed of the arm in degrees per second, up to 30. The claw keeps its own |

| Step | Effect |
| --- | --- |
| `{"joints": {"elbow_flex": -12}}` | Move the named joints to these angles |
| `{"turn": {"wrist_roll": 5}}` | Turn them by up to 30°, from where they were last sent |
| `{"gripper": 0.4}` | Open the claw to 40% |
| `{"lift": 20}` | Go up 20 mm and back. Can't follow `joints` or `turn` in the same move |
| `{"shift": {"x": 10, "z": -20}}` | Move the claw in a straight line and stay, up to 100 mm per axis. Must be the only step |
| `{"wave": true}` | Roll the wrist both ways and return |

A `202` answer means RUA has the move, not that the arm is moving yet. Ask for the result by ID. A move sent while another runs is refused with `409`. Enabling, resuming and parking take `mode`, `id` and `expires` and work the same way. `resume` also needs the `pause.id` from the state, so it can't undo a newer stop.

Results have a `state` of `running`, `done` or `failed`. Every error has this form.

```json
{"error": {"code": "limited", "message": "…", "reached": {"joints": {"elbow_flex": -8.2}}}, "moved": "yes"}
```

`moved` is `no`, `yes` or `unknown`. Only `no` is safe to send again without looking at the arm.

| Code | Meaning |
| --- | --- |
| `invalid`, `outside_limits`, `wrong_mode`, `conflict`, `expired` | The request can't run as sent |
| `busy`, `off`, `paused`, `unavailable` | The arm can't move now. `reason` in the state says why |
| `refused`, `limited` | RUA didn't run all of it. The arm is at rest and ready |
| `stopped`, `uncertain`, `stop_unconfirmed` | Look at the arm. It is paused, or still being stopped |

A `404` for an ID means that it never ran, or that the controller has restarted since and forgotten it. Check the arm before sending a relative move again.

### Dry runs

A dry run starts ready, with a practice pose that moves and power requests change at once. Its joint ranges are the SO-101 model's, not your arm's. It never reports `busy`, `limited` or a grasp, so test how your app handles those on the arm, with supervision.

## Add a command

Add an entry to `commands` in [`src/commands.ts`](src/commands.ts) with its name,
description, the phrases it accepts and the actions it runs. Give it an `input`
range if it takes a number. Help and the [dashboard](../client) buttons follow from
that entry after a restart. A new kind of movement also needs a step in
[`src/actions.ts`](src/actions.ts) and a case in [`src/motion.ts`](src/motion.ts).
`npm test` checks that every listed command works.

## Use the socket from a program

Connect to `.rua-live.sock` or `.rua-dry.sock`, send one line of JSON and read one
line back. A request is a phrase, or a phrase with a deadline in Unix milliseconds
after which it must not run. A stop ignores the deadline.

```json
"commands"
{"command": "lift 20 mm", "expires": 1797740000000}
```

Replies are `{"ok": true, "result": …}` or `{"ok": false, "error": "…"}`. `commands`
returns the available commands and a `state`. Phrases expected to take over 90 seconds
are refused, because the dashboard stops waiting after 135.

| State | Meaning |
| --- | --- |
| `ready` | Commands run |
| `busy` | A command or stop is in progress |
| `paused` | Stopped. Type `resume` in the operator terminal |
| `off` | Type `enable` in the operator terminal |

A socket file that refuses connections means the controller crashed and the arm may
still be powered. Check the arm. Starting a controller with `--socket` removes it.

## Faster arm moves

Preview a faster wrist turn offline with `npm start -- --fast "turn wrist_roll 10 deg"`.
For supervised operation after hardware validation, use `npm run live -- --fast`.
The preset raises the arm cap from 8 to 12°/s and keeps the claw at 30°/s.
The existing motion profile scales acceleration and jerk to 36°/s² and 150°/s³.
Use either `--fast` or `--speed`. Explicit API speeds still override the preset,
and parking still uses RUA's own speed. Starting the controller does not enable torque.

## Language and speed

For free-form descriptions, optionally start with `--model NAME` for an installed local [Ollama model](https://docs.ollama.com/capabilities/structured-outputs). Type `ask pinch the claw and let go`. Only that prompt and the action vocabulary go to the local model. Its response is a suggestion. Review and type the suggested command to execute it. Direct phrases, the socket and the API work without Ollama.

Live replies report `dispatchMs` from starting the checks through job acceptance, and `executionMs` from acceptance through the final result. This separates command delay from travel and settling.

- Arm moves default to 8°/s and the claw to 30°/s. `--speed 0.5` halves both caps. The multiplier accepts 0.25–1.5. An API move can ask for up to 30°/s. [Validate tracking, loads and temperatures](https://github.com/Hebbian-Robotics/rua/blob/main/docs/so101-manual-control.md#hardware-validation) before increasing it. No server settings are changed.
- Acceleration and jerk rise with speed above 8°/s, up to 90°/s² and 375°/s³ at 30°/s. By calculation, a 10° edit takes about 2 s at the default speed and 1.1 s at 30°/s, before network delay.
- Joints you don't name keep the angles they were last sent to, and turns start from there. If any joint is more than 3° from its own, they all use their measured angles instead. A joint resting up to 2° outside its range is moved just inside, and the reply says so.
- Joint ranges come from RUA's calibration and show as `null` until it has reported them. RUA checks every joint goal, the table and self-collision again.
- Each lift or shift starts from the measured pose, keeps the claw's orientation, and previews distinct points up to 5 mm apart together. Actual paths can deviate between points.

**TBD on the real arm:** the delay over RUA Cloud, this arm's calibrated ranges, and how it tracks above 8°/s. Raise the speed in steps, such as 8, 15 and 30°/s.

## Offline checks

```sh
npm run check
npm test
```

Tests use the installed SDK schemas, a fake robot that answers like RUA, a local socket and a local HTTP port. They do not contact the robot.
