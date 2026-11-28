// The composer: text, attachments picked or pasted, and the send.

import { rerender as render } from "./late.js";
import { draft } from "./state.js";
import { h, icon } from "./dom.js";
import { upload } from "./net.js";
import { extOf } from "./files.js";

// ---- the composer ----
export const picked = {};    // composer key -> files picked, dropped or pasted, not yet sent
export const sending = new Set();  // composer keys with a send in flight: a render mid-send builds the composer disabled
const ACCEPT = ".png,.jpg,.jpeg,.gif,.webp,.heic,.pdf,.txt,.md,.csv,.json,.mp4,.mov";
const MAX_FILE = 20 * 1024 * 1024;

export function composer({ key, placeholder, onSend, picker, big }) {
  const ta = h("textarea", { rows: 1, placeholder, "aria-label": placeholder, enterkeyhint: "send" });
  ta.value = draft[key] || "";
  const files = picked[key] || (picked[key] = []);
  const send = h("button", { class: "send", type: "button", title: "Send", "aria-label": "Send" }, icon("up", 18));
  const input = h("input", { type: "file", multiple: true, accept: ACCEPT, hidden: true });
  const attach = h("button", { class: "attach", type: "button", title: "Attach files", "aria-label": "Attach files", onclick: () => input.click() }, icon("clip", 19));
  const chips = h("div", { class: "chips", hidden: true });
  const grow = () => { ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, 240) + "px"; };
  const sync = () => { send.disabled = !ta.value.trim() && !files.length; };
  const drawChips = () => {
    chips.hidden = !files.length;
    chips.replaceChildren(...files.map((f, i) => h("span", { class: "chip" },
      f.thumb ? h("img", { src: f.thumb, alt: "" }) : null,
      h("span", { class: "n", title: f.file.name }, f.file.name || "pasted image"),
      h("button", { type: "button", "aria-label": "Remove " + f.file.name, title: "Remove",
        onclick: () => { const [x] = files.splice(i, 1); if (x.thumb) URL.revokeObjectURL(x.thumb); drawChips(); sync(); } }, icon("x", 13)))));
  };
  const add = list => {
    for (const file of list) {
      if (files.length >= 8) { alert("At most 8 files a message."); break; }
      if (file.size > MAX_FILE) { alert(file.name + " is over 20 MB."); continue; }
      const ext = extOf(file.name || "");
      if (file.name && !ACCEPT.split(",").includes("." + ext)) { alert(file.name + ": " + (ext ? "." + ext : "a file without an extension") + " cannot be sent."); continue; }
      const named = file.name ? file : new File([file], "pasted." + ((file.type.split("/")[1] || "png").replace("jpeg", "jpg")), { type: file.type });
      files.push({ file: named, thumb: file.type.startsWith("image/") ? URL.createObjectURL(file) : "" });
    }
    drawChips(); sync();
  };
  input.addEventListener("change", () => { add([...input.files]); input.value = ""; });
  ta.addEventListener("paste", e => {
    const list = [...(e.clipboardData ? e.clipboardData.files : [])];
    if (list.length) { e.preventDefault(); add(list); }
  });
  drawChips(); sync();
  if (sending.has(key)) { ta.disabled = true; send.disabled = true; attach.disabled = true; }
  ta.addEventListener("input", () => { draft[key] = ta.value; grow(); sync(); });
  const go = async () => {
    const text = ta.value.trim();
    if ((!text && !files.length) || ta.disabled || sending.has(key)) return;
    sending.add(key);
    ta.disabled = true; send.disabled = true; attach.disabled = true;
    let sent = false;
    try {
      const paths = [];
      for (const f of files) paths.push(await upload(f.file));
      await onSend(text || "Sent " + files.map(f => f.file.name).join(", ") + ".", paths);
      for (const f of files) if (f.thumb) URL.revokeObjectURL(f.thumb);
      files.length = 0; draft[key] = ""; ta.value = ""; drawChips(); sent = true;
    }
    catch (e) { alert(e.message); }
    sending.delete(key);
    ta.disabled = false; attach.disabled = false; grow(); sync(); ta.focus();
    // A render during the send replaced this composer: the visible one is built from the draft and the files by key.
    if (!ta.isConnected) render();
  };
  send.addEventListener("click", go);
  ta.addEventListener("keydown", e => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); go(); } });
  requestAnimationFrame(grow);
  const box = big
    ? h("div", { class: "composer big" }, chips, ta, h("div", { class: "row" }, h("div", { class: "left" }, attach, picker), send), input)
    : h("div", { class: "composer" }, attach, ta, send, input);
  box.addEventListener("dragover", e => { if (e.dataTransfer && [...e.dataTransfer.types].includes("Files")) { e.preventDefault(); box.classList.add("drop"); } });
  box.addEventListener("dragleave", () => box.classList.remove("drop"));
  box.addEventListener("drop", e => { e.preventDefault(); box.classList.remove("drop"); add([...e.dataTransfer.files]); });
  return big ? box : h("div", {}, chips, box);
}

// For tests: no file picked and no send in flight.
export function resetForTest() {
  for (const k of Object.keys(picked)) delete picked[k];
  sending.clear();
}
