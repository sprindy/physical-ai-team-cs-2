// The Commands tab. Its buttons come from the controller's own command list.
import { api, controlKey, createList, el, setText } from "./dom.js";
import { describeControl, humanize, phraseFor } from "./view.js";

const LOOK_EVERY_MS = 3_000;
const SEND_TIMEOUT_MS = 4_000;
const STOP_ATTEMPTS = 6;
const CUTOFF = "Use the power cutoff if the arm is still moving.";
const STOP_UNCONFIRMED = `Stop sent, not confirmed yet. ${CUTOFF}`;

// crypto.randomUUID isn't available on plain http pages.
const createId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

export function createCommandPanel(container) {
  let control = null; // The last answer from GET /api/commands.
  let heardAt = 0;
  let commands = []; // Kept through dropouts, so typed values survive.
  let activity = [];
  let sending = false;
  let stopId = null;
  let asked = 0;
  let answered = 0;
  let timer = null;

  const notice = el("p", { class: "mode", role: "status" });
  const stop = el("button", { type: "button", class: "stop" }, "Stop the arm");
  const stopStatus = el("p", { class: "problem", role: "alert" });
  const stopBar = el("div", { class: "stop-bar" }, stop, stopStatus);
  const stopNote = el(
    "p",
    { class: "hint" },
    "Stops moves sent through the controller, then pauses it until someone types resume in its terminal. It doesn't replace the power cutoff.",
  );
  const buttons = el("div", { class: "quick" });
  const phrase = el("input", {
    id: "phrase",
    maxlength: "256",
    autocomplete: "off",
    autocapitalize: "off",
    spellcheck: "false",
  });
  const run = el("button", {}, "Run");
  const sequence = el(
    "form",
    { class: "sequence" },
    el("label", { for: "phrase" }, "Run several in a row"),
    el("div", {}, phrase, run),
  );
  const problem = el("p", { class: "problem", role: "alert" });
  const history = el("ol", { class: "activity" });
  const nothing = el("p", { class: "hint" }, "Nothing sent yet.");
  container.append(
    notice,
    stopBar,
    stopNote,
    buttons,
    sequence,
    problem,
    el("h2", {}, "Recent commands"),
    nothing,
    history,
  );

  /** Returns what went wrong, or an empty string once the server has it. */
  async function send(command, id, attempts) {
    const body = JSON.stringify({
      command,
      id,
      mode: control?.mode,
      // The server's clock, so a move held up on the way is refused, not run late.
      expires: control && control.now + performance.now() - heardAt + SEND_TIMEOUT_MS,
    });
    for (let left = attempts; left > 0; left--)
      try {
        const response = await fetch(api("commands"), {
          method: "POST",
          headers: { "content-type": "application/json", "x-control-key": controlKey },
          body,
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        });
        return response.ok ? "" : await response.text();
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    return `No confirmation that "${command}" arrived. Check the arm before trying again.`;
  }

  // A move is sent once. Stop is repeated until the server has it.
  async function sendMove(command) {
    if (!ready()) return;
    sending = true;
    setText(problem, "");
    render();
    setText(problem, await send(command, createId(), 1));
    sending = false;
    render();
  }
  async function sendStop() {
    const id = (stopId = createId());
    setText(stopStatus, STOP_UNCONFIRMED);
    const failure = await send("stop", id, STOP_ATTEMPTS);
    if (failure && stopId === id) setText(stopStatus, `${failure} ${CUTOFF}`);
  }
  stop.addEventListener("click", () => void sendStop());
  sequence.addEventListener("submit", (event) => {
    event.preventDefault();
    if (phrase.value.trim()) void sendMove(phrase.value);
  });

  const showButtons = createList(buttons, (command) => {
    const { input } = command;
    const label = humanize(command.name);
    const button = el("button", {}, label);
    const form = el("form", {}, button);
    let field = null;
    if (input) {
      const { min, max, unit } = input;
      field = el("input", {
        type: "number",
        min,
        max,
        value: input.default,
        required: "",
        "aria-label": `${label}, ${min} to ${max} ${unit}`,
      });
      form.append(field, el("span", {}, unit));
    }
    form.append(el("p", { class: "hint" }, command.description));
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void sendMove(phraseFor(command, field?.value));
    });
    return {
      node: form,
      update: () => (button.disabled = !ready()),
    };
  });

  const isStop = ({ command }) => command.toLowerCase() === "stop";
  const showHistory = createList(history, (entry) => {
    const detail = el("p");
    const time = new Date(entry.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const node = el("li", {}, el("div", {}, el("strong", {}, entry.command), el("time", {}, time)), detail);
    const waiting = isStop(entry) ? STOP_UNCONFIRMED : "Running";
    return {
      node,
      update({ state, detail: text }) {
        node.dataset.state = state;
        setText(detail, state === "running" ? waiting : state === "failed" ? `Didn't finish. ${text}` : text);
      },
    };
  });

  const ready = () =>
    Boolean(control?.canSend) &&
    control.state === "ready" &&
    !sending &&
    !activity.some((entry) => entry.state === "running" && !isStop(entry));

  function render() {
    const { level, text } = describeControl(control);
    notice.dataset.level = level;
    setText(notice, text);
    stopBar.hidden = stopNote.hidden = !controlKey;
    if (control?.commands.length) commands = control.commands;
    sequence.hidden = commands.length === 0;
    if (control?.example) phrase.placeholder = control.example;
    run.disabled = !ready();
    showButtons(commands, (command) => JSON.stringify(command));
    showHistory(activity, ({ id }) => id);
    nothing.hidden = activity.length > 0;
  }

  async function look() {
    if (document.hidden) return;
    const mine = ++asked;
    const answer = await fetch(api("commands"), {
      headers: controlKey ? { "x-control-key": controlKey } : {},
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    })
      .then((response) => (response.ok ? response.json() : null))
      .catch(() => null);
    // Skip only what a newer answer replaced. Waiting for the newest request
    // would hide a frozen server, since each poll outlives the next one's start.
    if (mine < answered) return;
    answered = mine;
    control = answer;
    heardAt = performance.now();
    render();
  }

  render();
  return {
    setVisible(visible) {
      clearInterval(timer);
      timer = visible ? setInterval(look, LOOK_EVERY_MS) : null;
      if (visible) void look();
    },
    setActivity(entries) {
      activity = entries;
      const stopped = entries.find(({ id }) => id === stopId);
      if (stopped?.state === "done") setText(stopStatus, stopped.detail);
      if (stopped?.state === "failed")
        setText(stopStatus, `Stop failed. ${stopped.detail} ${CUTOFF}`);
      render();
      if (timer) void look(); // A finished command usually changes what's allowed.
    },
  };
}
