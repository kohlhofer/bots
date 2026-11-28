// The About you tab of Settings.

import { rerender as render } from "./late.js";
import { draft, S } from "./state.js";
import { h } from "./dom.js";
import { api } from "./net.js";

// The tab's line under the title.
export const ABOUT_LINE = "Durable facts about you that every persona should know: who you are, how you work, what you prefer. Personas can only add a line through your approval";
// The profile every persona sees: the owner edits the file directly; personas only add through a card.
export function aboutSection() {
  const c = S.about;
  const ta = h("textarea", { rows: 18, "data-key": "about", class: "about-text", "aria-label": "About you", spellcheck: "true" });
  ta.value = draft.about !== undefined ? draft.about : (c ? c.text : "");
  const count = h("span", { class: "muted", style: "font-size:13px" });
  const tally = () => { const n = [...ta.value].length; count.textContent = c ? n + " of " + c.max + " characters" : ""; count.style.color = c && n > c.max ? "var(--accent)" : ""; };
  ta.addEventListener("input", () => { draft.about = ta.value; tally(); });
  tally();
  // Disabled until the file has loaded: saving the empty field over it would erase every approved line.
  const save = h("button", { class: "btn primary", disabled: !c, onclick: async e => {
    e.currentTarget.disabled = true;
    try {
      const d = await api("/api/about", { method: "PUT", body: JSON.stringify({ text: ta.value, hash: c.hash }) });
      S.about = d; delete draft.about; S.aboutError = "";
    } catch (err) { S.aboutError = err.message; }
    render();
  } }, "Save");
  return [
    S.aboutError ? h("div", { class: "error-line" }, S.aboutError) : null,
    ta,
    h("div", { class: "actions", style: "margin-top:10px" }, save, count)];
}
