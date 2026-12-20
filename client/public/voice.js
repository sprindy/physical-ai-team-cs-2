// The voice bar: a button that listens for one spoken command, and a field to
// type one where the browser can't listen. What was heard goes to the
// dashboard, which answers with the mission it names. Starting that mission is
// left to the Mission tab, so a spoken command is checked like a clicked one.
// The browser does the listening. Chrome and Edge send the sound to their
// maker's speech service to do it.
import { api, controlKey, el, setText } from "./dom.js";

const Recognition = globalThis.SpeechRecognition ?? globalThis.webkitSpeechRecognition;
const ANSWER_TIMEOUT_MS = 25_000; // A local model that isn't loaded yet takes a while.
const HELP =
  'Say or type what the arm should do: "contain the hazards", "check this box", "all boxes in", "clear the arena" or "stop". Add "simulate" for a rehearsal. A real arm still waits for your yes on this page.';
const BLOCKED = "The browser blocked the microphone. Allow it for this page, or type the command.";
const TROUBLE = {
  "not-allowed": BLOCKED,
  "service-not-allowed": BLOCKED,
  "no-speech": "Heard nothing. Try again, or type the command.",
  "audio-capture": "No microphone was found. Type the command.",
  network: "The browser's speech service can't be reached. Type the command.",
};

/** `obey` carries out what the dashboard made of a phrase, and returns what it did in words. */
export function createVoiceBar({ obey }) {
  const mic = el("button", { type: "button", class: "mic" });
  const field = el("input", {
    type: "text",
    maxlength: "200",
    autocomplete: "off",
    placeholder: "or type a command",
    "aria-label": "Type a command",
  });
  const send = el("button", { class: "quiet" }, "Send");
  const form = el("form", { class: "voice-form" }, field, send);
  const status = el("p", { class: "hint", role: "status" }, HELP);
  const node = el("div", { class: "voice" }, el("div", { class: "row" }, mic, form), status);
  const cantListen = !Recognition
    ? "This browser can't listen. Type the command, or use Chrome, Edge or Safari."
    : !globalThis.isSecureContext
      ? "The microphone works only on a page opened as localhost or over https. Type the command."
      : "";
  let listening = null;
  let busy = false;

  function render() {
    setText(mic, listening ? "Listening. Tap when done" : "Speak a command");
    mic.dataset.listening = Boolean(listening);
    mic.disabled = busy || Boolean(cantListen);
    mic.title = cantListen;
    send.disabled = field.disabled = busy;
  }

  async function submit(text) {
    if (busy || !text.trim()) return;
    busy = true;
    render();
    setText(status, `Heard “${text.trim()}”. Working out the command.`);
    let said;
    try {
      const response = await fetch(api("voice"), {
        method: "POST",
        headers: { "content-type": "application/json", "x-control-key": controlKey },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS),
      });
      said = response.ok ? await response.json() : { action: "none", note: await response.text() };
    } catch {
      said = { action: "none", note: "No answer from the dashboard." };
    }
    const did = await obey(said);
    busy = false;
    setText(status, `Heard “${said.heard ?? text.trim()}”. ${did}`);
    render();
  }

  function listen() {
    if (listening) return listening.stop();
    const recognition = new Recognition();
    recognition.lang = "en-US";
    recognition.interimResults = true;
    let heard = "";
    let trouble = "";
    recognition.onresult = ({ results }) => {
      heard = Array.from(results, (result) => result[0].transcript).join(" ").trim();
      setText(status, `Hearing “${heard}”`);
    };
    recognition.onerror = ({ error }) => {
      trouble = TROUBLE[error] ?? (error === "aborted" ? "" : "The browser couldn't listen. Type the command.");
    };
    recognition.onend = () => {
      listening = null;
      render();
      if (heard) void submit(heard);
      else setText(status, trouble || TROUBLE["no-speech"]);
    };
    listening = recognition;
    setText(status, "Listening. Say one command.");
    render();
    try {
      recognition.start();
    } catch {
      listening = null;
      setText(status, TROUBLE["not-allowed"]);
      render();
    }
  }

  mic.addEventListener("click", listen);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const text = field.value;
    field.value = "";
    void submit(text);
  });
  if (cantListen) setText(status, `${cantListen} ${HELP}`);
  render();
  return { node };
}
