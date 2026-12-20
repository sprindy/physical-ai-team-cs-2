# CS2 arm controller

Run short, supervised sequences on one SO-101 from a terminal or a local coding agent. The [RUA TypeScript SDK](https://github.com/Hebbian-Robotics/rua/blob/main/typescript-client/README.md) keeps the connection and state stream open. Each phrase becomes one job. Common phrases run through a local parser with no model call.

## Try it offline

Use Node.js 24 or newer. From the team repository root, run the following once.

```sh
cd controller
npm ci
npm start -- "close and open the claw, then lift 2 cm"
```

Plain `npm start` opens an interactive dry run. It prints the proposed RUA job using example joint and tool coordinates. This checks syntax and shows the sequence. It cannot establish physical reach or clearance.

| Input | Action |
| --- | --- |
| `open`, `close` | Fully open or close the selected gripper. No arm joint targets. |
| `cycle`, `close and open the claw` | Close and reopen in two ordered steps. |
| `lift`, `lift 15 mm`, `lift 2 cm` | Go up and back. Default 30 mm, range 5–30 whole mm. |
| `wave` | Roll the wrist by +8°, then −8° relative to the starting angle, then return. |
| `status` | Show the selected arm, feedback age, motor state, pose and opening in live mode. |
| `commands` | List the commands as data, for programs such as the dashboard. |
| `stop` or Ctrl+C | Interrupt pending work and request a stop. Motors can keep holding. |

Combine up to six actions with commas, `then` or `and`. An unrecognized clause rejects the phrase. For tasks that depend on contact, issue one action, verify the outcome and then choose the next. A closed claw alone cannot establish a secure grasp.

## Operate robot17

Use the [RUA CLI sign-in](https://github.com/Hebbian-Robotics/rua/blob/main/docs/cloud-quickstart.md) for your account. Check your assignment and coordinate with teammates first.

```sh
rua auth status
rua arms robots
npm run live
```

This selects `host5-robot17` and accepts commands from the [dashboard](../client) and [other local programs](#send-commands-from-codex-or-another-terminal). Add options after `--`, as in `npm run live -- --speed 0.5`. For another robot, add `--robot` with its ID, alias or location. For a robot with several arms, pass `--arm ROLE` or the arm's asset name. The controller resolves that name to the role used in jobs. It refuses ambiguous selections.

1. Check the displayed robot, role and live state before powering up. Verify calibration and physical clearance, including the elbow, wrist, cables, jaws and return path. Start supported at rest. Supervise beside the physical power cutoff with everyone clear. The controller has no camera-based obstacle detection.
2. In the **operator terminal**, enter `enable`. This starts a recorded session and enables torque to hold the current pose. Another active session blocks startup. Keep the terminal open.
3. Enter one phrase at a time. Additional moves while busy are rejected. `stop` interrupts a job and pauses the controller. Inspect the arm and use `resume` locally when safe. Nothing is replayed. If a stop is unconfirmed, use the physical cutoff as appropriate. Follow [RUA fault recovery](https://github.com/Hebbian-Robotics/rua/blob/main/docs/so101-manual-control.md#recovering-from-a-fault).
4. With empty jaws and a clear path, type `park`. **This opens the claw, moves the arm home and attempts to restore the starting opening** before turning off torque. For a claw-only test, use `release supported` instead **only while the arm is physically supported**. This cuts torque in place and an unsupported arm can fall.
5. Both shutdown commands verify disabled feedback and disconnect this client. Type `quit` to exit. Terminal loss can leave the arm powered. Check `rua state --robot ROBOT_ID` and have the operator safely disable it before leaving.

The controller uses your existing CLI login. `RUA_API_TOKEN` overrides it. `RUA_API_URL` defaults to Hebbian Cloud and also supports a local RUA server. Keep credentials outside the repository.

## Send commands from Codex or another terminal

Add `--socket` to allow local commands from processes running as your user on macOS or Linux. This starts a Unix socket in this directory, with separate paths for dry runs and live sessions. Only enable it when you trust other processes running under your account. It opens no network port.

Try the two terminals in dry-run mode first. In the first, run `npm start -- --socket`. In the second, from the same directory, run the following.

```sh
node src/send.ts "close then open"
node src/send.ts "lift 1 cm"
```

For supervised hardware, start the operator terminal with `npm run live`. Follow the same checks and type `enable` there. A local agent can then use the following commands. **The cycle command moves the physical jaws.**

```sh
node src/send.ts --live status
node src/send.ts --live "cycle"
node src/send.ts --live stop
```

The sender prints JSON and exits nonzero on error. Power, resume and shutdown stay in the operator terminal. A lost reply means the outcome is uncertain. Inspect the job and feedback before sending any further motion.

## Add a command

Add an entry to `commands` in [`src/commands.ts`](src/commands.ts) with its name,
description, the phrases it accepts and the actions it runs. Give it an `input`
range if it takes a number. Help and the [dashboard](../client) buttons follow from
that entry after a restart. A new kind of movement also needs a case in
[`src/motion.ts`](src/motion.ts). `npm test` checks that every listed command works.

## Use the socket from a program

Connect to `.rua-live.sock` or `.rua-dry.sock`, send one line of JSON and read one
line back. A request is a phrase, or a phrase with a deadline in Unix milliseconds
after which it must not run.

```json
"commands"
{"command": "lift 20 mm", "expires": 1797740000000}
```

Replies are `{"ok": true, "result": …}` or `{"ok": false, "error": "…"}`. `commands`
returns the available commands and a `state`.

| State | Meaning |
| --- | --- |
| `ready` | Commands run |
| `busy` | A command or stop is in progress |
| `paused` | Stopped. Type `resume` in the operator terminal |
| `off` | Type `enable` in the operator terminal |

A socket file that refuses connections means the controller crashed and the arm may
still be powered. Check the arm. Starting a controller with `--socket` removes it.

## Language and speed

For free-form descriptions, optionally start with `--model NAME` for an installed local [Ollama model](https://docs.ollama.com/capabilities/structured-outputs). Type `ask pinch the claw and let go`. Only that prompt and the action vocabulary go to the local model. Its response is a suggestion. Review and type the suggested command to execute it. Direct phrases and the socket work without Ollama.

Live replies report `dispatchMs` from starting the feedback check through job acceptance, and `executionMs` from acceptance through the final result. This separates command delay from travel and settling.

- Arm moves default to 8°/s and the claw to 30°/s. `--speed 0.5` halves both caps. The multiplier accepts 0.25–1.5. [Validate tracking, loads and temperatures](https://github.com/Hebbian-Robotics/rua/blob/main/docs/so101-manual-control.md#hardware-validation) before increasing it. No server settings are changed.
- Each lift uses the measured starting pose, fixes horizontal coordinates and orientation, and previews distinct points up to 5 mm apart together. The controller checks reach and feedback before submitting. Actual paths can deviate between points.
- A job uses the latest observed arm revision. A refusal, failed wait or limited result pauses further motion after submission. Check `status` and the returned job ID. RUA's hardware protections remain active.

## Offline checks

```sh
npm run check
npm test
```

Tests use the installed SDK schemas, mock robot and model responses, and a local socket. They do not contact the robot.
