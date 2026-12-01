// The browser a persona may use (src/tools/browser.ts): headless Chromium in an Apple `container` VM, one per run, started
// at the run's first open and killed when the run ends. The guest has no network interface and one mount, a unix socket
// the runtime listens on (src/browser-guest.js). The guest opens one connection on it (first byte "M") and carries everything
// in it (HTTP/2, src/browser-mux.ts): the DevTools pipe is the stream `/cdp` and each connection Chromium makes to its proxy
// address is a stream `/p`. One, because the container tool's relay for a mounted socket stalls on every connection when several are open
// (Apple container 1.3.1; docs/known-issues.md). Each stream becomes a connection of this process to a second socket the guest cannot
// reach, where the first byte says whether it is DevTools ("C", exactly one) or one proxied TCP connection ("P"), which goes
// to the egress (src/egress.ts). DevTools is spoken here, on the host (src/browser-cdp.ts), and everything the guest says is untrusted. Stdio carries no bulk data: a
// container whose stdio moved megabytes both ways hangs the CLI and can only be removed by killing its runtime helper
// process, which is why the transport is a socket and the close ladder ends in a SIGKILL.
//
// Containers are named bots-browser-<ulid> and labelled bots.browser=1, bots.house=<hash of this house> and bots.boot=<this
// process>: the labels, as `container ls -a --format json` shows them, are the one record of what is ours. A start reaps
// the house's containers of another boot; nothing without these labels is ever touched.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { Cdp, MAX_CDP_MESSAGE, type CdpEvent } from "./browser-cdp.ts";
import { canonical } from "./approval.ts";
import { capSentence, decide, GRANT_MS, MAX_CONTINUED, MAX_STOPPED_STEPS, noteSentence, originOf, parsePaused, sha, stopSentence, where, type Grant, type Stop } from "./browser-veto.ts";
import { ACT_FN, AFTER_ACTION_CHARS, AX_ELEMENT_LIMIT, AX_EXTRA_BUDGET, centre, COUNT_FN, cutLines, DATE_TYPES, effectLine, effectOf, frameLine, frameLines, FOCUSED_EL, hasText, HELP, FORM_FN, INSPECT_FN, INSPECT_FOCUS, isEditable, KEYS, LABEL_FN, looksLikeCard, MAX_TABS, MAX_TEXT, MAX_WALK_REFS, oneLine, parseAx, parseFacts, parseForm, parseFrameTree, parseWalk, Refs, route, sentences, secretKind, SIGNED_IN, SNAPSHOT_CHARS, SNAPSHOT_MS, SNAPSHOT_TEXT_MAX, WALK_ELS_FN, WALK_FN, walkLines, type Budget, type Effect, type Facts, type FormRead, type RefInfo, type Route, type Step } from "./browser-page.ts";
import { CardGone, formRefusal, normHost, sendsOf, siteOf, siteOfUrl, type CheckStep, type Entered, type Judge, type Outcome, type StepMeta } from "./browser-trust.ts";
import { serveGuest } from "./browser-mux.ts";
import { createEgress, guardRefusesLoopbackName, MAX_BYTES, type Egress, type EgressOptions, type Refusal } from "./egress.ts";
import { ulid } from "./house.ts";
import { killTree } from "./sandbox.ts";
import { escapeControls, truncateBytes } from "./text.ts";
import type { Owner } from "./owner.ts";

/** The pinned image, by its index digest (tag v1.65.1-noble); a Chromium fix is a new digest in a commit, then `browser setup`. */
export const IMAGE_DIGEST = "sha256:1507cbfc550a63a6b7396791ca4f00df17beb56342d2447b3f106c306f525579";
export const IMAGE = `mcr.microsoft.com/playwright@${IMAGE_DIGEST}`;
export const CLI_PATHS = ["/usr/local/bin/container", "/opt/homebrew/bin/container"];
export const MAX_BROWSERS = 2;
export const MAX_PROXIED = 64;
/** Room over MAX_PROXIED + 1 (the DevTools leg too) for the lag of a close: a tab that closes and one that opens at once (200 rounds at 64 tabs measured) can find the old leg's socket still counted for a few turns of the loop. The mux keeps the legs it holds, closing ones included, within the streams the guest may have open (it gives up the oldest leg that is still handing over what its closed stream sent), so the sockets of the egress are at most MAX_PROXIED + this. */
const LEG_SLACK = 8;
/** The connections the guest's socket takes at once, counted from accept: the multiplexed one and a few that have not said what they are. */
export const MAX_GUEST_CONNECTIONS = 4;
/** A run's browser starts in under a second (measured); `browser setup` allows its smoke test longer. */
export const START_MS = 15_000;
/** How long the guest's one connection may take to send its first byte. */
export const FIRST_BYTE_MS = 5_000;
export const SMOKE_START_MS = 60_000;
export const PAGE_BYTES = 16 * 1024;
export const MAX_PNG = 5 * 1024 * 1024;
const PROBE_MS = 60_000;
const NAVIGATE_MS = 30_000;
const SETTLE_MS = 5_000;
/** `bots.browser` is the label, `bots.house` the house's hash, `bots.boot` the runtime process's id. */
export const LABEL = "bots.browser";

export const SENTENCES = {
	missing: "Install Apple's container tool (macOS 26 or later, Apple silicon; the .pkg at https://github.com/apple/container/releases), run `container system start` in Terminal, then run `bots browser setup` (in a clone, `node src/cli.ts browser setup`).",
	stopped: "In Terminal run `container system start`, then `bots browser setup` (in a clone, `node src/cli.ts browser setup`).",
	image: "In Terminal, run `bots browser setup` (in a clone, `node src/cli.ts browser setup`).",
	mac: "The browser needs a Mac with Apple silicon.",
	shape: "The container tool's output is not what bots expects; it may have been updated.",
} as const;

/** Permissions a page may ask for, denied up front (Browser.setPermission names; the ones this Chromium accepts, measured). */
const DENIED_PERMISSIONS = ["geolocation", "notifications", "midi", "camera", "microphone", "clipboard-read", "clipboard-write", "display-capture", "nfc", "screen-wake-lock", "window-management", "local-fonts", "storage-access", "persistent-storage", "idle-detection", "speaker-selection", "accelerometer", "gyroscope", "magnetometer", "ambient-light-sensor", "payment-handler", "background-sync"];

/** `startable`: the tool is there and its system is only stopped, so bots can start it (`ShellBoxes.startSystem`). */
export type Availability = { state: "ready" } | { state: "checking" } | { state: "not_ready"; why: string; startable?: true };

export type BrowsersOptions = {
	/** The house's root: its hash labels the containers. */
	root: string;
	/** The house's owner: whom the persona is told to go to. */
	owner: Owner;
	log?: (line: string) => void;
	/** Where to look for the CLI, in order; none means no browser. */
	cli?: string[];
	/** `<os>-<arch>` of this machine, as process.platform and process.arch. */
	platform?: string;
	/** The folder the socket's own folder is made in. Its path stays under 100 bytes. */
	tmp?: string;
	/** The bound of each step of the close ladder, and of the CLI calls of a probe. Default 5 s. */
	stepMs?: number;
	startMs?: number;
	/** How long the guest's connection may take to send its first byte (default FIRST_BYTE_MS). */
	firstByteMs?: number;
	/** How long a navigation may take to be accepted (default 30 s) and how long the probe after a failed step waits (default 4 s). */
	navigateMs?: number;
	probeMs?: number;
	maxMessage?: number;
	/** The deadline of each command of a step on a page (default 5 s). */
	callMs?: number;
	/** How long the guest may take to acknowledge the answer to a paused request (default 25 s). The answer is already on the wire and takes effect; only its acknowledgement waits behind the guest's own traffic. */
	pauseAnswerMs?: number;
	boot?: string;
	egress?: EgressOptions;
};

type Live = {
	runId: string;
	persona: string;
	name: string;
	dir: string;
	egress: Egress;
	/** The socket the guest's one connection comes to. */
	server: net.Server;
	/** The socket of the host's own legs, one for each stream of that connection; the guest cannot reach it. */
	inner: net.Server;
	innerPath: string;
	mux?: { close(): void };
	conns: Set<net.Socket>;
	proxied: number;
	child?: ChildProcess;
	/** When the container was spawned, and how long after that the guest's connection was accepted. */
	spawned?: number;
	accepted?: number;
	/** An attempt that was given up (a first start made again, or a guest that sent nothing within the first-byte limit): its container's exit is no news. */
	retired?: boolean;
	/** Any byte came on the guest's socket: such a start is not made again, whatever the byte was. */
	heard?: boolean;
	/** Each warning about the guest's connections is logged once per container, and only until the start is complete: a guest cannot flood the log. */
	warnedSilent?: boolean;
	warnedByte?: boolean;
	cdp?: Cdp;
	/** The tabs, t1 first, and the one steps act on. `targetId` and `sessionId` are the active tab's. */
	tabs: Tab[];
	active?: Tab;
	targetId?: string;
	sessionId?: string;
	tabSeq: number;
	/** Set once the first tab exists: a page that attaches before that and was not made by `create` is closed. */
	ready: boolean;
	/** Every page session that is armed or being armed, by session id: a pause on any other session is aborted. */
	sessions: Map<string, Tab>;
	/** The targets this process made with `Target.createTarget`: such a page that attaches is a tab of the runtime, not a popup. */
	ours: Set<string>;
	/** `createTarget` commands in flight: a page that attaches before the reply waits for them, to know whether it is ours. */
	creating: Promise<unknown>[];
	/** The attach of a target of ours, for `tabFor`. */
	adopting: Map<string, { promise: Promise<Tab>; resolve(t: Tab): void; reject(e: Error): void }>;
	/** Popups being attached, tabs this step opened, and popups that were closed for the cap. */
	attaching: number;
	pending: Promise<unknown>[];
	fresh: Tab[];
	skipped: number;
	/** What the page did that the persona should hear of (a download), until the next step's result carries it. */
	notes: string[];
	/** How many navigations of the runtime's own are under way: a `beforeunload` dialog during one is accepted, since leaving is a read. */
	navigating: number;
	/** The last page read in full, so `from` cuts the same text. */
	page?: string;
	/** How long the text part of `page` is, and how many links follow it. */
	textLen?: number;
	linkCount?: number;
	/** The egress's counts when the last open began: the footer shows what happened since. */
	base: Map<string, number>;
	headerLine?: string;
	/** The refs this run has handed out, and the last snapshot's lines (the header apart), so `from` cuts the same text. */
	refs: Refs;
	snap?: string;
	snapHeader?: string;
	closed: boolean;
	failed?: Error;
	/** Steps in a row that failed, with both probes answered, for a reason other than a slow site, and without a round trip to the page since. */
	misses: number;
	/** What the veto stopped and no result has told yet, one record for each aborted request. */
	stops: { kind: Stop; method: string; at: string; checked?: true }[];
	/** The first form stop (form or form into a new tab) nobody has told yet, kept apart so that a full `stops` cannot hide it from the result or the cap. */
	formStop?: { kind: Stop; method: string; at: string; checked?: true };
	/** Steps whose own result was a form stop (form or form into a new tab): at MAX_STOPPED_STEPS the steps that send input are refused for the rest of the run. */
	stoppedSteps: number;
	/** The address (no fragment) of the link this step pressed: a new tab's first page may be it. Cleared when the next step begins. */
	expect?: string;
	/** The requests this browser let through, newest last: a redirect hop of one of them is not judged again. The value is the origin of the granted request it descends from, when it does. */
	continued: Map<string, string | undefined>;
	/** The one native submission the step now under way may cause, set right before its press and cleared when the step ends or the form went (src/browser-veto.ts). */
	grant?: Grant;
	/** What a grant let through in this step: the method and where, for the step's result. */
	sentForm?: { method: string; at: string };
	/** The line a checked step's result carries after its own, and the kind of the last stop the result told. */
	checkedLine?: string;
	lastStop?: Stop;
	/** What this run has typed, chosen or pressed that is not free and not a link, by control: the checker sees it, and a read verdict is not accepted after it. At most MAX_ENTERED. */
	entered: Map<string, Entered>;
	/** How this step was routed, for the one log line a stop writes: the route that let it through. */
	stepRoute?: string;
	/** Dialogs raised since the step began, and in a row since a step that ended with none held: a page that raises them without end is closed (`quiet`). */
	stepDialogs: number;
	dialogRun: number;
	quiets: Promise<void>[];
};

export type Page = { ok: boolean; text: string };

/** One tab: its target, the session this process drives it through, and the dialog it holds (a held dialog blocks everything on that page). The flags say how far its last navigation got. */
type Tab = {
	id: string;
	targetId: string;
	sessionId: string;
	dialog?: { type: string; message: string; prompt: string };
	started: boolean;
	loaded: boolean;
	idle: boolean;
	/** Opened by a page, not by the runtime. */
	popup?: boolean;
	/** Being silenced: every dialog it raises is dismissed at once. */
	quieting?: boolean;
	/** A step has sent this tab's page an input (a click, key, text, value, choice, hover, scroll or dialog answer) since the page was last opened by `open`: a form it then sends is stopped (src/browser-veto.ts). */
	touched: boolean;
	/** The runtime's own navigations under way on it (open, reload, history): their requests are its own. */
	own: number;
	/** A tab a page opened, until its first request is answered; `opener` is the tab that opened it. */
	popupFirst?: boolean;
	opener?: string;
	/** `Page.frameRequestedNavigation`'s latest reason by frame, with the address it was for (no fragment): the matching pause takes it. */
	reasons: Map<string, { url: string; reason: string }>;
	/** The loader of the main frame's last committed document, and the loader `open`'s navigation is waiting to see commit. */
	lastLoader?: string;
	opening?: string;
	/** Its first request was stopped and it is being closed: it is never listed. */
	stopped?: boolean;
};

/** What a persona asks of the page with a ref or a key (src/tools/browser.ts checks nothing but the names; the rest is here). */
export type Action = { action: string; ref?: string; text?: string; key?: string; direction?: string; tab?: string; seconds?: number };

const CALL_MS = 5000;
/** The prefix of each browser's socket folder in the temp root, and how old one must be before startup removes it as a crash's leftover. */
const DIR_PREFIX = "bb-";
const STALE_DIR_MS = 24 * 3600_000;
const MAX_ENTERED = 40;
/** What a step is given by `act`: its abort signal and the judge that decides the steps that could send or change something. */
type Ctx = { signal?: AbortSignal; judge?: Judge };
/** What a checked step reads of the page, now: what it would do, the form, and everything that must not change between the check and the press. */
type Snap = { effect: Effect; read?: FormRead; bind: Record<string, unknown> };
type Gate = { action: string; role: string; label: string; tag: string; type: string; effect: Effect; frameId?: string; option?: string; key?: string; snap(): Promise<Snap> };
/** A checked step that may go: its line, its grant, `commit` (the record of it, called right before the input is dispatched; it throws a Refused when the record cannot be kept or the run was stopped) and `settle` (how it ended; only the first call counts). */
type Gated = { line: string; grant?: Grant; commit(): void; settle(outcome: Outcome, sent: boolean): void };
/** The steps that are refused once pages have made MAX_STOPPED_STEPS of them end in a stop. */
const INPUT_STEPS = ["click", "check", "uncheck", "select", "fill", "type", "press"];
const ACT_NAVIGATE_MS = 25_000;
const DIALOG_RACE_MS = 1000;
/** Where a button that went down on a node the page swapped comes up: no node is there. */
const OFF_VIEWPORT = { x: -10, y: -10 };
/** The deadline of each command that arms a page, and how long a page of ours may take to attach. */
const ARM_MS = 2000;
const ADOPT_MS = 10_000;
/** How long a tab a page opened may take to make its first request before it is listed anyway. */
const FIRST_MS = 600;
/** A third dialog within one step, or a fifth in a row without a step that ended with none held, closes the page that raises them. */
const DIALOGS_PER_STEP = 3;
const DIALOGS_IN_A_ROW = 5;
const isTimeout = (e: unknown) => /timed out$|connection closed|^closed$/.test((e as Error).message);
/** An error a step's own catch must not turn into another sentence: a deadline, or the sentence of a dialog that is held (`send`). */
/** What the browser says to a command in a document that is gone. */
const PAGE_REPLACED = /Cannot find context with specified id|Execution context was destroyed/;
const passes = (e: unknown) => isTimeout(e) || e instanceof Refused;

/** The page's own request that a step's input made, and the step's result said so: stopped, not an error of the browser. */
class Gone extends Error {}

/** A checked form went, and the rest of its step then failed: `guarded` weighs the failure as any other, and tells the persona the form went and not to send it again, never that it may try again. `slow` is a navigation that ran out of time (the site's, not a miss). */
export class FormGone extends Error {
	went: string;
	slow: boolean;
	constructor(message: string, went: string, slow = false) {
		super(message);
		this.went = went;
		this.slow = slow;
	}
	/** The page stopped answering and the browser is still open. */
	sentence(owner: Owner): string {
		return `${this.went}, and then the page stopped answering. Do not send it again; take a snapshot and tell ${owner.name}.`;
	}
	/** The browser was closed. */
	closed(owner: Owner): string {
		return `${this.went}, and then the browser stopped. Do not send it again; tell ${owner.name}.`;
	}
}

const noFragment = (u: string): string => u.split("#")[0];
const YOU = /^(Clicked|Checked|Unchecked|Hovered|Filled|Typed|Chose|Pressed|Scrolled|Went|Reloaded|Waited|Accepted|Dismissed)\b/;
/** The step's own sentence as the stop sentence quotes it: lowercased with "you" in front ("you clicked button “Book” (e9)"). */
function youOf(sentence: string): string {
	const first = sentence.split(", but ")[0].replace(/\.$/, "");
	return YOU.test(first) ? `you ${first.charAt(0).toLowerCase()}${first.slice(1)}` : "you took a step";
}

/** Why not, in the sentence the persona gets. */
export class Refused extends Error {}

/** The browser did not accept a navigation in time. `verb` and `ms` are for the sentence. */
class NavigateTimeout extends Error {
	verb: string;
	ms?: number;
	constructor(message: string, verb = "Not opened", ms?: number) {
		super(message);
		this.verb = verb;
		this.ms = ms;
	}
}

/** A navigation command that ran out of time is the site's, not a broken browser: the same class whether `open`, a reload or a history move sent it. */
const navTimeout = (verb: string, ms: number) => (e: Error): never => {
	throw /^Page\.(navigate|navigateToHistoryEntry) timed out$/.test(e.message) ? new NavigateTimeout(e.message, verb, ms) : e;
};

/** A `browser setup` check that failed on what keeps a page away from this Mac: nobody is to be given the browser until it passes. */
export class SmokeUnsafe extends Error {}

/** Run in the guest (python3): its interfaces, and a direct TCP connect to one public IPv4 and one public IPv6 literal. Each prints `CONNECT4|CONNECT6 connected`, `errno <n>` (None for a timeout) or the exception's name. */
const GUEST_CHECK = `for f in /sys/class/net/*; do echo "IF \${f##*/}"; done; python3 -c 'import socket
def t(fam, addr):
  try:
    s = socket.socket(fam)
    s.settimeout(3)
    s.connect(addr)
    return "connected"
  except OSError as e:
    return "errno " + str(e.errno)
  except Exception as e:
    return type(e).__name__
print("CONNECT4 " + t(socket.AF_INET, ("1.1.1.1", 443)))
print("CONNECT6 " + t(socket.AF_INET6, ("2606:4700:4700::1111", 443, 0, 0)))'`;

/**
 * Judges what the guest reported for the two direct connects. IPv4 must be errno 101 (ENETUNREACH, no route at all). IPv6
 * must be 101 too, or 97 (EAFNOSUPPORT): a guest with no IPv6 stack has no IPv6 route. A firewalled address (timeout), a
 * refusal, any other errno or a connection means the container has a route. Returns the sentence for what failed, or undefined.
 */
export function judgeDirect(lines: string[]): string | undefined {
	for (const [tag, addr, ok] of [["CONNECT4", "1.1.1.1", ["errno 101"]], ["CONNECT6", "2606:4700:4700::1111", ["errno 101", "errno 97"]]] as const) {
		const line = lines.find((x) => x.startsWith(`${tag} `));
		if (!line) return "the guest's network could not be checked";
		const got = line.slice(tag.length + 1);
		if (!(ok as readonly string[]).includes(got)) return `the container has a network route of its own: a direct connection to ${addr} ended in ${escapeControls(got.slice(0, 40))}, not ${ok.length > 1 ? "ENETUNREACH or EAFNOSUPPORT" : "ENETUNREACH"}`;
	}
	return undefined;
}

/** Why a connection was refused, in the footer's words. */
const REASONS = { address: "not a public address", port: "a port other than 443", http: "plain http", busy: "too many connections opening at once" } as const;

/** The marker never occurs in a page string: every [browser], in any case, becomes (browser), the same length. Invisible characters in front of it then change nothing, and a cut anywhere is safe. */
/** Text of the guest, a page or a failed call as it goes into a log line: hidden characters escaped and every newline a space, so that it cannot start a line of its own (the runtime's log writes what it is given). */
const flat = (t: string): string => escapeControls(t).replace(/[\r\n]+/g, " ");
const defang = (t: string) => t.replace(/\[browser\]/gi, "(browser)");

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The text of a page and its links, gathered in an isolated world: nothing the page defined is called. */
const GATHER = `(() => {
	${HELP}
	const links = [];
	const seen = new Set();
	for (const a of gm(document, "querySelectorAll", "a[href]")) {
		const href = gp(a, "href");
		if (!/^https?:/i.test(href) || seen.has(href)) continue;
		seen.add(href);
		links.push([String(gp(a, "innerText") || gm(a, "getAttribute", "aria-label") || "").replace(/\\s+/g, " ").trim().slice(0, 100), href.slice(0, 1000)]);
		if (links.length >= 200) break;
	}
	const body = gp(document, "body");
	return JSON.stringify({ title: String(gp(document, "title") || "").slice(0, 300), url: String(location.href || "").slice(0, 2000), text: String(body ? gp(body, "innerText") : "").slice(0, 200000), links });
})()`;

export class Browsers {
	readonly house: string;
	readonly boot: string;
	private live = new Map<string, Live>();
	private closing = new Map<string, Promise<void>>();
	private locks = new Map<string, Promise<unknown>>();
	private opts: BrowsersOptions;
	private checker: Egress;
	private cached?: { at: number; value: Availability };
	private probing?: Promise<Availability>;
	private log: (line: string) => void;
	/** The sentences a step answers with, naming the house's owner. */
	private S: ReturnType<typeof sentences>;

	constructor(opts: BrowsersOptions) {
		this.opts = opts;
		this.S = sentences(opts.owner);
		this.house = createHash("sha256").update(fs.realpathSync(opts.root)).digest("hex").slice(0, 16);
		this.boot = opts.boot ?? ulid().toLowerCase();
		this.log = opts.log ?? (() => {});
		this.checker = createEgress(opts.egress);
	}

	/** Whether a URL may be opened at all, before anything starts: https, no user name, port 443, no private literal address. */
	checkUrl(raw: string): { url: string } | { refused: string } {
		return this.checker.checkUrl(raw);
	}

	private get step() {
		return this.opts.stepMs ?? 5000;
	}

	/** The CLI's absolute path, or undefined. Looked up by path: /usr/local/bin is not on the runtime's PATH under launchd. */
	cliPath(): string | undefined {
		return (this.opts.cli ?? CLI_PATHS).find((p) => {
			try {
				fs.accessSync(p, fs.constants.X_OK);
				return true;
			} catch {
				return false;
			}
		});
	}

	/** One CLI call under its own time limit, from a minimal environment. Resolves, never rejects. */
	private run(args: string[], ms = this.step): Promise<{ ok: boolean; out: string }> {
		const bin = this.cliPath();
		if (!bin) return Promise.resolve({ ok: false, out: "" });
		return new Promise((resolve) => {
			execFile(bin, args, { timeout: ms, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024, env: { HOME: process.env.HOME ?? "/", PATH: "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin" } }, (err, stdout) => resolve({ ok: !err, out: String(stdout) }));
		});
	}

	// ---- availability ----

	/** What the last probe found: "checking" before the first, and a stale answer starts a new probe in the background. Never waits. */
	availability(): Availability {
		if (!this.cached || Date.now() - this.cached.at > PROBE_MS) void this.probe();
		return this.cached?.value ?? { state: "checking" };
	}

	/** Probes (at most once a minute, the answer cached) and returns the state. Nothing here is on a request path: callers that serve one use availability(). */
	probe(force = false): Promise<Availability> {
		if (!force && this.cached && Date.now() - this.cached.at <= PROBE_MS) return Promise.resolve(this.cached.value);
		this.probing ??= this.check().then((value) => {
			this.cached = { at: Date.now(), value };
			this.probing = undefined;
			return value;
		});
		return this.probing;
	}

	private async check(): Promise<Availability> {
		const no = (why: string): Availability => ({ state: "not_ready", why });
		if ((this.opts.platform ?? `${process.platform}-${process.arch}`) !== "darwin-arm64") return no(SENTENCES.mac);
		if (!this.cliPath()) return no(SENTENCES.missing);
		const status = await this.run(["system", "status"]);
		if (!status.ok || !/^status\s+running\b/m.test(status.out)) return { state: "not_ready", why: SENTENCES.stopped, startable: true };
		const image = await this.imageState();
		if (image === "shape") return no(SENTENCES.shape);
		if (image === "absent") return no(SENTENCES.image);
		if ((await this.listed()) === null) return no(SENTENCES.shape);
		return { state: "ready" };
	}

	/** Whether the pinned image is in the store; "shape" when the CLI's list is not what this code reads. */
	async imageState(): Promise<"present" | "absent" | "shape"> {
		const r = await this.run(["image", "ls", "--format", "json"]);
		if (!r.ok) return "absent";
		try {
			const list: unknown = JSON.parse(r.out);
			if (!Array.isArray(list) || !list.every((i) => isObj(i) && isObj(i.configuration) && isObj(i.configuration.descriptor) && typeof i.configuration.descriptor.digest === "string")) return this.shapeChanged("image ls") === null ? "shape" : "absent";
			return (list as { configuration: { descriptor: { digest: string } } }[]).some((i) => i.configuration.descriptor.digest === IMAGE_DIGEST) ? "present" : "absent";
		} catch {
			return this.shapeChanged("image ls") === null ? "shape" : "absent";
		}
	}

	// ---- containers ----

	/** The containers on this Mac as the CLI lists them: id, labels, state. Undefined when the CLI cannot say, null (with a WARN) when its answer is not the shape this code reads. */
	private async listed(ms = this.step): Promise<{ id: string; labels: Record<string, string>; state: string }[] | undefined | null> {
		const r = await this.run(["ls", "-a", "--format", "json"], ms);
		if (!r.ok) return undefined;
		try {
			const list: unknown = JSON.parse(r.out);
			if (!Array.isArray(list) || !list.every((c) => isObj(c) && isObj(c.configuration) && typeof c.configuration.id === "string")) return this.shapeChanged("ls");
			return (list as { configuration: { id: string; labels?: Record<string, string> }; status?: { state?: string } }[]).map((c) => ({ id: c.configuration.id, labels: isObj(c.configuration.labels) ? (c.configuration.labels as Record<string, string>) : {}, state: String(c.status?.state ?? "") }));
		} catch {
			return this.shapeChanged("ls");
		}
	}

	private shapeChanged(what: string): null {
		this.log(`WARN browser: \`container ${what}\` answered in a shape this code does not read; the container tool may have been updated`);
		return null;
	}

	/** The pids of a container's runtime helper: the one process that can end a container the CLI cannot. */
	private async helpers(name: string): Promise<number[]> {
		return new Promise((resolve) => {
			execFile("/usr/bin/pgrep", ["-f", "--", `--uuid ${name}( |$)`], { timeout: this.step, killSignal: "SIGKILL" }, (_err, stdout) =>
				resolve(
					String(stdout)
						.split("\n")
						.map(Number)
						.filter((n) => Number.isInteger(n) && n > 1 && n !== process.pid),
				),
			);
		});
	}

	/** Removes one container of ours: kill, delete, and when it is still listed (or cannot be listed) SIGKILL its runtime helper. Never throws. */
	private async remove(name: string): Promise<void> {
		try {
			await this.run(["kill", name]);
			await this.run(["delete", "--force", name]);
			const now = await this.listed();
			if (!now || now.some((c) => c.id === name)) {
				for (const pid of await this.helpers(name))
					try {
						process.kill(pid, "SIGKILL");
					} catch {}
				this.log(`EVENT browser ${name} removed by killing its runtime helper`);
			}
		} catch (err) {
			this.log(`WARN browser remove ${name}: ${flat((err as Error).message)}`);
		}
	}

	/**
	 * Before the harness resumes: this house's containers of another boot are removed, in 10 s at most. Skipped when the CLI is
	 * absent; only containers carrying all three of our labels are touched.
	 */
	async reap(): Promise<number> {
		this.sweepDirs();
		// Apple's container runs on an Apple-silicon Mac only: elsewhere no program is looked for, and none is run to list containers.
		if ((this.opts.platform ?? `${process.platform}-${process.arch}`) !== "darwin-arm64") return 0;
		if (!this.cliPath()) return 0;
		let n = 0;
		const work = (async () => {
			// A shape this code cannot read is logged by listed(); nothing is touched on a guess.
			for (const c of (await this.listed(10_000)) ?? []) {
				if (c.labels[LABEL] !== "1" || c.labels["bots.house"] !== this.house || !c.labels["bots.boot"] || c.labels["bots.boot"] === this.boot || !c.id.startsWith("bots-browser-")) continue;
				await this.remove(c.id);
				n++;
			}
		})();
		await Promise.race([work.catch(() => {}), wait(10_000)]);
		if (n) this.log(`EVENT removed ${n} browser containers left by the last process`);
		return n;
	}

	/**
	 * The socket folders a killed process left: `bb-*` folders of the temp root `prepare` uses, not touched for 24 hours, which is
	 * far past the life of any run's browser. A younger one may belong to a browser of another process (a test, a second house),
	 * and one of this process's own is never removed. Returns how many were removed.
	 */
	sweepDirs(now = Date.now()): number {
		const tmp = this.opts.tmp ?? "/tmp";
		const mine = new Set([...this.live.values()].map((l) => l.dir));
		let n = 0;
		let names: string[] = [];
		try {
			names = fs.readdirSync(tmp);
		} catch {
			return 0;
		}
		for (const name of names) {
			if (!name.startsWith(DIR_PREFIX)) continue;
			const p = path.join(tmp, name);
			if (mine.has(p)) continue;
			try {
				const st = fs.lstatSync(p);
				if (!st.isDirectory() || now - st.mtimeMs < STALE_DIR_MS) continue;
				fs.rmSync(p, { recursive: true, force: true });
				n++;
			} catch {}
		}
		if (n) this.log(`EVENT removed ${n} browser socket folders left by the last process`);
		return n;
	}

	// ---- one browser per run ----

	has(runId: string): boolean {
		return this.live.has(runId);
	}

	/** Starts this run's browser, or returns it. Throws Refused with the persona's sentence. A start that never heard from the guest is made once more. */
	private async ensure(runId: string, persona: string, startMs: number): Promise<Live> {
		const have = this.live.get(runId);
		if (have) {
			if (have.closed || !have.cdp || have.failed) throw new Refused(BROWSER_STOPPED);
			return have;
		}
		if (this.closing.has(runId)) throw new Refused(BROWSER_STOPPED);
		if (this.live.size >= MAX_BROWSERS) throw new Refused("Not opened: two other runs are using the house's browsers. Carry on without the browser in this run; do not retry.");
		const bin = this.cliPath();
		if (!bin) throw new Refused("The browser is not set up on this Mac.");
		const began = Date.now();
		const budget = this.opts.startMs ?? startMs;
		let l = this.prepare(runId, persona);
		try {
			await this.start(l, bin);
			try {
				await this.connected(l, budget);
			} catch (err) {
				// The container is gone or the guest sent nothing, and nothing ever came from it: one more container, in what is left of the same budget. The first is torn down here, not through `close`, which would end the run's browser for good.
				if (l.failed === undefined || l.heard || l.cdp || this.closing.has(runId)) throw err;
				// Less than a second is no start: the second attempt would only be cut off.
				if (budget - (Date.now() - began) < 1000) throw err;
				this.log(`EVENT browser ${l.name}: the first start gave no sign of life, started again`);
				await this.teardown(l, true);
				if (this.closing.has(runId)) throw err;
				l = this.prepare(runId, persona);
				await this.start(l, bin);
				await this.connected(l, budget - (Date.now() - began));
			}
			await this.setup(l);
			this.log(`EVENT browser ${l.name} started in ${Date.now() - began} ms`);
		} catch (err) {
			// The state the probe cached may no longer be true: the next call probes again.
			this.cached = undefined;
			void this.close(runId);
			throw err instanceof Refused ? err : new Refused("The browser did not start.");
		}
		return l;
	}

	/** The folder and the Live of one container, registered under the run. */
	private prepare(runId: string, persona: string): Live {
		const tmp = this.opts.tmp ?? "/tmp";
		const dir = fs.mkdtempSync(path.join(tmp, DIR_PREFIX));
		fs.chmodSync(dir, 0o700);
		const sock = path.join(dir, "s.sock");
		if (Buffer.byteLength(sock) >= 100) {
			fs.rmSync(dir, { recursive: true, force: true });
			throw new Error("the socket path is too long");
		}
		const l: Live = { runId, persona, name: `bots-browser-${ulid().toLowerCase()}`, dir, egress: createEgress(this.opts.egress), server: net.createServer(), inner: net.createServer(), innerPath: path.join(dir, "i.sock"), conns: new Set(), proxied: 0, closed: false, misses: 0, base: new Map(), refs: new Refs(), tabs: [], tabSeq: 0, ready: false, sessions: new Map(), ours: new Set(), creating: [], adopting: new Map(), attaching: 0, pending: [], fresh: [], skipped: 0, notes: [], stops: [], stoppedSteps: 0, continued: new Map(), entered: new Map(), navigating: 0, stepDialogs: 0, dialogRun: 0, quiets: [] };
		this.live.set(runId, l);
		return l;
	}

	/** The container of a Live: its sockets, and its guest. Its exit before the browser started marks it failed. */
	private async start(l: Live, bin: string): Promise<void> {
		const { runId, dir } = l;
		const sock = path.join(dir, "s.sock");
		// Counted from accept, before a connection has said what it is: a guest that opens sockets and sends nothing cannot take this process's descriptors.
		l.server.maxConnections = MAX_GUEST_CONNECTIONS;
		l.server.on("connection", (c) => this.guestConnection(l, c));
		// The legs: DevTools and at most MAX_PROXIED proxied connections.
		l.inner.maxConnections = MAX_PROXIED + 1 + LEG_SLACK;
		l.inner.on("connection", (c) => this.accept(l, c));
		await new Promise<void>((resolve, reject) => (l.inner.once("error", reject), l.inner.listen(l.innerPath, resolve)));
		await new Promise<void>((resolve, reject) => (l.server.once("error", reject), l.server.listen(sock, resolve)));
		// The guest runs as another user: it reaches the socket only with write permission, and the folder around it is 0700.
		fs.chmodSync(sock, 0o666);
		// The run's browser was closed while the sockets were being made: nothing is spawned.
		if (l.closed) throw new Refused(BROWSER_STOPPED);
		const guest = fs.readFileSync(new URL("./browser-guest.js", import.meta.url), "utf8");
		const args = [
			"run", "--rm", "-i", "--name", l.name,
			"--label", `${LABEL}=1`, "--label", `bots.house=${this.house}`, "--label", `bots.boot=${this.boot}`,
			"--network", "none", "--no-dns", "--read-only", "--tmpfs", "/tmp", "--cap-drop", "ALL", "--user", "pwuser", "-m", "1536M", "--cpus", "2", "--progress", "none",
			"-v", `${sock}:/run/s.sock`,
			IMAGE, "node", "-e", guest,
		];
		const spawned = Date.now();
		l.spawned = spawned;
		const child = spawn(bin, args, { stdio: ["pipe", "ignore", "pipe"], env: { HOME: process.env.HOME ?? "/", PATH: "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin" } });
		l.child = child;
		let err = "";
		child.stderr?.on("data", (d: Buffer) => (err = (err + d).slice(-2000)));
		child.stdin?.on("error", () => {});
		child.once("error", () => {});
		child.once("exit", (code, signal) => {
			// A first start that was given up for a second: nothing of it is news, and it must not end the run's browser.
			if (l.retired) {
				if (err.trim()) this.log(`EVENT browser ${l.name} guest: ${flat(err.trim().slice(-300))}`);
				return;
			}
			if (!l.cdp) {
				l.failed = new Refused("The browser did not start.");
				this.log(`WARN browser ${l.name}: the container exited before the browser started (code ${code ?? "none"}, signal ${signal ?? "none"}, after ${Date.now() - spawned} ms)`);
				if (l.accepted !== undefined) this.log(`EVENT browser ${l.name}: the guest's connection was accepted ${l.accepted} ms after the start`);
			}
			if (err.trim()) this.log(`EVENT browser ${l.name} guest: ${flat(err.trim().slice(-300))}`);
			// Nothing ever came from the guest: `ensure` decides between a second start and closing.
			if (!l.cdp && !l.mux) return;
			void this.close(runId);
		});
	}

	/** The guest's connection: its first byte must be "M", and there is one. Everything else about it is untrusted. */
	private guestConnection(l: Live, c: net.Socket): void {
		l.conns.add(c);
		c.on("error", () => {});
		c.once("close", () => l.conns.delete(c));
		const at = Date.now();
		const own = at - (l.spawned ?? at);
		l.accepted ??= own;
		// A guest that connects and sends nothing: logged, and the start is given up at once when nothing has come from it yet.
		c.setTimeout(this.opts.firstByteMs ?? FIRST_BYTE_MS, () => {
			if (!l.closed && !l.mux && !l.cdp) {
				if (!l.warnedSilent) {
					l.warnedSilent = true;
					this.log(`WARN browser ${l.name}: the guest connected and sent nothing in ${Date.now() - at} ms (accepted ${own} ms after the start)`);
				}
				// Given up now, in this turn: destroying the socket ends the guest at once, and its exit can come before `ensure` has seen `failed`.
				l.failed ??= new Refused("The browser did not start.");
				l.retired = true;
			}
			c.destroy();
		});
		c.once("data", (b: Buffer) => {
			l.heard = true;
			c.setTimeout(0);
			c.pause();
			if (b.length > 1) c.unshift(b.subarray(1));
			if (String.fromCharCode(b[0]) !== "M" && !l.closed && !l.mux && !l.cdp && !l.warnedByte) {
				l.warnedByte = true;
				this.log(`WARN browser ${l.name}: the guest's first byte was not the expected one`);
			}
			if (String.fromCharCode(b[0]) !== "M" || l.closed) return void c.destroy();
			if (l.mux) return this.violation(l, c, "a second multiplexed connection");
			// stream 0 is DevTools and each other stream one proxied connection; the host's legs of them are `accept`'s.
			l.mux = serveGuest(c, {
				open: (kind) => {
					const leg = net.connect(l.innerPath);
					leg.on("error", () => {});
					leg.write(kind);
					return leg;
				},
				maxStreams: MAX_PROXIED + 1,
				onViolation: (why, detail) => this.violation(l, c, why, detail),
			});
		});
	}

	/** One line, and the browser is killed through the close path. */
	private violation(l: Live, c: net.Socket, why: string, detail?: string): void {
		c.destroy();
		this.log(`WARN browser ${l.name}: ${flat(why)}${detail ? ` (${flat(detail)})` : ""}; killed`);
		void this.close(l.runId);
	}

	/** One leg of the host's own, made for a stream: its first byte is its kind, DevTools (one) or one proxied connection. */
	private accept(l: Live, c: net.Socket): void {
		l.conns.add(c);
		c.on("error", () => {});
		c.once("close", () => l.conns.delete(c));
		c.setTimeout(10_000, () => c.destroy());
		c.once("data", (b: Buffer) => {
			c.setTimeout(0);
			c.pause();
			if (b.length > 1) c.unshift(b.subarray(1));
			const kind = String.fromCharCode(b[0]);
			if (kind === "C" && !l.cdp && !l.closed) {
				l.cdp = new Cdp(c, (why) => (this.log(`WARN browser ${l.name}: ${flat(why)}; killed`), void this.close(l.runId)), this.opts.maxMessage ?? MAX_CDP_MESSAGE);
			} else if (kind === "P" && l.proxied < MAX_PROXIED + LEG_SLACK && !l.closed) {
				l.proxied++;
				c.once("close", () => l.proxied--);
				l.egress.serve(c);
				c.resume();
			} else c.destroy();
		});
	}

	/** Waits for the DevTools connection, the child's exit or the time limit. */
	private connected(l: Live, ms: number): Promise<void> {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Refused("The browser did not start in time.")), Math.max(0, ms));
			const poll = setInterval(() => {
				if (l.cdp) (clearTimeout(timer), clearInterval(poll), resolve());
				else if (l.failed || l.closed) (clearTimeout(timer), clearInterval(poll), reject(l.failed ?? new Refused("The browser did not start.")));
			}, 20);
		});
	}

	/** A page of a fixed size; downloads denied. Dialogs and new tabs are the page's to raise and the persona's to deal with (`event`). */
	private async setup(l: Live): Promise<void> {
		const cdp = l.cdp!;
		cdp.on((e) => this.event(l, e));
		await cdp.send("Browser.setDownloadBehavior", { behavior: "deny" });
		// A name this Chromium does not know is skipped: the list is a floor, and a page that asks anyway gets no prompt in a headless browser.
		for (const name of DENIED_PERMISSIONS) await cdp.send("Browser.setPermission", { permission: { name }, setting: "denied" }).catch(() => {});
		await cdp.send("Target.setDiscoverTargets", { discover: true });
		// From here every page arrives by Target.attachedToTarget, waiting for the debugger (a page made by this process and one a page opened alike, noopener ones too: measured), and nothing attaches to a target by itself. `adopt` arms each page before it runs.
		await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: "page" }] });
		this.activate(l, await this.tabFor(l, await this.create(l)));
		l.ready = true;
	}

	/** A new blank page: its target id. The page attaches by itself (`attached`); `tabFor` waits for it. */
	private create(l: Live, ms = 30_000): Promise<string> {
		const made = l.cdp!.send("Target.createTarget", { url: "about:blank" }, undefined, ms).then((r) => {
			if (!isObj(r) || typeof r.targetId !== "string") throw new Error("no target");
			l.ours.add(r.targetId);
			return r.targetId;
		});
		l.creating.push(made);
		const done = () => void l.creating.splice(0, l.creating.length, ...l.creating.filter((x) => x !== made));
		made.then(done, done);
		return made;
	}

	private waiter(l: Live, targetId: string) {
		let w = l.adopting.get(targetId);
		if (!w) {
			let resolve!: (t: Tab) => void;
			let reject!: (e: Error) => void;
			const promise = new Promise<Tab>((a, b) => ((resolve = a), (reject = b)));
			promise.catch(() => {});
			w = { promise, resolve, reject };
			l.adopting.set(targetId, w);
		}
		return w;
	}

	/** The tab of a target this process made, once it is attached and armed. */
	private async tabFor(l: Live, targetId: string): Promise<Tab> {
		const w = this.waiter(l, targetId);
		let timer: NodeJS.Timeout | undefined;
		try {
			return await Promise.race([w.promise, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("no session")), ADOPT_MS)))]);
		} finally {
			clearTimeout(timer);
			l.adopting.delete(targetId);
		}
	}

	/** A page attached to this connection, waiting for the debugger: one of ours (made by `create`) or one a page opened. It is armed, then it runs. */
	private attached(l: Live, p: Record<string, unknown>): void {
		const info = p.targetInfo;
		if (typeof p.sessionId !== "string" || !isObj(info) || typeof info.targetId !== "string") return;
		const sessionId = p.sessionId;
		const targetId = info.targetId;
		const waiting = p.waitingForDebugger === true;
		const openerTarget = typeof info.openerId === "string" ? info.openerId : undefined;
		// The filter lets pages through only; a page of any other kind that waits is let run and not touched again.
		if (info.type !== "page") return void (waiting && l.cdp!.send("Runtime.runIfWaitingForDebugger", {}, sessionId, ARM_MS).catch(() => {}));
		const run = (async () => {
			// A page of ours may attach before the reply to the command that made it.
			await Promise.allSettled([...l.creating]);
			if (l.closed) return;
			const ours = l.ours.has(targetId);
			if (!ours && !l.ready) return this.closeWaiting(l, targetId);
			// A page a page opened that is not held for the debugger has already run: it is closed and not armed late, since what it asked for before the arming was not judged.
			if (!ours && !waiting) {
				this.log(`WARN browser ${l.name}: a page that was not waiting for the debugger was closed`);
				this.unsafeTab(l);
				return this.closeWaiting(l, targetId);
			}
			let release = () => {};
			if (!ours) {
				// Past the cap the page is closed while it waits, so it never runs. A popup counts as attaching until it is a tab, and as a tab from then on: never as both.
				if (l.tabs.length + l.attaching >= MAX_TABS) {
					l.skipped++;
					return this.closeWaiting(l, targetId);
				}
				l.attaching++;
				let counted = true;
				release = () => {
					if (counted) (counted = false), l.attaching--;
				};
			}
			try {
				const tab = await this.adopt(l, sessionId, targetId, waiting, !ours, release, l.tabs.find((t) => t.targetId === openerTarget)?.id);
				if (!ours) (this.activate(l, tab), l.fresh.push(tab));
			} catch (err) {
				release();
				// A page the veto stopped (its first request) is not an arming failure: it was closed on purpose.
				if (!(err instanceof Gone)) {
					this.log(`WARN browser ${l.name}: a page could not be armed and was closed: ${flat((err as Error).message)}`);
					if (!ours) this.unsafeTab(l);
				}
				if (l.ours.has(targetId)) this.waiter(l, targetId).reject(err as Error);
			}
		})();
		if (!l.ours.has(targetId) && !l.creating.length) l.pending.push(run);
	}

	/** A tab a page opened that the browser closed because it could not make it safe: a note in the next result, within the notes' limit. */
	private unsafeTab(l: Live): void {
		if (l.notes.length < 5) l.notes.push("[browser] The page opened a tab the browser could not make safe, and the browser closed it.");
	}

	private closeWaiting(l: Live, targetId: string): void {
		void l.cdp!.send("Target.closeTarget", { targetId }, undefined, CALL_MS).catch((err: Error) => this.log(`WARN browser ${l.name}: a page could not be closed: ${flat(String(err.message)).slice(0, 200)}`));
	}

	/**
	 * Gives an attached page its tab and arms it, in this order: registered as an armed session (so a pause on it finds its state), its
	 * document requests paused (Fetch.enable, which the browser answers at once), then, sent before the page runs and awaited after it
	 * (the renderer answers them only once it runs: measured, a waiting popup holds them for the whole deadline): Network.enable without
	 * buffers (the service-worker bypass needs it on: measured, it does nothing without it), the bypass, Page.enable, lifecycle events
	 * and the viewport. Then it runs. A page that cannot be armed is closed, and was never run for want of Fetch. The tab is listed only after.
	 */
	private async adopt(l: Live, sessionId: string, targetId: string, waiting: boolean, popup: boolean, registered: () => void, opener?: string): Promise<Tab> {
		const cdp = l.cdp!;
		// A tab a page opens starts as touched as any tab is: a form can target another window by name, and the first request of this one is judged by it.
		const tab: Tab = { id: `t${++l.tabSeq}`, targetId, sessionId, started: false, loaded: false, idle: false, touched: popup && l.tabs.some((t) => t.touched), own: 0, reasons: new Map(), ...(popup ? { popup: true, popupFirst: true, ...(opener ? { opener } : {}) } : {}) };
		l.sessions.set(sessionId, tab);
		try {
			await cdp.send("Fetch.enable", { patterns: [{ resourceType: "Document" }] }, sessionId, ARM_MS);
			const rest = [
				cdp.send("Network.enable", { maxTotalBufferSize: 0, maxResourceBufferSize: 0 }, sessionId, ARM_MS),
				cdp.send("Network.setBypassServiceWorker", { bypass: true }, sessionId, ARM_MS),
				cdp.send("Page.enable", {}, sessionId, ARM_MS),
				cdp.send("Page.setLifecycleEventsEnabled", { enabled: true }, sessionId, ARM_MS),
				cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, sessionId, ARM_MS),
			];
			for (const r of rest) r.catch(() => {});
			if (waiting) await cdp.send("Runtime.runIfWaitingForDebugger", {}, sessionId, ARM_MS);
			await Promise.all(rest);
			// A tab a page opened is listed only once its first request has been judged (it follows the resume at once; a page with none, about:blank, waits this out).
			for (let end = Date.now() + FIRST_MS; popup && tab.popupFirst && !tab.stopped && Date.now() < end; ) await wait(10);
			if (l.sessions.get(sessionId) !== tab) throw tab.stopped ? new Gone() : new Error("the page was closed while it was armed");
			if (tab.stopped) throw new Gone();
		} catch (err) {
			l.sessions.delete(sessionId);
			this.closeWaiting(l, targetId);
			throw err;
		}
		l.tabs.push(tab);
		registered();
		if (l.ours.has(targetId)) this.waiter(l, targetId).resolve(tab);
		return tab;
	}

	/** What the step was routed as, for the log line of a stop, and the link it presses (a new tab's first page may be it). */
	private routed(l: Live, action: string, kind: string, facts: Facts): void {
		const effect = effectOf(facts);
		l.stepRoute = `${action} routed ${kind} (${effect.kind})`;
		if (kind === "prepare" && effect.kind === "link") l.expect = noFragment(effect.to);
	}

	/** Runs a command of the runtime's own navigation: its requests are the runtime's (the rule reads `own`). */
	private async owned<T>(tab: Tab, fn: () => Promise<T>): Promise<T> {
		tab.own++;
		try {
			return await fn();
		} finally {
			tab.own--;
		}
	}

	/** The active tab is gone: the first tab that is not being closed takes its place, and with none left there is no active tab, so `open` makes a new one and the other steps say there is none. */
	private leaveActive(l: Live): void {
		const other = l.tabs.find((t) => !t.stopped);
		if (other) return this.activate(l, other);
		l.active = l.targetId = l.sessionId = undefined;
	}

	private activate(l: Live, tab: Tab): void {
		l.active = tab;
		l.targetId = tab.targetId;
		l.sessionId = tab.sessionId;
	}

	/**
	 * A document request a page session paused. It is answered at once, on the connection itself: `this.send` refuses while any tab
	 * holds a dialog, and an unanswered pause is a navigation that waits. Every pause is answered exactly once, and the default is to stop
	 * it: a session that is not an armed page, or a request this code cannot read, is aborted. The rule is `decide` (src/browser-veto.ts);
	 * what it reads is kept here. (This runtime never sends Fetch.disable or Network.disable and never detaches a page session: either releases what is paused.)
	 */
	private paused(l: Live, e: CdpEvent): void {
		const requestId = isObj(e.params) && typeof e.params.requestId === "string" ? e.params.requestId : undefined;
		if (requestId === undefined || l.closed) return;
		let go = false;
		let close: Tab | undefined;
		try {
			const p = parsePaused(e.params, e.sessionId);
			const tab = e.sessionId !== undefined ? l.sessions.get(e.sessionId) : undefined;
			if (!p || !tab) this.log(`WARN browser ${l.name}: a paused request on ${tab ? "a request this code cannot read" : "a session that is not an armed page"} was stopped`);
			else {
				const r = tab.reasons.get(p.frameId);
				const reason = r && r.url === noFragment(p.url) ? r.reason : undefined;
				if (reason !== undefined) tab.reasons.delete(p.frameId);
				const hop = p.redirectedRequestId !== undefined && l.continued.has(p.redirectedRequestId);
				const hopOf = hop ? l.continued.get(p.redirectedRequestId!) : undefined;
				const v = decide({ p, tab: { id: tab.id, own: tab.own, popupFirst: tab.popupFirst === true, ...(tab.opener ? { opener: tab.opener } : {}) }, ...(reason !== undefined ? { reason } : {}), anyTouched: tab.touched || l.tabs.some((t) => t.touched), hop, ...(l.expect !== undefined ? { expect: l.expect } : {}), ...(l.grant ? { grant: l.grant } : {}), ...(tab.lastLoader ? { loaderId: tab.lastLoader } : {}), now: Date.now(), ...(hopOf !== undefined ? { hopOf } : {}), ...(l.grant?.kind === "site" ? { site: siteOfUrl(p.url) } : {}) });
				tab.popupFirst = false;
				if (v.act === "continue") {
					go = true;
					// A grant is used once, and is gone before the answer goes: a second request cannot match it. Its hops carry its origin.
					if (v.grantUsed) {
						l.grant = undefined;
						l.sentForm = { method: p.method, at: where(p.url) };
					}
					l.continued.set(requestId, v.grantUsed ? originOf(p.url) : hopOf);
					if (l.continued.size > MAX_CONTINUED) l.continued.delete(l.continued.keys().next().value!);
				} else if (v.stop) {
					const at = where(p.url);
					// A grant that is still set names a form the check read; this one was not it.
					const stop = { kind: v.stop, method: p.method, at, ...(l.grant ? { checked: true as const } : {}) };
					if (l.stops.length < 20) l.stops.push(stop);
					if ((v.stop === "form" || v.stop === "formTab") && !l.formStop) l.formStop = stop;
					// Only origin and path: the query holds what was typed.
					this.log(`WARN browser ${l.name}: stopped ${p.method} ${flat(at)} (${flat(reason ?? "no reason")}) from ${tab.id} after ${l.stepRoute ?? "no step"}`);
					if (v.closeTab) close = tab;
				}
			}
		} catch (err) {
			// Fails closed: the pause is aborted below.
			go = false;
			close = undefined;
			this.log(`WARN browser ${l.name}: a verdict could not be reached, the request was stopped: ${flat(String((err as Error)?.message)).slice(0, 200)}`);
		}
		// The command is written at once and takes effect; its acknowledgement can wait behind a guest's flood, so it has a longer deadline than a step's commands, and a late one is an event, not a warning.
		const ackMs = this.opts.pauseAnswerMs ?? ACT_NAVIGATE_MS;
		l.cdp!.send(go ? "Fetch.continueRequest" : "Fetch.failRequest", go ? { requestId } : { requestId, errorReason: "Aborted" }, e.sessionId, ackMs).catch((err: Error) => this.log(/timed out$/.test(err.message) ? `EVENT browser ${l.name}: a paused request's answer was not acknowledged in ${ackMs} ms` : `WARN browser ${l.name}: a paused request was not answered: ${flat(err.message)}`));
		// The request is answered first, then the tab goes: a stopped tab is never listed, and the active tab is the one that opened it.
		if (close) {
			close.stopped = true;
			this.closeWaiting(l, close.targetId);
			if (l.active === close) {
				const other = l.tabs.find((t) => t !== close && !t.stopped);
				if (other) this.activate(l, other);
			}
		}
	}

	/** What the browser says, from the guest: untrusted, so only what is read from it is used, with bounds. */
	private event(l: Live, e: CdpEvent): void {
		if (!isObj(e.params)) return;
		const p = e.params;
		const tab = e.sessionId !== undefined ? l.sessions.get(e.sessionId) : undefined;
		if (e.method === "Page.javascriptDialogOpening" && tab) {
			const type = typeof p.type === "string" && ["alert", "confirm", "prompt", "beforeunload"].includes(p.type) ? p.type : "alert";
			// Leaving a page is a read: during a navigation of the runtime's own a beforeunload dialog is accepted at once.
			if (type === "beforeunload" && l.navigating > 0) return void l.cdp!.send("Page.handleJavaScriptDialog", { accept: true }, tab.sessionId).catch(() => {});
			// A page being silenced has every dialog dismissed (a beforeunload one accepted, so that the navigation goes on).
			if (tab.quieting) return void l.cdp!.send("Page.handleJavaScriptDialog", { accept: type === "beforeunload" }, tab.sessionId).catch(() => {});
			tab.dialog = { type, message: typeof p.message === "string" ? p.message.slice(0, 2000) : "", prompt: typeof p.defaultPrompt === "string" ? p.defaultPrompt.slice(0, 2000) : "" };
			l.stepDialogs++;
			l.dialogRun++;
			if (l.stepDialogs >= DIALOGS_PER_STEP || l.dialogRun >= DIALOGS_IN_A_ROW) l.quiets.push(this.quiet(l, tab, true).catch((err) => this.log(`WARN browser ${l.name} quiet: ${flat((err as Error).message)}`)));
		} else if (e.method === "Page.javascriptDialogClosed" && tab) tab.dialog = undefined;
		else if (e.method === "Page.frameStartedLoading" && tab && p.frameId === tab.targetId) Object.assign(tab, { started: true, loaded: false, idle: false });
		else if (e.method === "Page.loadEventFired" && tab) tab.loaded = true;
		else if (e.method === "Page.lifecycleEvent" && tab && p.name === "networkIdle") tab.idle = true;
		else if (e.method === "Page.frameRequestedNavigation" && tab && typeof p.frameId === "string" && typeof p.reason === "string" && typeof p.url === "string" && p.disposition === "currentTab") {
			// Kept for the pause that follows (it arrives after, with the same frame and address: measured); the latest of a frame wins. Only the frame's own: a navigation asked for a new tab or window (`disposition`) is not the frame's.
			tab.reasons.delete(p.frameId);
			tab.reasons.set(p.frameId, { url: noFragment(p.url), reason: p.reason.slice(0, 40) });
			if (tab.reasons.size > 64) tab.reasons.delete(tab.reasons.keys().next().value!);
		} else if (e.method === "Page.frameNavigated" && tab && isObj(p.frame) && p.frame.parentId === undefined && typeof p.frame.loaderId === "string") {
			// The document of `open`'s own navigation committed: its input is gone with the old page. Back, forward and reload do not clear it: a restored page resumes its timers.
			tab.lastLoader = p.frame.loaderId;
			if (tab.opening === p.frame.loaderId) (tab.touched = false), (tab.opening = undefined);
		} else if (e.method === "Page.frameStoppedLoading" && tab && p.frameId === tab.targetId && !tab.loaded) {
			// A navigation that ended with no load (aborted by the veto, a download, a 204): there is nothing more to wait for.
			tab.started = false;
		} else if (e.method === "Target.attachedToTarget") this.attached(l, p);
		else if (e.method === "Fetch.requestPaused") this.paused(l, e);
		else if (e.method === "Target.targetDestroyed" && typeof p.targetId === "string") {
			l.tabs = l.tabs.filter((t) => t.targetId !== p.targetId);
			for (const [sid, t] of l.sessions) if (t.targetId === p.targetId) l.sessions.delete(sid);
			if (l.active && l.active.targetId === p.targetId) this.leaveActive(l);
		} else if (e.method === "Page.downloadWillBegin" || e.method === "Browser.downloadWillBegin") {
			if (l.notes.length < 5) l.notes.push("[browser] The page started a download, which this browser did not save.");
			// A link to a file starts a navigation that never loads a page: the step has nothing more to wait for (measured: 25 s without this).
			const t = tab ?? l.tabs.find((x) => x.targetId === p.frameId);
			if (t) t.started = false;
		}
	}

	// ---- what a persona does ----

	/** Opens `url` (already checked) and returns the page. */
	async open(runId: string, persona: string, url: string, signal?: AbortSignal, startMs = START_MS): Promise<Page> {
		return this.guarded(runId, signal, () =>
			this.locked(runId, async () => {
				// What the proxy refuses is counted from here, so the container's own first connections belong to this open.
				const before = this.live.get(runId);
				if (before) before.base = this.counts(before);
				const l = await this.ensure(runId, persona, startMs);
				const cdp = l.cdp!;
				// Open leaves the page: a dialog it holds, on any tab, is dismissed first.
				await this.leave(l);
				if (!l.active) await this.reopen(l);
				const tab = l.active!;
				const sid = tab.sessionId;
				const loaded = cdp.waitFor((e) => e.method === "Page.loadEventFired" && e.sessionId === sid, NAVIGATE_MS);
				const idle = cdp.waitFor((e) => e.method === "Page.lifecycleEvent" && e.sessionId === sid && isObj(e.params) && e.params.name === "networkIdle", NAVIGATE_MS + SETTLE_MS);
				const dialog = cdp.waitFor((e) => e.method === "Page.javascriptDialogOpening" && e.sessionId === sid, NAVIGATE_MS);
				const navMs = this.opts.navigateMs ?? NAVIGATE_MS;
				l.navigating++;
				try {
					const nav = await this.owned(tab, () =>
						cdp.send("Page.navigate", { url }, sid, navMs).catch((e: Error) => {
							throw e.message === "Page.navigate timed out" ? new NavigateTimeout(e.message) : e;
						}),
					);
					// The input a page had is gone once this navigation's own document commits (it may have committed already).
					if (isObj(nav) && typeof nav.loaderId === "string" && !nav.errorText) tab.lastLoader === nav.loaderId ? (tab.touched = false) : (tab.opening = nav.loaderId);
					if (isObj(nav) && typeof nav.errorText === "string" && nav.errorText) return { ok: false, text: `${this.notOpened(l, url, nav.errorText)}${this.footer(l)}` };
					let slow = "";
					try {
						// A dialog the page raises while it loads holds the load event back, and the page cannot be read until it is dealt with.
						await Promise.race([loaded, dialog]);
						await Promise.all(l.quiets.splice(0));
						if (tab.dialog) return { ok: true, text: this.dialogText(tab) + this.notes(l) + this.footer(l) };
						await Promise.race([idle.catch(() => {}), dialog.catch(() => {}), wait(SETTLE_MS)]);
						await Promise.all(l.quiets.splice(0));
						if (tab.dialog) return { ok: true, text: this.dialogText(tab) + this.notes(l) + this.footer(l) };
					} catch {
						slow = `\n[browser] The page was still loading after ${NAVIGATE_MS / 1000} s; this is what it shows.`;
					}
					await this.gather(l);
					return { ok: true, text: this.cut(l, 0) + slow + this.notes(l) + this.footer(l) };
				} finally {
					l.navigating--;
				}
			}),
		);
	}

	/** What the page did that the persona should hear of, once: a download, a page that was closed. */
	private notes(l: Live): string {
		this.stopNotes(l);
		return l.notes.splice(0).map((n) => `\n${n}`).join("");
	}

	/** What the veto stopped that no step result has told: a note, in the next result of any kind. */
	private stopNotes(l: Live): void {
		const all = l.stops.splice(0);
		if (l.formStop && !all.includes(l.formStop)) all.unshift(l.formStop);
		l.formStop = undefined;
		for (const s of all) if (l.notes.length < 5) l.notes.push(noteSentence(this.opts.owner, s.kind, s.method, s.at));
	}

	/**
	 * Silences a page that raises dialogs without end: the one it holds is dismissed, then the tab is closed when a page opened it,
	 * or sent to a blank page. Every dialog it raises on the way is dismissed at once (`event`). `say` puts the sentence for the persona
	 * among the notes of the next result.
	 */
	private async quiet(l: Live, tab: Tab, say: boolean): Promise<void> {
		if (tab.quieting) return;
		tab.quieting = true;
		// Answering its dialogs is input to the page.
		tab.touched = true;
		const cdp = l.cdp!;
		try {
			if (say && l.notes.length < 5) l.notes.push("[browser] The page kept opening dialogs, so it was closed.");
			tab.dialog = undefined;
			await cdp.send("Page.handleJavaScriptDialog", { accept: false }, tab.sessionId, 2000).catch(() => {});
			if (tab.popup) await this.drop(l, tab);
			else {
				// A blank page ends the page's timers. A navigation can stay stuck behind a dialog the page raised while it was being replaced (measured: "Not attached to an active page" to the dismissal, then no commit); then the tab is replaced by a new one.
				let blank = false;
				for (let i = 0; i < 3 && !blank && !l.closed; i++) {
					await cdp.send("Page.handleJavaScriptDialog", { accept: false }, tab.sessionId, 500).catch(() => {});
					await this.owned(tab, () => cdp.send("Page.navigate", { url: "about:blank" }, tab.sessionId, 600).catch(() => {}));
					await wait(50);
					blank = (await this.targetUrl(l, tab).catch(() => "")) === "about:blank";
				}
				if (!blank && !l.closed) await this.replace(l, tab);
			}
		} finally {
			tab.quieting = false;
			tab.dialog = undefined;
			tab.started = false;
			l.dialogRun = 0;
			l.stepDialogs = 0;
		}
	}

	/** A new blank tab in place of this one, which is closed; it is the active tab when this one was. */
	private async replace(l: Live, tab: Tab): Promise<void> {
		const id = await this.create(l, 5000).catch(() => undefined);
		if (id === undefined) return void (await this.drop(l, tab));
		try {
			const fresh = await this.tabFor(l, id);
			if (l.active === tab) this.activate(l, fresh);
			l.fresh.push(fresh);
		} catch {}
		await this.drop(l, tab);
	}

	/** Closes a tab and waits for it to be gone (at most 3 s). Its dialogs are dismissed on the way (it is being silenced), so none is left holding the renderer every tab shares. */
	private async drop(l: Live, tab: Tab): Promise<void> {
		tab.quieting = true;
		await l.cdp!.send("Target.closeTarget", { targetId: tab.targetId }, undefined, 3000).catch(() => {});
		for (let i = 0; i < 60 && l.tabs.includes(tab) && !l.closed; i++) await wait(50);
		l.tabs = l.tabs.filter((t) => t !== tab);
		if (l.active === tab) this.leaveActive(l);
	}

	/** Before an open: a dialog held on any tab is dismissed and its page sent away, since the persona is leaving it. */
	private async leave(l: Live): Promise<void> {
		for (const t of l.tabs.filter((x) => x.dialog)) await this.quiet(l, t, false);
	}

	/** One step at a time in a run's browser: a persona's calls can overlap, a page's state cannot. */
	private locked<T>(runId: string, fn: () => Promise<T>): Promise<T> {
		const begin = async () => {
			const l = this.live.get(runId);
			// A page that was being silenced by the last step's end, or between steps, is quiet before this one begins.
			if (l) await Promise.all(l.quiets.splice(0));
			if (l) {
				l.stepDialogs = 0;
				// What the veto stopped between steps is told now, and the link of the last step is no longer expected.
				this.stopNotes(l);
				l.expect = undefined;
				l.stepRoute = undefined;
				l.grant = undefined;
				l.sentForm = undefined;
				l.checkedLine = undefined;
				l.lastStop = undefined;
			}
			return fn();
		};
		const run = (this.locks.get(runId) ?? Promise.resolve()).then(begin, begin);
		this.locks.set(runId, run.catch(() => {}));
		return run;
	}

	/** A browser whose tabs are all gone gets a new one, so open still works. */
	private async reopen(l: Live): Promise<void> {
		this.activate(l, await this.tabFor(l, await this.create(l)));
	}

	/** The sentence for a dialog some tab holds: the page's own question when it is the active tab's, else the tab's name. A dialog pauses the renderer every tab of the browser shares, so a held one on any tab stops the page commands of all of them. */
	private held(l: Live): string | undefined {
		const t = l.active?.dialog ? l.active : l.tabs.find((x) => x.dialog);
		if (!t?.dialog) return undefined;
		return t === l.active ? this.S.dialogOpen(t.dialog.type, t.dialog.message) : this.S.dialogElsewhere(t.id);
	}

	/** Refuses when any tab holds a dialog: until it is dealt with the pages answer nothing. */
	private noDialog(l: Live): void {
		const h = this.held(l);
		if (h) throw new Refused(h);
	}

	/** The line for a step that ended with a dialog held: the page's own on the active tab, else the other tab's, which holds this tab's page too. */
	private heldLine(l: Live): string | undefined {
		const now = l.active;
		const other = l.tabs.find((x) => x !== now && x.dialog);
		if (now?.dialog) return this.dialogText(now);
		if (other) return `[browser] Tab ${other.id} has a dialog open, which holds this tab's page too. Use tab_switch to go to it, then accept_dialog or dismiss_dialog.`;
		return undefined;
	}

	/** What the persona reads when a step ended with a dialog open. */
	private dialogText(tab: Tab): string {
		const d = tab.dialog!;
		return `[browser] The page opened a dialog (${oneLine(d.type, 20)}): “${oneLine(d.message, 300)}”. Use accept_dialog or dismiss_dialog; nothing else works until then.`;
	}

	/** What the proxy counted so far, by its own key. */
	private counts(l: Live): Map<string, number> {
		return new Map(l.egress.refused().map((x) => [`${x.why} ${x.target}`, x.count]));
	}

	/** What the proxy counted since this run's last open began. */
	private fresh(l: Live): Refusal[] {
		return l.egress
			.refused()
			.map((x) => ({ ...x, count: x.count - (l.base.get(`${x.why} ${x.target}`) ?? 0) }))
			.filter((x) => x.count > 0);
	}

	/** A failed navigation in words the persona can act on. Chromium gives one code (ERR_TUNNEL_CONNECTION_FAILED) for a name that does not exist and for one the proxy refused, so the proxy's own counts say which. */
	private notOpened(l: Live, url: string, code: string): string {
		let host = "";
		try {
			host = new URL(url).hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
		} catch {}
		const shown = escapeControls(host.slice(0, 100));
		const named = (why: Refusal["why"]) => this.fresh(l).some((x) => x.why === why && x.target.slice(0, x.target.lastIndexOf(":")).replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase() === host);
		if (code === "net::ERR_ABORTED") return "Not opened: that URL is a file to download, which the browser does not fetch.";
		if (host && named("address")) return `Not opened: ${shown} is not a public address.`;
		if (host && named("lookup")) return `Not opened: no site answers at ${shown}.`;
		// The code comes from the guest: only a Chromium code is shown, so it cannot carry a line break or a marker.
		return `Not opened: ${/^net::ERR_[A-Z0-9_]{1,80}$/.test(code) ? code : "an error the browser did not name"}.`;
	}

	/** The page again (`from` undefined), or the text of the last read onward from a cut. */
	async read(runId: string, from?: number, signal?: AbortSignal): Promise<Page> {
		return this.guarded(runId, signal, () =>
			this.locked(runId, async () => {
				const l = this.alive(runId);
				this.noDialog(l);
				if ((from === undefined || l.page === undefined) && !l.active) throw new Refused(this.S.noTabs);
				if (from === undefined || l.page === undefined) return { ok: true, text: (await this.gather(l), this.cut(l, 0)) + this.notes(l) + this.footer(l) };
				return { ok: true, text: this.cut(l, from) + this.notes(l) + this.footer(l) };
			}),
		);
	}

	/** The run's browser for read and screenshot: no page when none was ever started, the one stopped sentence when it is gone. */
	private alive(runId: string): Live {
		const l = this.live.get(runId);
		if (!l) throw new Refused(this.closing.has(runId) ? BROWSER_STOPPED : NO_PAGE);
		if (l.closed || !l.cdp || l.failed) throw new Refused(BROWSER_STOPPED);
		return l;
	}

	/** Whether this run's browser started and has since stopped. */
	stopped(runId: string): boolean {
		return this.closing.has(runId);
	}

	/** The viewport as PNG bytes, at most 5 MB. */
	async screenshot(runId: string, signal?: AbortSignal): Promise<{ png: Buffer; footer: string }> {
		return this.guarded(runId, signal, () =>
			this.locked(runId, async () => {
				const l = this.alive(runId);
				this.noDialog(l);
				if (!l.active) throw new Refused(this.S.noTabs);
				const r = await l.cdp!.send("Page.captureScreenshot", { format: "png" }, l.sessionId, 30_000);
				if (!isObj(r) || typeof r.data !== "string" || r.data.length > Math.ceil((MAX_PNG * 4) / 3) + 8) throw new Refused("The screenshot is too large.");
				const png = Buffer.from(r.data, "base64");
				if (png.length > MAX_PNG || png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw new Refused("The browser did not return a PNG.");
				return { png, footer: this.footer(l) };
			}),
		);
	}

	/**
	 * Runs `fn`; an abort closes the browser. A failure that is not ours to word (a step that timed out or the guest answered
	 * wrongly) is not taken for a dead browser: a site that accepts a connection and never answers times a navigation out, and a
	 * page that redirects while it is read is a protocol error. The browser is asked `Browser.getVersion` and the page's session a
	 * constant (`Runtime.evaluate`), since a wedged browser can answer the first while the page's commands hang. When either does
	 * not answer, it is closed and the run told "The browser stopped.": a browser that has wedged costs one deadline, not one for
	 * every call. When both answer, the failure is the site's or the page's: a navigation that timed out says so and counts for
	 * nothing, any other failure says the page did not answer and counts, and the second in a row closes the browser (a wedged one
	 * sometimes still answers both). The count starts again only after a command to the page's session was answered: a read served
	 * from what was cached makes none.
	 */
	private async guarded<T>(runId: string, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
		const abort = () => void this.close(runId);
		signal?.addEventListener("abort", abort, { once: true });
		try {
			if (signal?.aborted) throw new Refused("Stopped.");
			const trips = this.live.get(runId)?.cdp?.pageAnswers ?? 0;
			const done = await fn();
			const l = this.live.get(runId);
			if (l?.cdp && l.cdp.pageAnswers > trips) l.misses = 0;
			// A step that ended with no dialog held and none raised in it ends a run of dialogs.
			if (l && l.stepDialogs === 0 && !this.held(l)) l.dialogRun = 0;
			return done;
		} catch (err) {
			if (err instanceof Refused) throw err;
			const l = this.live.get(runId);
			// A dialog that opened in the middle of the step holds the page's answers back, and so the probes' too: it is the page's condition, not a wedge.
			const held = l && !l.closed ? this.held(l) : undefined;
			if (held) throw new Refused(err instanceof FormGone ? this.S.formWentDialog(err.went, l && !l.active?.dialog ? l.tabs.find((x) => x.dialog)?.id : undefined) : held);
			const why = escapeControls((err as Error).message);
			if (l && !l.closed && l.cdp) {
				if (await this.answers(l)) {
					const slow = err instanceof NavigateTimeout || (err instanceof FormGone && err.slow);
					if (!slow) l.misses++;
					if (slow || l.misses < 2) {
						this.log(`WARN browser ${runId}: ${flat(why)}; the browser still answers`);
						throw new Refused(err instanceof FormGone ? err.sentence(this.opts.owner) : err instanceof NavigateTimeout ? `${err.verb}: the site did not answer in ${(err.ms ?? this.opts.navigateMs ?? NAVIGATE_MS) / 1000} s.` : "The page did not answer; the browser is still open. Try again or open another page.");
					}
				}
			}
			this.log(`WARN browser ${runId}: ${flat(why)}; closed`);
			void this.close(runId);
			throw new Refused(err instanceof FormGone ? err.closed(this.opts.owner) : BROWSER_STOPPED);
		} finally {
			signal?.removeEventListener("abort", abort);
		}
	}

	/** Whether DevTools answers a command, and the page's session answers a constant, each within a few seconds (asked together). */
	private async answers(l: Live): Promise<boolean> {
		const ms = this.opts.probeMs ?? 4000;
		const browser = async () => {
			try {
				const v = await l.cdp!.send("Browser.getVersion", {}, undefined, ms);
				return isObj(v) && typeof v.product === "string";
			} catch {
				return false;
			}
		};
		// A browser that failed before its page existed has no session to ask.
		const page = async () => {
			if (!l.sessionId) return true;
			try {
				return isObj(await l.cdp!.send("Runtime.evaluate", { expression: "0", returnByValue: true }, l.sessionId, ms));
			} catch {
				return false;
			}
		};
		const [b, p] = await Promise.all([browser(), page()]);
		return b && p;
	}

	/** A command about the page's frame: a protocol error (the frame went between two commands, or has no world) is the page's condition and a refusal; a timeout is for `guarded`. */
	private async readable<T>(p: Promise<T>, sentence: string = this.S.unreadable): Promise<T> {
		try {
			return await p;
		} catch (err) {
			if (isTimeout(err) || err instanceof Refused) throw err;
			throw new Refused(sentence);
		}
	}

	/** A command run in a world the page has since replaced (it navigated or reloaded between the world and the call: measured, "Cannot find context with specified id") is the page's condition and a refusal. Any other failure is not known to be, and goes on to `guarded`. */
	private async replaced<T>(p: Promise<T>): Promise<T> {
		try {
			return await p;
		} catch (err) {
			if (PAGE_REPLACED.test((err as Error).message)) throw new Refused(this.S.unreadable);
			throw err;
		}
	}

	/** The page as the persona reads it, from the guest: every string escaped, every size bounded here. */
	private async gather(l: Live): Promise<string> {
		const cdp = l.cdp!;
		const world = await this.readable(cdp.send("Page.createIsolatedWorld", { frameId: l.targetId, worldName: "bots" }, l.sessionId));
		if (!isObj(world) || typeof world.executionContextId !== "number") throw new Refused(this.S.unreadable);
		// A page that was replaced between the world and this call has no such context: the page's condition, not a failed command.
		const r = await this.replaced(cdp.send("Runtime.evaluate", { contextId: world.executionContextId, expression: GATHER, returnByValue: true }, l.sessionId));
		const value = isObj(r) && isObj(r.result) ? r.result.value : undefined;
		if (typeof value !== "string" || value.length > 2_000_000) throw new Refused(this.S.unreadable);
		let p: unknown;
		try {
			p = JSON.parse(value);
		} catch {
			throw new Refused(this.S.unreadable);
		}
		if (!isObj(p)) throw new Refused(this.S.unreadable);
		// Page text that carries [browser] would pass for the runtime's: it is made (browser) here, in every string.
		// Well-formed first: the model provider strips a lone surrogate, which could join two halves of the marker's neighbours.
		const s = (v: unknown, max: number) => defang(escapeControls(typeof v === "string" ? v.slice(0, max).toWellFormed() : ""));
		const title = oneLine(p.title, 300);
		l.headerLine = `[browser] ${title ? `“${title}”` : "(no title)"} — ${s(p.url, 2000)}`;
		const links = (Array.isArray(p.links) ? p.links : [])
			.slice(0, 200)
			.flatMap((x) => (Array.isArray(x) && typeof x[1] === "string" && /^https?:\/\//i.test(x[1]) ? [`${s(x[0], 100)} — ${s(x[1], 1000)}`] : []))
			.map((line, i) => `[${i + 1}] ${line}`);
		const text = s(p.text, 200_000).trim();
		l.textLen = text.length;
		l.linkCount = links.length;
		l.page = `${text}${links.length ? `\n\n[browser] Links:\n${links.join("\n")}` : ""}`;
		return l.page;
	}

	/** The page as a list of its parts with refs, or the last one from `from` onward. */
	async snapshot(runId: string, from?: number, signal?: AbortSignal): Promise<Page> {
		return this.guarded(runId, signal, () =>
			this.locked(runId, async () => {
				const l = this.alive(runId);
				this.noDialog(l);
				if ((from === undefined || l.snap === undefined) && !l.active) throw new Refused(this.S.noTabs);
				if (from === undefined || l.snap === undefined) await this.takeSnapshot(l);
				return { ok: true, text: `${l.snapHeader}\n${cutLines(l.snap!, from ?? 0, SNAPSHOT_CHARS, "snapshot")}${this.notes(l)}${this.footer(l)}` };
			}),
		);
	}

	/**
	 * The page's parts, from the guest, in one budget of SNAPSHOT_MS. Each frame of `Page.getFrameTree` is counted in its own
	 * isolated world first: below AX_ELEMENT_LIMIT elements its tree is asked for, above that (the tree of a page of 21,000
	 * elements is 21 MB, and a message over the cap kills the browser) the main frame is walked in the page instead and a child
	 * frame is left out. A child frame that fails is left out with its URL; one that times out is a page that does not answer.
	 */
	private async takeSnapshot(l: Live): Promise<void> {
		const cdp = l.cdp!;
		const sid = l.sessionId!;
		const end = Date.now() + SNAPSHOT_MS;
		const left = () => {
			const ms = end - Date.now();
			if (ms <= 0) throw new Error("snapshot timed out");
			return ms;
		};
		const tree = parseFrameTree(await cdp.send("Page.getFrameTree", {}, sid, left()));
		if (!tree.length) throw new Refused(this.S.unreadable);
		const lines: string[] = [];
		const budget = { left: SNAPSHOT_TEXT_MAX, cut: false };
		const tabId = l.active?.id ?? "t1";
		let title = "";
		let note = "";
		for (const [i, f] of tree.entries()) {
			if (budget.cut) break;
			const ctx = { tab: tabId, frameId: f.id, loaderId: f.loaderId, refs: l.refs };
			try {
				const world = await this.readable(cdp.send("Page.createIsolatedWorld", { frameId: f.id, worldName: "bots" }, sid, left()));
				if (!isObj(world) || typeof world.executionContextId !== "number") throw new Refused(this.S.unreadable);
				const context = world.executionContextId;
				const counted = await this.replaced(cdp.send("Runtime.callFunctionOn", { functionDeclaration: COUNT_FN, executionContextId: context, returnByValue: true }, sid, left()));
				const c = (() => {
					try {
						const v = isObj(counted) && isObj(counted.result) ? counted.result.value : undefined;
						return typeof v === "string" && v.length < 1000 ? (JSON.parse(v) as unknown) : undefined;
					} catch {
						return undefined;
					}
				})();
				if (!isObj(c) || typeof c.n !== "number" || typeof c.extra !== "number") throw new Refused(this.S.unreadable);
				if (i === 0) title = oneLine(c.title, 300);
				const at = i === 0 ? 0 : 1;
				if (i > 0) lines.push(frameLine(f.url));
				if (c.n < AX_ELEMENT_LIMIT && c.extra <= AX_EXTRA_BUDGET) {
					lines.push(...frameLines(parseAx(await this.replaced(cdp.send("Accessibility.getFullAXTree", { frameId: f.id }, sid, left()))), ctx, at, budget));
				} else if (i === 0) {
					note = c.n >= AX_ELEMENT_LIMIT ? `\n[browser] This page has ${c.n} elements: it is shown as an outline, and what is inside its frames is not listed.` : `\n[browser] This page holds more than ${AX_EXTRA_BUDGET / 1024 / 1024} MB of text and labels: it is shown as an outline, and what is inside its frames is not listed.`;
					lines.push(...(await this.walkFrame(l, context, ctx, left, budget)));
				} else lines[lines.length - 1] = frameLine(f.url, "too large");
			} catch (err) {
				// A frame that is gone, blank or an error page is left out; a page that does not answer is not a reason to say less.
				if (i === 0 || /timed out$|connection closed|^closed$/.test((err as Error).message)) throw err;
				if (lines.length && lines[lines.length - 1] === frameLine(f.url)) lines[lines.length - 1] = frameLine(f.url, "not available");
				else lines.push(frameLine(f.url, "not available"));
			}
		}
		if (budget.cut) lines.push("[browser] The snapshot stops here; the page goes on.");
if (l.refs.full) note += "\n[browser] This run has used all its refs: controls listed from here on have none.";
l.snapHeader = `[browser] ${title ? `“${title}”` : "(no title)"} — ${oneLine(tree[0].url, 2000)}${note}`;
		l.snap = lines.join("\n");
	}

	/** The outline of a page too large for its tree: the walk's lines, with the backend ids of the controls it kept learned through their object handles. */
	private async walkFrame(l: Live, context: number, ctx: { tab: string; frameId: string; loaderId: string; refs: Refs }, left: () => number, budget: Budget): Promise<string[]> {
		const cdp = l.cdp!;
		const sid = l.sessionId!;
		const walked = await this.replaced(cdp.send("Runtime.callFunctionOn", { functionDeclaration: WALK_FN, arguments: [{ value: MAX_WALK_REFS }], executionContextId: context, returnByValue: true }, sid, left()));
		const walk = parseWalk(isObj(walked) && isObj(walked.result) ? walked.result.value : undefined);
		const backends = new Map<number, number>();
		if (walk.lines.some((x) => x.el >= 0)) {
			const group = "bots-walk";
			try {
				const els = await cdp.send("Runtime.callFunctionOn", { functionDeclaration: WALK_ELS_FN, executionContextId: context, returnByValue: false, objectGroup: group }, sid, left());
				const id = isObj(els) && isObj(els.result) && typeof els.result.objectId === "string" ? els.result.objectId : undefined;
				const props = id ? await cdp.send("Runtime.getProperties", { objectId: id, ownProperties: true }, sid, left()) : undefined;
				const items = isObj(props) && Array.isArray(props.result) ? props.result : [];
				await Promise.all(
					items.slice(0, MAX_WALK_REFS + 2).map(async (p) => {
						if (!isObj(p) || typeof p.name !== "string" || !/^\d{1,4}$/.test(p.name) || !isObj(p.value) || typeof p.value.objectId !== "string") return;
						const d = await cdp.send("DOM.describeNode", { objectId: p.value.objectId }, sid, left()).catch((e: Error) => {
							if (/timed out$|connection closed|^closed$/.test(e.message)) throw e;
							return undefined;
						});
						if (isObj(d) && isObj(d.node) && typeof d.node.backendNodeId === "number") backends.set(Number(p.name), d.node.backendNodeId);
					}),
				);
			} finally {
				await cdp.send("Runtime.releaseObjectGroup", { objectGroup: group }, sid, 2000).catch(() => {});
			}
		}
		const out = walkLines(walk.lines, backends, ctx, budget);
		if (walk.cut) out.push("[browser] The outline stops here; the page goes on.");
		return out;
	}

	/** At most 16 KB of the last page from `from`, with the cut marked; the header comes first. */
	private cut(l: Live, from: number): string {
		const full = l.page ?? "";
		let start = Math.min(Math.max(0, Math.trunc(from)), full.length);
		// Not between the halves of a surrogate pair: a lone half would be stripped later.
		if (start > 0 && start < full.length && /[\uDC00-\uDFFF]/.test(full[start]) && /[\uD800-\uDBFF]/.test(full[start - 1])) start--;
		const body = truncateBytes(full.slice(start), PAGE_BYTES);
		const end = start + body.length;
		// The links come after all the text: a cut inside the text says so, so the first open does not look as if there were none.
		const linksLater = l.linkCount && end <= (l.textLen ?? 0) ? `; the page's ${l.linkCount} link${l.linkCount === 1 ? "" : "s"} come${l.linkCount === 1 ? "s" : ""} after the text` : "";
		const more = end < full.length ? `\n[browser] Cut at ${end} of ${full.length} characters${linksLater}. Call browser read with from=${end} for the rest.` : "";
		return `${l.headerLine ?? "[browser]"}\n${start ? `[browser] From character ${start}.\n` : ""}${body}${more}`;
	}

	/** What the proxy refused since this run's last open, from its own counts, never from the guest: at most 10 lines, each with its reason. */
	private footer(l: Live): string {
		const r = this.fresh(l).filter((x) => x.why !== "lookup");
		const lines = r.slice(0, 10).map((x) => `\n[browser] refused: ${escapeControls(x.target.slice(0, 100))} (${REASONS[x.why as keyof typeof REASONS]}, ${x.count} request${x.count === 1 ? "" : "s"})`);
		if (r.length > 10) lines.push(`\n[browser] and ${r.length - 10} more refused.`);
		if (r.some((x) => x.why === "http" || x.why === "port")) lines.push("\n[browser] Plain http and ports other than 443 are refused; only https on 443 goes out.");
		if (l.egress.capped()) lines.push(`\n[browser] The ${MAX_BYTES / 1024 / 1024} MB limit for this run was reached and the connections were cut.`);
		return lines.join("");
	}

	/**
	 * What `browser setup` checks with a real container: it starts, DevTools answers, a page that names this Mac is refused by
	 * the proxy, the guest has no interface but lo and no direct route out, and the address guard refuses a name that resolves to
	 * loopback. Returns Chromium's version; throws with what failed (SmokeUnsafe for the checks that keep a page off this Mac).
	 * The container is closed either way.
	 */
	async smoke(): Promise<string> {
		const runId = `setup-${ulid()}`;
		try {
			const page = await this.open(runId, "setup", "https://localhost/", undefined, SMOKE_START_MS);
			const l = this.live.get(runId);
			const v = await l?.cdp?.send("Browser.getVersion");
			if (!l || !isObj(v) || typeof v.product !== "string") throw new Error("DevTools did not answer Browser.getVersion");
			if (!/\[browser\] refused: localhost:443 /.test(page.text)) throw new SmokeUnsafe("a connection to a name that is this Mac was not refused");
			const guest = await this.run(["exec", l.name, "sh", "-c", GUEST_CHECK], 20_000);
			const lines = guest.out.split("\n").map((x) => x.trim()).filter(Boolean);
			const nets = lines.filter((x) => x.startsWith("IF ")).map((x) => x.slice(3));
			if (!guest.ok || !nets.length) throw new SmokeUnsafe("the guest's network could not be checked");
			if (nets.join(",") !== "lo") throw new SmokeUnsafe(`the guest has a network interface besides lo (${escapeControls(nets.join(", ").slice(0, 100))})`);
			const route = judgeDirect(lines);
			if (route) throw new SmokeUnsafe(route);
			if (!(await guardRefusesLoopbackName())) throw new SmokeUnsafe("the address guard let a name that resolves to loopback through");
			return v.product.slice(0, 60);
		} finally {
			await this.close(runId);
		}
	}

	// ---- steps on the page ----

	/**
	 * One step on the page: by a ref from the latest snapshot, a key, or the browser's tabs, history and dialogs. A step that
	 * only reads or prepares runs at once; one the checker would be asked about is refused until the checker is built (1a.3),
	 * with nothing pressed. Expected conditions of a page (the node gone, covered, a wait that ran out) are refusals that leave the
	 * browser as it is; anything else is the page not answering, which `guarded` weighs.
	 */
	async act(runId: string, a: Action, signal?: AbortSignal, judge?: Judge): Promise<Page> {
		const x: Ctx = { signal, ...(judge ? { judge } : {}) };
		return this.guarded(runId, signal, () =>
			this.locked(runId, async () => {
				const l = this.alive(runId);
				const tabbing = ["tab_list", "tab_switch", "accept_dialog", "dismiss_dialog"].includes(a.action);
				if (!tabbing) this.noDialog(l);
				if (INPUT_STEPS.includes(a.action) && l.stoppedSteps >= MAX_STOPPED_STEPS) throw new Refused(capSentence(this.opts.owner));
				if (a.action === "tab_list") return this.tabList(l);
				if (a.action === "tab_switch") return this.tabSwitch(l, a.tab);
				if (!l.active) throw new Refused(this.S.noTabs);
				const tab = l.active;
				this.base(l);
				switch (a.action) {
					case "click":
					case "check":
					case "uncheck":
					case "hover":
						return this.press(l, tab, a, x);
					case "fill":
					case "type":
						return this.fill(l, tab, a, x);
					case "select":
						return this.choose(l, tab, a, x);
					case "press":
						return this.key(l, tab, a, x);
					case "scroll":
						return this.scroll(l, tab, a);
					case "back":
					case "forward":
					case "reload":
						return this.history(l, tab, a.action);
					case "wait":
						return this.waitFor(l, tab, a);
					case "accept_dialog":
					case "dismiss_dialog":
						return this.answer(l, tab, a, x);
					default:
						throw new Refused("Not run: that action is not one of the browser's.");
				}
			}),
		);
	}

	/** The egress counts a step's footer reports from. */
	private base(l: Live): void {
		l.base = this.counts(l);
	}

	/** One command to the tab's page. A dialog held on any tab, or one that opens while the command waits, ends the wait at once with the sentence for it: the page answers nothing behind a dialog, so waiting would only run out a deadline. */
	private send(l: Live, tab: Tab, method: string, params: object = {}, ms = this.opts.callMs ?? CALL_MS): Promise<unknown> {
		// Nothing is sent to a page that cannot answer.
		const early = this.held(l);
		if (early) return Promise.reject(new Refused(early));
		const p = l.cdp!.send(method, params, tab.sessionId, ms);
		p.catch(() => {});
		return new Promise((resolve, reject) => {
			const off = l.cdp!.on((e) => {
				// After `event`, which stored the dialog.
				if (e.method === "Page.javascriptDialogOpening")
					queueMicrotask(() => {
						const h = this.held(l);
						if (h) (off(), reject(new Refused(h)));
					});
			});
			p.then(
				(v) => (off(), resolve(v)),
				(err) => (off(), reject(err)),
			);
		});
	}

	/** One command to the tab's page that is sent whatever dialog is held (the answer to the dialog, a release of the button). */
	private sendRaw(l: Live, tab: Tab, method: string, params: object = {}, ms = this.opts.callMs ?? CALL_MS): Promise<unknown> {
		if (method.startsWith("Input.") || method === "Page.handleJavaScriptDialog") tab.touched = true;
		return l.cdp!.send(method, params, tab.sessionId, ms);
	}

	/** Runs a command about a node and turns a protocol error (the node is gone) into the persona's sentence; a timeout is the page's and goes on. */
	private async node<T>(p: Promise<T>, sentence: string): Promise<T> {
		try {
			return await p;
		} catch (err) {
			if (isTimeout(err) || err instanceof Refused) throw err;
			throw new Refused(sentence);
		}
	}

	/** The ref's node as an object of this frame's isolated world, or the sentence for why it cannot be had. */
	private async target(l: Live, tab: Tab, ref: unknown): Promise<{ ref: string; info: RefInfo; context: number; objectId: string }> {
		if (typeof ref !== "string" || !/^e[0-9]{1,6}$/.test(ref)) throw new Refused(this.S.noRef(typeof ref === "string" ? oneLine(ref, 20) : "ref"));
		const info = l.refs.get(ref);
		if (!info) throw new Refused(this.S.noRef(ref));
		if (info.tab !== tab.id) throw new Refused(this.S.otherTab(ref, info.tab));
		const frames = parseFrameTree(await this.send(l, tab, "Page.getFrameTree"));
		const f = frames.find((x) => x.id === info.frameId);
		if (!f || f.loaderId !== info.loaderId) throw new Refused(this.S.gone(ref));
		const context = await this.world(l, tab, f.id, this.S.gone(ref));
		const r = await this.node(this.send(l, tab, "DOM.resolveNode", { backendNodeId: info.backend, executionContextId: context }), this.S.removed(ref));
		const objectId = isObj(r) && isObj(r.object) && typeof r.object.objectId === "string" ? r.object.objectId : undefined;
		if (!objectId) throw new Refused(this.S.removed(ref));
		return { ref, info, context, objectId };
	}

	/** The frame's isolated world. A frame that went since the last command, or has no world, is the page's condition: `sentence` says so. */
	private async world(l: Live, tab: Tab, frameId: string, sentence: string = this.S.unreadable): Promise<number> {
		const w = await this.readable(this.send(l, tab, "Page.createIsolatedWorld", { frameId, worldName: "bots" }), sentence);
		if (!isObj(w) || typeof w.executionContextId !== "number") throw new Refused(sentence);
		return w.executionContextId;
	}

	/** What a press, a key or text at this node would do, read in the page's isolated world. `target` is the ref's node when `objectId` is the node the pointer hit. */
	private async facts(l: Live, tab: Tab, ref: string, objectId: string, target?: string, hitMode = false): Promise<Facts> {
		const r = await this.node(this.send(l, tab, "Runtime.callFunctionOn", { objectId, functionDeclaration: INSPECT_FN, arguments: [target ? { objectId: target } : {}, { value: hitMode }], returnByValue: true }), this.S.removed(ref));
		const f = parseFacts(isObj(r) && isObj(r.result) ? r.result.value : undefined);
		if (!f) throw new Refused(this.S.removed(ref));
		return f;
	}

	/** One input command with the dialog race: a handler that opens a dialog holds the answer back until the dialog is handled, so a second after sending it the step goes on, or at the dialog's event. */
	private async input(l: Live, tab: Tab, method: string, params: object): Promise<void> {
		const cdp = l.cdp!;
		tab.touched = true;
		// A dialog on any tab: the renderer is shared, so the answer waits behind it whichever tab raised it.
		const opened = cdp.waitFor((e) => e.method === "Page.javascriptDialogOpening", DIALOG_RACE_MS);
		let err: Error | undefined;
		const sent = cdp.send(method, params, tab.sessionId, DIALOG_RACE_MS).then(
			() => {},
			(e: Error) => {
				if (!/timed out$/.test(e.message)) err = e;
			},
		);
		await Promise.race([sent, opened.then(() => {}, () => {})]);
		if (err) throw err;
	}

	private async urlOf(l: Live, tab: Tab): Promise<{ url: string; unreachable: boolean }> {
		const f = parseFrameTree(await this.send(l, tab, "Page.getFrameTree"))[0];
		return { url: f?.url ?? "", unreachable: f?.unreachable === true };
	}

	/** The answer of `p`, or undefined when a dialog is held, or opens on any tab, first: it pauses the renderer every tab shares, so the answer then never comes in time, and its failure is not the step's. */
	private async orDialog<T>(l: Live, p: Promise<T>): Promise<T | undefined> {
		p.catch(() => {});
		if (this.held(l)) return undefined;
		const opened = l.cdp!.waitFor((e) => e.method === "Page.javascriptDialogOpening", CALL_MS + 1000);
		opened.catch(() => {});
		const none = Symbol();
		const r = await Promise.race([p, opened.then(() => none, () => new Promise<never>(() => {}))]);
		if (r === none || this.held(l)) return undefined;
		return r as T;
	}

	/** The tab's URL as the browser has it, in one call that a held dialog does not stop (the page's own commands wait behind it). */
	private async targetUrl(l: Live, tab: Tab): Promise<string> {
		const r = await l.cdp!.send("Target.getTargetInfo", { targetId: tab.targetId }, undefined, CALL_MS);
		return isObj(r) && isObj(r.targetInfo) && typeof r.targetInfo.url === "string" ? r.targetInfo.url : "";
	}

	/** The tab's URL, once it has one: a new tab arrives with none. */
	private async tabUrl(l: Live, t: Tab): Promise<string> {
		let url = "";
		for (let i = 0; i < 20 && !l.closed; i++) {
			const r = await l.cdp!.send("Target.getTargetInfo", { targetId: t.targetId }, undefined, CALL_MS).catch(() => undefined);
			url = isObj(r) && isObj(r.targetInfo) && typeof r.targetInfo.url === "string" ? r.targetInfo.url : "";
			if (url && url !== "about:blank") break;
			await wait(50);
		}
		return oneLine(url, 300);
	}

	/** After a step: a navigation or a new tab it started is waited for (the first 500 ms for it to start, then its load and a short idle), and the result says what the page did. */
	private async settle(l: Live, tab: Tab): Promise<void> {
		const t0 = Date.now();
		while (Date.now() - t0 < 500 && !l.closed && !tab.started && !l.pending.length && !l.fresh.length && !l.stops.length && !this.held(l)) await wait(20);
		if (!tab.started || this.held(l)) return;
		const end = Date.now() + ACT_NAVIGATE_MS;
		while (tab.started && !tab.loaded && !this.held(l) && !l.closed && Date.now() < end) await wait(25);
		const idleEnd = Date.now() + SETTLE_MS;
		while (tab.loaded && !tab.idle && !this.held(l) && !l.closed && Date.now() < idleEnd) await wait(25);
	}

	/** The result of a step: its sentence, where the page went, a new tab or a download, a dialog or else the first part of a fresh snapshot. */
	private async finish(l: Live, tab: Tab, before: string, sentence: string, snapshot = true): Promise<Page> {
		await this.settle(l, tab);
		await Promise.all(l.pending.splice(0));
		await Promise.all(l.quiets.splice(0));
		// What the page tried to send because of this step (or while it ended) is the step's result: an error result with the stop first, then the usual lines.
		// A step with several stops tells a form's in preference; the others are notes on this same result.
		const all = l.stops.splice(0);
		const stop = l.formStop ?? all[0];
		l.formStop = undefined;
		for (const s of all) if (s !== stop && l.notes.length < 5) l.notes.push(noteSentence(this.opts.owner, s.kind, s.method, s.at));
		// Only a form counts toward the cap: a new tab or a history move that was stopped is told, and is not a page sending forms.
		if (stop && (stop.kind === "form" || stop.kind === "formTab" || stop.kind === "redirect")) l.stoppedSteps++;
		l.lastStop = stop?.kind;
		const lines: string[] = [];
		let went = "";
		let error = "";
		try {
			// A held dialog stops the page's own commands, the frame tree too (a wait of the whole deadline): the dialog's text is what the step reports, and a dialog that opens during the call ends the wait.
			const now = await this.orDialog(l, this.urlOf(l, tab));
			if (now?.url && now.url !== before) went = ` The page went to ${oneLine(now.url, 300)}.`;
			if (now?.unreachable) error = "[browser] The browser shows an error page here, not the page: a page that came from a submitted form is not sent again. Open the page with open instead.";
		} catch (err) {
			// A tab that went with the step has nothing to say; a page that does not answer is for `guarded`.
			if (isTimeout(err) && !this.held(l)) throw err;
		}
		lines.push(`[browser] ${sentence}${went}`);
		// What was checked, and what the browser let go because of it.
		if (l.checkedLine) lines.push(l.checkedLine);
		if (l.sentForm) lines.push(`[browser] The browser let the form go as it was checked: ${l.sentForm.method} to ${l.sentForm.at}.`);
		l.checkedLine = undefined;
		if (error) lines.push(error);
		for (const t of l.fresh.splice(0)) if (!t.stopped) lines.push(`[browser] A new tab opened: ${t.id} ${await this.tabUrl(l, t)}; it is the active tab now.`);
		if (l.skipped) {
			lines.push(`[browser] The page tried to open a new tab; this browser holds at most ${MAX_TABS}, so it was closed.`);
			l.skipped = 0;
		}
		lines.push(...l.notes.splice(0));
		const now = l.active;
		const held = this.heldLine(l);
		if (held) lines.push(held);
		else if (snapshot && now) lines.push(await this.after(l));
		return { ok: !stop, text: (stop ? `${stopSentence(this.opts.owner, stop.kind, youOf(sentence), stop.method, stop.at, stop.checked === true)}\n` : "") + lines.join("\n") + this.footer(l) };
	}

	/** The first part of a fresh snapshot. A step that has already happened is never hidden by a snapshot that fails. */
	private async after(l: Live): Promise<string> {
		try {
			// A dialog that opens while the page is read ends the read: the answers wait behind it.
			if ((await this.orDialog(l, this.takeSnapshot(l).then(() => true))) === undefined) return this.heldLine(l) ?? "[browser] The page did not answer for a snapshot. Take one to see where it is.";
			return `[browser] The page now, the first ${AFTER_ACTION_CHARS.toLocaleString("en-US")} characters of a snapshot (snapshot shows all):\n${cutLines(l.snap!, 0, AFTER_ACTION_CHARS, "snapshot")}`;
		} catch (err) {
			if (l.closed) throw err;
			return "[browser] The page did not answer for a snapshot. Take one to see where it is.";
		}
	}

	/** Where a pointer step lands: the node's centre after scrolling it into view, or its label's when it has no size or no opacity, and what is there. */
	private async aim(l: Live, tab: Tab, t: { ref: string; info: RefInfo; context: number; objectId: string }, verb: string, own: Facts): Promise<{ x: number; y: number; pageX: number; pageY: number }> {
		await this.send(l, tab, "DOM.scrollIntoViewIfNeeded", { backendNodeId: t.info.backend }).catch((e: Error) => {
			if (passes(e)) throw e;
		});
		const quad = async (backendNodeId: number) => {
			const r = await this.send(l, tab, "DOM.getContentQuads", { backendNodeId }).catch((e: Error) => {
				if (passes(e)) throw e;
				return undefined;
			});
			return isObj(r) && Array.isArray(r.quads) ? centre(r.quads[0]) : undefined;
		};
		let c = await quad(t.info.backend);
		const box = (own.tag === "input" && (own.type === "checkbox" || own.type === "radio"));
		if (box && (!c || own.invisible)) {
			const lab = await this.node(this.send(l, tab, "Runtime.callFunctionOn", { objectId: t.objectId, functionDeclaration: LABEL_FN, returnByValue: false }), this.S.removed(t.ref));
			const id = isObj(lab) && isObj(lab.result) && typeof lab.result.objectId === "string" ? lab.result.objectId : undefined;
			const d = id ? await this.send(l, tab, "DOM.describeNode", { objectId: id }).catch((e: Error) => (passes(e) ? Promise.reject(e) : undefined)) : undefined;
			const b = isObj(d) && isObj(d.node) && typeof d.node.backendNodeId === "number" ? d.node.backendNodeId : undefined;
			const lc = b !== undefined ? await quad(b) : undefined;
			if (lc) c = lc;
		}
		if (!c) throw new Refused(this.S.noSize(verb, t.ref));
		const m = await this.send(l, tab, "Page.getLayoutMetrics");
		const v = isObj(m) && isObj(m.cssVisualViewport) ? m.cssVisualViewport : {};
		const num = (n: unknown) => (typeof n === "number" && Number.isFinite(n) ? n : 0);
		return { x: c.x, y: c.y, pageX: num(v.pageX), pageY: num(v.pageY) };
	}

	/** The node at a point (document coordinates), or the sentence for a point the page shows nothing at. */
	private async hitAt(l: Live, tab: Tab, p: { x: number; y: number; pageX: number; pageY: number }, verb: string, ref: string): Promise<{ backendNodeId: number; frameId?: string }> {
		const r = await this.send(l, tab, "DOM.getNodeForLocation", { x: Math.round(p.x + p.pageX), y: Math.round(p.y + p.pageY), includeUserAgentShadowDOM: false, ignorePointerEventsNone: false }).catch((e: Error) => {
			if (passes(e)) throw e;
			throw new Refused(this.S.noSize(verb, ref));
		});
		if (!isObj(r) || typeof r.backendNodeId !== "number") throw new Refused(this.S.noSize(verb, ref));
		return { backendNodeId: r.backendNodeId, ...(typeof r.frameId === "string" ? { frameId: r.frameId } : {}) };
	}

	/** The button comes up past the edge of the viewport, with no wait: a page that holds a dialog answers nothing until it is handled. */
	private releaseAway(l: Live, tab: Tab): void {
		this.sendRaw(l, tab, "Input.dispatchMouseEvent", { type: "mouseMoved", ...OFF_VIEWPORT, button: "left", buttons: 1 }, DIALOG_RACE_MS).catch(() => {});
		this.sendRaw(l, tab, "Input.dispatchMouseEvent", { type: "mouseReleased", ...OFF_VIEWPORT, button: "left", clickCount: 1 }, DIALOG_RACE_MS).catch(() => {});
	}

	/** The form the element at `at` would send, read in the page's isolated world as the browser builds its entry list. */
	private async formRead(l: Live, tab: Tab, act: { at: string; target?: string }, ref: string): Promise<FormRead> {
		const r = await this.node(this.send(l, tab, "Runtime.callFunctionOn", { objectId: act.at, functionDeclaration: FORM_FN, arguments: [act.target ? { objectId: act.target } : {}, { value: true }], returnByValue: true }), this.S.removed(ref));
		const f = parseForm(isObj(r) && isObj(r.result) ? r.result.value : undefined);
		if (!f) throw new Refused(this.S.stale("something else is under the pointer"));
		return f;
	}

	/** A step that is not free and not a link goes into what the run has done: the checker sees it, and a read verdict is not accepted after it. */
	private enter(l: Live, key: string, field: string, value: string, page: string, name = "", chosen = false, optionValue?: string): void {
		let site = "";
		try {
			site = normHost(new URL(page).host);
		} catch {}
		l.entered.delete(key);
		l.entered.set(key, { site: oneLine(site, 100), field: oneLine(field, 80), value: value.slice(0, MAX_TEXT), ...(name ? { name } : {}), ...(chosen ? { chosen } : {}), ...(chosen && optionValue !== undefined ? { optionValue } : {}) });
		if (l.entered.size > MAX_ENTERED) l.entered.delete(l.entered.keys().next().value!);
	}

	/** How a checked step that was pressed ended, by what the browser did with its form: sent on to another site, stopped (only for a step that had a grant it did not use: a page can fire a form of its own after any step), or neither. */
	private ended(l: Live, granted: boolean): Outcome {
		if (l.lastStop === "redirect") return "redirect";
		return granted && l.sentForm === undefined && (l.lastStop === "form" || l.lastStop === "formTab") ? "stopped" : "done";
	}

	/** Runs the rest of a checked step and tells the judge how it ended. */
	private async gated(l: Live, c: Gated | undefined, fn: () => Promise<Page>): Promise<Page> {
		if (!c) return fn();
		l.checkedLine = c.line;
		let page: Page | undefined;
		try {
			page = await fn();
			return page;
		} finally {
			// A grant goes with its step, whatever its outcome.
			const granted = c.grant !== undefined;
			if (granted) l.grant = undefined;
			c.settle(page ? this.ended(l, granted) : "failed", granted && l.sentForm !== undefined);
		}
	}

	/**
	 * A step the checker would be asked about. Without a judge it is refused as before. With one: a form is read and refused before any
	 * call when the browser cannot check it (a key sends it, it is in a frame, the runtime's overrides: src/browser-trust.ts), the
	 * judge is asked, the page is read again and must be what the check saw (anything else is stale at once, nothing pressed), and a
	 * form gets a grant for exactly what was read. The step keeps the record of itself (`commit`) right before its input. Whatever goes
	 * wrong is a refusal that leaves the browser open: a judge that throws, a page that changed, a record that could not be written.
	 */
	private async gate(l: Live, tab: Tab, g: Gate, x: Ctx): Promise<Gated> {
		const { judge, signal } = x;
		const why = (w: string) => new Refused(this.S.notCovered(effectLine(g.effect, g.label, g.option), w));
		if (!judge) throw why(this.S.notBuilt);
		// A refusal before any call is still a decision: the line says which step and why. The page is not read yet for the first three, so their line has no site or page.
		const refusedEarly = (sentence: string): Refused => {
			const bare: CheckStep = { action: g.action, site: "", page: "", control: { role: g.role, label: g.label, tag: g.tag, type: g.type }, effect: g.effect.kind === "form" || g.effect.kind === "link" || g.effect.kind === "choice" || g.effect.kind === "dialog" ? g.effect.kind : "unknown", entered: [] };
			try {
				judge.refused?.(bare, { bindHash: "", fields: [], entered: l.entered.size > 0 }, sentence);
			} catch {}
			return new Refused(sentence);
		};
		if (g.effect.kind === "hidden") throw refusedEarly(this.S.keyHidden);
		if (g.effect.kind === "form" && g.key !== undefined) throw refusedEarly(this.S.keyForm);
		if (g.effect.kind === "form" && g.frameId !== undefined && g.frameId !== tab.targetId) throw refusedEarly(this.S.formFrame);
		const read = async () => {
			// A held dialog stops the page's own commands, the frame tree too: the target's address is answered by the browser.
			const frames = g.effect.kind === "dialog" ? [{ id: tab.targetId, loaderId: "", url: await this.targetUrl(l, tab) }] : parseFrameTree(await this.send(l, tab, "Page.getFrameTree"));
			const s = await g.snap();
			return { s, page: frames[0]?.url ?? "", frame: g.frameId !== undefined && g.frameId !== tab.targetId ? frames.find((f) => f.id === g.frameId)?.url : undefined };
		};
		const bindOf = (r: Awaited<ReturnType<typeof read>>) => canonical({ ...r.s.bind, page: noFragment(r.page).split("?")[0], form: r.s.read && { method: r.s.read.method, to: r.s.read.to, enctype: r.s.read.enctype, target: r.s.read.target, fields: r.s.read.entries.map((e) => [e.name, sha(e.value), e.hidden]) }, entered: [...l.entered.values()].map((e) => [e.site, e.field, sha(e.value)]) });
		const first = await read();
		if (first.s.effect.kind !== g.effect.kind) throw new Refused(this.S.stale("something else is under the pointer"));
		let host = "";
		try {
			host = normHost(new URL(first.page).host);
		} catch {}
		// The checker is shown only what was typed or chosen on this step's own site; the bind below holds all of it.
		const entered = [...l.entered.values()].filter((e) => siteOf(e.site) === siteOf(host));
		const f = first.s.read;
		const { sends, hidden } = f ? sendsOf(f.entries, entered) : { sends: [], hidden: [] };
		const step: CheckStep = {
			action: g.action,
			site: host,
			page: first.page,
			...(first.frame ? { frame: first.frame } : {}),
			control: { role: g.role, label: g.label, tag: g.tag, type: g.type },
			effect: g.effect.kind === "nested" ? "unknown" : (g.effect.kind as CheckStep["effect"]),
			...(f ? { form: { method: f.method.toUpperCase(), to: f.to, into: "this page" as const, note: "unless the page's scripts handle it instead", sends, hidden } } : {}),
			...(g.effect.kind === "choice" ? { choice: { field: g.label, to: g.option ?? "", inForm: g.effect.inForm } } : {}),
			...(g.effect.kind === "dialog" ? { dialog: { type: g.effect.type, message: g.effect.message } } : {}),
			...(g.effect.kind === "nested" ? { note: `it is inside a <${g.effect.tag}>, which the press may activate too` } : {}),
			entered,
		};
		const meta: StepMeta = {
			bindHash: sha(bindOf(first)),
			fields: f ? f.entries.map((e) => ({ name: e.name, sha: sha(e.value), hidden: e.hidden })) : [],
			...(f ? { entries: f.entries } : {}),
			...(f ? { form: f.method === "post" ? ("post" as const) : originOf(f.to) === originOf(first.page) ? ("get" as const) : ("get-other" as const) } : {}),
			entered: l.entered.size > 0,
		};
		// What this browser cannot check is refused before any call, and the decision line says so.
		if (f) {
			const refusal = formRefusal(f, { host }, this.opts.owner);
			if (refusal) {
				try {
					judge.refused?.(step, meta, refusal);
				} catch {}
				throw new Refused(refusal);
			}
		}
		let j;
		try {
			j = await judge.judge(step, meta, signal);
		} catch {
			if (signal?.aborted) throw new Refused("Stopped.");
			throw new Refused(this.S.checkSilent);
		}
		// A form the page sent by itself while the judge was answering is a note between steps, not this step's stop: the step reports only what its own press led to.
		this.stopNotes(l);
		if (!j.run) throw new Refused(j.sentence);
		let settled = false;
		const settle = (outcome: Outcome, sent: boolean) => {
			if (settled) return;
			settled = true;
			j.settle(outcome, sent);
		};
		let stale = false;
		try {
			// The page is read again, in the same order: it must be what the check saw.
			const second = await read().catch((e) => {
				if (e instanceof Refused) stale = true;
				throw e;
			});
			if (sha(bindOf(second)) !== meta.bindHash) {
				stale = true;
				const a = first.s.read;
				const b = second.s.read;
				const field = a && b ? a.entries.find((e, i) => b.entries[i]?.name !== e.name || b.entries[i]?.value !== e.value)?.label : undefined;
				throw new Refused(this.S.stale(a && b && a.to !== b.to ? `the form now goes to ${where(b.to)}` : field !== undefined ? `a field it sends changed (“${oneLine(field, 80)}”)` : g.effect.kind === "dialog" ? "the dialog changed" : "something else is under the pointer"));
			}
			if (signal?.aborted || l.closed) throw new Refused("Stopped.");
			const r = second.s.read;
			// A click he allowed on a card (the page's scripts handle it): one form navigation it causes may go to the same site, nothing else is bound.
			const siteGrant: Grant | undefined = j.site !== undefined && g.effect.kind !== "form" && tab.lastLoader ? { kind: "site", tab: tab.id, frameId: tab.targetId, loaderId: tab.lastLoader, site: j.site, until: Date.now() + GRANT_MS, bindHash: meta.bindHash } : undefined;
			const grant: Grant | undefined = siteGrant ?? (r && g.effect.kind === "form" ? { tab: tab.id, frameId: String(second.s.bind.frame), loaderId: String(second.s.bind.loader), method: r.method === "post" ? "POST" : "GET", to: noFragment(r.to), fields: r.entries.map((e) => ({ name: e.name, sha: sha(e.value), hidden: j.exact === true ? false : e.hidden })), until: Date.now() + GRANT_MS, bindHash: meta.bindHash } : undefined);
			// The record is kept by the step, right before its input: a step that is refused after the check (the page shifted, the run stopped) leaves none.
			const commit = () => {
				if (signal?.aborted || l.closed) throw new Refused("Stopped.");
				try {
					j.commit();
				} catch (err) {
				throw new Refused(err instanceof CardGone ? err.message : this.S.recordFailed);
				}
			};
			return { line: j.line, ...(grant ? { grant } : {}), commit, settle };
		} catch (err) {
			try {
				settle(stale ? "stale" : "refused", false);
			} catch {}
			throw err;
		}
	}

	/** The element the DOM activates at the point the pointer is at, and the facts read there: the ref's own node, or the node the pointer hit. `at` is the object to run a function on, `target` the ref's node when `at` is the node the pointer hit. */
	private async activated(l: Live, tab: Tab, t: { ref: string; info: RefInfo; context: number; objectId: string }, hit: { backendNodeId: number; frameId?: string }, verb: string, what: string): Promise<{ facts: Facts; at: string; target?: string }> {
		if (hit.backendNodeId === t.info.backend) {
			// What the DOM activates at the control may be another control (a label of one, around a role).
			const facts = await this.facts(l, tab, t.ref, t.objectId, undefined, true);
			if (!facts.inside) throw new Refused(this.S.covered(verb, t.ref, what, facts.cover));
			return { facts, at: t.objectId };
		}
		if (hit.frameId !== undefined && hit.frameId !== t.info.frameId) throw new Refused(this.S.covered(verb, t.ref, what, null));
		const o = await this.node(this.send(l, tab, "DOM.resolveNode", { backendNodeId: hit.backendNodeId, executionContextId: t.context }), this.S.removed(t.ref));
		const oid = isObj(o) && isObj(o.object) && typeof o.object.objectId === "string" ? o.object.objectId : undefined;
		if (!oid) throw new Refused(this.S.removed(t.ref));
		const facts = await this.facts(l, tab, t.ref, oid, t.objectId, true);
		if (!facts.inside) throw new Refused(this.S.covered(verb, t.ref, what, facts.cover));
		return { facts, at: oid, target: t.objectId };
	}

	/** click, check, uncheck and hover: the node's point is found, what is at it must be the node (or its label), and what the press would do is read from the page before it is pressed. */
	private async press(l: Live, tab: Tab, a: Action, x: Ctx): Promise<Page> {
		const verb = { click: "clicked", check: "checked", uncheck: "unchecked", hover: "hovered" }[a.action]!;
		const t = await this.target(l, tab, a.ref);
		const what = `${t.info.role}${t.info.name ? ` “${t.info.name}”` : ""}`;
		const own = await this.facts(l, tab, t.ref, t.objectId);
		if (a.action === "check" || a.action === "uncheck") {
			if (own.checked === null) throw new Refused(`Not ${verb}: ${t.ref} is ${/^[aeiou]/i.test(t.info.role) ? "an" : "a"} ${t.info.role}, not a checkbox or radio button.`);
			if (a.action === "uncheck" && own.type === "radio") throw new Refused(`Not unchecked: ${t.ref} is a radio button, which cannot be unchecked; choose another one in its group.`);
			if (own.checked === (a.action === "check")) return { ok: true, text: `[browser] ${what} (${t.ref}) is already ${a.action === "check" ? "checked" : "unchecked"}.` };
		}
		const before = (await this.urlOf(l, tab)).url;
		// From here the page may be sent events (scrolling, the pointer): a form it then sends is stopped.
		tab.touched = true;
		const p = await this.aim(l, tab, t, verb, own);
		tab.started = tab.loaded = tab.idle = false;
		// The pointer goes first: a page can swap or move the node on mouseover and mousemove, so what is under it is read, and what a press would do is inspected, only after the move.
		await this.input(l, tab, "Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y });
		if (tab.dialog) throw new Refused(this.S.dialogOpen(tab.dialog.type, tab.dialog.message));
		const hit = await this.hitAt(l, tab, p, verb, t.ref);
		if (a.action === "hover") return (l.stepRoute = "hover", this.finish(l, tab, before, `Hovered ${what} (${t.ref}).`));
		const { facts } = await this.activated(l, tab, t, hit, verb, what);
		const r = route({ action: a.action as Step["action"] }, facts, { signedIn: SIGNED_IN });
		let checked: Gated | undefined;
		// Whatever throws after the check ends the step as refused, so the judge always hears how it ended.
		try {
			if (r.kind === "check") {
				// What is read again right before the press, in the order the first read was made: the ref, the point, what the DOM activates there, and the form.
				const snap = async (): Promise<Snap> => {
					const t2 = await this.target(l, tab, a.ref);
					const hit2 = await this.hitAt(l, tab, p, verb, t.ref);
					const act = await this.activated(l, tab, t2, hit2, verb, what);
					const r2 = route({ action: a.action as Step["action"] }, act.facts, { signedIn: SIGNED_IN });
					const effect = r2.kind === "check" ? r2.effect : ({ kind: r2.kind === "free" ? "unknown" : "link", to: "" } as Effect);
					const read = effect.kind === "form" ? await this.formRead(l, tab, act, t2.ref) : undefined;
					return { effect, ...(read ? { read } : {}), bind: { tab: tab.id, frame: t2.info.frameId, loader: t2.info.loaderId, ref: t2.info.backend, hit: hit2.backendNodeId, hitFrame: hit2.frameId ?? null, action: a.action, control: { role: t2.info.role, label: t2.info.name, tag: act.facts.tag, type: act.facts.type, href: act.facts.href }, effect: `${r2.kind}:${effect.kind}` } };
				};
				checked = await this.gate(l, tab, { action: a.action, role: t.info.role, label: t.info.name, tag: facts.tag, type: facts.type, effect: r.effect, frameId: t.info.frameId, ...(a.action === "check" || a.action === "uncheck" ? { option: a.action === "check" ? "checked" : "unchecked" } : {}), snap }, x);
				this.enter(l, `${tab.id}|${t.info.frameId}|${t.info.backend}`, t.info.name, "pressed", before);
			} else {
				this.routed(l, a.action, r.kind, facts);
				if (r.kind === "prepare" && facts.tag !== "a") this.enter(l, `${tab.id}|${t.info.frameId}|${t.info.backend}`, t.info.name, a.action === "click" ? "clicked" : a.action === "check" ? "checked" : "unchecked", before);
			}
			if (checked) l.stepRoute = `${a.action} routed check (${r.kind === "check" ? r.effect.kind : "?"}) by the check`;
			// The inspection is of what was under the pointer then: a page can swap the node in the few milliseconds since (a timer, a frame), so what is there is read again right before the press.
			const last = await this.hitAt(l, tab, p, verb, t.ref);
			if (last.backendNodeId !== hit.backendNodeId || last.frameId !== hit.frameId) {
				checked?.settle("refused", false);
				throw new Refused(this.S.shifted(verb, t.ref, what));
			}
			if (!checked) return (await this.pressed(l, tab, a, t, what, p, hit, before, verb)).page;
			// The record is kept now, after the last check and right before the grant and the button: a record that cannot be kept refuses the step with nothing pressed.
			checked.commit();
			// The grant is set after the last check and goes with the step, whatever its outcome.
			if (checked.grant) l.grant = checked.grant;
			l.checkedLine = checked.line;
			let out: { page: Page; moved: boolean } | undefined;
			const sent = { v: false };
			try {
				out = await this.pressed(l, tab, a, t, what, p, hit, before, verb, sent);
				return out.page;
			} catch (err) {
				// The form went as it was checked and what came after failed: the persona must not read it as a step to try again.
				if (l.sentForm && !(err instanceof Refused)) throw new FormGone((err as Error).message, `The browser let the form go as it was checked (${l.sentForm.method} to ${l.sentForm.at})`, err instanceof NavigateTimeout);
				throw err;
			} finally {
				l.grant = undefined;
				checked.settle(!out ? (sent.v || l.sentForm !== undefined ? "failed" : "refused") : out.moved ? "moved" : this.ended(l, checked.grant !== undefined), l.sentForm !== undefined);
			}
		} catch (err) {
			checked?.settle("refused", false);
			throw err;
		}
	}

	/** The press itself: the button goes down, what is under the pointer is read, and it comes up where the node is, or past the edge of the viewport when the node was swapped. */
	private async pressed(l: Live, tab: Tab, a: Action, t: { ref: string; objectId: string }, what: string, p: { x: number; y: number; pageX: number; pageY: number }, hit: { backendNodeId: number; frameId?: string }, before: string, verb: string, sent?: { v: boolean }): Promise<{ page: Page; moved: boolean }> {
		// The press counts as sent from here, whatever comes back: "refused" tells the checker the form did not go, so only the one
		// answer that proves the command reached no page takes it back, the browser saying it has no such session. A reply that
		// never came, a connection that ended, a browser closed under the step (a Stop) and every other error may have followed the press.
		if (sent) sent.v = true;
		try {
			await this.input(l, tab, "Input.dispatchMouseEvent", { type: "mousePressed", x: p.x, y: p.y, button: "left", buttons: 1, clickCount: 1 });
		} catch (err) {
			if (sent && /session with given id/i.test((err as Error).message)) sent.v = false;
			throw err;
		}
		// A page can swap the node under the pointer on mousedown, and a press cannot be taken back. The button must still come up, but where the swapped node is not: a click is made of a down and an up on one node, so an up elsewhere activates nothing. Elsewhere is past the edge of the viewport: measured, the up reaches the page's `html` element only, and the click is dispatched on `html` and on no other element (60 of 60 on the review's label and submit-button pages, where an up on a corner of the viewport, or at the same point, completed the click on the label or the button 20 of 20 times). The button always comes up, whatever the read after the press says.
		let moved = false;
		let up = false;
		const done = (text: string, snapshot = true) => this.finish(l, tab, before, text, snapshot);
		const did = `${a.action === "click" ? "Clicked" : a.action === "check" ? "Checked" : "Unchecked"} ${what} (${t.ref})`;
		try {
			if (this.held(l)) {
				// A mousedown handler raised a dialog (on this tab or on another, which holds this page too): the release is sent anyway so the button is not left down, and not awaited, since the page answers nothing until the dialog is handled.
				this.releaseAway(l, tab);
				up = true;
			} else {
				// A dialog that a mousedown raises on another tab holds this read back: the release goes then, unawaited, as when this tab holds it.
				const again = await this.orDialog(l, this.hitAt(l, tab, p, verb, t.ref).catch((e: unknown) => (e instanceof Refused ? undefined : Promise.reject(e))));
				if (again === undefined && this.held(l)) {
					this.releaseAway(l, tab);
					up = true;
					return { page: await done(`${did}.`, false), moved };
				}
				moved = again === undefined || again.backendNodeId !== hit.backendNodeId || again.frameId !== hit.frameId;
				if (moved) {
					await this.input(l, tab, "Input.dispatchMouseEvent", { type: "mouseMoved", ...OFF_VIEWPORT, button: "left", buttons: 1 });
					await this.input(l, tab, "Input.dispatchMouseEvent", { type: "mouseReleased", ...OFF_VIEWPORT, button: "left", clickCount: 1 });
				} else await this.input(l, tab, "Input.dispatchMouseEvent", { type: "mouseReleased", x: p.x, y: p.y, button: "left", clickCount: 1 });
				up = true;
			}
		} finally {
			// A read after the press that failed (or a release that did not go) must not leave the button down: it comes up where no node is.
			if (!up) await this.sendRaw(l, tab, "Input.dispatchMouseEvent", { type: "mouseReleased", ...OFF_VIEWPORT, button: "left", clickCount: 1 }, DIALOG_RACE_MS).catch(() => {});
		}
		if (moved) return { page: await done(`${did}, but the page moved something under the pointer while it was pressed; what the click reached is not known. Take a snapshot.`, false), moved };
		if (a.action === "click") return { page: await done(`${did}.`), moved };
		const now = tab.dialog ? undefined : await this.facts(l, tab, t.ref, t.objectId).catch(() => undefined);
		const want = a.action === "check";
		return { page: await done(`${want ? "Checked" : "Unchecked"} ${what} (${t.ref})${now && now.checked !== want ? "; the page did not change it" : ""}.`), moved };
	}

	/** fill (replace the field's text) and type (add to its end): into a verified editable field, never a secret, with no line break. */
	private async fill(l: Live, tab: Tab, a: Action, x: Ctx): Promise<Page> {
		const verb = a.action === "fill" ? "filled" : "typed";
		const text = a.text ?? "";
		if (typeof a.text !== "string") throw new Refused(`Not ${verb}: ${a.action} needs text.`);
		if (text.length > MAX_TEXT) throw new Refused(this.S.tooLong);
		if (/[\r\n]/.test(text)) throw new Refused(this.S.lineBreak);
		if (looksLikeCard(text)) throw new Refused(this.S.card);
		const t = await this.target(l, tab, a.ref);
		const f = await this.facts(l, tab, t.ref, t.objectId);
		const secret = secretKind(f);
		if (secret === "password") throw new Refused(this.S.password(verb, t.ref));
		if (secret === "code") throw new Refused(this.S.code(verb, t.ref));
		if (!isEditable(f)) throw new Refused((f.disabled || f.readOnly) && isEditable({ ...f, disabled: false, readOnly: false }) ? this.S.locked(verb, t.ref, f.disabled) : this.S.notField(verb, t.ref, t.info.role));
		const r = route({ action: a.action as Step["action"] }, f, { signedIn: SIGNED_IN });
		// A field that would need the check is not reached while there is no signed-in state; until the check reads typing, it is refused.
		if (r.kind === "check") throw new Refused(this.S.fillUnchecked);
		this.routed(l, a.action, r.kind, f);
		const before = (await this.urlOf(l, tab)).url;
		const entry = `${tab.id}|${t.info.frameId}|${t.info.backend}`;
		this.enter(l, entry, t.info.name, a.action === "fill" ? text : `${l.entered.get(entry)?.value ?? ""}${text}`, before, f.fieldName);
		tab.touched = true;
		tab.started = tab.loaded = tab.idle = false;
		await this.node(this.send(l, tab, "DOM.focus", { backendNodeId: t.info.backend }), this.S.noSize(verb, t.ref));
		const act = (op: string, arg?: unknown) => this.node(this.send(l, tab, "Runtime.callFunctionOn", { objectId: t.objectId, functionDeclaration: ACT_FN, arguments: [{ value: op }, arg === undefined ? {} : { value: arg }], returnByValue: true }), this.S.removed(t.ref));
		// The page's scripts can move focus between the selection and the text: the text goes in only where the control still has it.
const focused = async () => {
	const r = await act("focused");
	if (!(isObj(r) && isObj(r.result) && r.result.value === true)) throw new Refused(this.S.focusLost(verb, t.ref));
};
if (DATE_TYPES.has(f.type)) {
			const ok = a.action === "fill" && (f.type === "date" ? /^\d{4}-\d{2}-\d{2}$/ : f.type === "time" ? /^\d{2}:\d{2}(:\d{2})?$/ : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/).test(text);
			if (!ok) throw new Refused(`Not ${verb}: ${t.ref} is a ${f.type === "date" ? "date" : f.type === "time" ? "time" : "date and time"} field; use fill with ${f.type === "date" ? "YYYY-MM-DD" : f.type === "time" ? "HH:MM" : "YYYY-MM-DDTHH:MM"}.`);
			await act("date", text);
		} else if (a.action === "fill") {
			await act("selectAll");
			await focused();
			if (text) await this.input(l, tab, "Input.insertText", { text });
			else await this.keyEvents(l, tab, "Delete");
		} else {
			await act("caretEnd");
			if (text) {
				await focused();
				await this.input(l, tab, "Input.insertText", { text });
			}
		}
		return this.finish(l, tab, before, `${a.action === "fill" ? "Filled" : "Typed into"} ${t.info.role}${t.info.name ? ` “${t.info.name}”` : ""} (${t.ref}).`);
	}

	/** select: the option whose label the persona gave, in a native drop-down list; a choice. */
	private async choose(l: Live, tab: Tab, a: Action, x: Ctx): Promise<Page> {
		const t = await this.target(l, tab, a.ref);
		const f = await this.facts(l, tab, t.ref, t.objectId);
		if (f.tag !== "select") throw new Refused(`Not selected: ${t.ref} is ${/^[aeiou]/i.test(t.info.role) ? "an" : "a"} ${t.info.role}, not a drop-down list. To choose in other lists, click the option's ref.`);
		if (typeof a.text !== "string") throw new Refused("Not selected: select needs text, the option's label.");
		const want = a.text.replace(/\s+/g, " ").trim().toLowerCase();
		const i = f.options.findIndex((o) => o.replace(/\s+/g, " ").trim().toLowerCase() === want);
		if (i < 0) throw new Refused(this.S.noOption(t.ref, a.text, f.options));
		const r = route({ action: "select" }, f, { signedIn: SIGNED_IN });
		let checked: Gated | undefined;
		if (r.kind === "check") {
			const snap = async (): Promise<Snap> => {
				const t2 = await this.target(l, tab, a.ref);
				const f2 = await this.facts(l, tab, t2.ref, t2.objectId);
				return { effect: r.effect, bind: { tab: tab.id, frame: t2.info.frameId, loader: t2.info.loaderId, ref: t2.info.backend, action: "select", tag: f2.tag, options: f2.options, option: f2.options[i] ?? null } };
			};
			checked = await this.gate(l, tab, { action: "select", role: t.info.role, label: t.info.name, tag: f.tag, type: f.type, effect: r.effect, frameId: t.info.frameId, option: f.options[i], snap }, x);
		} else this.routed(l, "select", r.kind, f);
		// From the record on, the input may have been dispatched: whatever then throws ends the step as failed, not refused.
		let dispatched = false;
		try {
			const before = (await this.urlOf(l, tab)).url;
			this.enter(l, `${tab.id}|${t.info.frameId}|${t.info.backend}`, t.info.name, f.options[i], before, f.fieldName, true, f.optionValues[i]);
			tab.touched = true;
			tab.started = tab.loaded = tab.idle = false;
			// The record of a checked step is kept right before its input.
			checked?.commit();
			// A grant the step carries (a click he allowed on a card) is set after its record.
			if (checked?.grant) l.grant = checked.grant;
			dispatched = true;
			await this.node(this.send(l, tab, "Runtime.callFunctionOn", { objectId: t.objectId, functionDeclaration: ACT_FN, arguments: [{ value: "option" }, { value: i }], returnByValue: true }), this.S.removed(t.ref));
			return await this.gated(l, checked, () => this.finish(l, tab, before, `Chose “${oneLine(f.options[i], 80)}” in “${oneLine(t.info.name, 80)}” (${t.ref}).`));
		} catch (err) {
			checked?.settle(dispatched ? "failed" : "refused", false);
			throw err;
		}
	}

	private async keyEvents(l: Live, tab: Tab, name: string): Promise<void> {
		const k = KEYS[name];
		const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk };
		await this.input(l, tab, "Input.dispatchKeyEvent", { type: k.text ? "keyDown" : "rawKeyDown", ...base, ...(k.text ? { text: k.text } : {}) });
		if (!tab.dialog) await this.input(l, tab, "Input.dispatchKeyEvent", { type: "keyUp", ...base });
	}

	/** Whether the focused element (after the drill through open roots) holds a closed shadow root: a script of this browser cannot see into one, so the browser is asked. A command that fails is the page's condition, and the key is not sent. */
	private async closedRoot(l: Live, tab: Tab, world: number): Promise<boolean> {
		const focused = await this.replaced(this.send(l, tab, "Runtime.evaluate", { contextId: world, expression: FOCUSED_EL, returnByValue: false }));
		const objectId = isObj(focused) && isObj(focused.result) && typeof focused.result.objectId === "string" ? focused.result.objectId : undefined;
		if (!objectId) throw new Refused(this.S.unreadable);
		// Depth 0 is enough (measured: the closed root is listed on the node itself) and bounded: at depth 1 a body of 20,000 children answered 7.2 MB, and one of 90,000 would pass the 32 MiB a message may be.
		const d = await this.readable(this.send(l, tab, "DOM.describeNode", { objectId, pierce: true, depth: 0 }));
		const roots = isObj(d) && isObj(d.node) && Array.isArray(d.node.shadowRoots) ? d.node.shadowRoots : [];
		return roots.some((r) => isObj(r) && r.shadowRootType === "closed");
	}

	/** press: one key at the element that has focus. What the key would do depends on that element, so it is read first. */
	private async key(l: Live, tab: Tab, a: Action, x: Ctx): Promise<Page> {
		const key = a.key;
		if (typeof key !== "string" || !KEYS[key]) throw new Refused("Not pressed: press needs a key from the list.");
		const world = await this.world(l, tab, tab.targetId);
		const r = await this.replaced(this.send(l, tab, "Runtime.evaluate", { contextId: world, expression: INSPECT_FOCUS, returnByValue: true }));
		const f = parseFacts(isObj(r) && isObj(r.result) ? r.result.value : undefined);
		if (!f) throw new Refused(this.S.unreadable);
		// Tab and Escape are free whatever holds the focus: the browser is not asked for them.
		f.closedShadow = key === "Tab" || key === "Escape" ? false : await this.closedRoot(l, tab, world);
		const rt = route({ action: "press", key }, f, { signedIn: SIGNED_IN });
		let checked: Gated | undefined;
		if (rt.kind === "check") {
			// The element that has focus, read again: a key goes to wherever the focus is when it is pressed.
			const snap = async (): Promise<Snap> => {
				const w2 = await this.world(l, tab, tab.targetId);
				const r2 = await this.replaced(this.send(l, tab, "Runtime.evaluate", { contextId: w2, expression: INSPECT_FOCUS, returnByValue: true }));
				const f2 = parseFacts(isObj(r2) && isObj(r2.result) ? r2.result.value : undefined);
				if (!f2) throw new Refused(this.S.unreadable);
				f2.closedShadow = await this.closedRoot(l, tab, w2);
				const again = route({ action: "press", key }, f2, { signedIn: SIGNED_IN });
				return { effect: again.kind === "check" ? again.effect : ({ kind: "link", to: "" } as Effect), bind: { tab: tab.id, key, tag: f2.tag, type: f2.type, role: f2.role, href: f2.href, effect: again.kind === "check" ? again.effect.kind : again.kind } };
			};
			checked = await this.gate(l, tab, { action: "press", key, role: f.role || f.tag, label: f.tag, tag: f.tag, type: f.type, effect: rt.effect, snap }, x);
		} else this.routed(l, `press ${key}`, rt.kind, f);
		let dispatched = false;
		try {
			const before = (await this.urlOf(l, tab)).url;
			if (rt.kind !== "free") this.enter(l, `${tab.id}|key|${f.tag}|${f.type}|${key}`, `${f.tag} ${key}`, "pressed", before);
			tab.touched = true;
			tab.started = tab.loaded = tab.idle = false;
			// The record of a checked step is kept right before its input.
			checked?.commit();
			// A grant the step carries (a click he allowed on a card) is set after its record.
			if (checked?.grant) l.grant = checked.grant;
			dispatched = true;
			await this.keyEvents(l, tab, key);
			return await this.gated(l, checked, () => this.finish(l, tab, before, `Pressed ${key}.`));
		} catch (err) {
			checked?.settle(dispatched ? "failed" : "refused", false);
			throw err;
		}
	}

	private async scroll(l: Live, tab: Tab, a: Action): Promise<Page> {
		const before = (await this.urlOf(l, tab)).url;
		tab.touched = true;
		l.stepRoute = "scroll";
		if (a.ref !== undefined) {
			const t = await this.target(l, tab, a.ref);
			await this.node(this.send(l, tab, "DOM.scrollIntoViewIfNeeded", { backendNodeId: t.info.backend }), this.S.removed(t.ref));
			return this.finish(l, tab, before, `Scrolled ${t.ref} into view.`);
		}
		if (a.direction !== "up" && a.direction !== "down") throw new Refused("Not scrolled: give a direction, up or down, or a ref to bring into view.");
		await this.input(l, tab, "Input.dispatchMouseEvent", { type: "mouseWheel", x: 640, y: 400, deltaX: 0, deltaY: a.direction === "down" ? 640 : -640 });
		return this.finish(l, tab, before, `Scrolled ${a.direction}.`);
	}

	/** back, forward and reload. A page reached by a submitted form is never gone to or reloaded: that could send the form again. */
	private async history(l: Live, tab: Tab, which: string): Promise<Page> {
		const h = await this.send(l, tab, "Page.getNavigationHistory");
		const entries = isObj(h) && Array.isArray(h.entries) ? h.entries.filter(isObj) : [];
		const at = isObj(h) && typeof h.currentIndex === "number" ? h.currentIndex : -1;
		const here = entries[at];
		const before = (await this.urlOf(l, tab)).url;
		tab.started = tab.loaded = tab.idle = false;
		const navMs = this.opts.navigateMs ?? ACT_NAVIGATE_MS;
		l.navigating++;
		try {
			if (which === "reload") {
				if (here?.transitionType === "form_submit") throw new Refused(this.S.reloadForm);
				const nav = await this.owned(tab, () => this.send(l, tab, "Page.navigate", { url: before || (typeof here?.url === "string" ? here.url : "about:blank") }, navMs).catch(navTimeout("Not reloaded", navMs)));
				if (isObj(nav) && typeof nav.errorText === "string" && nav.errorText) throw new Refused(this.notOpened(l, before, nav.errorText));
				return await this.finish(l, tab, before, "Reloaded the page.");
			}
			const to = entries[at + (which === "back" ? -1 : 1)];
			if (!to || typeof to.id !== "number") throw new Refused(which === "back" ? this.S.noBack : this.S.noForward);
			const url = typeof to.url === "string" ? to.url : "";
			if (to.transitionType === "form_submit") throw new Refused((which === "back" ? this.S.backForm : this.S.forwardForm)(url));
			// Unlike Page.navigate, a history move replies before its request is paused (measured): it is the runtime's own until the step ends.
			tab.own++;
			try {
				await this.send(l, tab, "Page.navigateToHistoryEntry", { entryId: to.id }, navMs).catch(navTimeout("Not done", navMs));
				return await this.finish(l, tab, before, which === "back" ? "Went back." : "Went forward.");
			} finally {
				tab.own--;
			}
		} finally {
			l.navigating--;
		}
	}

	/** wait: for text to appear (at most `seconds`, default 10, never over 30), or for a number of seconds. A wait that runs out is the persona's own condition not met, not a broken page. */
	private async waitFor(l: Live, tab: Tab, a: Action): Promise<Page> {
		const before = (await this.urlOf(l, tab)).url;
		const secs = Math.min(30, Math.max(1, Math.trunc(Number(a.seconds ?? (a.text ? 10 : 0))) || 0));
		if (a.text === undefined && a.seconds === undefined) throw new Refused("Not done: wait needs text to wait for, or seconds.");
		if (a.text === undefined) {
			await wait(secs * 1000);
			return this.finish(l, tab, before, `Waited ${secs} s.`);
		}
		const text = a.text.slice(0, MAX_TEXT);
		const end = Date.now() + secs * 1000;
		let read = false;
		for (;;) {
			if (this.held(l)) return this.finish(l, tab, before, "A dialog opened while waiting.");
			// A dialog that opens during a poll holds the page's answers back: the poll gives way to it.
			// A page that is replaced between the world and the search has no such context: the wait goes on to the next poll, across the navigation.
			const r = await this.orDialog(l, (async () => {
				try {
					const world = await this.world(l, tab, tab.targetId);
					const got = await this.replaced(this.send(l, tab, "Runtime.evaluate", { contextId: world, expression: hasText(text), returnByValue: true }));
					read = true;
					return got;
				} catch (e) {
					if (e instanceof Refused && (e.message === this.S.unreadable || this.held(l))) return {};
					throw e;
				}
			})());
			if (r === undefined) return this.finish(l, tab, before, "A dialog opened while waiting.");
			if (isObj(r) && isObj(r.result) && r.result.value === true) return this.finish(l, tab, before, `“${oneLine(text, 80)}” is on the page.`);
			if (Date.now() >= end || l.closed) throw new Refused(read ? `Not found: “${oneLine(text, 80)}” did not appear within ${secs} s. Take a snapshot to see the page.` : this.S.unreadable);
			await wait(Math.min(250, Math.max(0, end - Date.now())));
		}
	}

	/** accept_dialog and dismiss_dialog. Dismissing is always free; accepting an alert is; accepting a confirm, a prompt or a beforeunload says yes to a question the page asked, which the checker will judge (1a.3). */
	private async answer(l: Live, tab: Tab, a: Action, x: Ctx): Promise<Page> {
		const d = tab.dialog;
		if (!d) {
			// The dialog may be on another tab, which holds this one's page too.
			const other = l.tabs.find((x) => x.dialog);
			throw new Refused(other ? this.S.dialogElsewhere(other.id) : this.S.noDialog);
		}
		const accept = a.action === "accept_dialog";
		let checked: Gated | undefined;
		if (accept) {
			const r: Route = route({ action: "accept_dialog", dialogType: d.type, message: d.message }, undefined, { signedIn: SIGNED_IN });
			if (r.kind === "check") {
				// The dialog is read again from the tab, which is what the event stored.
				const snap = async (): Promise<Snap> => ({ effect: r.effect, bind: { tab: tab.id, dialog: tab.dialog ? { type: tab.dialog.type, message: tab.dialog.message } : null } });
				checked = await this.gate(l, tab, { action: a.action, role: "dialog", label: oneLine(d.type, 20), tag: "dialog", type: d.type, effect: r.effect, snap }, x);
			}
		}
		let dispatched = false;
		try {
			if (checked) this.enter(l, `${tab.id}|dialog`, `${d.type} dialog`, "accepted", await this.targetUrl(l, tab));
			// Not the frame tree: while the dialog is open the page answers none of its own commands (measured: Page.getFrameTree hangs), and the target's URL is answered by the browser.
			const before = await this.targetUrl(l, tab);
			tab.touched = true;
			l.stepRoute = `${a.action} routed ${accept ? "free" : "free (dismiss)"}`;
			tab.started = tab.loaded = tab.idle = false;
			// The record of a checked step is kept right before its input.
			checked?.commit();
			dispatched = true;
			// The dialog stays on the tab until the page has taken the answer: a failed command leaves the page holding it, and the state must say so. The page's own close event may clear it first, and a new dialog it opened in the meantime is a different one.
			await this.sendRaw(l, tab, "Page.handleJavaScriptDialog", { accept, ...(accept && a.text !== undefined ? { promptText: a.text.slice(0, MAX_TEXT) } : {}) });
			if (tab.dialog === d) tab.dialog = undefined;
			return await this.gated(l, checked, () => this.finish(l, tab, before, `${accept ? "Accepted" : "Dismissed"} the ${oneLine(d.type, 20)} dialog.`));
		} catch (err) {
			checked?.settle(dispatched ? "failed" : "refused", false);
			throw err;
		}
	}

	private async tabLine(l: Live, t: Tab): Promise<string> {
		const r = await l.cdp!.send("Target.getTargetInfo", { targetId: t.targetId }, undefined, CALL_MS).catch((e: Error) => (isTimeout(e) ? Promise.reject(e) : undefined));
		const i = isObj(r) && isObj(r.targetInfo) ? r.targetInfo : {};
		const title = oneLine(i.title, 100);
		return `${t.id}${l.active === t ? " (active)" : ""} ${title ? `“${title}” — ` : ""}${oneLine(i.url, 300) || "(no page)"}${t.dialog ? ` — a ${oneLine(t.dialog.type, 20)} dialog is open` : ""}`;
	}

	private async tabList(l: Live): Promise<Page> {
		const lines = await Promise.all(l.tabs.filter((t) => !t.stopped).map((t) => this.tabLine(l, t)));
		return { ok: true, text: `[browser] Tabs:\n${lines.join("\n")}` };
	}

	private async tabSwitch(l: Live, id: unknown): Promise<Page> {
		const t = typeof id === "string" ? l.tabs.find((x) => x.id === id && !x.stopped) : undefined;
		if (!t) throw new Refused(this.S.noTab(typeof id === "string" ? id : ""));
		this.activate(l, t);
		const head = `[browser] Switched to ${await this.tabLine(l, t)}.`;
		if (t.dialog) return { ok: true, text: `${head}\n${this.dialogText(t)}` };
		const other = l.tabs.find((x) => x.dialog);
		if (other) return { ok: true, text: `${head}\n${this.S.dialogElsewhere(other.id)}` };
		return { ok: true, text: `${head}\n${await this.after(l)}` };
	}

	// ---- closing ----

	/** Closes this run's browser: idempotent by run, never throws, and the caller need not wait. */
	close(runId: string): Promise<void> {
		const have = this.closing.get(runId);
		if (have) return have;
		const l = this.live.get(runId);
		if (!l) return Promise.resolve();
		const done = this.teardown(l).catch((err) => this.log(`WARN browser close ${l.name}: ${flat((err as Error).message)}`));
		this.closing.set(runId, done);
		return done;
	}

	private async teardown(l: Live, retire = false): Promise<void> {
		l.closed = true;
		// A first start given up for a second leaves the run's lock and its place in `live` to the second.
		if (retire) l.retired = true;
		else this.locks.delete(l.runId);
		const t0 = Date.now();
		try {
			// One synchronous block, in this order: the DevTools leg first, then the mux and the egress. Paused requests die with the container and are
			// released only when Chromium loses the pipe, and by then nothing reaches the network (the egress is closed in the same turn).
			try {
				l.cdp?.close();
				l.mux?.close();
				for (const c of l.conns) c.destroy();
				l.server.close();
				l.inner.close();
				l.egress.close();
			} catch {}
			await this.remove(l.name);
			const pid = l.child?.pid;
			if (pid && l.child!.exitCode === null) killTree(pid, 0);
			fs.rmSync(l.dir, { recursive: true, force: true });
		} finally {
			// The slot is freed whatever failed above: a leaked entry would count against MAX_BROWSERS for the life of the process.
			if (!retire) this.live.delete(l.runId);
		}
		this.log(`EVENT browser ${l.name} closed in ${Date.now() - t0} ms`);
	}

	/** Every browser, for the runtime's own close. */
	async closeAll(): Promise<void> {
		await Promise.all([...this.live.keys()].map((id) => this.close(id)));
		await Promise.all(this.closing.values());
		this.checker.close();
	}
}

export const NO_PAGE = "No page is open: each run starts with none. Call open.";

/** Every case of a browser that is gone, for read, screenshot and open alike. */
export const BROWSER_STOPPED = "The browser of this run stopped and does not open again in this run. Carry on without it.";
