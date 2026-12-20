# Robot dashboard

A web page that shows whether the robot is OK, what its cameras see and its
current parameters. It has three tabs. **Mission** runs a box command from the
first look to a checked result. **Live** shows every view and reading.
**Commands** sends single moves to the arm. One computer runs it and anyone
can open the link.

## Run it

You need Node.js 20.3 or newer and the `rua` CLI signed in (`rua auth login`).
The page itself needs nothing installed. Missions also need Node.js 24 and the
task dependencies, installed once with `npm --prefix tasks ci` from the
repository root.

```sh
cd client
npm start
```

It prints two kinds of link:

- **Watch** links are for everyone. They can't send commands.
- **Control** links can move the arm. Give them only to people you trust. The
  key changes at each start unless you set `CONTROL_KEY`.

People need only a browser on the same network. If a link doesn't load for them,
allow incoming connections for Node in your firewall. Some venue networks also
block traffic between devices.

Run `node server.mjs --help` for options, such as picking one of several robots.

## Run a mission

A mission moves boxes on or off the arena and stops by itself when the count
is right or at the first doubt. The Mission tab offers the four
[box commands](../cmds/README.md): fill the arena, clear it, or move one box
either way. It shows the cameras with the detected arena and boxes, the step
the arm is on, the boxes moved so far and a log. It ends with what was moved,
or with what went wrong and what to do next.

Missions run on the real arm. RUA drives the robot, and the missions reach it
through the team's [controller](../controller/README.md), as the tasks do. A
mission needs all of this. The tab lists whatever is missing, above the buttons
it holds back:

1. The [controller](../controller/README.md#operate-robot17) running with
   `npm run live`, with `enable` typed in its terminal by whoever supervises
   the arm beside the power cutoff. A controller that was suspended or lost
   its terminal keeps its port without answering, and the tab says so. End
   that process before starting a new one.
2. The controller's control key. It prints a new one at each start. Paste it
   into the tab, which checks it without moving anything. Or start both with
   the same `CONTROLLER_KEY`, at least 16 characters long, as below.
3. The station [taught](../tasks/README.md#teach-the-robot-once), which saves `tasks/setup.json`.
4. One live arm camera, and for the all-box missions a phone streaming as `overhead`.
5. An open claw.

```sh
export CONTROLLER_KEY="choose-a-long-key"
cd controller && npm run live        # terminal 1, then type: enable
cd client && npm start               # terminal 2, same CONTROLLER_KEY
```

Open the Control link. The mission shows what the overhead camera counted and
waits for **Start**. Before each box is put down it waits again, because the
carried box hides the spot from the arm camera. Untick **Ask me before each
box is put down** to let it run through. A question nobody answers within two
minutes counts as a no.

**Stop the arm** ends the mission and tells the controller to stop. So does
Stop on the Commands tab, and closing the dashboard. Other commands are refused
while a mission runs. A mission never retries a move and can't turn the motors
on or off. After a stop the arm is paused until someone types `resume` in the
controller's terminal. If the mission ends while the claw may hold a box, it
says so and leaves the claw closed.

The page offers the real arm only. `npm test` checks the missions on the
simulated table of [cmds/](../cmds/README.md), and the API below can start one
there with `"mode":"simulation"`. On the real arm, grip, reach and timing are
TBD, as for the [tasks](../tasks/README.md) the missions run.

## Watch two cameras

Open the Watch link on the Live tab. Start the phone stream with the
label `overhead` using the [RUA phone setup](https://github.com/Hebbian-Robotics/rua/blob/main/docs/cameras.md#add-a-phone).
Keep the phone unlocked. The dashboard discovers camera changes every five
seconds. The top row holds the phone, the wrist and any other cameras, the pad
map and the arm, all the same height. A phone held upright gets an upright
panel. The joints and the arm seen from above and from the side come next,
then the other readings. Panels stack on phones.

[Camera fusion](../camera-fusion/README.md) uses both views when the entire
pad and at least two shared cartons are visible and the matches are unique.
White rings show paired cartons. The map reports when only one view is usable.

See [Object detection](../object-detection/README.md) for the pad tracker,
its independent tests and the camera setup.

Each view requests a JPEG about once a second. Live means the dashboard has
received a recent frame. The two views are not synchronized. A stalled feed
dims after four seconds. If a camera disappears from RUA its panel is removed
until it returns. Two upstream requests can run concurrently, shared by all
viewers. Opening the Watch link does not start a robot control session.

## Send commands

The Commands tab talks to the team's [arm controller](../controller), which must
be running on the same computer with `--socket`. The controller needs Node.js 24
or newer. Start it in practice mode first:

```sh
cd controller
npm ci
npm start -- --socket
```

The tab then says **Practice**, and nothing moves. For the real arm, follow the
[controller's README](../controller/README.md#operate-robot17) to start it with
`npm run live` and type `enable` in its terminal. Someone has to supervise the
arm beside the power cutoff. Turning the motors on or off, parking and resuming
stay in that terminal.

**Stop the arm** stops moves sent through the controller. If it isn't confirmed, use
the power cutoff.

The buttons come from the controller, so [add new commands there](../controller/README.md#add-a-command).
Nothing changes here.

### Use it as an API

```sh
curl http://localhost:8795/api/commands

curl http://localhost:8795/api/commands -H 'x-control-key: KEY' \
  --json '{"command":"lift 20 mm","mode":"dry"}'
```

`GET` lists the commands, the `mode` (`live`, or `dry` for practice) and whether the
controller is `ready`. `POST` answers straight away. Follow the result in the
`activity` events of `/api/live`.

| Field | Meaning |
| --- | --- |
| `command` | What to run, as you would type it in the controller |
| `mode` | Must match the running controller, so a practice command can't move the real arm. Optional for `stop` |
| `id` | Optional. Repeating a request with the same `id` doesn't run it again |
| `expires` | Optional. The latest time a move may start, based on `now` from `GET`. Use it on unreliable networks |

Missions work the same way.

```sh
curl http://localhost:8795/api/mission

curl http://localhost:8795/api/mission -H 'x-control-key: KEY' \
  --json '{"action":"start","mission":"boxes-in","mode":"simulation"}'
```

`GET` lists the missions, the current one as `state` and, under `live.checks`,
what a mission on the real arm still needs. `POST` takes one `action`. Follow
the mission in the `mission` events of `/api/live`. Each event is the whole
mission, with its `state`, `stage`, `progress`, open `prompt`, `log` and, at
the end, its `result` or `error`.

| Action | Fields | Effect |
| --- | --- | --- |
| `start` | `mission`, `mode` (`live`, or `simulation` to rehearse), optional `askDrop`, `minutes` and `id` | Starts one. Refused with `409` while another runs |
| `key` | `key` | Gives the controller's control key, checked without moving anything |
| `answer` | `prompt` (its `id`), `yes` | Answers the open question |
| `stop` | | Ends the mission and asks the arm to stop |
| `dismiss` | | Clears a finished mission from everyone's page |

A mission's `state` is `starting`, `waiting` for an answer, `running`, `done`,
`failed` or `stopped`. An `error` has a `code`, a `message` and `holding`, which
is true if the claw may hold a box.

## Who can see it

Anyone who can reach the link sees the camera, including people in its view. To
limit that, add a key with `--key some-long-text` or keep the dashboard on your
computer with `--host 127.0.0.1`.

Links and keys aren't encrypted on plain `http`, so use control links only on a
network you trust. To put the dashboard online, run it behind an HTTPS tunnel and
set `--key`.

## How it scales

Readings and pictures update once a second. The server fetches each of them once
and passes the result to every viewer, so more viewers don't add load on the
robot. It stops fetching when nobody is watching.

## Change it

| File | What it does |
| --- | --- |
| `lib/upstream.mjs` | Sign-in and requests to RUA |
| `lib/feeds.mjs` | Shared polling and refresh rates |
| `lib/project.mjs` | Which fields viewers get, and their units |
| `lib/commands.mjs` | The link to the arm controller |
| `lib/missions.mjs` | The mission loop: starts a box command, follows it, asks, stops and reports |
| `lib/app.mjs` | Web server, API and access |
| `public/` | The page. `mission.js` is the Mission tab. `view.js` holds the wording and geometry |

Run the tests with `npm test`, after `npm --prefix tasks ci`. They use a fake
robot, a fake controller and the simulated table.
