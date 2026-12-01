// Composio's tab of Settings, under the table of the apps it added: the API key, an app deleted from that table but still at Composio, any
// sign-in still open, and Composio's catalogue to search and connect from. A connected app lands in the table above as composio-<app>, where
// it is given to bots and removed (removeApp). It is a plugin page placed in Apps (docs/plugins.md): it imports nothing of the core and draws
// with the context it is handed.

let C = null;
const h = (...a) => C.h(...a);
const api = (path, opts) => C.api(path, opts);
function rerender() { if (C) C.rerender(); }

export function useContext(ctx) { C = ctx; }
export function view(ctx) { C = ctx; return sectionView(); }
export async function load(ctx) { C = ctx; await loadStatus(); }
export function leave(ctx) { C = ctx; stopPolling(); }
// The table's Remove on one of these apps: removed here and at Composio. False for a name the status does not list, so the core deletes it.
export function removeApp(ctx, name) {
  C = ctx;
  const m = S.status && S.status.apps.find(a => a.app === name);
  if (!m) return false;
  askRemove(m);
  return true;
}

const POLL_MS = 3000;
const POLL_FOR_MS = 10 * 60_000;

const fresh = () => ({
  status: null,      // {key, local, apps: [{slug, name, app, here}], pending: [{account, slug, name}]}
  error: "",
  search: "",
  kits: [],          // the catalogue as far as it was read: {slug, name, logo, description, categories, managed, noAuth, tools, app}
  next: "",
  kitsError: "",
  loadingKits: false,
  links: {},         // account -> the sign-in address, kept only while the page is open
  busy: {},          // slug -> what it is doing
  msg: {},           // slug -> a sentence
  keyOpen: false,
  keyMsg: "",
  keyBusy: false,
  logos: {},         // slug -> a blob URL, "" while it loads, null when there is none
  another: {},       // slug -> {label} while "Add account" is open on a connected app's card
});
export const S = fresh();
let keyInput = null;
let searchTimer = null;
let pollTimer = null;
let pollUntil = 0;
let polling = false;
let ticking = false;

export function resetForTest() { Object.assign(S, fresh()); keyInput = null; stopPolling(); clearTimeout(searchTimer); polling = false; ticking = false; }

export async function loadStatus() {
  try { S.status = await api("status"); S.error = ""; }
  catch (e) { S.error = e.message; }
  if (S.status && S.status.key && !S.kits.length && !S.loadingKits) await loadKits(false);
  if (S.status && S.status.pending.length) startPolling();
  rerender();
}

export async function loadKits(more) {
  S.loadingKits = true; S.kitsError = "";
  rerender();
  try {
    const q = "toolkits?search=" + encodeURIComponent(S.search) + (more && S.next ? "&cursor=" + encodeURIComponent(S.next) : "");
    const d = await api(q);
    S.kits = more ? [...S.kits, ...d.items] : d.items;
    S.next = d.next || "";
  } catch (e) { S.kitsError = e.message; }
  S.loadingKits = false;
  rerender();
}

// The key: checked by Composio before it is kept, and the field emptied before the request leaves.
export async function saveKey() {
  const value = keyInput ? keyInput.value : "";
  if (!value.trim()) { S.keyMsg = "Paste the API key first."; rerender(); return; }
  keyInput.value = "";
  S.keyBusy = true; S.keyMsg = "";
  rerender();
  try {
    const d = await api("key", { method: "POST", body: JSON.stringify({ value: value.trim() }) });
    S.keyOpen = false;
    S.keyMsg = d.not_updated && d.not_updated.length ? "Saved, but " + d.not_updated.join(", ") + " still hold the old key. Remove and connect them again." : "";
    S.kits = [];
    await loadStatus();
  } catch (e) { S.keyMsg = e.message; }
  S.keyBusy = false;
  rerender();
}

// Connect, or with a label, another account of an app already connected (composio-<app>-<label>).
export async function connect(kit, label) {
  S.busy[kit.slug] = "connecting"; S.msg[kit.slug] = "";
  rerender();
  try {
    const d = await api("connect", { method: "POST", body: JSON.stringify({ toolkit: kit.slug, origin: location.origin, ...(label ? { label } : {}) }) });
    S.links[d.account] = d.url;
    delete S.another[kit.slug];
    signIn({ account: d.account, name: kit.name + (label ? " (" + label + ")" : "") });
    await loadStatus();
    startPolling();
  } catch (e) { S.msg[kit.slug] = e.message; }
  delete S.busy[kit.slug];
  rerender();
}

// Removes an app the plugin added, here and at Composio, after taking it from every bot that holds it (release). A refusal is thrown,
// for the dialog that asked to show; without the core's dialog it is the row's message.
export async function remove(m) {
  S.busy[m.app] = "removing"; S.msg[m.app] = "";
  rerender();
  try {
    const d = await api("remove", { method: "POST", body: JSON.stringify({ app: m.app, release: true }) });
    if (d.warning) S.msg[m.app] = d.warning;
    await loadStatus();
  } finally {
    delete S.busy[m.app];
    // The table above is the core's: it is read again, so the row goes.
    if (C && typeof C.refreshApps === "function") await C.refreshApps();
    rerender();
  }
}

export function askRemove(m) {
  const run = () => remove(m);
  if (typeof C.confirm !== "function") return run().catch(e => { S.msg[m.app] = e.message; rerender(); });
  C.confirm({
    title: "Remove " + m.app + "?",
    body: [
      "It is deleted here and at Composio" + (m.label ? " (" + m.name + ", " + m.label + ")" : " (" + m.name + ")") + ", and no bot can use it again.",
      "Any bot that holds it loses it first. To use it again, connect it again.",
    ],
    confirm: "Remove", danger: true, run,
  });
}

// The sign-in, in the core's dialog: a link to the provider in a new tab, and the dialog stays until polling sees the account connected.
// Escape only hides it (the section still lists the sign-in, with a way back here); Cancel ends the sign-in.
const signInId = account => "composio:signin:" + account;
export function signIn(p) {
  const url = S.links[p.account];
  if (!url || typeof C.confirm !== "function") return false;
  C.confirm({
    id: signInId(p.account),
    title: "Sign in to " + p.name,
    body: "Composio opens the sign-in in a new tab. Choose the account there and allow access.",
    link: { href: url, label: "Continue to sign in" },
    after: "Waiting for you to finish in the other tab. This closes by itself when the account is connected.",
    cancel: "Cancel sign-in",
    onCancel: () => forget(p),
  });
  return true;
}
// What polling found, in the dialog when the sign-in was still open there.
function signInDone(account, title, body) {
  if (typeof C.closeConfirm !== "function" || !C.closeConfirm(signInId(account))) return;
  C.confirm({ id: signInId(account), title, body, confirm: "Done", cancel: null });
}

export async function forget(p) {
  delete S.links[p.account];
  try { await api("forget", { method: "POST", body: JSON.stringify({ account: p.account }) }); } catch (_) {}
  await loadStatus();
}

// Each open sign-in is asked about every few seconds while the page is open; a finished one becomes an app in the table above.
export async function pollOnce() {
  if (polling) return;
  polling = true;
  try { await pollEach(); } finally { polling = false; }
}
async function pollEach() {
  const pending = (S.status && S.status.pending) || [];
  for (const p of pending) {
    try {
      const d = await api("poll?account=" + encodeURIComponent(p.account));
      if (d.state === "ready") {
        delete S.links[p.account];
        S.msg[d.app] = d.app + " is added with " + d.tools + " tools, " + d.reads + " of them read-only. Give it to bots in the table above." + (d.warning ? " " + d.warning : "");
        signInDone(p.account, p.name + " is connected", S.msg[d.app]);
        if (typeof C.refreshApps === "function") await C.refreshApps();
      }
      if (d.state === "failed") { delete S.links[p.account]; S.msg[p.slug] = d.why; signInDone(p.account, "The sign-in to " + p.name + " did not finish", d.why); }
    } catch (e) { if (e.status !== 404) S.msg[p.slug] = e.message; }   // 404: finished or cancelled elsewhere; the status says which
  }
  await loadStatus();
}
// One timer at a time: a tick in flight counts as running, so loadStatus calling this meanwhile starts no second one.
function startPolling() {
  pollUntil = Date.now() + POLL_FOR_MS;
  if (pollTimer || ticking) return;
  const tick = async () => {
    pollTimer = null;
    if (!S.status || !S.status.pending.length || Date.now() > pollUntil) return;
    ticking = true;
    try { await pollOnce(); } finally { ticking = false; }
    if (S.status && S.status.pending.length && Date.now() <= pollUntil) pollTimer = setTimeout(tick, POLL_MS);
  };
  pollTimer = setTimeout(tick, POLL_MS);
}
function stopPolling() { if (pollTimer) clearTimeout(pollTimer); pollTimer = null; }

function onSearch(e) {
  S.search = e.target.value;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { S.next = ""; loadKits(false); }, 300);
}

// A logo through the plugin's route (the page takes no outside image), as a blob URL; a letter until it comes, or when there is none.
function logo(kit) {
  const have = S.logos[kit.slug];
  if (have === undefined && kit.logo) {
    S.logos[kit.slug] = "";
    api("logo?slug=" + encodeURIComponent(kit.slug) + "&url=" + encodeURIComponent(kit.logo))
      .then(d => { const bin = Uint8Array.from(atob(d.data), c => c.charCodeAt(0)); S.logos[kit.slug] = URL.createObjectURL(new Blob([bin], { type: d.type })); rerender(); })
      .catch(() => { S.logos[kit.slug] = null; });
  }
  return have ? h("img", { class: "cx-logo", src: have, alt: "" }) : h("span", { class: "cx-logo cx-letter", "aria-hidden": "true" }, (kit.name || "?")[0].toUpperCase());
}

function keyView(st) {
  if (!st.local) return h("p", { class: "muted" }, "The key is typed on the computer bots runs on, so a stolen page token cannot swap it from elsewhere. ",
    h("a", { class: "link", href: "http://127.0.0.1:" + (st.port || 7766) + "/#/settings/plugin/composio/catalogue", target: "_blank", rel: "noopener noreferrer" }, "Open this page there"), ".");
  if (!keyInput) {
    keyInput = h("input", { type: "password", class: "app-in cx-keyin", placeholder: "ak_…", autocomplete: "off", autocapitalize: "off", spellcheck: "false", "data-1p-ignore": true, "data-lpignore": "true", "aria-label": "Composio API key" });
    keyInput.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); saveKey(); } });
  }
  return h("div", { class: "cx-key" },
    h("p", { class: "muted" }, "Paste your Composio project's API key, from ", h("a", { class: "link", href: "https://dashboard.composio.dev", target: "_blank", rel: "noopener noreferrer" }, "Composio's dashboard"), " under Settings, API Keys. It is checked with Composio, then kept with your other app secrets."),
    h("div", { class: "actions" }, keyInput,
      h("button", { class: "btn primary", disabled: S.keyBusy, onclick: saveKey }, S.keyBusy ? "Checking…" : "Save key"),
      st.key ? h("button", { class: "link", onclick: () => { S.keyOpen = false; keyInput.value = ""; S.keyMsg = ""; rerender(); } }, "Cancel") : null),
    S.keyMsg ? h("div", { class: "error-line", role: "status" }, S.keyMsg) : null);
}

function kitCard(kit, added) {
  const busy = S.busy[kit.slug];
  let action;
  const more = S.another[kit.slug];
  let another = null;
  if (added && more) {
    // A label (work, or the account's email) names the app (composio-gmail-work); which account it is, is picked at the provider's own sign-in that Connect opens.
    // The field is not redrawn as it is typed, so the button follows it here.
    const go = h("button", { class: "btn", disabled: !!busy || !more.label.trim(), onclick: () => connect(kit, more.label) }, busy ? "Starting…" : "Connect");
    const input = h("input", { type: "text", class: "app-in cx-label", placeholder: "work, or the account's email", value: more.label, maxlength: 100, "aria-label": "A name or the email of the second " + kit.name + " account", "data-key": "composio:label:" + kit.slug, autocomplete: "off", autocapitalize: "off", spellcheck: "false",
      oninput: e => { more.label = e.target.value; go.disabled = !!busy || !more.label.trim(); }, onkeydown: e => { if (e.key === "Enter" && more.label.trim()) connect(kit, more.label); } });
    action = h("button", { class: "link", onclick: () => { delete S.another[kit.slug]; S.msg[kit.slug] = ""; rerender(); } }, "Cancel");
    another = h("div", { class: "cx-another" },
      h("div", { class: "cx-more" }, input, go),
      h("div", { class: "sub" }, "A name for this account, such as work, or its email. The app is named " + kit.app + "- and the letters and digits before any @. You pick which " + kit.name + " account at its sign-in, which Connect opens."));
  } else if (added) action = h("div", { class: "cx-more" }, h("span", { class: "cx-tag tone-ok" }, "Added"),
    kit.managed && kit.app ? h("button", { class: "link", onclick: () => { S.another[kit.slug] = { label: "" }; rerender(); } }, "Add account") : null);
  else if (!kit.app) action = h("span", { class: "sub" }, "Name too long to add");
  else if (kit.noAuth) action = h("span", { class: "sub" }, "Needs no sign-in");
  else if (!kit.managed) action = h("span", { class: "sub", title: "Make an auth config for it in Composio's dashboard first" }, "Needs your own auth config");
  else action = h("button", { class: "btn", disabled: !!busy, onclick: () => connect(kit) }, busy ? "Starting…" : "Connect");
  return h("li", { class: "cx-kit" },
    logo(kit),
    h("div", { class: "cx-kit-body" },
      h("div", { class: "cx-kit-name" }, kit.name),
      kit.description ? h("div", { class: "cx-kit-desc" }, kit.description) : null,
      h("div", { class: "sub" }, [kit.categories[0], kit.tools ? kit.tools + " tools" : ""].filter(Boolean).join(" · ")),
      S.msg[kit.slug] && (!added || more) ? h("div", { class: "error-line", role: "status" }, S.msg[kit.slug]) : null),
    h("div", { class: "cx-kit-act" }, action),
    another);
}

export function sectionView() {
  const st = S.status;
  const head = h("div", { class: "cx-head" }, h("h2", { class: "set-h" }, "Connect an app"),
    h("p", { class: "muted" }, "Connect any of Composio's apps with one sign-in. Each becomes an app in the table above; give it to the bots that need it there. Tools that only read run at once, and every other tool asks you first."));
  if (S.error && !st) return h("div", { class: "cx" }, head, h("div", { class: "error-line" }, S.error));
  if (!st) return h("div", { class: "cx" }, head, h("p", { class: "muted" }, "Loading…"));
  if (!st.key || S.keyOpen) return h("div", { class: "cx" }, head, keyView(st));
  const mine = new Set(st.apps.map(a => a.slug));
  // An app in the table is listed there; one deleted from it but still connected at Composio is listed here, to remove there too.
  const gone = st.apps.filter(m => !m.here);
  const added = gone.length ? h("ul", { class: "cx-mine" }, gone.map(m => h("li", {},
    h("span", { class: "mono" }, m.app), " ", h("span", { class: "sub" }, m.name + (m.label ? " (" + m.label + ")" : "") + ": deleted from the table; Remove also clears it at Composio"),
    h("button", { class: "link", disabled: !!S.busy[m.app], onclick: () => askRemove(m) }, S.busy[m.app] ? "Removing…" : "Remove"),
    S.msg[m.app] ? h("div", { class: "sub", role: "status" }, S.msg[m.app]) : null))) : null;
  const pending = st.pending.map(p => h("div", { class: "cx-pending", role: "status" },
    S.links[p.account] && typeof C.confirm === "function" ? h("button", { class: "btn primary", onclick: () => signIn(p) }, "Continue signing in to " + p.name)
      : S.links[p.account] ? h("a", { class: "link", href: S.links[p.account], target: "_blank", rel: "noopener noreferrer" }, "Continue to sign in to " + p.name) : h("span", {}, "Waiting for the sign-in to " + p.name + " to finish"),
    h("span", { class: "sub" }, " This section notices when you are done. "),
    h("button", { class: "link", onclick: () => forget(p) }, "Cancel")));
  const search = h("input", { type: "search", class: "app-in cx-search", placeholder: "Search Composio's apps: Gmail, Notion, Linear…", value: S.search, "data-key": "composio:search", "aria-label": "Search Composio's apps", oninput: onSearch });
  const grid = h("ul", { class: "cx-kits" }, S.kits.map(k => kitCard(k, mine.has(k.slug))));
  const said = st.apps.filter(m => m.here && S.msg[m.app]).map(m => h("div", { class: "sub", role: "status" }, S.msg[m.app]));
  return h("div", { class: "cx" }, said, added, pending, head,
    h("div", { class: "actions" }, search, st.local ? h("button", { class: "link", onclick: () => { S.keyOpen = true; rerender(); } }, "Replace key") : null),
    S.kitsError ? h("div", { class: "error-line" }, S.kitsError) : null,
    grid,
    S.loadingKits ? h("p", { class: "muted" }, "Loading…") : S.next ? h("button", { class: "btn", onclick: () => loadKits(true) }, "More apps") : !S.kits.length && !S.kitsError ? h("p", { class: "muted" }, "No app matches.") : null);
}
