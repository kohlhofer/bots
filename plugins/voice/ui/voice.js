// The Voice page: one tap starts a conversation with the voice model, which hands requests to the persona the voice block names and speaks its answers back. The microphone stays
// open and the page decides where a turn starts and ends (the turn detector below), so speaking over a reply stops it. It holds the page's side of the
// socket (src/voice.ts), the microphone (an audio worklet, resampled to 24 kHz), the speaker (an AudioContext through an <audio> element, so iOS keeps it on the loudspeaker),
// what the page says in each state, and the answers that wait. Every device API is reached through `host()`, which a test replaces.

//
// It is a plugin's page written with the page SDK (docs/plugins.md, Pages written with the SDK): the engine below keeps its state in this module
// (V), reaches the plugin's routes, socket and worklet file through the SDK's tools, and the page's component (at the end) draws V again on each
// change (`drawn`, a signal). The host calls load, leave, hidden and back as for any page.
import { h, hue, Page, signal, tools } from "/ui/app/sdk-v1.js";

export const sdk = 1;
const T = tools("voice");
const api = path => T.call(path);
const drawn = signal();
function rerender() { drawn.bump(); }

// The page's hooks, which the host calls: opened, left, the tab hidden and back.
export async function load() { await loadVoice(); render(); }
export function leave() { leaveVoice(); }
export function hidden() { voiceHidden(); }
export async function back() { await voiceBack(); }

// Every change of what the page says is drawn here, so the big button's words are timed from the moment they change.
function render() { watchLabel(); rerender(); }

const RATE = 24000;   // the voice model speaks and listens at 24 kHz, 16-bit mono
const WORKLET = "tap.js";   // in this plugin's ui folder: T.file() gives its URL
const CLIENT_KEY = "bots.voice.client";
const VOICE = "Voice";   // the voice model's own lines in the log: the persona's name is for the persona's own words
const STOPS = ["busy", "idle", "session-length", "busy-upstream", "upstream-closed", "unreachable", "out-of-step"];   // errors after which the session is over

const fresh = () => ({
  check: null,       // GET /api/plugins/voice/status?check=1: {configured, persona?, busy?, waiting?, reason?, said?}
  checkError: "",
  phase: "off",      // off, connecting, ready, listening, thinking, speaking
  error: "",         // one sentence for what went wrong, in the page's words
  note: "",          // one sentence that is not an error (a request that was not sent)
  log: [],           // what was said and asked: {who, text}
  reply: "",         // the model's words for the turn in progress
  answers: [],       // what waits on the house: {id, kind, persona, text, tried}
  audio: "none",     // what the speaker can do: running, suspended, closed, none
  open: 0,           // requests still with the persona
  name: "",          // the persona's name, from the server
  speaking: null,    // the answer being spoken: {id}
  halfDuplex: false, // the speaker's own sound kept being heard as a voice: no listening while sound plays and for a moment after
});
export const V = fresh();

// The devices and the socket, in one place so a test can give its own.
let override = null;
export function setHost(x) { override = x; }
function host() {
  if (override) return override;
  const g = globalThis;
  return {
    WebSocket: g.WebSocket, AudioContext: g.AudioContext || g.webkitAudioContext, AudioWorkletNode: g.AudioWorkletNode, Audio: g.Audio,
    mediaDevices: g.navigator && g.navigator.mediaDevices, secure: g.isSecureContext === true, wakeLock: g.navigator && g.navigator.wakeLock, now: () => Date.now(),
  };
}

// ---- sound ----
export function f32ToI16(f) {
  const o = new Int16Array(f.length);
  for (let i = 0; i < f.length; i++) { const s = Math.max(-1, Math.min(1, f[i])); o[i] = s < 0 ? s * 0x8000 : s * 0x7fff; }
  return o;
}
// Down to 24 kHz by averaging (linear interpolation when the microphone runs slower): push() takes the samples of one block and returns what is ready.
export function resampler(inRate) {
  const r = inRate / RATE;
  let pos = 0, carry = new Float32Array(0);
  return {
    push(x) {
      const buf = new Float32Array(carry.length + x.length);
      buf.set(carry); buf.set(x, carry.length);
      const out = []; let p = pos;
      if (r >= 1) {
        while (p + r <= buf.length) { const a = Math.floor(p), b = Math.max(a + 1, Math.floor(p + r)); let s = 0; for (let i = a; i < b; i++) s += buf[i]; out.push(s / (b - a)); p += r; }
      } else {
        while (p + 1 < buf.length) { const a = Math.floor(p), t = p - a; out.push(buf[a] + (buf[a + 1] - buf[a]) * t); p += r; }
      }
      const keep = Math.floor(p);
      carry = buf.slice(keep); pos = p - keep;
      return Float32Array.from(out);
    },
  };
}

const nowMs = () => { const ho = host(); return ho.now ? ho.now() : Date.now(); };

const mic = { ctx: null, stream: null, sink: null };
async function startMic(ho) {
  if (mic.ctx) return;
  mic.stream = await ho.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  mic.ctx = new ho.AudioContext();
  await mic.ctx.audioWorklet.addModule(T.file(WORKLET));
  const src = mic.ctx.createMediaStreamSource(mic.stream);
  const node = new ho.AudioWorkletNode(mic.ctx, "tap");
  const mute = mic.ctx.createGain();
  mute.gain.value = 0;
  src.connect(node).connect(mute).connect(mic.ctx.destination);
  const rs = resampler(mic.ctx.sampleRate);
  // The level is the rms of the raw block, before it is resampled; its duration is what the turn detector counts.
  node.port.onmessage = e => {
    if (!mic.sink) return;
    const f = e.data;
    let sum = 0;
    for (let i = 0; i < f.length; i++) sum += f[i] * f[i];
    mic.sink(f32ToI16(rs.push(f)), Math.sqrt(sum / (f.length || 1)), (f.length / mic.ctx.sampleRate) * 1000);
  };
}
function stopMic() {
  mic.sink = null;
  if (mic.stream) for (const t of mic.stream.getTracks()) t.stop();
  if (mic.ctx) { try { mic.ctx.close(); } catch (_) {} }
  mic.ctx = null; mic.stream = null;
}

// The speaker: buffers of 24 kHz sound scheduled one after the other on a context at the device's own rate, played through an <audio> element (the path a call uses:
// iOS keeps it on the loudspeaker while the microphone is open and does not mute it with the silent switch). It must be started inside a tap.
const player = { ctx: null, el: null, out: null, next: 0, startAt: null, scheduled: 0, sources: new Set(), onIdle: null, paused: false };
function ensurePlayer(ho) {
  if (!player.ctx) {
    player.ctx = new ho.AudioContext();
    player.out = player.ctx.createMediaStreamDestination();
    player.el = new ho.Audio();
    player.el.autoplay = true;
    player.el.srcObject = player.out.stream;
    player.ctx.onstatechange = () => { if (!player.paused) reportAudio(false); };
  }
  const ready = player.ctx.state !== "running" ? player.ctx.resume() : Promise.resolve();
  if (player.el.paused) { try { Promise.resolve(player.el.play()).catch(() => {}); } catch (_) {} }
  return Promise.resolve(ready).catch(() => {});
}
function audioState() {
  if (!player.ctx) return "none";
  if (player.ctx.state !== "running") return player.ctx.state;
  return player.el && player.el.paused ? "suspended" : "running";
}
function pushSound(bytes) {
  if (!player.ctx || bytes.byteLength < 2) return;
  const i16 = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 1);
  const f = new Float32Array(i16.length);
  for (let i = 0; i < i16.length; i++) f[i] = i16[i] / 0x8000;
  const b = player.ctx.createBuffer(1, f.length, RATE);
  b.copyToChannel(f, 0);
  const src = player.ctx.createBufferSource();
  src.buffer = b; src.connect(player.out);
  const t = Math.max(player.next, player.ctx.currentTime + (player.startAt === null ? 0.08 : 0.02));
  if (player.startAt === null) player.startAt = t;
  src.start(t); player.next = t + b.duration; player.scheduled += b.duration;
  player.sources.add(src);
  src.onended = () => { player.sources.delete(src); if (!player.sources.size && player.onIdle) player.onIdle(); };
}
const playing = () => player.sources.size > 0;
const playedMs = () => (player.startAt === null || !player.ctx ? 0 : Math.round(Math.max(0, Math.min(player.ctx.currentTime - player.startAt, player.scheduled)) * 1000));
function stopSound() {
  for (const s of player.sources) { s.onended = null; try { s.stop(); } catch (_) {} }
  player.sources.clear(); resetSound(); resumePlayer();
}
// Paused, not stopped: what was scheduled stays and plays on from the same place; the audio clock stands still, so playedMs() holds.
function pausePlayer() { if (player.ctx && !player.paused) { player.paused = true; try { Promise.resolve(player.ctx.suspend()).catch(() => {}); } catch (_) {} } }
function resumePlayer() { if (player.ctx && player.paused) { player.paused = false; try { Promise.resolve(player.ctx.resume()).catch(() => {}); } catch (_) {} } }
function resetSound() { player.next = 0; player.startAt = null; player.scheduled = 0; }

// ---- turn detection ----
// Where one turn of speech starts and ends, from the microphone's level alone. Pure: it sums the durations of the blocks it is given and never reads a clock, so a test
// feeds it blocks. The constants are the ones measured in the Omni bench (one room, one microphone); the level is the rms of a block in 0..1.
const VAD = {
  FLOOR: 0.004, FLOOR_MIN: 0.002, FLOOR_EMA: 0.97, QUIET_UNDER: 2.5,   // the room's own level: it follows steady quiet, never speech
  THR_MIN: 0.012, THR_FLOOR: 3.5,                                       // a block counts as voice above max(THR_MIN, floor * THR_FLOOR)
  BARGE_MIN: 0.04, BARGE_FLOOR: 7,                                      // louder to start over a reply that is playing or coming: the speaker is in the room
  START_BLOCKS: 3, BARGE_BLOCKS: 6,                                     // blocks in a row above the start level
  BEGIN_MS: 300,                                                        // voiced time before the turn is real and goes to the server
  END_MS: 800,                                                          // quiet after the last voice that ends the turn
  TURN_MS: 50_000,                                                      // the longest turn the page sends (the bridge drops one over 60 s)
  PREROLL_MS: 300,                                                      // what is kept from before the start
  SOUND_TAIL_MS: 300,                                                   // after the speaker's last sound: still its echo
};
export function vadInit() {
  return { floor: VAD.FLOOR, above: 0, phase: "idle", voicedMs: 0, quietMs: 0, turnMs: 0, sinceSoundMs: 1e9, barged: false, hot: false };
}
// What a block of the microphone means. `ms` is its duration, `sound` whether the speaker is playing, `reply` whether a reply is coming or playing (thinking or speaking).
// Returns "" (nothing), "start" (voice began: a hold), "barge" (the same, over a reply: pause it), "begin" (300 ms of voice: the turn is real), "end" (the turn is over),
// or "discard" (it was a noise: release). `s.hot` says whether this block counted as voice, which decides what the tail of a turn keeps.
export function vadStep(s, rms, ms, sound, reply) {
  s.sinceSoundMs = sound ? 0 : Math.min(s.sinceSoundMs + ms, 1e9);
  const thr = Math.max(VAD.THR_MIN, s.floor * VAD.THR_FLOOR);
  s.hot = rms > thr;
  if (s.phase === "idle") {
    if (!sound && prerollClean(s) && rms < s.floor * VAD.QUIET_UNDER) s.floor = Math.max(VAD.FLOOR_MIN, s.floor * VAD.FLOOR_EMA + rms * (1 - VAD.FLOOR_EMA));
    const startThr = reply ? Math.max(VAD.BARGE_MIN, s.floor * VAD.BARGE_FLOOR) : thr;
    s.above = rms > startThr ? s.above + 1 : 0;
    if (s.above < (reply ? VAD.BARGE_BLOCKS : VAD.START_BLOCKS)) return "";
    s.phase = "pending"; s.barged = !!reply; s.voicedMs = s.above * ms; s.quietMs = 0; s.turnMs = s.above * ms; s.above = 0;
    return s.barged ? "barge" : "start";
  }
  s.turnMs += ms;
  if (s.hot) { s.voicedMs += ms; s.quietMs = 0; } else s.quietMs += ms;
  if (s.phase === "pending") {
    if (s.voicedMs >= VAD.BEGIN_MS) { s.phase = "open"; return "begin"; }
    if (s.quietMs >= VAD.END_MS) { s.phase = "idle"; return "discard"; }
    return "";
  }
  if (s.quietMs >= VAD.END_MS || s.turnMs >= VAD.TURN_MS) { s.phase = "idle"; return "end"; }
  return "";
}
// Audio kept from before the start is the room's only when the speaker has been quiet for a while.
export const prerollClean = s => s.sinceSoundMs >= VAD.SOUND_TAIL_MS;
// The tail of a turn is never sent: blocks that were not voice are held back, and sent (before the next voiced block) only if voice resumes. When the turn ends, what is held is dropped.
export function tailGate() {
  let held = [];
  return {
    push(block, hot) { if (!hot) { held.push(block); return []; } const out = held; held = []; out.push(block); return out; },
    drop() { held = []; },
    get held() { return held.length; },
  };
}

// ---- the open microphone ----
// Every block of the microphone comes here while a conversation is on. Nothing leaves the phone until 300 ms of voice make a turn real: until then the blocks are kept,
// and sent in one burst after turn.begin, with how long ago the head was captured (backlog_ms) and how long the page's own sound had been over at that head (quiet_ms), which the
// bridge uses to cut what may be the speaker's echo. Sound is paused at the first sign of a voice over a reply (hold) and resumed if it was a noise (release).
const vad = vadInit();
const cap = { preroll: [], prerollMs: 0, buf: [], bufMs: 0, gate: tailGate(), quiet: undefined };
let tapped = false;        // the turn was opened by a tap, not by the detector: every block goes, and only Send (or the longest turn) ends it
let held = false;          // the sound is paused for a voice that may be a turn; the server was told (hold)
let muted = false;         // what the server sends of a reply that was cut is not played: until it says a new reply or an answer begins
let falseBarges = 0;       // barge-ins in a row that were not a turn: the speaker hearing itself
const lv = { floor: 0, start: 0, peak: 0, barge: false, backlog: 0 };   // what this turn looked like at the microphone, sent once when it ends (the numbers for the first try in a room)
const HALF = "I kept hearing myself through the speaker, so I'll finish before I listen. Headphones let you talk over me.";
const bytesOf = pcm => new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
function resetCapture() {
  const floor = vad.floor;
  Object.assign(vad, vadInit(), { floor });
  cap.preroll = []; cap.prerollMs = 0; cap.buf = []; cap.bufMs = 0; cap.gate.drop(); cap.quiet = undefined; tapped = false;
}
function setLevel(rms) {
  try {
    const b = document.getElementById("voice-talk");
    if (b && b.style && b.style.setProperty) b.style.setProperty("--lvl", Math.min(1, rms * 12).toFixed(3));
  } catch (_) {}
}
// One frame of numbers per turn, before it ends: the room's floor, the level at the start and the peak, whether it was a barge, how often the speaker was heard as a voice,
// and the clocks the bridge cut by. Nothing of the sound or the words.
function sendLevels() {
  const r = x => Math.round(x * 10_000) / 10_000;
  sendJson({ type: "levels", floor: r(lv.floor), start: r(lv.start), peak: r(lv.peak), barge: lv.barge, false_barges: falseBarges, quiet_ms: cap.quiet === undefined ? null : cap.quiet, backlog_ms: lv.backlog || 0, half_duplex: V.halfDuplex });
}
// Puts the page's own sound back to where it was when the voice turned out to be a noise.
function releaseHold() {
  if (!held) return;
  held = false;
  const ms = playedMs();
  resumePlayer();
  sendJson({ type: "release", played_ms: ms });
}
// A block that changes what the page says (a turn begins or ends, a noise is let go) draws it again.
function onBlock(pcm, rms, ms) {
  const was = V.phase + vad.phase + V.note;
  blockStep(pcm, rms, ms);
  watchLabel();
  if (was !== V.phase + vad.phase + V.note) render();
}
function blockStep(pcm, rms, ms) {
  if (V.phase === "off" || V.phase === "connecting") return;
  setLevel(rms);
  const audible = playing() && !player.paused;
  const before = vad.phase;   // idle, pending (voice, not yet a turn) or open (a turn the server has)
  if (tapped && before === "open") {
    // A voice too soft for the detector is the reason for the tap: nothing is gated or judged quiet, all of it goes.
    vad.turnMs += ms; lv.peak = Math.max(lv.peak, rms);
    send(bytesOf(pcm));
    if (vad.turnMs >= VAD.TURN_MS) { tapped = false; vad.phase = "idle"; sendLevels(); sendJson({ type: "turn.end" }); V.phase = "thinking"; }
    return;
  }
  // Without echo cancellation the speaker's own sound is heard as a voice: then nothing is heard while it plays and for a moment after.
  if (V.halfDuplex && before === "idle" && (audible || !prerollClean(vad))) {
    vad.sinceSoundMs = audible ? 0 : Math.min(vad.sinceSoundMs + ms, 1e9); vad.above = 0; cap.preroll = []; cap.prerollMs = 0;
    return;
  }
  const ev = vadStep(vad, rms, ms, audible, V.phase === "thinking" || V.phase === "speaking");
  const block = { pcm, ms, since: vad.sinceSoundMs };
  if (before === "idle") {
    // What was captured while sound played, or just after it, is the speaker's: it is not a turn's beginning.
    if (audible || !prerollClean(vad)) { cap.preroll = []; cap.prerollMs = 0; }
    else { cap.preroll.push(block); cap.prerollMs += ms; while (cap.prerollMs - cap.preroll[0].ms >= VAD.PREROLL_MS) cap.prerollMs -= cap.preroll.shift().ms; }
  }
  if (ev === "start" || ev === "barge") {
    cap.buf = cap.preroll; cap.bufMs = cap.prerollMs; cap.preroll = []; cap.prerollMs = 0;
    if (!cap.buf.length) { cap.buf.push(block); cap.bufMs = ms; }
    const latency = player.ctx && player.ctx.outputLatency ? player.ctx.outputLatency * 1000 : 0;
    cap.quiet = cap.buf[0].since < 1e8 ? Math.round(cap.buf[0].since - latency) : undefined;
    Object.assign(lv, { floor: vad.floor, start: rms, peak: rms, barge: ev === "barge" });
    const at = playedMs();
    // Paused whenever a reply is coming or playing, so what arrives during the hold queues paused and is not heard over the owner.
    if (playing() || V.phase === "thinking" || V.phase === "speaking") pausePlayer();
    held = true;
    sendJson({ type: "hold", played_ms: at });
    return;
  }
  if (before !== "idle") lv.peak = Math.max(lv.peak, rms);
  if (before === "pending") {
    cap.buf.push(block); cap.bufMs += ms;
    while (cap.bufMs > 1800) cap.bufMs -= cap.buf.shift().ms;   // the bridge takes a backlog of at most two seconds
  }
  if (ev === "begin") {
    const barged = vad.barged;
    lv.backlog = Math.round(cap.bufMs);
    sendJson({ type: "turn.begin", backlog_ms: lv.backlog, ...(cap.quiet === undefined ? {} : { quiet_ms: cap.quiet }) });
    for (const b of cap.buf) send(bytesOf(b.pcm));
    cap.buf = []; cap.bufMs = 0;
    // The server cuts the reply that was held, or is thinking, as it begins the turn: what the page still has of it goes too.
    if (held || playing() || V.speaking || V.phase === "thinking" || V.phase === "speaking") { stopSound(); V.speaking = null; V.reply = ""; }
    held = false; muted = true;
    if (barged) falseBarges = 0;
    V.phase = "listening"; V.error = ""; V.note = "";
    return;
  }
  if (ev === "end") {
    cap.gate.drop();
    sendLevels();
    sendJson({ type: "turn.end" });
    V.phase = "thinking";
    return;
  }
  if (ev === "discard") {
    cap.buf = []; cap.bufMs = 0;
    const was = held;
    releaseHold();
    if (was && vad.barged && ++falseBarges >= 2 && !V.halfDuplex) { V.halfDuplex = true; V.note = HALF; }
    return;
  }
  if (before === "open") for (const b of cap.gate.push(pcm, vad.hot)) send(bytesOf(b));
}

// ---- the socket ----
let ws = null;
let retryNext = false;
let session = 0;           // counts the ends: a start that finds it changed was ended while it waited
let wake = null;           // the screen wake lock, while a conversation is on
const send = m => { if (ws && ws.readyState === 1) ws.send(typeof m === "string" || m instanceof Uint8Array ? m : JSON.stringify(m)); };
const sendJson = m => send(JSON.stringify(m));
function reportAudio(retry) {
  V.audio = audioState();
  sendJson(retry ? { type: "audio", state: V.audio, retry: true } : { type: "audio", state: V.audio });
}
function clientId() {
  try {
    let id = localStorage.getItem(CLIENT_KEY);
    if (!id) { id = Array.from({ length: 16 }, () => "abcdef0123456789"[Math.floor(Math.random() * 16)]).join(""); localStorage.setItem(CLIENT_KEY, id); }
    return id;
  } catch (_) { return "page-" + Math.random().toString(16).slice(2, 12); }
}

// What the server says. A reducer over V: a test feeds it frames.
export function onFrame(m) {
  const say = (who, text) => { V.log.push({ who, text }); if (V.log.length > 40) V.log.shift(); };
  switch (m.type) {
    case "session":
      V.name = m.name || V.name; V.answers = m.answers || []; V.open = m.open || 0;
      if (m.upstream === "open" && V.phase === "connecting") V.phase = "ready";
      reportAudio(retryNext);
      retryNext = false;
      break;
    case "upstream":
      if (m.state === "open" && V.phase === "connecting") V.phase = "ready";
      else if (m.state === "closed" && V.phase !== "off") endSession();
      break;
    case "turn":
      if (m.state === "idle") {
        if (V.reply) { say(VOICE, V.reply); V.reply = ""; }
        // A turn the owner is speaking stays one: the server's idle is about the reply that was cut.
        if (V.phase !== "off" && V.phase !== "connecting" && vad.phase !== "open") V.phase = playing() || V.speaking ? "speaking" : "ready";
      } else if (V.phase !== "off") {
        if (m.state === "speaking") muted = false;   // a new reply: its sound is for playing
        if (vad.phase !== "open" || m.state === "listening") V.phase = m.state;
      }
      break;
    case "reply.text":
      V.reply = (V.reply + (m.delta || "")).slice(-2000);
      break;
    case "ask":
      V.open = m.open || 0; V.note = ""; say("you", "Asked " + m.name + ": " + m.asked); V.log[V.log.length - 1].ask = m.id;
      break;
    case "ask.note": {
      // The request was handed on to another persona: a status line under its "Asked …" entry.
      const entry = V.log.find(l => l.ask && l.ask === m.ask);
      if (entry) entry.status = m.text; else say("note", m.text);
      break;
    }
    case "ask.refused":
      say("note", m.said);   // once, in the log, with its reason: not again above the button
      break;
    case "answers":
      V.answers = m.items || [];
      if (typeof m.open === "number") V.open = m.open;
      break;
    case "speech":
      // Someone is speaking, or may be: the answer is not played, and its sound is not either. It stays waiting on the house.
      if (vad.phase !== "idle" || held) { muted = true; sendJson({ type: "unplayed", id: m.id }); break; }
      muted = false;
      // It queues behind what is still playing (a reply arrives faster than it plays): cutting that off would lose the end of the model's sentence, and the server was never told.
      if (!playing()) resetSound();
      V.speaking = { id: m.id }; V.phase = "speaking";
      if (m.kind !== "handoff") say(m.kind === "reply" ? V.name || m.persona : VOICE, m.text);   // a hand-off is already a status line under its request
      break;
    case "speech.end":
      // Spoken to the end: the page says so only when the sound has played, and never when the speaker could not.
      if (V.speaking && V.speaking.id === m.id) { V.speaking.ended = true; if (!playing()) spokenDone(); }
      break;
    case "error":
      V.error = m.said || "Something went wrong.";
      if (STOPS.includes(m.code)) endSession();
      else if (m.code === "too-long" || m.code === "busy-turn" || m.code === "not-ready") {
        // The server let go of the turn (too long) or never took it (it was busy or not open): what the page was sending goes nowhere. A turn.end closes one the server might still hold open.
        const open = vad.phase === "open";
        if (held) { held = false; resumePlayer(); sendJson({ type: "release", played_ms: playedMs() }); }
        resetCapture();
        if (open && m.code !== "too-long") sendJson({ type: "turn.end" });
        if (V.phase === "thinking" || V.phase === "listening") V.phase = "ready";
      } else if (V.phase === "thinking") V.phase = "ready";   // any other error leaves a turn that is being heard alone
      break;
  }
}
function spokenDone() {
  const s = V.speaking;
  V.speaking = null;
  if (s) sendJson({ type: audioState() === "running" ? "played" : "unplayed", id: s.id });
  if (V.phase === "speaking") V.phase = "ready";
}

function endSession() {
  session++; letScreenSleep();
  stopSound(); stopMic();
  resetCapture(); held = false; muted = false; falseBarges = 0;
  V.phase = "off"; V.reply = ""; V.speaking = null; V.answers = []; V.open = 0; V.halfDuplex = false;
  const s = ws; ws = null;
  if (s) { s.onclose = null; try { s.close(); } catch (_) {} }
}

// ---- what the owner does ----
// The tap that starts a session: the speaker and the microphone are started inside it (a browser allows neither without a tap), then the ticket and the socket.
export async function startVoice() {
  if (V.phase !== "off") return;
  const ho = host();
  V.error = ""; V.note = "";
  if (!ho.secure || !ho.mediaDevices) { V.error = insecureWords(); render(); return; }
  V.phase = "connecting"; render();
  const started = session;
  // End can be tapped while this waits: whatever it holds is let go, and nothing is opened after.
  const gone = () => session !== started;
  keepAwake(ho);
  const ready = ensurePlayer(ho);
  try {
    await startMic(ho);
  } catch (e) {
    if (gone()) return;
    endSession(); V.error = micWords(e); render(); return;
  }
  if (gone()) { if (V.phase === "off") stopMic(); return; }
  mic.sink = onBlock;
  await ready;
  if (gone()) return;
  try {
    const s = await T.socket();
    if (gone()) return;
    ws = new ho.WebSocket(s.url, s.protocols);
  } catch (e) {
    if (gone()) return;
    endSession(); V.error = e.message; render(); return;
  }
  const mine = ws;
  mine.binaryType = "arraybuffer";
  mine.onopen = () => sendJson({ type: "hello", client: clientId() });
  mine.onmessage = e => {
    if (typeof e.data === "string") { try { onFrame(JSON.parse(e.data)); } catch (_) {} }
    else if (!muted) pushSound(new Uint8Array(e.data));
    watchLabel();
    render();
  };
  mine.onclose = () => {
    if (ws !== mine) return;
    ws = null;
    if (V.phase !== "off") {
      endSession();
      // A screen that locked or an app that was switched away from is an ordinary end, not a fault.
      if (awayNow()) V.note = LOCKED;
      else V.error = V.error || "The connection to bots closed. Tap to start again.";
    }
    render();
  };
  player.onIdle = () => { if (V.speaking && V.speaking.ended) { spokenDone(); render(); } else if (V.phase === "speaking" && !V.speaking) { V.phase = "ready"; render(); } };
}

// The big button follows the state: Start, then Send (the turn that is being heard ends now) while listening, Stop (the reply stops, the microphone stays open) while it thinks or speaks.
// When the page is ready the button only shows that it is listening: the owner just talks.
export function talk() {
  if (V.phase === "off") { startVoice(); return; }
  if (V.phase === "connecting") return;
  // A button that has just changed its words is not tapped yet: a finger on Send when the pause ends it would otherwise land on Stop.
  watchLabel();
  if (nowMs() - labelAt < TAP_GUARD_MS) return;
  if (V.phase === "ready") { openByTap(); return; }
  if (V.phase === "listening") {
    if (vad.phase === "open") { vad.phase = "idle"; vad.above = 0; tapped = false; cap.gate.drop(); sendLevels(); sendJson({ type: "turn.end" }); V.phase = "thinking"; render(); }
    return;
  }
  if (playing() || V.speaking || V.phase === "speaking" || V.phase === "thinking") stopReply();
}
// The fallback when the detector hears nothing (a soft voice, a phone across the room): a tap opens a turn as the detector would, with the last moments of sound as its head, and
// everything after it is sent. It ends at Send, or at the longest turn. A tap while the detector had begun to hear a voice keeps what it had kept.
function openByTap() {
  const pending = vad.phase === "pending";
  if (!pending) { cap.buf = cap.preroll; cap.bufMs = cap.prerollMs; cap.preroll = []; cap.prerollMs = 0; cap.quiet = undefined; }
  const first = cap.buf[0];
  const latency = player.ctx && player.ctx.outputLatency ? player.ctx.outputLatency * 1000 : 0;
  if (!pending) {
    Object.assign(lv, { floor: vad.floor, start: 0, peak: 0, barge: false });
    cap.quiet = first && first.since < 1e8 ? Math.round(first.since - latency) : undefined;
  }
  lv.backlog = Math.round(cap.bufMs);
  sendJson({ type: "turn.begin", backlog_ms: lv.backlog, ...(cap.quiet === undefined ? {} : { quiet_ms: cap.quiet }) });
  for (const b of cap.buf) send(bytesOf(b.pcm));
  cap.buf = []; cap.bufMs = 0;
  if (held || playing() || V.speaking) { stopSound(); V.speaking = null; V.reply = ""; }
  held = false; muted = true; tapped = true;
  Object.assign(vad, { phase: "open", above: 0, voicedMs: VAD.BEGIN_MS, quietMs: 0, turnMs: 0, barged: false });
  V.phase = "listening"; V.error = ""; V.note = "";
  render();
}
// A reply or an answer stops, and the server is told how much was heard. The page keeps listening.
function stopReply() {
  const ms = playedMs();
  stopSound(); V.speaking = null; V.reply = "";
  held = false; muted = true;
  sendJson({ type: "cancel", played_ms: ms });
  V.phase = "ready";
  render();
}
// What is live is cancelled, so the server stops the reply and keeps what was heard of it.
function cancelLive() {
  if (V.phase !== "ready" && V.phase !== "connecting" || playing() || V.speaking) sendJson({ type: "cancel", played_ms: playedMs() });
}
// Ends the conversation: what is live is cancelled, the socket closes and the microphone is let go.
function endConversation() {
  if (V.phase === "off") return;
  cancelLive();
  endSession();
  render();
}

// The screen stays on while a conversation is on: a phone on a table locks in half a minute, and a locked page ends the conversation.
async function keepAwake(ho) {
  if (wake || !ho.wakeLock) return;
  const started = session;
  try {
    const l = await ho.wakeLock.request("screen");
    if (session !== started || V.phase === "off") { try { Promise.resolve(l.release()).catch(() => {}); } catch (_) {} return; }
    wake = l;
    if (l.addEventListener) l.addEventListener("release", () => { if (wake === l) wake = null; });
  } catch (_) {}
}
function letScreenSleep() {
  const l = wake; wake = null;
  if (l) { try { Promise.resolve(l.release()).catch(() => {}); } catch (_) {} }
}
// The big button's words, and when they last changed.
const TAP_GUARD_MS = 600;
let shownLabel = "", labelAt = 0;
function watchLabel() {
  const now = buttonWords(V.phase);
  if (now !== shownLabel) { shownLabel = now; labelAt = nowMs(); }
}

// A tap on "Play" starts the speaker inside the gesture and tells the server it may speak what waits.
export async function playAnswers() {
  // With no session (the page came back from a lock) the tap starts one, and the server speaks what waits as soon as the speaker is known to run.
  // startVoice starts the speaker before its first await, inside this tap; the first report after the session opens says retry, so an answer a lock cut off is tried again at once.
  if (V.phase === "off") { retryNext = true; await startVoice(); return; }
  await ensurePlayer(host());
  reportAudio(true);
  render();
}

export function leaveVoice() { if (V.phase !== "off") endSession(); }

// The page was hidden (a lock, another app) or is back. A socket that closes while it was away is told calmly; coming back asks the server again what waits.
const LOCKED = "The screen was off, so the connection paused. Tap to start again.";
let hiddenAt = 0, backAt = 0;
const awayNow = () => hiddenAt > backAt || Date.now() - backAt < 10000;
// An open microphone is never left on in a page nobody is looking at: the conversation ends, and answers wait on the house as before.
const HIDDEN = "Voice stopped when the screen locked. Anything you'd just asked may not have gone through. Tap Start.";
export function voiceHidden() {
  hiddenAt = Date.now();
  // Ended like End: a reply that is still being made is cancelled, or it would finish with nobody there to hear it.
  if (V.phase !== "off") { cancelLive(); endSession(); V.note = HIDDEN; }
}
export async function voiceBack() {
  backAt = Date.now();
  if (V.phase !== "off" && (!ws || ws.readyState !== 1)) { endSession(); V.note = LOCKED; }
  else if (V.phase !== "off") keepAwake(host());   // the browser let go of the lock while the page was hidden
  await loadVoice();
  render();
}

// ---- words ----
export function insecureWords() { return "Voice needs a secure page: open bots at https://, or at localhost on the computer it runs on. A phone's browser only lets a page listen over https."; }
export function micWords(e) {
  const n = e && e.name;
  if (n === "NotAllowedError" || n === "SecurityError") return "The microphone is blocked for this page. Allow it in the browser's settings for this site, then tap again.";
  if (n === "NotFoundError" || n === "OverconstrainedError") return "This device has no microphone to listen with.";
  if (n === "NotReadableError") return "Another app is using the microphone. Close it, then tap again.";
  return "The microphone could not start" + (e && e.message ? ": " + e.message : ".");
}
export function phaseWords(p, name) {
  if (p === "speaking" && V.halfDuplex) return "Speaking. Tap Stop to interrupt";
  return { off: "Tap to start talking", connecting: "Connecting…", ready: "I'm listening. Just talk.", listening: tapped ? "Tap when you're done." : "Hearing you… I'll send it when you pause", thinking: "Thinking…", speaking: "Talk over me to interrupt" }[p] || "";
}
const buttonWords = p => ({ off: "Start", connecting: "Connecting", ready: "Listening", listening: "Send", thinking: "Stop", speaking: "Stop" }[p] || "");

// ---- loading ----
export async function loadVoice() {
  try { V.check = await api("status?check=1"); V.checkError = ""; } catch (e) { V.checkError = e.message; }
}

// ---- the page ----
/** What waits on the house, and Play when the speaker needs a tap to start (or an answer was cut off). */
function Answers({ name }) {
  const n = V.answers.length;
  const needsTap = V.audio !== "running" || V.answers.some(a => a.tried);
  return h("div", { className: "voice-answers", role: "status" },
    h("div", { className: "voice-answers-head" }, h("span", null, n === 1 ? "1 answer waiting" : n + " answers waiting")),
    V.answers.map(a => h("div", { key: a.id, className: "voice-answer" }, h("span", { className: "who" }, name), h("span", { className: "text" }, a.text))),
    needsTap ? h("button", { className: "btn primary", id: "voice-play", onClick: playAnswers }, n === 1 ? "Play it" : "Play them") : null);
}

export default function Voice() {
  drawn.use();
  const c = V.check;
  const persona = c && c.configured ? c.persona : null;
  const name = persona ? persona.name : "";
  const body = [];
  if (V.checkError) body.push(h("div", { key: "err", className: "error-line" }, "Voice did not load: " + V.checkError));
  else if (!c) body.push(h("div", { key: "loading", className: "empty" }, "Loading…"));
  else if (!c.configured) body.push(h("div", { key: "off", className: "voice-off" }, h("p", null, c.said), c.reason === "off" ? null : h("p", { className: "muted" }, "docs/voice.md says how to set it up.")));
  else {
    const secure = host().secure && !!host().mediaDevices;
    body.push(h("div", { key: "stage", className: "voice-stage" },
      h("button", { className: "voice-talk " + V.phase, id: "voice-talk", style: { "--h": String(hue(persona.id)) }, "aria-label": V.phase === "off" ? "Start a conversation" : V.phase === "ready" ? phaseWords(V.phase, name) : buttonWords(V.phase), disabled: !secure || V.phase === "connecting", onClick: talk },
        h("span", null, buttonWords(V.phase))),
      // The button already says "Tap to talk": a caption only when it adds something.
      !secure ? h("div", { className: "voice-state", role: "status" }, insecureWords()) : V.phase === "off" ? null : h("div", { className: "voice-state", role: "status" }, phaseWords(V.phase, name)),
      V.phase === "ready" ? h("div", { className: "voice-hint" }, V.halfDuplex ? "I finish before I listen. If I don't hear you, tap the circle." : "Talking over a reply stops it. If I don't hear you, tap the circle. Headphones help me not hear myself.") : null,
      V.phase !== "off" ? h("button", { className: "btn voice-end", id: "voice-end", onClick: endConversation }, "End") : null,
      V.open > 0 ? h("div", { className: "voice-hint" }, "If the screen locks, voice stops; answers wait here for you.") : null));
    if (V.error) body.push(h("div", { key: "error", className: "error-line", role: "alert" }, V.error));
    if (V.note) body.push(h("div", { key: "note", className: "voice-note", role: "status" }, V.note));
    if (V.answers.length) body.push(h(Answers, { key: "answers", name }));
    else if (V.phase === "off" && c.waiting > 0) body.push(h("div", { key: "waiting", className: "voice-answers", role: "status" },
      h("div", { className: "voice-answers-head" }, c.waiting === 1 ? name + " answered. Tap to hear it." : c.waiting + " answers are waiting. Tap to hear them."),
      h("button", { className: "btn primary", id: "voice-play", onClick: playAnswers }, c.waiting === 1 ? "Play it" : "Play them")));
    if (V.open) body.push(h("div", { key: "open", className: "voice-open muted" }, (V.open === 1 ? "1 request is" : V.open + " requests are") + " with " + name + "."));
    if (V.log.length) body.push(h("div", { key: "log", className: "voice-log", "aria-label": "What was said" }, V.log.map((l, i) => h("div", { key: i, className: "voice-line " + (l.who === "you" ? "you" : l.who === "note" ? "note" : "them") }, h("span", { className: "who" }, l.who === "you" ? "You" : l.who === "note" ? "" : l.who), h("span", { className: "text" }, l.text), l.status ? h("span", { className: "status" }, l.status) : null))));
    if (V.reply) body.push(h("div", { key: "reply", className: "voice-log" }, h("div", { className: "voice-line them" }, h("span", { className: "who" }, VOICE), h("span", { className: "text" }, V.reply))));
  }
  return h(Page, { title: "Voice", line: persona ? h("span", null, "Requests go to " + name + ".") : null, className: "voice" }, body);
}

// For tests: the page drawn again after a test changed V by hand.
export const drawForTest = () => render();

// For tests: nothing started, nothing held, the real devices.
export function resetForTest() {
  stopSound(); stopMic();
  for (const k of Object.keys(V)) delete V[k];
  Object.assign(V, fresh());
  resetCapture(); held = false; muted = false; falseBarges = 0; player.paused = false;
  ws = null; override = null; hiddenAt = 0; backAt = 0; retryNext = false; session = 0; wake = null; shownLabel = ""; labelAt = 0;
  player.ctx = null; player.el = null; player.out = null; player.onIdle = null; resetSound();
}
