// The token, the API call, and the files and uploads that carry it (a file is fetched with the header and shown from a blob: URL).

import { dropToken as forget } from "./late.js";


export const TOKEN_KEY = "bots.token";
export let token = "";
export function setToken(v) { token = v; }
// For tests: no token and no file fetched yet.
export function resetForTest() { setToken(""); blobs.clear(); }

// `bots open` opens #/signin/<code>: a code good once, traded here for the token (POST /api/signin), then gone from the address.
const SIGNIN = /^#\/signin\/([A-Za-z0-9_-]{16,64})$/;
export async function signInFromLink(hash, replace) {
  const m = SIGNIN.exec(hash || "");
  if (!m) return null;
  replace("#/");
  const res = await fetch("/api/signin", { method: "POST", body: JSON.stringify({ code: m[1] }), headers: { "Content-Type": "application/json" } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || typeof data.token !== "string") return { error: data.error || "The sign-in link did not work. Run bots open again, or paste the token." };
  setToken(data.token);
  return { token: data.token };
}

export async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { "Authorization": "Bearer " + token, ...(opts.body ? { "Content-Type": "application/json" } : {}) },
  });
  if (res.status === 401) { forget(); throw new Error("The token was refused."); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || res.status + " " + res.statusText), { status: res.status, data });
  return data;
}

// ---- files: fetched with the token (an <img src> cannot carry it) and shown as blob URLs, cached by path ----
const blobs = new Map();
export function fileUrl(path) {
  if (!blobs.has(path)) {
    const p = fetch("/api/files?path=" + encodeURIComponent(path), { headers: { "Authorization": "Bearer " + token } })
      .then(res => { if (!res.ok) throw new Error(res.status === 404 ? "gone" : res.status + ""); return res.blob(); })
      .then(b => URL.createObjectURL(b));
    p.catch(() => blobs.delete(path));
    blobs.set(path, p);
  }
  return blobs.get(path);
}

export async function upload(file) {
  const res = await fetch("/api/files", {
    method: "POST", body: file,
    headers: { "Authorization": "Bearer " + token, "X-Filename": encodeURIComponent(file.name || "pasted.png") },
  });
  if (res.status === 401) { forget(); throw new Error("The token was refused."); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((file.name || "the file") + ": " + (data.error || res.status));
  return data.path;
}
