/** The sign-in screen: shown when there's no session or any /api call answers 401. */
import { parseCode } from "../api.ts";
import { busy } from "../components.ts";
import { h } from "../dom.ts";

/** `submit` trades the code for a session; it throws an ApiFailure with the server's message. */
export function signInScreen(submit: (code: string) => Promise<void>, message?: string): HTMLElement {
  const input = h("input", {
    type: "text",
    autocomplete: "off",
    spellcheck: "false",
    placeholder: "Paste the code or the whole link",
    "aria-label": "Sign-in code or link",
    maxlength: 2048,
  });
  const err = h("span", { class: "errtext", "aria-live": "polite" }, message ?? "");
  const btn = h("button", { type: "button", class: "btn primary" }, "Sign in");
  const go = () => {
    const code = parseCode(input.value);
    if (!code) {
      err.textContent = "That doesn't look like a sign-in code. Copy the whole link that `sapi dashboard` prints.";
      input.focus();
      return;
    }
    void busy(btn, err, () => submit(code));
  };
  btn.addEventListener("click", go);
  input.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Enter") go();
  });
  return h(
    "div",
    { class: "card signin" },
    h("h2", null, "Sign in to the dashboard"),
    h("p", null, "Run ", h("code", null, "sapi dashboard"), " in a terminal to open a signed-in link."),
    h(
      "p",
      { class: "muted" },
      "Each link works once and expires after 5 minutes. If it opened in a different browser, paste the link or its code here:",
    ),
    h("label", { class: "field" }, h("span", null, "Code or link"), input, err),
    h("div", { class: "actions" }, btn),
  );
}
