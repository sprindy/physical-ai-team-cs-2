# Robot dashboard

A web page that shows whether the robot is OK, what its cameras see and its
current parameters. One computer runs it and anyone can open the link. It only
reads from [RUA](https://github.com/Hebbian-Robotics/rua), so viewers can't move
the arm or affect its session.

## Run it

You need Node.js 20.3 or newer and the `rua` CLI signed in (`rua auth login`).
There is nothing to install.

```sh
cd client
npm start
```

Send people the **Share this** link it prints. They need only a browser on the
same network. If the link doesn't load for them, allow incoming connections for
Node in your firewall. Some venue networks also block traffic between devices.

Run `node server.mjs --help` for options, such as picking one of several robots.

## Who can see it

Anyone who can reach the link sees the camera, including people in its view. To
limit that, add a key with `--key some-long-text` or keep the dashboard on your
computer with `--host 127.0.0.1`.

To put it online, run the same command on a server or behind an HTTPS tunnel.
There, set a key and give it a read-only token:
`rua auth keys create --label Dashboard --scope read`, then set `RUA_API_TOKEN`.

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
| `lib/app.mjs` | Web server and access |
| `public/` | The page. `view.js` holds its wording and geometry |

Run the tests with `npm test`. They use a fake robot.
