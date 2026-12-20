import {
  describeArm,
  describeJob,
  describeLink,
  drawOnMat,
  formatNumber,
  humanize,
  isStale,
  MAT,
  placeInRange,
} from "./view.js";

const SVG = "http://www.w3.org/2000/svg";
const QUIET_AFTER_MS = 8_000;
const FROZEN_AFTER_MS = 4_000;

const $ = (id) => document.getElementById(id);
const key = new URLSearchParams(location.hash.slice(1)).get("key");
const live = { connected: true, refused: false, telemetry: null, status: null };
let source = null;
let heardAt = 0;

function el(tag, attributes = {}, ...children) {
  const node = tag.startsWith("svg:")
    ? document.createElementNS(SVG, tag.slice(4))
    : document.createElement(tag);
  for (const [name, value] of Object.entries(attributes))
    node.setAttribute(name, value);
  node.append(...children);
  return node;
}

// Writing only what changed keeps screen readers quiet and text selectable.
function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

function api(path, parameters = {}) {
  const query = new URLSearchParams(parameters);
  if (key) query.set("key", key);
  return `/api/${path}?${query}`;
}

/** Keeps one view per item, creating and removing them as the list changes. */
function createList(container, build) {
  const views = new Map();
  return (items, name) => {
    const names = new Set(items.map(name));
    for (const [existing, view] of views)
      if (!names.has(existing)) {
        view.remove?.();
        view.node.remove();
        views.delete(existing);
      }
    for (const item of items) {
      let view = views.get(name(item));
      if (!view) {
        view = build(item);
        views.set(name(item), view);
        container.append(view.node);
      }
      view.update?.(item);
    }
  };
}

function createVerdict() {
  const use = el("svg:use", { href: "#idle" });
  const title = el("strong");
  const detail = el("p");
  const node = el(
    "div",
    { class: "verdict" },
    el("svg:svg", { "aria-hidden": "true" }, use),
    el("div", {}, title, detail),
  );
  return {
    node,
    update(verdict) {
      node.dataset.level = verdict.level;
      use.setAttribute("href", `#${verdict.level}`);
      setText(title, verdict.arm ? `${verdict.arm}: ${verdict.title}` : verdict.title);
      setText(detail, verdict.detail);
    },
  };
}

function createCamera({ name }) {
  const image = el("img", { alt: `Live view from ${humanize(name)}` });
  const notice = el("p", { class: "notice" }, "Waiting for the first picture");
  const node = el(
    "figure",
    {},
    el("div", { class: "screen" }, image, notice),
    el("figcaption", {}, humanize(name)),
  );
  const stopped = new AbortController();
  let shownAt = null;
  let seen = "";
  let problem = "";
  let shownUrl = null;

  const pause = (milliseconds) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds));

  async function showNextFrame() {
    const response = await fetch(api(`cameras/${encodeURIComponent(name)}`, { after: seen }), {
      signal: stopped.signal,
    });
    if (response.status === 204) return;
    if (!response.ok) throw new Error(await response.text());
    const url = URL.createObjectURL(await response.blob());
    seen = response.headers.get("x-frame-id");
    image.src = url;
    await image.decode();
    if (shownUrl) URL.revokeObjectURL(shownUrl);
    shownUrl = url;
    shownAt = performance.now();
    problem = "";
  }

  async function play() {
    while (!stopped.signal.aborted) {
      if (document.hidden) {
        await new Promise((resolve) =>
          document.addEventListener("visibilitychange", resolve, { once: true }),
        );
        continue;
      }
      try {
        await showNextFrame();
      } catch (error) {
        if (stopped.signal.aborted) return;
        problem = error instanceof TypeError ? "" : error.message;
        await pause(1_000);
      }
    }
  }

  const timer = setInterval(() => {
    const age = shownAt === null ? Infinity : performance.now() - shownAt;
    const frozen = age > FROZEN_AFTER_MS;
    node.classList.toggle("frozen", frozen);
    if (!frozen) return;
    const what =
      shownAt === null
        ? "No picture yet."
        : `Video stopped ${Math.round(age / 1000)} seconds ago.`;
    setText(notice, problem ? `${what} ${problem}` : what);
  }, 500);

  void play();
  return {
    node,
    remove() {
      stopped.abort();
      clearInterval(timer);
      if (shownUrl) URL.revokeObjectURL(shownUrl);
    },
  };
}

function createMat({ id }) {
  const { width, above, side, below } = MAT;
  const height = above + side;
  const lines = [];
  for (let at = 50; at < width; at += 50)
    lines.push(`M${at} 0V${height}`);
  for (let at = 50; at < height; at += 50) lines.push(`M0 ${at}H${width}`);
  const table = above + side - below;
  const parts = Object.fromEntries(
    ["above", "side"].map((view) => [
      view,
      {
        arm: el("svg:polyline", { class: "arm" }),
        joints: el("svg:path", { class: "pivots" }),
        tool: el("svg:circle", { class: "tool", r: 11 }),
      },
    ]),
  );
  const svg = el(
    "svg:svg",
    { viewBox: `0 0 ${width} ${height}`, role: "img", "aria-label": `Pose of ${id} from above and from the side` },
    el("svg:path", { class: "grid", d: lines.join("") }),
    el("svg:path", { class: "fold", d: `M0 ${above}H${width}` }),
    el("svg:path", { class: "table", d: `M0 ${table}H${width}` }),
    el("svg:text", { x: 18, y: 38 }, "From above"),
    el("svg:text", { x: 18, y: above + 38 }, "From the side"),
    el("svg:text", { x: width - 18, y: table + 36, "text-anchor": "end" }, "Squares are 50 mm"),
    ...Object.values(parts).flatMap(({ arm, joints, tool }) => [arm, joints, tool]),
  );
  const node = el("div", { class: "mat" }, svg);
  return {
    node,
    update(arm) {
      node.classList.toggle("stale", isStale(arm, live.status));
      if (!arm.tool) return;
      for (const [view, points] of Object.entries(drawOnMat(arm.tool.points))) {
        const { arm: line, joints, tool } = parts[view];
        line.setAttribute("points", points.map((point) => point.join()).join(" "));
        joints.setAttribute("d", points.slice(0, -1).map(([x, y]) => `M${x} ${y}h0`).join(""));
        const [x, y] = points.at(-1);
        tool.setAttribute("cx", x);
        tool.setAttribute("cy", y);
      }
    },
  };
}

function createJointRow(name) {
  const cells = Object.fromEntries(
    ["angle", "target", "speed", "effort"].map((field) => [
      field,
      el("td", { class: "number", "data-label": humanize(field) }),
    ]),
  );
  const marker = el("i", { class: "marker" });
  const goal = el("i", { class: "goal" });
  const [lower, upper] = [el("span"), el("span")];
  const note = el("span", { class: "note" });
  const track = el("div", { class: "track", hidden: "" }, goal, marker);
  const node = el(
    "tr",
    {},
    el("th", { scope: "row" }, humanize(name)),
    el("td", { class: "range" }, track, el("div", { class: "ends" }, lower, note, upper)),
    ...Object.values(cells),
  );
  return {
    node,
    update(joint, range) {
      setText(cells.angle, formatNumber(joint.angle));
      setText(cells.target, formatNumber(joint.target));
      setText(cells.speed, formatNumber(joint.speed));
      setText(cells.effort, formatNumber(joint.effort, 2));
      const place = placeInRange(joint.angle, range);
      const aim = placeInRange(joint.target, range);
      track.hidden = !place;
      goal.hidden = !aim;
      if (aim) goal.style.left = `${aim.share * 100}%`;
      setText(note, place?.outside ? "Outside the model's range" : "");
      if (!place) return;
      marker.style.left = `${place.share * 100}%`;
      setText(lower, `${formatNumber(range[0], 0)}°`);
      setText(upper, `${formatNumber(range[1], 0)}°`);
    },
  };
}

function createJoints(first) {
  const rows = first.joints.map(({ name }) => createJointRow(name));
  const headings = [
    ["Joint"],
    ["Position in its range", "range"],
    ["Angle (°)", "number"],
    ["Target (°)", "number"],
    ["Speed (°/s)", "number"],
    ["Effort", "number"],
  ];
  const title = el("h2", {}, "Joints");
  const node = el(
    "section",
    {},
    title,
    el(
      "table",
      {},
      el("thead", {}, el("tr", {}, ...headings.map(([text, kind = ""]) => el("th", { scope: "col", class: kind }, text)))),
      el("tbody", {}, ...rows.map((row) => row.node)),
    ),
    el("p", { class: "legend" }, el("i", { class: "marker" }), "Measured", el("i", { class: "goal" }), "Target"),
  );
  return {
    node,
    update(arm) {
      setText(title, live.telemetry.arms.length > 1 ? `Joints of ${arm.id}` : "Joints");
      node.classList.toggle("stale", isStale(arm, live.status));
      const ranges = live.status?.ranges[arm.id] ?? {};
      arm.joints.forEach((joint, index) => rows[index].update(joint, ranges[joint.name]));
    },
  };
}

function createFacts({ title }) {
  const list = el("dl");
  const rows = createList(list, ([label]) => {
    const value = el("dd");
    return {
      node: el("div", {}, el("dt", {}, label), value),
      update: ([, text]) => setText(value, text),
    };
  });
  return {
    node: el("section", {}, el("h2", {}, title), list),
    update: ({ facts }) => rows(facts, ([label]) => label),
  };
}

const unit = (value, digits, suffix) =>
  value === null || value === undefined ? "No data" : `${formatNumber(value, digits)}${suffix}`;

function armFacts(arm, several) {
  const { tool, lastCommand } = arm;
  const [x, y, z] = tool?.position ?? [null, null, null];
  return {
    title: several ? `Gripper of ${arm.id}` : "Gripper",
    facts: [
      ["Opening", unit(arm.gripper === null ? null : arm.gripper * 100, 0, "%")],
      ["Forward (X)", unit(x, 0, " mm")],
      ["Left (Y)", unit(y, 0, " mm")],
      ["Height (Z)", unit(z, 0, " mm")],
      ["Tilt from straight down", unit(tool?.fromDown, 0, "°")],
      ["Jaw yaw", unit(tool?.jawYaw, 0, "°")],
      [
        "Last command",
        lastCommand
          ? `${humanize(lastCommand.label)}, ${humanize(lastCommand.result).toLowerCase()}`
          : "None yet",
      ],
    ],
  };
}

function robotFacts({ limits }, status) {
  const { session } = status;
  const clock = (time) =>
    new Date(time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const sessionText = {
    none: "None yet",
    active: `Active since ${clock(session?.startedAt)}`,
    ending: "Ending",
    ended: "Ended",
  };
  return [
    {
      title: "Activity",
      facts: [
        ["Session", session ? (sessionText[session.state] ?? session.state) : "Unknown"],
        ["Connected", session ? session.clients.join(", ") || "Nobody" : "Unknown"],
        ["Latest job", describeJob(status.job)],
        ["Recording", status.recording ? humanize(status.recording) : "Unknown"],
      ],
    },
    {
      title: "Robot",
      facts: [
        ["Availability", status.readiness ? `${humanize(status.readiness)}${status.reserved ? ", reserved by a job" : ""}` : "Unknown"],
        ["Controller", status.controller ? humanize(status.controller.phase) : "Unknown"],
        ["Profile", limits?.profile ?? "Unknown"],
        ["Top joint speed", unit(limits?.maxJointSpeed, 0, "°/s")],
        ["Table height", limits && limits.tableHeight === null ? "Not guarded" : unit(limits?.tableHeight, 0, " mm")],
        ...(limits?.tableLeeway != null ? [["Table guard leeway", unit(limits.tableLeeway, 0, " mm")]] : []),
      ],
    },
  ];
}

const showVerdicts = createList($("arms-status"), createVerdict);
const showCameras = createList($("cameras"), createCamera);
const showMats = createList($("mats"), createMat);
const showJoints = createList($("joints"), createJoints);
const showFacts = createList($("facts"), createFacts);

function render() {
  const { telemetry, status } = live;
  const arms = telemetry?.arms ?? [];
  const several = arms.length > 1;
  const link = describeLink(live);
  const waiting = { level: "idle", title: "Connecting", detail: "Reading the robot's state." };
  let verdicts = [link ?? waiting];
  if (!link && telemetry && status)
    verdicts = arms.map((arm) => ({ ...describeArm(arm, status), arm: several ? arm.id : "" }));
  showVerdicts(verdicts, ({ arm }) => arm ?? "");
  document.body.classList.toggle("offline", link !== null);
  if (status) {
    setText($("name"), status.name);
    showCameras(status.cameras, ({ name }) => name);
  }
  document.title = `${verdicts[0].title} | ${status?.name ?? "Robot"}`;
  showMats(arms, ({ id }) => id);
  showJoints(arms, ({ id, joints }) => `${id} ${joints.length}`);
  if (telemetry && status)
    showFacts(
      [...arms.map((arm) => armFacts(arm, several)), ...robotFacts(telemetry, status)],
      ({ title }) => title,
    );
}

function connect() {
  source?.close();
  source = new EventSource(api("live"));
  heardAt = performance.now();
  const on = (event, handle) =>
    source.addEventListener(event, ({ data }) => {
      heardAt = performance.now();
      live.connected = true;
      live.refused = false;
      handle(JSON.parse(data));
      render();
    });
  on("telemetry", (data) => (live.telemetry = data));
  on("status", (data) => (live.status = data));
  on("watching", (count) =>
    setText(
      $("watching"),
      `${count === 1 ? "Only you are" : `${count} people are`} watching. Updates every second.`,
    ),
  );
}

async function checkConnection() {
  if (document.hidden || !source) return;
  if (performance.now() - heardAt < QUIET_AFTER_MS) return;
  live.connected = false;
  const access = await fetch(api("access")).catch(() => null);
  live.refused = access?.status === 401;
  render();
  if (!document.hidden) connect();
}

// Hidden tabs stop listening, so a forgotten tab costs the robot nothing.
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) return connect();
  source?.close();
  source = null;
});
addEventListener("hashchange", () => location.reload());
setInterval(checkConnection, 1_000);
if (!document.hidden) connect();
render();
