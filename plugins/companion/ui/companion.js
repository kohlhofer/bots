// The Companion tab of Settings, written with the page SDK (docs/plugins.md, Pages written with the SDK): the companions this house has, whether
// each is connected, and setting a new one up over USB. Setting up asks the device which Wi-Fi networks it sees, takes the network and its
// password, and hands them to the device with a token of its own; then the page waits until the device calls in. What it shows comes from the
// plugin's own routes (docs/companion.md).
import { Avatar, confirm, h, plural, Time, useApi, useCall, useEffect, useState } from "/ui/app/sdk-v1.js";

export const sdk = 1;

/** Wi-Fi strength in words, from the device's RSSI. */
export const signalWords = rssi => (rssi == null || rssi === 0 ? "" : rssi > -60 ? "strong Wi-Fi" : rssi > -72 ? "good Wi-Fi" : "weak Wi-Fi");

const VOLUMES = [["Quiet", 45], ["Normal", 70], ["Loud", 88]];

export default function Companion() {
  const read = useApi("status");
  const call = useCall();
  // The setup flow: idle, looking (asking the device), choose (pick a network), sending, waiting (for it to call in), done.
  const [step, setStep] = useState("idle");
  const [found, setFound] = useState(null);
  const [nets, setNets] = useState([]);
  const [ssid, setSsid] = useState("");
  const [pass, setPass] = useState("");
  const [error, setError] = useState("");
  const [made, setMade] = useState(null);
  const [notice, setNotice] = useState("");

  const s = read.data;

  // While a set-up device is on its way, and while any device is listed, the page reads the status again every couple of seconds.
  useEffect(() => {
    if (step !== "waiting" && !(s && s.devices && s.devices.length)) return undefined;
    const t = setInterval(() => read.reload(), step === "waiting" ? 1500 : 5000);
    return () => clearInterval(t);
  }, [step, s && s.devices && s.devices.length]);

  // The device called in: setup is done.
  useEffect(() => {
    if (step !== "waiting" || !made || !s) return;
    const d = s.devices.find(x => x.id === made.id);
    if (d && d.connected) setStep("done");
  }, [s, step, made]);

  async function look() {
    setError(""); setStep("looking"); setNotice("");
    try {
      const info = await call("usb/info", { body: {} });
      setFound(info);
      const r = await call("usb/scan", { body: {} });
      setNets(r.networks);
      setSsid(info.ssid && r.networks.some(n => n.ssid === info.ssid) ? info.ssid : (r.networks[0] ? r.networks[0].ssid : ""));
      setStep("choose");
    } catch (e) { setError(e.message); setStep("idle"); }
  }

  async function connect() {
    if (!ssid) return;
    setError(""); setStep("sending");
    try {
      const r = await call("usb/setup", { body: { ssid, pass } });
      setMade(r.device); setPass(""); setStep("waiting");
      read.reload();
    } catch (e) { setError(e.message); setStep("choose"); }
  }

  const forget = d => confirm({
    id: "companion-forget",
    title: `Forget ${d.name}?`,
    body: `${d.name} can no longer reach your bots. To use it again, set it up over USB.`,
    confirm: "Forget", cancel: "Keep", danger: true,
    run: async () => { await call(`devices/${d.id}/forget`, { body: {} }); },
  });

  async function act(d, what, body = {}) {
    setNotice("");
    try { await call(`devices/${d.id}/${what}`, { body }); if (what === "ring") setNotice(`${d.name} says hello.`); }
    catch (e) { setNotice(e.message); }
  }

  async function talkTo(d, id) {
    await act(d, "persona", { persona: id });
    read.reload();
  }

  if (read.error) return h("div", { className: "error-line" }, read.error);
  if (!read.ready) return h("div", { className: "muted" }, "Loading…");

  const persona = s.voice.persona;
  const intro = h("div", { className: "cp-intro" },
    h("div", { className: "cp-intro-fig" }, h(Avatar, { id: persona ? persona.id : "bots", size: "lg", state: "idle", live: true })),
    h("p", null,
      "A companion is a small device on your desk that shows ", persona ? h("b", null, persona.name) : "your voice bot",
      " and talks to it. Hold its right button and speak, or tap it and just talk; the left button shows all your bots."));

  const warnings = [
    !s.voice.ok ? h("div", { key: "v", className: "cp-warn" }, s.voice.said, " ", h("a", { className: "link", href: "#/settings/model" }, "Voice settings")) : null,
    !s.listening ? h("div", { key: "l", className: "cp-warn" }, `Companions cannot reach bots: ${s.listen_error || "the port is not open"}. Choose another port on the General tab and restart.`) : null,
  ];

  const deviceRow = d => h("li", { key: d.id, className: "cp-row" + (d.connected ? " on" : "") },
    h("span", { className: "cp-dot", "aria-hidden": "true" }),
    h("div", { className: "cp-who" },
      h("div", { className: "cp-name" }, d.name),
      h("div", { className: "faint" },
        d.connected
          ? [d.talking ? "Talking now" : "Connected", signalWords(d.rssi) ? " · " + signalWords(d.rssi) : "", d.fw ? " · firmware " + d.fw : ""].join("")
          : d.last_seen ? ["Not connected · last seen ", h(Time, { key: "t", at: d.last_seen })] : "Not connected yet")),
    h("label", { className: "cp-talks" },
      h("span", { className: "faint" }, "Talks to"),
      h("select", {
        className: "cp-vol", "aria-label": `Who ${d.name} talks to`, value: d.persona || "",
        onChange: e => talkTo(d, e.target.value || null),
      },
      h("option", { value: "" }, persona ? `${persona.name} (voice)` : "The voice bot"),
      (s.personas || []).filter(p => !persona || p.id !== persona.id).map(p => h("option", { key: p.id, value: p.id }, p.name)))),
    d.connected ? h("select", {
      className: "cp-vol", "aria-label": `${d.name}'s volume`, defaultValue: "",
      onChange: e => { if (e.target.value) act(d, "volume", { volume: Number(e.target.value) }); e.target.value = ""; },
    }, h("option", { value: "" }, "Volume"), VOLUMES.map(([w, v]) => h("option", { key: v, value: v }, w))) : null,
    d.connected ? h("button", { className: "btn", onClick: () => act(d, "ring") }, "Say hello") : null,
    h("button", { className: "btn danger", onClick: () => forget(d) }, "Forget"));

  const list = s.devices.length
    ? h("ul", { className: "cp-list" }, s.devices.map(deviceRow))
    : null;

  let setup;
  if (!s.local) {
    setup = h("p", { className: "muted" }, "Set a companion up from the computer bots runs on or your own device on its tailnet, with the device plugged into the computer bots runs on.");
  } else if (step === "done" && made) {
    setup = h("div", { className: "cp-done", role: "status" },
      h("h3", { className: "about-h" }, `${made.name} is connected`),
      h("p", null, "You can unplug it now. Hold the right button and say something to ", persona ? persona.name : "your bot", "."),
      h("div", { className: "actions" }, h("button", { className: "btn primary", onClick: () => { setStep("idle"); setMade(null); } }, "Done")));
  } else if (step === "waiting") {
    setup = h("div", { className: "cp-wait", role: "status" },
      h("div", { className: "cp-spin", "aria-hidden": "true" }),
      h("div", null,
        h("div", { className: "cp-name" }, `${made ? made.name : "The companion"} is joining ${ssid}…`),
        h("div", { className: "faint" }, "This takes a few seconds. If it says it can't reach bots, check that this computer and the companion are on the same network.")),
      h("button", { className: "btn", onClick: () => setStep("idle") }, "Hide"));
  } else if (step === "choose" || step === "sending") {
    const already = found && found.paired;
    setup = h("div", { className: "cp-setup" },
      h("h3", { className: "about-h" }, already ? `Set ${found.paired.name} up again` : "Set up the companion"),
      h("p", { className: "faint" }, `Found ${found && found.device === "aipi-lite" ? "an AIPI Lite" : "a companion"} on USB${found && found.fw ? ", firmware " + found.fw : ""}.${already ? " Setting it up again gives it a new key; the old one stops working." : ""}`),
      h("label", { className: "cp-label", htmlFor: "cp-ssid" }, "Wi-Fi network"),
      nets.length
        ? h("select", { id: "cp-ssid", className: "app-in", value: ssid, onChange: e => setSsid(e.target.value) },
          nets.map(n => h("option", { key: n.ssid, value: n.ssid }, n.ssid + (n.open ? " (open)" : ""))))
        : h("input", { id: "cp-ssid", className: "app-in", value: ssid, placeholder: "Network name", onChange: e => setSsid(e.target.value), autoComplete: "off", spellCheck: false }),
      h("label", { className: "cp-label", htmlFor: "cp-pass" }, "Password"),
      h("input", {
        id: "cp-pass", className: "app-in", type: "password", value: pass, autoComplete: "off", "data-key": "companion:pass",
        onChange: e => setPass(e.target.value), onKeyDown: e => { if (e.key === "Enter") connect(); },
      }),
      h("p", { className: "faint" }, "The password goes to the device over the cable and is kept only there."),
      h("div", { className: "actions" },
        h("button", { className: "btn primary", disabled: step === "sending" || !ssid, onClick: connect }, step === "sending" ? "Setting up…" : "Connect"),
        h("button", { className: "btn", onClick: () => setStep("idle") }, "Cancel")));
  } else {
    const plugged = s.usb.length > 0;
    setup = h("div", { className: "cp-setup" },
      h("h3", { className: "about-h" }, s.devices.length ? "Add a companion" : "Set up a companion"),
      h("p", { className: "muted" }, plugged
        ? "A device is plugged in to this computer."
        : "Plug the companion into this computer with a USB-C cable. It needs the bots companion firmware: docs/companion.md says how to put it on."),
      h("div", { className: "actions" },
        h("button", { className: "btn" + (plugged ? " primary" : ""), disabled: step === "looking", onClick: plugged ? look : () => read.reload() },
          step === "looking" ? "Asking the device…" : plugged ? "Set it up" : "Look again")));
  }

  return h("div", { className: "cp-page" },
    intro,
    warnings,
    list,
    notice ? h("div", { className: "muted cp-notice", role: "status" }, notice) : null,
    error ? h("div", { className: "error-line", role: "alert" }, error) : null,
    setup,
    h("p", { className: "faint cp-foot" }, `Companions reach bots on port ${s.port} of this computer, on your own network. ${plural(s.devices.length, "companion")} set up.`));
}
