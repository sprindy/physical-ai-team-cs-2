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

On the computer that runs it, `http://localhost:8795/` can control without a
key, so a restart doesn't lock your own page out. A page that can only watch
says so at the top of the Mission tab. Start it with `--no-local-control`
behind a proxy that passes requests on as localhost.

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

Missions run on the real arm. RUA drives the robot. When the dashboard starts,
it opens the arm itself with your saved RUA login, as the `rua` CLI does, by
running the team's [controller](../controller/README.md) inside it. There is no
second terminal and no key to copy.

```sh
npm --prefix tasks ci && npm --prefix controller ci    # once, from the repository root
cd client && npm start
```

Open the Control link. On a table it hasn't worked on, the arm first has to
learn two things, which takes about a minute. The first mission does that by
itself before it starts, and **Learn from a box** on the tab does it again.
It replaces the lessons typed in a terminal.

1. Put one box on the table beside the arena, under the open jaws so that
   they would close on it, with the claw pointing straight down. The claw can
   be at any height. Give the arena's thickness in mm.
2. Press **Learn from a box**. The arm moves to 12 cm above the table,
   measures the box in its camera's picture, then turns its shoulder each way
   to choose where to look from. The height to grip at is not measured. It is
   3 cm above the table, half the height of the 6 cm tall boxes, plus the
   arena's thickness for a box on the arena. `BOX_MM` in `lib/missions.mjs`
   holds the boxes' size. That turn has to pass over both the arena and clear table, so widen
   **Look** if it doesn't. The result is saved as `tasks/setup.json`.

Every mission then runs the same way, so there is nothing to check before it:

1. It turns the motors on, and the arm holds where it is. An arm left with its
   motors on by an earlier dashboard is taken over. An arm that was stopped
   stays paused until someone presses **Resume**.
2. It shows what the overhead camera counted and waits for **Start**. Nothing
   has moved yet.
3. It opens the claw and goes to its start position, above where it learned.
4. It moves the boxes. Before each one is put down it waits again, because the
   carried box hides the spot from the arm camera. Untick **Ask me before
   each box is put down** to let it run through. A question nobody answers
   within two minutes counts as a no.
5. It parks the arm and turns the motors off. Untick **Park the arm and turn
   its motors off when it's done** to leave it holding. A mission that ends
   early leaves the arm where it is, with the motors on.

The tab lists what a mission still needs, above the buttons it holds back: one
live arm camera, a phone streaming as `overhead` for the all-box missions, and
the arm free. Only one client may hold the robot. A mission closes a
`rua connect` left open on this computer before it takes the arm, and says so
in its log. The RUA viewer or a connection from another computer has to be
disconnected by whoever opened it, or the motors don't come on.

**Turn the motors on**, **Resume** and **Park and turn the motors off** are
also on the tab. Parking opens the claw and returns home first, so use it only
with empty jaws and a clear way home. Closing the dashboard doesn't turn the
motors off. It says so if they may still be on.

To use a controller that already runs in its own terminal, start the dashboard
with `--controller-api http://127.0.0.1:8796`. The motors are then switched in
that terminal, and the tab asks for that controller's control key. Paste it, or
start both with the same `CONTROLLER_KEY`. A controller that was suspended or
lost its terminal keeps its port and socket without answering. End that
process, or the Commands tab can't reach the arm.

**Stop the arm** ends the mission and tells the controller to stop. So does
Stop on the Commands tab, and closing the dashboard. Other commands are refused
while a mission runs. A mission never retries a move and can't turn the motors
on or off. After a stop the arm is paused until someone types `resume` in the
controller's terminal. If the mission ends while the claw may hold a box, it
says so and leaves the claw closed.

RUA limits how much one network may ask, and a station on a small computer
answers slowly. The dashboard asks for readings and pictures every two
seconds, sends at most two requests at a time and waits when RUA answers that
there are too many. If it still does, start it with a slower pace, such as
`--refresh 4`.

The page offers the real arm only. `npm test` checks the missions on the
simulated table of [cmds/](../cmds/README.md), and the API below can start one
there with `"mode":"simulation"`. On the real arm, grip, reach and timing are
TBD, as for the [tasks](../tasks/README.md) the missions run.

### Hazards, and commands by voice

The Mission tab also offers **Contain the hazards** and **Check one box**,
described in [`../cmds/README.md`](../cmds/README.md#hazardous-and-safe-boxes).
Both wait until the arm has been taught an empty box and a box with something
inside, with the two Teach buttons in the checklist. For each, hold the box
between the open jaws, clear of the table, and let go once the claw has
closed on it. The claw notes how the box feels and opens again when you say
a hand is under it. The arm goes nowhere and needs no camera for this.

**Speak a command** listens for one phrase, and the field beside it takes a
typed one: "contain the hazards", "check this box", "all boxes in", "clear the
arena", "one box out" or "stop". Adding "simulate" runs it on the simulated
table. A spoken command starts a mission exactly as its button would, so a real
arm still asks for a yes on the page before it moves. "Stop" stops at once.
Yes and no are never taken by voice.

- The browser does the listening. Chrome and Edge send the sound to their
  maker's speech service. It needs the page opened as localhost or over https.
  Elsewhere, type the command.
- Phrases with known words are matched in `lib/voice.mjs`. Any other phrase
  goes to a local model through [Ollama](https://ollama.com), by default
  `qwen3.5:4b`. Start Ollama with `ollama serve`. Choose another model with
  `--voice-model NAME` or `VOICE_MODEL`, or `off` for known words only. The
  model sees the phrase and the list of missions, and can only answer with
  one of their names.
- `POST /api/voice` with `{"text": "..."}` and the control key returns what a
  phrase means, without starting anything.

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

Each view requests a JPEG about every two seconds. Live means the dashboard has
received a recent frame. The two views are not synchronized. A stalled feed
dims after three missed pictures. If a camera disappears from RUA its panel is removed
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
| `start` | `mission`, `mode` (`live`, or `simulation` to rehearse), optional `askDrop`, `park`, `minutes` and `id` | Starts one. Refused with `409` while another runs. The mission `learn` takes `pad` in mm and `sweep` in degrees |
| `key` | `key` | Gives the control key of a controller started separately, checked without moving anything |
| `enable`, `resume`, `park` | | Switches the motors of an arm the dashboard opened itself |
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

Readings and pictures update every two seconds, or as `--refresh` says. The server fetches each of them once
and passes the result to every viewer, so more viewers don't add load on the
robot. It stops fetching when nobody is watching.

## Change it

| File | What it does |
| --- | --- |
| `lib/upstream.mjs` | Sign-in and requests to RUA |
| `lib/feeds.mjs` | Shared polling and refresh rates |
| `lib/project.mjs` | Which fields viewers get, and their units |
| `lib/commands.mjs` | The link to the arm controller |
| `lib/arm.mjs` | Opens the arm from the dashboard, by running the controller inside it |
| `lib/missions.mjs` | The mission loop: starts a box command, follows it, asks, stops and reports |
| `lib/app.mjs` | Web server, API and access |
| `public/` | The page. `mission.js` is the Mission tab. `view.js` holds the wording and geometry |

Run the tests with `npm test`, after `npm --prefix tasks ci`. They use a fake
robot, a fake controller and the simulated table.
