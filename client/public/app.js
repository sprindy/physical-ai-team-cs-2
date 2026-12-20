import { setupFusion, frameTimes } from "/camera-fusion/dashboard.js";
import { createCommandPanel } from "./commands.js";
import { api, createList, el, setText } from "./dom.js";
import { createMissionPanel } from "./mission.js";
import {
  cameraViews,
  drawArmTracker,
  sessionDisplay,
  describeArm,
  describeNoArm,
  describeJob,
  describeLink,
  drawOnMat,
  formatNumber,
  humanize,
  isStale,
  MAT,
  placeInRange,
} from "./view.js";

const QUIET_AFTER_MS = 8_000;
const FROZEN_AFTER_MS = 4_000;

const $ = (id) => document.getElementById(id);
// The dashboard asks RUA only every few seconds. A wait counts as too long
// once it is this many of those, and never sooner than `atLeast`.
const paced = (atLeast, times, pace = live.status?.refreshMs) =>
  Math.max(atLeast, times * (pace ?? 0));
const tracking = setupFusion($("scene"), $("orbit"), $("reset-scene"), $("located"), $("fusion"));
const live = { connected: true, refused: false, telemetry: null, status: null };
let source = null;
let heardAt = 0;
let watchers = 0;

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

// A simulated camera is drawn by the mission runner and read like a real one.
function createCamera({ name, available, simulated = false }) {
  const role = name === "overhead" ? "Overhead" : /(^|_)wrist$/.test(name) ? "Wrist" : humanize(name);
  const label = simulated ? `Simulated · ${role}` : role === "Overhead" ? "iPhone · Overhead" : role;
  const caption = el("strong", {}, label);
  const badge = el("span", { class: "feed-status" }, "Connecting");
  const image = el("img", { alt: `${simulated ? "Simulated" : "Live"} view from ${humanize(name)}` });
  const notice = el("p", { class: "notice" }, "Waiting for the first picture");
  const node = el(
    "figure",
    { class: simulated ? "frozen simulated" : "frozen" },
    el("div", { class: "screen" }, image, notice),
    el("figcaption", {}, caption, badge),
  );
  if (label === "Wrist" && name !== "wrist") caption.append(" · " + humanize(name));
  const path = `${simulated ? "mission/frames" : "cameras"}/${encodeURIComponent(name)}`;
  if (available === false) {
    setText(badge, "Offline");
    setText(notice, "Waiting for the camera to reconnect.");
    return { node };
  }
  const stopped = new AbortController();
  let shownAt = null;
  let seen = "";
  let problem = "";
  let shownUrl = null;

  const pause = (milliseconds) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds));

  async function showNextFrame() {
    const response = await fetch(api(path, { after: seen }), {
      signal: stopped.signal,
    });
    if (response.status === 204) return;
    if (!response.ok) throw new Error(await response.text());
    const times = frameTimes(response.headers);
    const picture = await response.blob();
    seen = response.headers.get("x-frame-id");
    if (shownUrl) URL.revokeObjectURL(shownUrl);
    shownUrl = URL.createObjectURL(picture);
    image.src = shownUrl;
    await image.decode();
    if (stopped.signal.aborted || document.hidden) return;
    // A phone held upright gets an upright panel in place of wide black bars.
    node.classList.toggle("portrait", image.naturalHeight > image.naturalWidth);
    tracking.update(name, image, times);
    shownAt = performance.now();
    problem = "";
  }

  async function play() {
    while (!stopped.signal.aborted) {
      if (document.hidden) {
        await new Promise((resolve) =>
          document.addEventListener("visibilitychange", resolve, { once: true, signal: stopped.signal }),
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
    const frozen = age > paced(FROZEN_AFTER_MS, 3);
    node.classList.toggle("frozen", frozen);
    setText(badge, frozen ? (shownAt === null ? "Connecting" : "Stalled") : simulated ? "Simulated" : "Live");
    if (!frozen) return;
    tracking.clear(name, image);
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
      tracking.clear(name, image);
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
        tool: el("svg:circle", { class: "tool", r: 16 }),
      },
    ]),
  );
  const views = Object.entries(parts).map(([view, { arm, joints, tool }]) => {
    const profile = view === "side";
    // Keep both projections at the same scale, with the table near the bottom.
    const top = profile ? height - above : 0;
    const title = profile ? "From the side" : "From above";
    return el(
      "svg:svg",
      { viewBox: `0 ${top} ${width} ${above}`, role: "img", "aria-label": `${title} · ${id}` },
      el("svg:path", { class: "grid", d: lines.join("") }),
      ...(profile ? [
        el("svg:path", { class: "table", d: `M0 ${table}H${width}` }),
        el("svg:text", { x: width - 26, y: table + 38, "text-anchor": "end" }, "Squares are 50 mm"),
      ] : []),
      arm, joints, tool,
      el("svg:text", { x: 26, y: top + 54 }, title),
    );
  });
  const node = el("div", { class: "mat" }, ...views);
  return {
    node,
    update(arm) {
      node.classList.toggle("stale", isStale(arm));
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

const COLUMNS = {
  angle: "Angle (°)",
  target: "Target (°)",
  speed: "Speed (°/s)",
  effort: "Effort",
};

function createJointRow(name) {
  const cells = Object.fromEntries(
    Object.entries(COLUMNS).map(([field, label]) => [
      field,
      el("td", { class: "number", "data-label": label }),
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
    ...Object.values(COLUMNS).map((label) => [label, "number"]),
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
      node.classList.toggle("stale", isStale(arm));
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
const showPhone = createList($("overhead"), createCamera);
const showCameras = createList($("cameras"), createCamera);
const showMats = createList($("mats"), createMat);
const showJoints = createList($("joints"), createJoints);
const showFacts = createList($("facts"), createFacts);
const commandPanel = createCommandPanel($("commands"));
const missionPanel = createMissionPanel($("mission"), { onChange: () => render() });
const SIMULATED_VIEWS = ["overhead", "wrist"].map((name) => ({ name, available: true, simulated: true }));

let feedbackAt = -Infinity;
function renderArm() {
  const age = performance.now() - feedbackAt;
  const arm = live.connected && !document.hidden && !live.telemetry?.error
    ? live.telemetry?.arms?.[0] : null;
  const pose = drawArmTracker($("arm-scene"), arm, age);
  const visual = !pose && !document.hidden && tracking.cameraArm($("arm-scene"));
  setText(document.querySelector(".arm-reference"), visual
    ? "2D image estimate · No depth or robot coordinates" : "Gripper · mm from robot base");
  if (visual) {
    setText($("arm-state"), "Camera only");
    setText($("arm-position"), "Forearm detected · No fresh telemetry");
    return;
  }
  setText($("arm-state"), pose ? "Live" : "Unavailable");
  setText($("arm-position"), pose ?? "Waiting for fresh arm data");
}

function clearArm() {
  feedbackAt = -Infinity;
  renderArm();
}

let sessionAt = -Infinity;
function renderSession() {
  const fresh =
    live.connected && performance.now() - sessionAt < paced(10_000, 3, live.status?.statusRefreshMs);
  const { names, note } = sessionDisplay(fresh ? live.status?.session : null);
  setText($("operator-names"), names);
  setText($("operator-note"), note);
}

function render() {
  renderSession();
  const { telemetry, status } = live;
  const arms = telemetry?.arms ?? [];
  const several = arms.length > 1;
  const link = describeLink(live);
  const waiting = { level: "idle", title: "Connecting", detail: "Reading the robot's state." };
  let verdicts = [link ?? waiting];
  if (!link && telemetry && status)
    verdicts = arms.length
      ? arms.map((arm) => ({ ...describeArm(arm, status), arm: several ? arm.id : "" }))
      : [describeNoArm()];
  showVerdicts(verdicts, ({ arm }) => arm ?? "");
  document.body.classList.toggle("offline", link !== null);
  if (status) setText($("name"), status.name);
  if (watchers) {
    const seconds = Math.round((status?.refreshMs ?? 0) / 1000);
    const pace = seconds > 1 ? `every ${seconds} seconds` : seconds ? "every second" : "every few seconds";
    setText($("watching"), `${watchers === 1 ? "Only you are" : `${watchers} people are`} watching. Updates ${pace}.`);
  }
  // While the Mission tab shows a simulation, its pictures stand in for the
  // cameras, so the pad map and the boxes drawn on them follow the simulation.
  const simulated = document.body.dataset.tab === "mission" && missionPanel.isSimulated();
  document.body.toggleAttribute("data-simulated", simulated);
  $("tab-mission").dataset.state = missionPanel.state();
  const views = simulated ? SIMULATED_VIEWS : status && cameraViews(status.cameras);
  if (views) {
    const phone = views.filter(({ name }) => name === "overhead");
    const key = ({ name, available, simulated: drawn }) =>
      JSON.stringify([name, available !== false, Boolean(drawn)]);
    $("camera-help").hidden = phone.length > 0;
    showPhone(phone, key);
    showCameras(views.filter(({ name }) => name !== "overhead"), key);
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
  on("telemetry", (data) => {
    live.telemetry = data;
    feedbackAt = performance.now();
    renderArm();
  });
  on("status", (data) => {
    sessionAt = performance.now();
    live.status = data;
  });
  source.onerror = () => {
    clearArm();
    sessionAt = -Infinity;
    renderSession();
  };
  on("activity", commandPanel.setActivity);
  on("mission", missionPanel.setMission);
  on("watching", (count) => {
    watchers = count;
  });
}

async function checkConnection() {
  if (document.hidden || !source) return;
  if (performance.now() - heardAt < paced(QUIET_AFTER_MS, 4)) return;
  // Say so before checking why: the check can hang on a dead network. Moving
  // heardAt keeps the next check from starting while this one runs.
  live.connected = false;
  heardAt = performance.now();
  render();
  const access = await fetch(api("access"), {
    signal: AbortSignal.timeout(4_000),
  }).catch(() => null);
  live.refused = access?.status === 401;
  render();
  if (!document.hidden) connect();
}

// Hidden tabs stop listening, so a forgotten tab costs the robot nothing.
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    sessionAt = -Infinity;
    clearArm();
    tracking.clear();
    source?.close();
    source = null;
    return;
  }
  live.telemetry = null; // Whatever was on screen is old by now.
  render();
  connect();
});

const tabs = [...document.querySelectorAll("[role=tab]")];
function openTab(chosen) {
  for (const tab of tabs) {
    const open = tab === chosen;
    tab.setAttribute("aria-selected", open);
    tab.tabIndex = open ? 0 : -1;
    $(tab.getAttribute("aria-controls")).hidden = !open;
  }
  document.body.dataset.tab = chosen.getAttribute("aria-controls");
  commandPanel.setVisible(chosen === $("tab-commands"));
  missionPanel.setVisible(chosen === $("tab-mission"));
  render(); // The Mission tab can show the simulation in place of the cameras.
}
for (const [index, tab] of tabs.entries()) {
  tab.addEventListener("click", () => openTab(tab));
  tab.addEventListener("keydown", ({ key }) => {
    if (key !== "ArrowLeft" && key !== "ArrowRight") return;
    const step = key === "ArrowLeft" ? -1 : 1;
    const other = tabs[(index + step + tabs.length) % tabs.length];
    openTab(other);
    other.focus();
  });
}
openTab($("tab-mission"));
addEventListener("hashchange", () => location.reload());
setInterval(renderSession, 1000);
setInterval(renderArm, 1000);
renderArm();
setInterval(checkConnection, 1_000);
if (!document.hidden) connect();
render();
