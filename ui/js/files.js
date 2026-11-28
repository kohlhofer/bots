// A message's attachments: pictures, video and links, the lightbox, and the download.

import { h } from "./dom.js";
import { keepBottom, toBottom } from "./router.js";
import { fileUrl } from "./net.js";

export const extOf = path => (/\.([a-z0-9]+)$/i.exec(path) || ["", ""])[1].toLowerCase();
const IMAGE_EXT = ["png", "jpg", "jpeg", "gif", "webp"];
const VIDEO_EXT = ["mp4", "mov"];
const baseName = path => path.split("/").pop();
function lightbox(url, alt) {
  const close = () => { box.remove(); document.removeEventListener("keydown", esc); };
  const esc = e => { if (e.key === "Escape") close(); };
  const box = h("div", { class: "lightbox", role: "dialog", "aria-label": alt, onclick: close }, h("img", { src: url, alt }));
  document.addEventListener("keydown", esc);
  document.body.append(box);
}
export async function download(path, e) {
  if (e) e.preventDefault();
  try {
    const a = h("a", { href: await fileUrl(path), download: baseName(path) });
    document.body.append(a); a.click(); a.remove();
  } catch (err) { alert("Could not get " + baseName(path) + ": " + err.message); }
}
// A message's attachments: images inline (tap for full size), video with controls, anything else a named link.
// A render rebuilds the page, and a picture made anew is empty until its file is back: the page would shrink and the
// scroll land earlier. So the same loaded node is put back (a video also keeps playing), kept while this chat is open.
export const media = new Map();
function mediaNode(m, path, make) {
  const key = (m.id || m.created || "") + "|" + path;
  if (!media.has(key)) media.set(key, make(() => media.delete(key), n => media.set(key, n)));
  return media.get(key);
}
// The picture arrives after the page was drawn: if he was at the end of the chat, he stays there.
const settle = (el, event) => { const keep = keepBottom(); el.addEventListener(event, () => { if (keep && el.isConnected) toBottom(); }, { once: true }); };
export function filesView(m) {
  const list = Array.isArray(m.attachments) ? m.attachments : [];
  if (!list.length) return null;
  return h("div", { class: "files" }, list.map(path => {
    const ext = extOf(path), name = baseName(path);
    // A file that is really gone (404) keeps its note in the map, so a render does not fetch it again; a network error or a 5xx is tried again on the next render.
    const gone = (el, drop, keep, err) => {
      const span = h("span", { class: "missing" }, name + " is no longer there");
      el.replaceWith(span);
      if (err && err.message === "gone") keep(span); else drop();
    };
    if (IMAGE_EXT.includes(ext)) return mediaNode(m, path, (drop, keep) => {
      const img = h("img", { alt: name, title: name });
      fileUrl(path).then(u => { settle(img, "load"); img.src = u; img.onclick = () => lightbox(u, name); }, e => gone(img, drop, keep, e));
      return img;
    });
    if (VIDEO_EXT.includes(ext)) return mediaNode(m, path, (drop, keep) => {
      const v = h("video", { controls: true, playsinline: true, preload: "metadata", title: name });
      fileUrl(path).then(u => { settle(v, "loadedmetadata"); v.src = u; }, e => gone(v, drop, keep, e));
      return v;
    });
    return h("a", { class: "file", href: "#", onclick: e => download(path, e) }, name);
  }));
}

// For tests: no picture or video node kept.
export function resetForTest() { media.clear(); }
