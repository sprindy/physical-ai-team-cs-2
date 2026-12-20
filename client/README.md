# Robot dashboard

A web page that shows whether the robot is OK, what its cameras see and its
current parameters. A second tab sends quick commands to the arm. One computer
runs it and anyone can open the link.

## Run it

You need Node.js 20.3 or newer and the `rua` CLI signed in (`rua auth login`).
There is nothing to install.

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

## Watch two cameras

Open the Watch link on the Readings tab. Start the phone stream with the
label `overhead` using the [RUA phone setup](https://github.com/Hebbian-Robotics/rua/blob/main/docs/cameras.md#add-a-phone).
Keep the phone unlocked. The dashboard discovers camera changes every five
seconds. The wrist view and other cameras appear below the iPhone preview and
the pad map. Panels stack on phones.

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
| `lib/app.mjs` | Web server, API and access |
| `public/` | The page. `view.js` holds its wording and geometry |

Run the tests with `npm test`. They use a fake robot and a fake controller.
