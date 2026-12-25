// Composio's tab of Settings, under the table of the apps it added, written with the page SDK (docs/plugins.md, Pages written with the SDK):
// the API key, an app deleted from that table but still at Composio, any sign-in still open, and Composio's catalogue to search and connect
// from. A connected app lands in the table above as composio-<app>, where it is given to bots and removed (removeApp). What it shows comes from
// the plugin's own routes. The key is typed into a field the page never keeps: it is read from the field when saved, and the field emptied.
import { closeConfirm, confirm, h, refreshApps, useApi, useCall, useEffect, useRef, useState } from "/ui/app/sdk-v1.js";

export const sdk = 1;

const POLL_MS = 3000;
const POLL_FOR_MS = 10 * 60_000;

// Kept while the page is open, across the tab's comings and goings: account -> the sign-in address, and what a removal or a sign-in said.
const links = {};
const said = {};

const signInId = account => "composio:signin:" + account;

/** Removes an app the plugin added, here and at Composio, after taking it from every bot that holds it (release). Throws a refusal. */
async function remove(call, m) {
  try {
    const d = await call("remove", { body: { app: m.app, release: true } });
    if (d.warning) said[m.app] = d.warning;
  } finally {
    // The table above is the core's: it is read again, so the row goes.
    await refreshApps();
  }
}

/** Asks first, in the page's dialog; what Composio refuses is shown there. */
function askRemove(call, m) {
  confirm({
    title: "Remove " + m.app + "?",
    body: [
      "It is deleted here and at Composio" + (m.label ? " (" + m.name + ", " + m.label + ")" : " (" + m.name + ")") + ", and no bot can use it again.",
      "Any bot that holds it loses it first. To use it again, connect it again.",
    ],
    confirm: "Remove", danger: true, run: () => remove(call, m),
  });
}

/** The table's Remove on one of these apps: removed here and at Composio. False for a name the status does not list, so the core deletes it. */
export function removeApp(name, page) {
  const st = page.cached("status");
  const m = st && st.apps.find(a => a.app === name);
  if (!m) return false;
  askRemove(page.call, m);
  return true;
}

/** The sign-in, in the page's dialog: a link to the provider in a new tab, and the dialog stays until polling sees the account connected. */
function signIn(p, forget) {
  const url = links[p.account];
  if (!url) return false;
  confirm({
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
/** What polling found, in the dialog when the sign-in was still open there. */
function signInDone(account, title, body) {
  if (!closeConfirm(signInId(account))) return;
  confirm({ id: signInId(account), title, body, confirm: "Done", cancel: null });
}

export default function Composio() {
  const read = useApi("status");
  const call = useCall();
  const st = read.data;
  const [search, setSearch] = useState("");
  const [kits, setKits] = useState([]);       // the catalogue as far as it was read
  const [next, setNext] = useState("");
  const [kitsError, setKitsError] = useState("");
  const [loadingKits, setLoadingKits] = useState(false);
  const [busy, setBusy] = useState({});       // slug or app -> what it is doing
  const [msg, setMsg] = useState({});         // slug -> a sentence
  const [keyOpen, setKeyOpen] = useState(false);
  const [keyMsg, setKeyMsg] = useState("");
  const [keyBusy, setKeyBusy] = useState(false);
  const [logos, setLogos] = useState({});     // slug -> a blob URL, "" while it loads, null when there is none
  const [another, setAnother] = useState({}); // slug -> the label typed while "Add account" is open on a connected app's card
  const keyBox = useRef(null);
  const searchTimer = useRef(null);
  const say = (k, text) => setMsg(m => ({ ...m, [k]: text }));
  const setBusyFor = (k, v) => setBusy(b => { const n = { ...b }; if (v) n[k] = v; else delete n[k]; return n; });

  async function loadKits(more, q = search) {
    setLoadingKits(true);
    setKitsError("");
    try {
      const d = await call("toolkits?search=" + encodeURIComponent(q) + (more && next ? "&cursor=" + encodeURIComponent(next) : ""));
      setKits(k => (more ? [...k, ...d.items] : d.items));
      setNext(d.next || "");
    } catch (e) { setKitsError(e.message); }
    setLoadingKits(false);
  }
  // The catalogue, once the key is there.
  const hasKey = !!(st && st.key);
  useEffect(() => { if (hasKey && !kits.length && !loadingKits) void loadKits(false); }, [hasKey, kits.length === 0]);

  async function forget(p) {
    delete links[p.account];
    try { await call("forget", { body: { account: p.account } }); } catch { /* gone already */ }
  }

  // Each open sign-in is asked about every few seconds while the page is open; a finished one becomes an app in the table above.
  // Only the owner's own device may ask (the core refuses it elsewhere).
  const pending = st && st.local ? st.pending : [];
  const pendingKey = pending.map(p => p.account).join(" ");
  useEffect(() => {
    if (!pending.length) return;
    const until = Date.now() + POLL_FOR_MS;
    let timer = null;
    let stopped = false;
    const tick = async () => {
      for (const p of pending) {
        try {
          const d = await call("poll?account=" + encodeURIComponent(p.account));
          if (d.state === "ready") {
            delete links[p.account];
            const text = d.app + " is added with " + d.tools + " tools, " + d.reads + " of them read-only. Give it to bots in the table above." + (d.warning ? " " + d.warning : "");
            said[d.app] = text;
            signInDone(p.account, p.name + " is connected", text);
            await refreshApps();
          }
          if (d.state === "failed") { delete links[p.account]; say(p.slug, d.why); signInDone(p.account, "The sign-in to " + p.name + " did not finish", d.why); }
        } catch (e) { if (e.status !== 404) say(p.slug, e.message); }   // 404: finished or cancelled elsewhere; the status says which
      }
      if (stopped) return;
      await read.reload();
      if (!stopped && Date.now() <= until) timer = setTimeout(tick, POLL_MS);
    };
    timer = setTimeout(tick, POLL_MS);
    return () => { stopped = true; clearTimeout(timer); };
  }, [pendingKey]);

  // The key: checked by Composio before it is kept, and the field emptied before the request leaves.
  async function saveKey() {
    const box = keyBox.current;
    const value = box ? box.value : "";
    if (!value.trim()) { setKeyMsg("Paste the API key first."); return; }
    box.value = "";
    setKeyBusy(true);
    setKeyMsg("");
    try {
      const d = await call("key", { body: { value: value.trim() } });
      setKeyOpen(false);
      setKeyMsg(d.not_updated && d.not_updated.length ? "Saved, but " + d.not_updated.join(", ") + " still hold the old key. Remove and connect them again." : "");
      setKits([]);
    } catch (e) { setKeyMsg(e.message); }
    setKeyBusy(false);
  }

  // Connect, or with a label, another account of an app already connected (composio-<app>-<label>).
  async function connect(kit, label) {
    setBusyFor(kit.slug, "connecting");
    say(kit.slug, "");
    try {
      const d = await call("connect", { body: { toolkit: kit.slug, origin: location.origin, ...(label ? { label } : {}) } });
      links[d.account] = d.url;
      setAnother(a => { const n = { ...a }; delete n[kit.slug]; return n; });
      signIn({ account: d.account, name: kit.name + (label ? " (" + label + ")" : "") }, forget);
    } catch (e) { say(kit.slug, e.message); }
    setBusyFor(kit.slug, null);
  }

  function onSearch(e) {
    const q = e.target.value;
    setSearch(q);
    clearTimeout(searchTimer.current);
    searchTimer.current = setTimeout(() => { setNext(""); void loadKits(false, q); }, 300);
  }

  // A logo through the plugin's route (the page takes no outside image), as a blob URL; a letter until it comes, or when there is none.
  useEffect(() => {
    for (const kit of kits) {
      if (!kit.logo || logos[kit.slug] !== undefined) continue;
      setLogos(l => ({ ...l, [kit.slug]: "" }));
      call("logo?slug=" + encodeURIComponent(kit.slug) + "&url=" + encodeURIComponent(kit.logo))
        .then(d => { const bin = Uint8Array.from(atob(d.data), c => c.charCodeAt(0)); setLogos(l => ({ ...l, [kit.slug]: URL.createObjectURL(new Blob([bin], { type: d.type })) })); })
        .catch(() => setLogos(l => ({ ...l, [kit.slug]: null })));
    }
  }, [kits]);
  const logo = kit => (logos[kit.slug] ? h("img", { className: "cx-logo", src: logos[kit.slug], alt: "" }) : h("span", { className: "cx-logo cx-letter", "aria-hidden": "true" }, (kit.name || "?")[0].toUpperCase()));

  function keyView() {
    if (!st.local) return h("p", { className: "muted" }, "The key is typed on the computer bots runs on or your own devices on its tailnet, so a stolen page token cannot swap it from elsewhere. ",
      h("a", { className: "link", href: "http://127.0.0.1:" + (st.port || 7766) + "/#/settings/plugin/composio/catalogue", target: "_blank", rel: "noopener noreferrer" }, "Open this page there"), ".");
    return h("div", { className: "cx-key" },
      h("p", { className: "muted" }, "Paste your Composio project's API key, from ", h("a", { className: "link", href: "https://dashboard.composio.dev", target: "_blank", rel: "noopener noreferrer" }, "Composio's dashboard"), " under Settings, API Keys. It is checked with Composio, then kept with your other app secrets."),
      h("div", { className: "actions" },
        // Uncontrolled on purpose: the key is never in the page's state.
        h("input", { ref: keyBox, type: "password", className: "app-in cx-keyin", placeholder: "ak_…", autoComplete: "off", autoCapitalize: "off", spellCheck: false, "data-1p-ignore": true, "data-lpignore": "true", "aria-label": "Composio API key",
          onKeyDown: e => { if (e.key === "Enter") { e.preventDefault(); void saveKey(); } } }),
        h("button", { className: "btn primary", disabled: keyBusy, onClick: saveKey }, keyBusy ? "Checking…" : "Save key"),
        st.key ? h("button", { className: "link", onClick: () => { setKeyOpen(false); if (keyBox.current) keyBox.current.value = ""; setKeyMsg(""); } }, "Cancel") : null),
      keyMsg ? h("div", { className: "error-line", role: "status" }, keyMsg) : null);
  }

  function kitCard(kit, added) {
    const doing = busy[kit.slug];
    const label = another[kit.slug];
    let action;
    let more = null;
    if (added && label !== undefined) {
      // A label (work, or the account's email) names the app (composio-gmail-work); which account it is, is picked at the provider's own sign-in that Connect opens.
      action = h("button", { className: "link", onClick: () => { setAnother(a => { const n = { ...a }; delete n[kit.slug]; return n; }); say(kit.slug, ""); } }, "Cancel");
      more = h("div", { className: "cx-another" },
        h("div", { className: "cx-more" },
          h("input", { type: "text", className: "app-in cx-label", placeholder: "work, or the account's email", value: label, maxLength: 100, "aria-label": "A name or the email of the second " + kit.name + " account", "data-key": "composio:label:" + kit.slug, autoComplete: "off", autoCapitalize: "off", spellCheck: false,
            onChange: e => setAnother(a => ({ ...a, [kit.slug]: e.target.value })), onKeyDown: e => { if (e.key === "Enter" && label.trim()) void connect(kit, label); } }),
          h("button", { className: "btn", disabled: !!doing || !label.trim(), onClick: () => connect(kit, label) }, doing ? "Starting…" : "Connect")),
        h("div", { className: "sub" }, "A name for this account, such as work, or its email. The app is named " + kit.app + "- and the letters and digits before any @. You pick which " + kit.name + " account at its sign-in, which Connect opens."));
    } else if (added) action = h("div", { className: "cx-more" }, h("span", { className: "cx-tag tone-ok" }, "Added"),
      kit.managed && kit.app ? h("button", { className: "link", onClick: () => setAnother(a => ({ ...a, [kit.slug]: "" })) }, "Add account") : null);
    else if (!kit.app) action = h("span", { className: "sub" }, "Name too long to add");
    else if (kit.noAuth) action = h("span", { className: "sub" }, "Needs no sign-in");
    else if (!kit.managed) action = h("span", { className: "sub", title: "Make an auth config for it in Composio's dashboard first" }, "Needs your own auth config");
    else action = h("button", { className: "btn", disabled: !!doing, onClick: () => connect(kit) }, doing ? "Starting…" : "Connect");
    return h("li", { key: kit.slug, className: "cx-kit" },
      logo(kit),
      h("div", { className: "cx-kit-body" },
        h("div", { className: "cx-kit-name" }, kit.name),
        kit.description ? h("div", { className: "cx-kit-desc" }, kit.description) : null,
        h("div", { className: "sub" }, [kit.categories[0], kit.tools ? kit.tools + " tools" : ""].filter(Boolean).join(" · ")),
        msg[kit.slug] && (!added || label !== undefined) ? h("div", { className: "error-line", role: "status" }, msg[kit.slug]) : null),
      h("div", { className: "cx-kit-act" }, action),
      more);
  }

  const head = h("div", { className: "cx-head" }, h("h2", { className: "set-h" }, "Connect an app"),
    h("p", { className: "muted" }, "Connect any of Composio's apps with one sign-in. Each becomes an app in the table above; give it to the bots that need it there. Tools that only read run at once, and every other tool asks you first."));
  if (read.error && !st) return h("div", { className: "cx" }, head, h("div", { className: "error-line" }, read.error));
  if (!st) return h("div", { className: "cx" }, head, h("p", { className: "muted" }, "Loading…"));
  if (!st.key || keyOpen) return h("div", { className: "cx" }, head, keyView());
  const mine = new Set(st.apps.map(a => a.slug));
  // An app in the table is listed there; one deleted from it but still connected at Composio is listed here, to remove there too.
  const gone = st.apps.filter(m => !m.here);
  const added = gone.length ? h("ul", { className: "cx-mine" }, gone.map(m => h("li", { key: m.app },
    h("span", { className: "mono" }, m.app), " ", h("span", { className: "sub" }, m.name + (m.label ? " (" + m.label + ")" : "") + ": deleted from the table; Remove also clears it at Composio"),
    h("button", { className: "link", disabled: !!busy[m.app], onClick: () => askRemove(call, m) }, busy[m.app] ? "Removing…" : "Remove"),
    said[m.app] ? h("div", { className: "sub", role: "status" }, said[m.app]) : null))) : null;
  const open = pending.map(p => h("div", { key: p.account, className: "cx-pending", role: "status" },
    links[p.account] ? h("button", { className: "btn primary", onClick: () => signIn(p, forget) }, "Continue signing in to " + p.name) : h("span", null, "Waiting for the sign-in to " + p.name + " to finish"),
    h("span", { className: "sub" }, " This section notices when you are done. "),
    h("button", { className: "link", onClick: () => forget(p) }, "Cancel")));
  const lines = st.apps.filter(m => m.here && said[m.app]).map(m => h("div", { key: m.app, className: "sub", role: "status" }, said[m.app]));
  return h("div", { className: "cx" }, lines, added, open, head,
    h("div", { className: "actions" },
      h("input", { type: "search", className: "app-in cx-search", placeholder: "Search Composio's apps: Gmail, Notion, Linear…", value: search, "data-key": "composio:search", "aria-label": "Search Composio's apps", onChange: onSearch }),
      st.local ? h("button", { className: "link", onClick: () => setKeyOpen(true) }, "Replace key") : null),
    kitsError ? h("div", { className: "error-line" }, kitsError) : null,
    h("ul", { className: "cx-kits" }, kits.map(k => kitCard(k, mine.has(k.slug)))),
    loadingKits ? h("p", { className: "muted" }, "Loading…") : next ? h("button", { className: "btn", onClick: () => loadKits(true) }, "More apps") : !kits.length && !kitsError ? h("p", { className: "muted" }, "No app matches.") : null);
}

// For tests: no sign-in or line kept.
export function resetForTest() { for (const k of Object.keys(links)) delete links[k]; for (const k of Object.keys(said)) delete said[k]; }
