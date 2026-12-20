// The Mission tab: starts a box command, follows it around the loop and shows
// how it ended. The mission runs on the dashboard's computer, so it carries on
// when this page closes and everyone watching sees the same thing.
import { api, controlKey, createId, createList, el, setText } from "./dom.js";
import {
  MISSION_STAGES,
  describeLaunch,
  describeMission,
  describePrompt,
  formatDuration,
  missionAdvice,
  missionProgress,
} from "./view.js";
import { createVoiceBar } from "./voice.js";

const LOOK_EVERY_MS = 3_000;
const SEND_TIMEOUT_MS = 6_000;
const STOP_ATTEMPTS = 6;
const CUTOFF = "Use the power cutoff if the arm is still moving.";
const ENDINGS = { done: "complete", failed: "ended early", stopped: "stopped" };
// What switching the motors does, by what the arm is doing now.
const POWER_NOTES = {
  off: "The arm will hold where it is. Only with the area clear and someone at the power cutoff.",
  paused: "Resume carries on from where the arm stopped. Parking opens the claw and returns home.",
  ready: "Parking opens the claw, returns home and turns the motors off. Only with empty jaws and a clear way home.",
};

export function createMissionPanel(container, { onChange = () => {} } = {}) {
  let control = null; // The last answer from GET /api/mission.
  let mission = { state: "idle", history: [] };
  let heardAt = performance.now(); // When `mission` arrived, to keep its clocks going.
  let askDrop = true;
  let parkAfter = true;
  let sending = false;
  let powerSaid = ""; // The controller's last answer about the motors.
  let timer = null;
  let ticker = null;

  const icon = el("svg:use", { href: "#idle" });
  const title = el("strong");
  const detail = el("p");
  const badge = el("span", { class: "mode-badge" });
  const advice = el("p", { class: "advice" });
  const again = el("button", { type: "button" }, "Run it again");
  const clear = el("button", { type: "button", class: "quiet" }, "Clear");
  const ending = el("div", { class: "ending" }, advice, el("div", { class: "row" }, again, clear));
  const card = el(
    "div",
    { class: "mission-card", role: "status" },
    el("div", { class: "mission-head" }, el("svg:svg", { "aria-hidden": "true" }, icon), el("div", {}, title, detail), badge),
    ending,
  );

  const steps = MISSION_STAGES.map(([id, label], index) => ({
    id,
    node: el("li", {}, el("i", {}, String(index + 1)), el("span", {}, label)),
  }));
  const loop = el("ol", { class: "loop", "aria-label": "Steps for each box" }, ...steps.map(({ node }) => node));

  const meter = el("i");
  const moved = el("strong");
  const inside = el("span", { class: "chip in" });
  const outside = el("span", { class: "chip out" });
  const clock = el("time");
  const tally = el(
    "div",
    { class: "tally" },
    el("div", { class: "meter" }, meter),
    el("div", { class: "row" }, moved, inside, outside, clock),
  );

  const askTitle = el("strong", { id: "ask-title" });
  const askText = el("p");
  const askLeft = el("p", { class: "hint" });
  const yes = el("button", { type: "button" });
  const no = el("button", { type: "button", class: "quiet" });
  const ask = el(
    "div",
    { class: "ask", role: "alertdialog", "aria-labelledby": "ask-title" },
    askTitle,
    askText,
    el("div", { class: "row" }, yes, no),
    askLeft,
  );

  const stop = el("button", { type: "button", class: "stop" });
  const stopStatus = el("p", { class: "problem", role: "alert" });
  const stopBar = el("div", { class: "stop-bar" }, stop, stopStatus);

  const dropBox = el("input", { type: "checkbox", id: "ask-drop" });
  const parkBox = el("input", { type: "checkbox", id: "park-after" });
  const parkLabel = el(
    "label",
    { for: "park-after", class: "check" },
    parkBox,
    "Park the arm and turn its motors off when it's done",
  );
  const cards = el("div", { class: "missions" });
  const reason = el("p", { class: "watching-only", role: "status" });
  const problem = el("p", { class: "problem", role: "alert" });
  // What the arm still needs comes before the buttons it holds back.
  const checksTitle = el("strong");
  const checks = el("ul", { class: "checks" });
  const keyField = el("input", {
    id: "controller-key",
    type: "password",
    autocomplete: "off",
    spellcheck: "false",
    placeholder: "Control key from the controller's terminal",
    "aria-label": "Control key from the controller's terminal",
  });
  const keyForm = el("form", { class: "key-form" }, keyField, el("button", {}, "Use this key"));
  const powerButton = el("button", { type: "button" });
  const parkButton = el("button", { type: "button", class: "quiet" }, "Park and turn the motors off");
  const powerNote = el("p", { class: "hint" });
  const power = el("div", { class: "power" }, el("div", { class: "row" }, powerButton, parkButton), powerNote);
  // The arm learns its grip and where to look from one box, in place of typing lessons in a terminal.
  const number = (id, value, min, max, label) =>
    el("input", { id, type: "number", value, min, max, required: "", "aria-label": label });
  const padField = number("learn-pad", "8", "0", "40", "Thickness of the arena in mm");
  const sweepField = number("learn-sweep", "45", "15", "90", "Degrees to turn each way");
  const learnButton = el("button", { type: "button" });
  const learn = el(
    "div",
    { class: "learn" },
    el(
      "div",
      { class: "row" },
      learnButton,
      el("label", { for: "learn-pad" }, "Arena ", padField, " mm thick"),
      el("label", { for: "learn-sweep" }, "Look ", sweepField, "° each way"),
    ),
    el(
      "p",
      { class: "hint" },
      "Once per table, and the first mission does it by itself. Put one box under the open jaws, so that they would close on it. The arm works out the rest in about a minute. It grips 3 cm above the table, half the height of a 6 cm box.",
    ),
  );
  // What the arm compares every box with, to tell a full one from an empty one.
  const teachEmpty = el("button", { type: "button", class: "quiet" }, "Teach an empty box");
  const teachFull = el("button", { type: "button", class: "quiet" }, "Teach a box with something inside");
  const teach = el(
    "div",
    { class: "learn" },
    el("div", { class: "row" }, teachEmpty, teachFull),
    el(
      "p",
      { class: "hint" },
      "Once per kind of box. Hold the box between the open jaws, clear of the table. The claw closes on it, notes where it stopped and how much load the box added, and opens again. Nothing else moves.",
    ),
  );
  const checklist = el("div", { class: "checklist", role: "status" }, checksTitle, checks, learn, teach, power, keyForm);
  const launcher = el(
    "div",
    { class: "launcher" },
    el("h2", {}, "Start a mission"),
    reason,
    checklist,
    cards,
    el("label", { for: "ask-drop", class: "check" }, dropBox, "Ask me before each box is put down"),
    parkLabel,
  );

  const log = el("ol", { class: "activity mission-log" });
  const logTitle = el("h2", {}, "Mission log");
  const earlier = el("ol", { class: "activity" });
  const earlierTitle = el("h2", {}, "Earlier missions");
  const voice = createVoiceBar({ obey });
  container.append(card, loop, tally, ask, stopBar, problem, voice.node, launcher, logTitle, log, earlierTitle, earlier);

  const isActive = () => ["starting", "waiting", "running"].includes(mission.state);
  const canSend = () => Boolean(control?.canSend);

  /** Returns what went wrong, or an empty string once the dashboard has it. */
  async function post(body, attempts = 1) {
    for (let left = attempts; left > 0; left--)
      try {
        const response = await fetch(api("mission"), {
          method: "POST",
          headers: { "content-type": "application/json", "x-control-key": controlKey },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        });
        if (!response.ok) return await response.text();
        setMission(await response.json());
        return "";
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    return "No answer from the dashboard. Check the arm before trying again.";
  }

  async function send(body) {
    if (sending) return;
    sending = true;
    setText(problem, "");
    render();
    setText(problem, await post(body));
    sending = false;
    render();
    void look();
  }

  const start = (name, confirmDrops = askDrop, mode = "live") =>
    send({
      action: "start",
      mission: name,
      mode,
      // A rehearsal asks nothing, as nothing can go wrong on the simulated table.
      askDrop: mode === "live" && confirmDrops,
      park: parkAfter,
      pad: Number(padField.value),
      sweep: Number(sweepField.value),
      id: createId(),
    });
  const answer = (reply) =>
    mission.prompt && send({ action: "answer", prompt: mission.prompt.id, yes: reply });

  // Like the Commands tab: a stop is repeated until the dashboard has it.
  stop.addEventListener("click", async () => {
    setText(stopStatus, mission.mode === "live" ? `Stop sent, not confirmed yet. ${CUTOFF}` : "");
    const failed = await post({ action: "stop" }, STOP_ATTEMPTS);
    if (failed) setText(stopStatus, mission.mode === "live" ? `${failed} ${CUTOFF}` : failed);
  });
  yes.addEventListener("click", () => void answer(true));
  no.addEventListener("click", () => void answer(false));
  again.addEventListener("click", () => void start(mission.name, mission.askDrop, mission.mode));

  /** Carries out what the dashboard made of a spoken or typed phrase, and says what it did. */
  async function obey({ action, mission: name, mode, by, note }) {
    if (action === "stop") {
      if (!isActive()) return "Nothing is running.";
      stop.click();
      return "Stopping.";
    }
    const offered = control?.missions.find((known) => known.name === name);
    if (action !== "start" || !offered) return note || "No command in that.";
    if (isActive()) return "A mission is running. Say stop first.";
    const blocked = describeLaunch(control, offered, mode);
    if (blocked) return `${offered.title} can't start. ${blocked}`;
    await start(name, askDrop, mode);
    if (problem.textContent) return `${offered.title} didn't start.`;
    return `Starting: ${offered.title}${mode === "simulation" ? ", as a simulation" : ""}.${
      by === "model" ? " The local model worked that out." : ""
    }`;
  }
  clear.addEventListener("click", () => void send({ action: "dismiss" }));
  dropBox.addEventListener("change", () => {
    askDrop = dropBox.checked;
  });
  parkBox.addEventListener("change", () => {
    parkAfter = parkBox.checked;
  });
  learnButton.addEventListener("click", () => void start("learn"));
  teachEmpty.addEventListener("click", () => void start("feel-empty"));
  teachFull.addEventListener("click", () => void start("feel-full"));
  // Turning the motors on or parking can take a minute, so this waits longer.
  async function switchMotors(action) {
    if (sending) return;
    sending = true;
    powerSaid = "";
    setText(problem, "");
    render();
    let failed = "";
    try {
      const response = await fetch(api("mission"), {
        method: "POST",
        headers: { "content-type": "application/json", "x-control-key": controlKey },
        body: JSON.stringify({ action }),
        signal: AbortSignal.timeout(150_000),
      });
      if (response.ok) powerSaid = (await response.json()).message;
      else failed = await response.text();
    } catch {
      failed = "No answer from the dashboard. Look at the arm before trying again.";
    }
    sending = false;
    setText(problem, failed);
    await look();
  }
  powerButton.addEventListener("click", () => void switchMotors(powerButton.dataset.action));
  parkButton.addEventListener("click", () => void switchMotors("park"));
  keyForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!keyField.value.trim()) return;
    await send({ action: "key", key: keyField.value });
    if (!problem.textContent) keyField.value = "";
  });

  const showCards = createList(cards, (offered) => {
    const button = el(
      "button",
      { type: "button", class: "mission", "data-to": offered.to ?? "", "data-feels": Boolean(offered.feels) },
      el("strong", {}, offered.title),
      el("span", {}, offered.detail),
    );
    button.addEventListener("click", () => void start(offered.name));
    return {
      node: button,
      update: (current) => (button.disabled = sending || Boolean(describeLaunch(control, current, "live"))),
    };
  });

  const showChecks = createList(checks, ({ label }) => {
    const text = el("span");
    const node = el("li", {}, el("strong", {}, label), text);
    return {
      node,
      update({ ok, detail: words }) {
        node.dataset.ok = ok;
        setText(text, words);
      },
    };
  });

  const clockTime = (time) =>
    new Date(time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const showLog = createList(log, ({ at, text }) => ({
    node: el("li", {}, el("div", {}, el("span", {}, text), el("time", {}, clockTime(at)))),
  }));
  const showEarlier = createList(earlier, (entry) => {
    const where = entry.mode === "simulation" ? "Simulation, " : "";
    const outcome = `${where}${ENDINGS[entry.state]}, ${entry.moved} ${entry.feels ? "checked" : "moved"}`.replace(
      /^./,
      (c) => c.toUpperCase(),
    );
    const node = el(
      "li",
      { "data-state": entry.state === "done" ? "done" : "failed" },
      el("div", {}, el("strong", {}, entry.title), el("time", {}, clockTime(entry.at))),
      el("p", {}, entry.state === "done" ? outcome : `${outcome}. ${entry.text}`),
    );
    return { node };
  });

  function renderCard(active, ended) {
    const { level, title: headline, detail: words } = describeMission(mission);
    card.dataset.level = level;
    card.dataset.state = mission.state;
    icon.setAttribute("href", `#${active && mission.state !== "waiting" ? "busy" : level}`);
    setText(title, headline);
    setText(detail, words);
    // Every mission started here runs on the arm. Only a rehearsal says otherwise.
    badge.hidden = mission.mode !== "simulation";
    setText(badge, "Simulation");
    ending.hidden = !ended;
    setText(advice, missionAdvice(mission));
    again.hidden = clear.hidden = !canSend();
    again.disabled = clear.disabled = sending;
  }

  function renderLoop() {
    const at = steps.findIndex(({ id }) => id === mission.stage);
    const halted = ["failed", "stopped"].includes(mission.state);
    // The step for feeling a box shows only in a mission that does.
    const shown = steps.filter(({ id }) => id !== "feel" || mission.feels);
    steps.forEach(({ id, node }, index) => {
      node.hidden = !shown.some((step) => step.id === id);
      setText(node.firstChild, String(shown.findIndex((step) => step.id === id) + 1));
      node.dataset.step =
        mission.state === "done" || mission.stage === "park" || (at >= 0 && index < at)
          ? "done"
          : index === at
            ? halted ? "failed" : "now"
            : "todo";
    });
    const progress = missionProgress(mission);
    meter.style.width = `${(progress?.share ?? 0) * 100}%`;
    setText(
      moved,
      progress ? `${progress.moved} of ${progress.goal} ${mission.feels ? "checked" : "moved"}` : "Counting the boxes",
    );
    const counts = mission.progress?.counts;
    inside.hidden = outside.hidden = !counts;
    setText(inside, `On the arena ${counts?.in ?? 0}`);
    setText(outside, `Outside ${counts?.out ?? 0}`);
  }

  // Times come from the dashboard's clock, so only the wait since is this page's.
  function renderClocks() {
    const since = isActive() ? performance.now() - heardAt : 0;
    setText(clock, formatDuration((mission.elapsedMs ?? 0) + since));
    if (mission.prompt)
      setText(
        askLeft,
        canSend()
          ? `No answer counts as a no in ${formatDuration(mission.prompt.leftMs - since)}.`
          : "Whoever holds the control link answers this.",
      );
  }

  function render() {
    const active = isActive();
    const ended = Object.hasOwn(ENDINGS, mission.state);
    container.dataset.state = mission.state;
    renderCard(active, ended);
    loop.hidden = tally.hidden = mission.state === "idle" || mission.name === "learn";
    voice.node.hidden = !canSend();
    if (mission.state !== "idle") renderLoop();

    ask.hidden = !mission.prompt;
    if (mission.prompt) {
      const words = describePrompt(mission.prompt, mission);
      setText(askTitle, words.title);
      setText(askText, words.text);
      setText(yes, words.yes);
      setText(no, words.no);
      yes.disabled = no.disabled = sending || !canSend();
    }
    stopBar.hidden = !(active && canSend());
    setText(stop, mission.mode === "live" ? "Stop the arm" : "Stop the simulation");
    if (!active) setText(stopStatus, "");
    if (mission.stop === "unconfirmed") setText(stopStatus, `STOP NOT CONFIRMED. ${CUTOFF}`);

    launcher.hidden = active;
    dropBox.checked = askDrop;
    dropBox.disabled = !canSend();
    parkBox.checked = parkAfter;
    parkBox.disabled = !canSend();
    parkLabel.hidden = !control?.power?.can;
    showCards(control?.missions ?? [], ({ name }) => name);
    // What is missing first, so a greyed-out button is never left unexplained.
    const listed = [...(control?.live.checks ?? [])].sort((a, b) => a.ok - b.ok);
    const missing = listed.filter(({ ok }) => !ok);
    const blocking = missing.filter(({ needs }) => needs === "all");
    const unfelt = missing.some(({ needs }) => needs === "feel");
    checklist.hidden = !control;
    checklist.dataset.level = blocking.length ? "warn" : missing.length ? "idle" : "good";
    setText(
      checksTitle,
      blocking.length
        ? "The arm can't start a mission yet"
        : missing.some(({ needs }) => needs === "batch")
          ? "Ready for one box at a time"
          : unfelt
            ? "Ready to move boxes. Teach it both kinds of box to sort them"
            : "The arm is ready",
    );
    showChecks(listed, ({ id }) => id);
    // Learning needs everything a mission needs, except what it is about to learn.
    const learned = listed.find(({ id }) => id === "setup");
    learn.hidden = !canSend() || !learned;
    const known = Boolean(learned?.ok) && !/^Not learned/.test(learned.detail);
    setText(learnButton, known ? "Learn again" : "Learn from a box");
    learnButton.classList.toggle("quiet", known);
    learnButton.disabled = sending || blocking.some(({ id }) => id !== "setup");
    // Feeling a box needs the grip, so that is learned first.
    teach.hidden = !canSend() || !known;
    teachEmpty.disabled = teachFull.disabled = sending || blocking.length > 0;
    teachEmpty.classList.toggle("quiet", !unfelt);
    teachFull.classList.toggle("quiet", !unfelt);
    const motors = control?.power?.state;
    power.hidden = !canSend() || !control?.power?.can || !Object.hasOwn(POWER_NOTES, motors ?? "");
    powerButton.hidden = motors === "ready";
    powerButton.dataset.action = motors === "paused" ? "resume" : "enable";
    setText(powerButton, motors === "paused" ? "Resume" : "Turn the motors on");
    parkButton.hidden = motors === "off";
    powerButton.disabled = parkButton.disabled = sending;
    setText(powerNote, sending ? "Waiting for the arm." : powerSaid || POWER_NOTES[motors] || "");
    const wrongKey = mission.error?.code === "forbidden";
    keyForm.hidden = !canSend() || !(wrongKey || missing.some(({ id }) => id === "key"));
    // The list already says what is missing. This is for what it can't know.
    setText(reason, canSend() ? "" : describeLaunch(control, { batch: false }, "live"));

    const lines = [...(mission.log ?? [])].reverse();
    logTitle.hidden = lines.length === 0;
    showLog(lines, ({ at, text }) => `${at} ${text}`);
    const history = active ? [] : (mission.history ?? []);
    earlierTitle.hidden = history.length === 0;
    showEarlier(history, ({ id }) => id);
    renderClocks();
  }

  async function look() {
    if (document.hidden) return;
    const answer = await fetch(api("mission"), {
      headers: { "x-control-key": controlKey },
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    })
      .then((response) => (response.ok ? response.json() : null))
      .catch(() => null);
    control = answer;
    // The event stream is the usual source. This covers one it has dropped.
    if (answer && answer.state.state !== mission.state) setMission(answer.state);
    else render();
  }

  function setMission(next) {
    const changed = next.state !== mission.state || next.simulated !== mission.simulated;
    mission = next;
    heardAt = performance.now();
    clearInterval(ticker);
    ticker = isActive() ? setInterval(renderClocks, 500) : null;
    render();
    if (changed) onChange();
  }

  render();
  return {
    setMission,
    setVisible(visible) {
      clearInterval(timer);
      timer = visible ? setInterval(look, LOOK_EVERY_MS) : null;
      if (visible) void look();
    },
    /** Whether the simulation has pictures to show in place of the cameras. */
    isSimulated: () => mission.mode === "simulation" && Boolean(mission.simulated),
    state: () => mission.state,
  };
}
