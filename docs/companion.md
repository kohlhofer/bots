# Companion

> Not in a release for now. The plugin is in the repository, and an installed bots does not carry it: a `companion:` block then gives a notice and does nothing. An owner who runs it from an installed copy keeps the folder and `voice` beside it in `<house>/plugins/`, lists it in `plugins:`, and points its imports of `../../src/plugin-util.ts` at `~/.local/share/bots/current/src/plugin-util.ts` (an absolute path); it is theirs to update.

A companion is a small voice device on the desk that belongs to a house. It shows the house's voice persona as the page draws it, with the same shape, colour and face, moving with what the persona is doing, and it talks to it with a button: hold the right button and speak, or tap it and just talk until a pause. The left button shows every persona at a glance, and held for a few seconds, turns the device off. What it hears goes the way a spoken request on the Voice page goes ([Voice](voice.md)): the realtime voice model answers small talk itself and hands a request to the persona, and the persona's answer is spoken on the device when it comes.

The device this was built on is the AIPI Lite (an ESP32-S3 with a 128 by 128 screen, a microphone, a speaker and two buttons), running the bots companion firmware from its own repository, `bots-companion`, which also says how to flash it and how to put the stock firmware back. Companion is a plugin, `plugins/companion`, bundled like voice: a `companion:` block in bots.yaml loads it.

## Turn it on

```yaml
companion:
  port: 7767     # the port companions reach bots on; the default
```

`companion: {}` is enough, and a house that lists the plugin in `plugins:` with no block runs it on the defaults. `port` is a whole number from 1024 to 65535, and no other key is accepted. Settings, General has a Companion card that offers it while the block is absent; saving the port stages the block, which loads the plugin at the restart. Voice must be on too (a `voice:` block, [Voice](voice.md)): a companion is one more client of the voice plugin's bridge, and without it the device says voice is off.

`companion` is a new `bots.yaml` key: add it only when the code that reads it is running, and take it out before running older code ([Running](running.md), Upgrading and downgrading).

## Set one up

Settings has a Companion tab while the plugin is loaded. Plug the device into the computer bots runs on with a USB-C cable and press Set it up: the page asks the device which Wi-Fi networks it sees, you choose one and type its password, and Connect hands the device the network, where to find bots and a token of its own. The page then waits until the device calls in. Setting a device up again (another network, a new house) gives it a new token, and the old one stops working. A setup the device refuses or does not answer is undone: a device set up before keeps its entry (name, Talks to) and its old token, and a first setup leaves no entry.

Setup works only from the owner's own device (`local`, the Apps page's own test): a browser on the computer the device is plugged into, or one on its tailnet through Tailscale Serve. The Wi-Fi password goes from that page over the cable into the device and is kept only there, never in the house. The routes are `POST /api/plugins/companion/usb/info`, `usb/scan` and `usb/setup` (the bearer token; 403 from anywhere else). The plugin finds the device on Espressif's USB serial (`/dev/cu.usbmodem*` on macOS, `/dev/ttyACM*` on Linux) and speaks one JSON line per command to it.

The device is told where bots is as a list it tries in order: the computer's Bonjour name (`studio.local`, from `scutil --get LocalHostName`, found with mDNS) and then its addresses on the local network (private IPv4 only, never loopback, link-local or a tailnet's 100.64/10). A device on another network than the computer cannot reach it.

The tab lists the companions the house has, whether each is connected, its Wi-Fi signal and firmware, with Talks to, Say hello (the device chimes), a volume (quiet, normal, loud) and Forget, which tells a connected device to forget its setup and refuses its token from then on.

## Who it talks to

A companion talks to the voice persona (`voice.persona`) until the tab's Talks to sets it to another persona of the house (`POST devices/:id/persona` with `{persona: "<id>"}`, or `null` for the voice persona again; it is kept with the device in `devices.json`). The device then shows that persona, and what it hears goes to it: the bridge is told the persona when the device attaches (`attach(client, id, persona)`), the model's instructions name it, and `start_task` asks it. The device is sent a new `welcome` with the persona, and one that holds the bridge lets go of it, so its next press opens a session for the new one. A persona the house no longer has falls back to the voice persona. The Voice page and every other companion keep their own.

## The port

bots' own page listens on loopback only (`bind`). The companion plugin opens a port of its own on every interface, `0.0.0.0:<port>`, because the device is on the Wi-Fi, not on this computer. On macOS the first start may ask whether node may accept incoming connections: allow it, or no companion can reach bots.

The port speaks plain TCP in frames of `[type u8][length u24 big-endian][payload]`: type 1 is a JSON object, type 2 is 24 kHz PCM16 mono audio. A connection must say `{type: "hello", token, fw, mac, rssi}` within 5 seconds with a token the house gave a device; any other first frame, or a token that is not one, is answered `{type: "denied"}` and closed both ways (within a second, whether the device closes its side or not). A connection that says nothing for 5 seconds counts as a refused token. Ten refused tokens from one address in a minute and that address is dropped before it says anything until the minute is out; sixteen connections at once is the most, and at most four of them from one address before their hello. A device's JSON frames are at most 8 KB and any frame at most 256 KB. One connection per device: a device that comes back replaces its stale one. The house pings every 30 seconds and drops a device it has heard nothing from for 90.

Only a hash of each token is kept, in `runs/companion/devices.json` (mode 600), with the device's name, MAC, when it was paired and last seen, and its firmware. A token reaches this port and nothing else: it is never the page's bearer token, and no frame the port sends holds that one (`holdsToken`).

## What a device is told and may say

After the hello the device gets `{type: "welcome", device, persona, house, voice}`: the persona it shows (the one it talks to, else `voice.persona`, or the first persona when voice is off), every persona with its name and face (up to nine), and whether voice works and if not why. Each time a run starts or ends, a card comes or goes or a message is written, and every 30 seconds, it gets `{type: "house", ...}` again if anything changed. A face is the page's own (`faceOf` in web/lib/status.ts): failed, waiting, working, unread, asleep or idle, read through `ServiceEnv.personas` ([Plugins](plugins.md#pages-and-services)).

For talking, the device speaks the Voice page's own frames, and only those reach the bridge: `turn.begin`, `turn.end`, `cancel`, `played`, `unplayed`, `levels`, `hold` and `release`, with its microphone as type 2 frames in between. Everything the bridge sends the page (`session`, `turn`, `reply.text`, `ask`, `ask.note`, `answers`, `speech`, `speech.end`, `error` and the reply's sound) goes to the device as it is. The device also sends `{type: "status", rssi}` every 30 seconds, and the house may send it `ring`, `volume` and `forget`.

A device holds no voice session while it is quiet. It joins the bridge (as the client `companion-<device id>`) when the owner presses talk, or when an answer waits on the desk and no other client (the page, another device) holds the bridge, and says its audio runs, since a device needs no tap to play. What it says before the model's session is open (the first turn after a while) waits in the plugin, at most two seconds of sound, and goes on in order when the session opens; if it does not open within 10 seconds the device is told so. After three quiet minutes, and never while it is speaking an answer, the device lets go of the bridge, so the Voice page can have it. While a page holds the bridge, a press on the device is told "Voice is busy on another device", and the page the same the other way round.

Since a companion is a client of the same bridge and desk as the Voice page, everything [Voice](voice.md) says a spoken request may and may not do holds for it: the request is from `bots`, kind `voice`, never the owner's words, the run it wakes is untrusted, and answers wait on the house until a device or page plays them.

## The device

The firmware draws each persona from the page's own geometry (`web/ui/Bot.tsx`, copied into the firmware by its `tools/sync-figures.mjs`) with the same `traits()` and `hue()`, so the device's bot is the page's bot. It moves as the page moves it: it rests and blinks, works with a hammer beside a glowing ball of work, sways with its arms up when it has news, and jumps with a hand up when a card waits. While it listens rings in its colour swell with your voice; while the model thinks small bots of the swarm circle its head; while it speaks its mouth follows the sound. Words it says run along the bottom of the screen. It gets drowsy after two quiet minutes and sleeps, with the screen dimmed, after ten. Before it is set up it shows the house's mark and says so; when it cannot reach bots its bot goes grey and sleeps.

## Checking it

`node src/cli.ts plugins` loads the plugin and parses the block. `GET /api/plugins/companion/status` (the bearer token) says the port, whether it listens, whether voice works, the devices with `connected`, `talking`, `rssi` and `address`, and the USB ports a companion may be on. The house log has `EVENT companion:` lines for a device that connects, disconnects, is set up or is forgotten.

The plugin's whole port, with a fake bridge and a fake USB device, is in `test/companion.test.ts`. Against the real voice model (LFM3 on oMLX) a simulated device on the port spoke a sentence made by the voice server's own speech as one turn from a cold start, and got the model's spoken reply 0.12 seconds after its turn ended; a request ("ask example what two plus two is") was handed to the persona, the device saw it start working, and the persona's answer was spoken down to it and marked played (checked with a transcript of the sound it got). On the AIPI Lite itself, the screen, the speaker and the microphone (a tone played and heard back) were checked over USB.
