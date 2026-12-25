// The Telegram tab of Settings, written with the page SDK (docs/plugins.md, Pages written with the SDK): paste the bot token, pair one account
// with a code, choose who gets its messages, and unpair or remove it again. Everything it shows comes from the plugin's own route, status; the
// token goes one way, to the plugin, and is never shown again.
import { confirm, Fragment, h, Icon, Time, useApi, useCall, useEffect, useState } from "/ui/app/sdk-v1.js";

export const sdk = 1;

export default function Telegram() {
  const read = useApi("status");
  const call = useCall();
  const [token, setToken] = useState("");
  const [replacing, setReplacing] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState(null);   // {at, text}: beside what was pressed
  const s = read.data;

  // A code that ran out is taken off the page.
  const until = s && s.code ? s.code.expires : null;
  useEffect(() => {
    if (!until) return undefined;
    const t = setTimeout(read.reload, Math.max(0, Date.parse(until) - Date.now()) + 500);
    return () => clearTimeout(t);
  }, [until]);

  async function send(at, path, body) {
    setBusy(at);
    setError(null);
    try { await call(path, { body: body || {} }); return true; }
    catch (e) { setError({ at, text: e.message }); return false; }
    finally { setBusy(""); }
  }
  const errorAt = at => (error && error.at === at ? h("div", { className: "error-line", role: "alert" }, error.text) : null);

  async function saveToken() {
    if (!token.trim() || busy) return;
    if (await send("token", "token", { token: token.trim() })) { setToken(""); setReplacing(false); }
  }

  const removeToken = () => confirm({
    id: "telegram-remove",
    title: "Turn Telegram off?",
    body: "The bot token is deleted here and your account is unpaired. What you wrote from Telegram stays in the chats. To retire the bot for good, delete it with BotFather too.",
    confirm: "Turn off",
    cancel: "Keep",
    danger: true,
    run: () => call("token/remove", { body: {} }),
  });
  const unpair = () => confirm({
    id: "telegram-unpair",
    title: `Unpair ${s.paired.name}?`,
    body: "Your bots stop reading that account and send it nothing more. You can pair one again at any time.",
    confirm: "Unpair",
    cancel: "Keep",
    danger: true,
    run: () => call("unpair", { body: {} }),
  });

  const elsewhere = () => h("p", { className: "muted" }, "Set this up from the computer bots runs on, or from one of your own devices on its tailnet.");

  const tokenForm = () => h("section", { className: "tg-part" },
    h("h3", { className: "about-h" }, s.token ? "Replace the bot token" : "1. Make a Telegram bot"),
    s.token ? null : h("ol", { className: "tg-steps" },
      h("li", null, "In Telegram, open ", h("a", { href: "https://t.me/BotFather", target: "_blank", rel: "noopener noreferrer" }, "@BotFather"), " and send /newbot. Any name will do."),
      h("li", null, "It answers with a token, a line such as 123456789:AAH… Paste it here.")),
    s.local
      ? h("form", { className: "tg-line", onSubmit: e => { e.preventDefault(); saveToken(); } },
        h("input", {
          type: "password", className: "app-in", value: token, placeholder: "Bot token", "aria-label": "Bot token", "data-key": "telegram:token",
          autoComplete: "off", spellCheck: false, onChange: e => { setToken(e.target.value); setError(null); },
        }),
        h("button", { type: "submit", className: "btn primary", disabled: !!busy || !token.trim() }, busy === "token" ? "Checking…" : "Save"),
        s.token ? h("button", { type: "button", className: "btn", onClick: () => { setReplacing(false); setToken(""); setError(null); } }, "Cancel") : null)
      : elsewhere(),
    s.local ? h("p", { className: "faint" }, "It is kept with your other keys, never in bots.yaml, and not shown again.") : null,
    errorAt("token"));

  const pairView = () => h("section", { className: "tg-part" },
    h("h3", { className: "about-h" }, "2. Pair your account"),
    s.code
      ? h("div", { className: "tg-code-box", role: "status" },
        h("p", null, "Send this code to ", h("a", { href: `https://t.me/${s.bot}`, target: "_blank", rel: "noopener noreferrer" }, `@${s.bot}`), " from your own Telegram account:"),
        h("div", { className: "tg-code" }, s.code.value),
        h("div", { className: "actions" },
          h("a", { className: "btn primary", href: s.code.link, target: "_blank", rel: "noopener noreferrer" }, "Open Telegram with the code"),
          h("button", { className: "btn", disabled: !!busy, onClick: () => send("pair", "pair/cancel") }, "Cancel")),
        h("p", { className: "faint" }, "It works once, for 10 minutes. This page changes when it arrives."))
      : h(Fragment, null,
        h("p", { className: "muted" }, "Only the account you pair is ever answered. Anyone else who finds the bot gets silence, and so does a group."),
        s.local ? h("div", { className: "actions" }, h("button", { className: "btn primary", disabled: !!busy, onClick: () => send("pair", "pair") }, "Get a code")) : elsewhere()),
    errorAt("pair"));

  const pairedView = () => h(Fragment, null,
    h("div", { className: "tg-row" },
      h("div", { className: "tg-what" },
        h("div", { className: "tg-name" }, s.paired.name),
        h("div", { className: "faint" }, "Paired ", h(Time, { at: s.paired.at }), " with ", h("a", { href: `https://t.me/${s.bot}`, target: "_blank", rel: "noopener noreferrer" }, `@${s.bot}`))),
      h("button", { className: "btn danger", onClick: unpair }, "Unpair")),
    h("div", { className: "tg-row" },
      h("div", { className: "tg-what" },
        h("label", { className: "tg-name", htmlFor: "tg-to" }, "Your messages go to"),
        h("div", { className: "faint" }, "Start a message with another bot's name and a colon to write to that one. /to in Telegram changes this too.")),
      h("span", { className: "picker" },
        h("select", { id: "tg-to", value: s.to || "", disabled: !s.local || !!busy, onChange: e => send("to", "to", { bot: e.target.value }) },
          s.to ? null : h("option", { value: "", disabled: true }, "Choose a bot"),
          s.bots.map(b => h("option", { key: b.id, value: b.id }, b.name))),
        h("span", { className: "chev" }, h(Icon, { name: "chev", size: 14 })))),
    errorAt("to"),
    h("div", { className: "tg-row" },
      h("div", { className: "tg-what" },
        h("label", { className: "tg-name", htmlFor: "tg-forward" }, "Also send what bots write on their own"),
        h("div", { className: "faint" }, "A scheduled summary, a question, a word that something waits for you. Off, Telegram gets only answers to what you wrote there.")),
      h("button", {
        type: "button", role: "switch", className: "switch", id: "tg-forward", "aria-checked": s.forward ? "true" : "false",
        disabled: !!busy || (!s.local && !s.forward), onClick: () => send("forward", "forward", { on: !s.forward }),
      }, h("span", { className: "knob", "aria-hidden": "true" }))),
    errorAt("forward"),
    s.local ? null : elsewhere());

  if (read.error) return h("div", { className: "tg-page" }, h("div", { className: "error-line" }, read.error));
  if (!read.ready || !s) return h("div", { className: "tg-page" }, h("div", { className: "muted" }, "Loading…"));
  return h("div", { className: "tg-page" },
    h("p", { className: "tg-intro" }, "Write to your bots from Telegram on your phone, and read their answers there. A step that needs your OK still waits on Approvals: nothing can be approved from Telegram."),
    h("p", { className: "tg-note" }, h("strong", null, "Telegram can read these messages."), " Chats with a Telegram bot are not end-to-end encrypted, so what you write there and what your bots answer passes through Telegram's servers and stays on them. That is why this is off until you set it up."),
    s.problem ? h("div", { className: "error-line", role: "alert" }, s.problem) : null,
    !s.token || replacing ? tokenForm() : null,
    s.token && !s.paired ? pairView() : null,
    s.paired ? pairedView() : null,
    s.token && !replacing ? h("div", { className: "actions tg-end" },
      s.local ? h("button", { className: "btn", onClick: () => setReplacing(true) }, "Replace the token") : null,
      h("button", { className: "btn danger", onClick: removeToken }, "Turn off")) : null);
}
