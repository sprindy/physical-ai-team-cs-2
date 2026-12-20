// The Commands tab. Its buttons come from the controller's own command list.
import { api, controlKey, createList, el, setText } from "./dom.js";
import { describeControl, humanize, phraseFor } from "./view.js";

const LOOK_EVERY_MS = 3_000;
const SEND_TIMEOUT_MS = 4_000;
const STOP_ATTEMPTS = 6;

// crypto.randomUUID isn't available on plain http pages.
const createId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

export function createCommandPanel(container) {
  let control = null; // The last answer from GET /api/commands.
  let activity = [];
  let sending = false;
  let timer = null;

  const notice = el("p", { class: "mode", role: "status" });
  const stop = el("button", { type: "button", class: "stop" }, "Stop the arm");
  const stopNote = el(
    "p",
    { class: "hint" },
    "Stop also pauses the controller until someone types resume in its terminal. It doesn't replace the power cutoff.",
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
    stop,
    stopNote,
    buttons,
    sequence,
    problem,
    el("h2", {}, "Recent commands"),
    nothing,
    history,
  );

  async function send(command, attempts = 1) {
    const body = JSON.stringify({ command, mode: control?.mode, id: createId() });
    setText(problem, "");
    for (let left = attempts; left > 0; left--)
      try {
        const response = await fetch(api("commands"), {
          method: "POST",
          headers: { "content-type": "application/json", "x-control-key": controlKey },
          body,
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        });
        if (!response.ok) setText(problem, await response.text());
        return;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    setText(
      problem,
      `No confirmation that "${command}" arrived. Look at the arm before trying again.`,
    );
  }

  // A move is never retried, so it can't start late. Stop is, and it's safe to
  // repeat: the server runs each id once.
  async function sendMove(command) {
    if (sending) return;
    sending = true;
    render();
    await send(command);
    sending = false;
    render();
  }
  stop.addEventListener("click", () => void send("stop", STOP_ATTEMPTS));
  sequence.addEventListener("submit", (event) => {
    event.preventDefault();
    if (phrase.value.trim()) void sendMove(phrase.value);
  });

  const showButtons = createList(buttons, (command) => {
    const button = el("button", {}, humanize(command.name));
    const { input } = command;
    const field = input && el("input", { "aria-label": `${humanize(command.name)}, ${input.hint}`, placeholder: input.hint });
    if (field && input.min !== undefined)
      for (const [name, value] of Object.entries({ type: "number", min: input.min, max: input.max, step: 1 }))
        field.setAttribute(name, value);
    const form = el("form", {}, button, ...(field ? [field] : []));
    if (command.description) form.append(el("p", { class: "hint" }, command.description));
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void sendMove(phraseFor(command, field?.value ?? ""));
    });
    return {
      node: form,
      update() {
        button.disabled = !ready();
        if (field) field.disabled = !ready();
      },
    };
  });

  const showHistory = createList(history, (entry) => {
    const detail = el("p");
    const time = new Date(entry.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const node = el("li", {}, el("div", {}, el("strong", {}, entry.command), el("time", {}, time)), detail);
    return {
      node,
      update({ state, detail: text }) {
        node.dataset.state = state;
        setText(detail, state === "running" ? "Running" : state === "failed" ? `Didn't finish. ${text}` : text);
      },
    };
  });

  const ready = () =>
    Boolean(control?.mode && control.canSend) &&
    !sending &&
    !activity.some(({ state, command }) => state === "running" && command.toLowerCase() !== "stop");

  function render() {
    const { level, text } = describeControl(control);
    notice.dataset.level = level;
    setText(notice, text);
    stop.hidden = stopNote.hidden = !controlKey;
    sequence.hidden = !control?.mode;
    phrase.placeholder = control?.example ?? "";
    phrase.disabled = run.disabled = !ready();
    showButtons(control?.commands ?? [], (command) => JSON.stringify(command));
    showHistory(activity, ({ id }) => id);
    nothing.hidden = activity.length > 0;
  }

  async function look() {
    if (!document.hidden) {
      control = await fetch(api("commands"), {
        headers: controlKey ? { "x-control-key": controlKey } : {},
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      })
        .then((response) => (response.ok ? response.json() : null))
        .catch(() => null);
      render();
    }
    if (timer) timer = setTimeout(look, LOOK_EVERY_MS);
  }

  render();
  return {
    setVisible(visible) {
      clearTimeout(timer);
      timer = visible ? setTimeout(look) : null;
    },
    setActivity(entries) {
      activity = entries;
      render();
    },
  };
}
