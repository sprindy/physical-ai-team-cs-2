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

## Send commands

The Commands tab talks to the team's [arm controller](../controller), which must
be running on the same computer with `--socket`. Start it in practice mode first:

```sh
cd controller
npm start -- --socket
```

The tab then says **Practice**, and nothing moves. For the real arm, follow the
controller's README to start it with `--live --socket` and type `enable` in its
terminal. Someone has to supervise the arm beside the power cutoff. Turning the
motors on or off, parking and resuming stay in that terminal.

### Add a command

Add it to the controller and list it on the `Motion` line of its `help` text.
Restart the controller and the button appears. Nothing changes here.

| In the help text | In the tab |
| --- | --- |
| `wave` | A button |
| `lift [5–30 mm]` | A button with a number field, sent as `lift 20 mm` |
| `say [text]` | A button with a text field |
| A sentence starting `Wave …` | The description under that button |

### Use it as an API

```sh
curl http://localhost:8795/api/commands

curl http://localhost:8795/api/commands -H 'x-control-key: KEY' \
  --json '{"command":"lift 20 mm","mode":"dry"}'
```

`GET` lists the commands and whether the controller is in `live` or `dry`
(practice) mode. `POST` answers straight away. Follow the result in the
`activity` events of `/api/live`. `mode` must match the running controller, so a
practice command can't move the real arm. `stop` needs no mode. Send your own
`id` to make a retry safe: each `id` runs once.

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
