// The judge the operator browser (src/browser.ts) asks of every step that could send or change something: the owner's words
// (src/browser-words.ts), the checker (src/browser-check.ts), the cards (src/browser-card.ts) and the records (src/browser-commits.ts).
// The model is called with the call handed in.
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import { allowanceKey, clickKey, clock, present, sameForm, waitFor, WORDS_MAX, type BrowserCard, type BrowserCards, type CardReason } from "./browser-card.ts";
import { relayedAs } from "./voice-ask.ts";
import { effectLine, oneLine, sentences, type Effect, type FormEntry } from "./browser-page.ts";
import { where } from "./browser-veto.ts";
import type { Origin } from "./gate.ts";
import { ulid, type House } from "./house.ts";
import { cap, type Owner } from "./owner.ts";
import { escapeControls, shortStamp } from "./text.ts";
import { chargeTo } from "./spend.ts";
import { normHost, siteDomain, siteOf } from "./site.ts";
import { ownerWords, type RunLike } from "./browser-words.ts";
import { appendCommit, COMMITS_KEPT_MS, isRepeat, logDecision, markNotSent, NOT_SENT, readCommits, type Commit, type CommitRecord, type Decision, type DecisionLine, type Outcome } from "./browser-commits.ts";
import { accept, cardFieldsOf, CHECK_MAX_TOKENS, CHECK_MS, CHECK_THINKING, CHECKER_PROMPT, checkerInput, destOf, enteredFields, entryKey, MAX_CHECKS_PER_RUN, memoKey, namedHost, parseCheck, placeOf, RunChecks, sentKey, STANDING_COMMITS_PER_SITE, stepJson, stepStrings, stepValues, type Accepted, type CheckStep } from "./browser-check.ts";

const cut = (t: string, max: number, mark = " [cut]") => (t.length > max ? `${t.slice(0, max)}${mark}` : t);

/** A card he sent is not there to be pressed any more; the message is the persona's sentence. */
export class CardGone extends Error {}

// ---- the hook the browser calls ----

/** What the browser tells the judge of a step besides what the checker is shown. */
export type StepMeta = {
	/** The hash of what the step read of the page, for the decision log. */
	bindHash: string;
	/** The form's entry list as read, by name and hash. */
	fields: { name: string; sha: string; hidden: boolean }[];
	/** What kind of form: a POST, a GET to the page's origin, or a GET to another address. */
	form?: "post" | "get" | "get-other";
	/** The run has taken a step other than a free one or a link click (so a read verdict is not accepted for an unknown, choice or dialog step). */
	entered: boolean;
	/** For a form: every entry as read, whole (the card shows and binds them; `fields` holds their hashes). */
	entries?: FormEntry[];
};
/** The judge's answer: the step may run (with the line the result carries, `commit` to be called right before the press and throwing when the record of it cannot be kept, and `settle` for how it ended), or it may not, in the sentence the persona gets. */
export type Judged = { run: true; line: string; /** The grant binds every value of the form, hidden ones included (a card sent exactly what he saw). */ exact?: boolean; /** A click he allowed on a card: one form navigation it causes may go to this site (the registrable domain). */ site?: string; commit(): void; settle(outcome: Outcome, sent: boolean): void } | { run: false; sentence: string };
/** `src/browser.ts` asks this of every step that could send or change something. Anything it throws is a refusal; the answer is never run as it comes. */
export type Judge = {
	judge(step: CheckStep, meta: StepMeta, signal?: AbortSignal): Promise<Judged>;
	/** A step the browser refused before any call (a password, a payment, another site, an encoding, a window, a size, a key, a frame): the decision line for it. */
	refused?(step: CheckStep, meta: StepMeta, sentence: string): void;
};

// ---- the judge: the owner's words, the model, and the runtime's last word ----

/** What a judge needs of the run and the house: the call to the model is handed in, so nothing here reaches one by itself. */
export type JudgeEnv = {
	house: House;
	persona: { id: string; body: string };
	/** persona.md's body as it is now, read at each check; `persona.body` when absent. */
	body?(): string;
	/** The run as it is now: asked at each check, so a steer placed in the run since the last one counts. */
	run(): RunLike & { runId: string; trusted?: boolean; origin?: { from: string; via?: string; senders?: string[] } & Partial<Origin>; triggers?: readonly string[]; started?: number; deadline?: number };
	check(ctx: Context, options: { reasoning: string; maxTokens: number; signal: AbortSignal }): Promise<AssistantMessage>;
	modelReady(): boolean;
	model: { id: string; level: string };
	now(): number;
	log(line: string): void;
	notice?(text: string, id: string, about?: string): void;
	name(id: string): string;
	checkMs?: number;
	/** The cards a form his words do not cover can be put on; absent: a refused form stays refused. */
	cards?: BrowserCards;
	/** Whether the run's browser is still there: a run waiting on a card stops waiting when it is not. */
	live?(): boolean;
	/** How long a run waits for his answer (a test sets it short); absent: CARD_WAIT_MS, the run's own time permitting. */
	cardWaitMs?: number;
};

/** The effect of a step as the refusal sentences say it. */
export function effectOfStep(step: CheckStep): Effect {
	if (step.effect === "form" && step.form) return { kind: "form", method: step.form.method, to: step.form.to };
	if (step.effect === "choice") return { kind: "choice", inForm: step.choice?.inForm ?? false, formHasSubmit: step.choice?.inForm ?? false };
	if (step.effect === "dialog") return { kind: "dialog", type: step.dialog?.type ?? "confirm", message: step.dialog?.message ?? "" };
	if (step.effect === "link") return { kind: "link", to: step.page };
	return { kind: "unknown" };
}

export const startedBy = (run: ReturnType<JudgeEnv["run"]>, name: (id: string) => string, owner: Owner): string => {
	const ownerId = owner.id;
	if (run.goal && run.goal.round > 1) return "a goal's later round";
	if (run.continues) return "a Continue";
	if (run.origin?.via === "schedule") return "a scheduled run";
	if (run.origin?.via === "voice" && run.origin.agent) return `${relayedAs(run.origin)}${run.origin.browsed ? ", after reading the web" : run.origin.tainted ? ", after reading outside text" : ""}`;
	if (run.origin?.via === "voice") return `your spoken request, as a voice model heard it${run.origin.browsed ? ", after reading the web" : run.origin.tainted ? ", after reading outside text" : ""}`;
	if (run.origin?.via === "surface") return `your answer on its question or form${run.origin.by ? `, made while working on ${run.origin.by === "bots" ? "a bots notice" : `a message from ${name(run.origin.by)}`}` : ""}${run.origin.browsed ? ", after reading the web" : run.origin.tainted ? ", after reading outside text" : ""}`;
	if (run.origin && run.origin.from !== "bots" && run.origin.from !== ownerId) return `a message from ${name(run.origin.from)}`;
	// A batch with a message of his in it, and others', is not a run nobody asked for.
	if (run.origin?.from === ownerId || run.origin?.senders?.includes(ownerId)) return `a batch that included a message from ${owner.name}`;
	return "a run nobody asked for";
};
const didWhat = (s: CheckStep): string => (s.action === "select" ? `chose “${oneLine(s.choice?.to ?? "", 80)}” in “${oneLine(s.control.label, 80)}”` : s.action === "accept_dialog" ? "answered yes to the page's question" : `pressed “${oneLine(s.control.label, 80)}”`);

/**
 * The judge of one run: for each step put to it, the owner's words are read afresh from files (a steer placed mid-run counts), the
 * runtime's counts and memos are applied before any call, the model is asked once with a deadline, and its answer goes through
 * `accept`. Every failure is a refusal. A step taken on his words is recorded before it is pressed (a record that cannot be
 * kept refuses the step), and each decision is one line of runs/browser/<local date>.jsonl.
 */
export function makeJudge(env: JudgeEnv): Judge {
	const S = sentences(env.house.owner);
	const owner = env.house.owner;
	const checks = new RunChecks();
	/** The commit records this judge wrote whose form its memo of sent forms holds the outcome of. Any other record of the run (a judge of the process before a restart, which `recover()` adopted the run from) is read as the memo is. */
	const mine = new Set<string>();
	const decisionLine = (step: CheckStep, meta: StepMeta, run: ReturnType<JudgeEnv["run"]>, t0: number, d: Pick<Decision, "verdict"> & Partial<Decision>, outcome: Outcome, sent?: boolean): DecisionLine => ({
		...d,
		...(d.why !== undefined ? { why: oneLine(d.why, 200) } : {}),
		...(d.quote !== undefined ? { quote: oneLine(d.quote, 300) } : {}),
		bind: meta.bindHash,
		ms: Date.now() - t0,
		at: new Date(env.now()).toISOString(),
		persona: env.persona.id,
		run: run.runId,
		trusted: run.trusted === true,
		started_by: run.trusted === true ? env.house.owner.id : startedBy(run, env.name, env.house.owner),
		action: step.action,
		site: step.site,
		page: where(step.page),
		...(step.frame ? { frame: where(step.frame) } : {}),
		control: { role: step.control.role, label: step.control.label },
		effect: step.effect,
		...(step.form ? { form: { method: step.form.method, to: where(step.form.to), into: step.form.into, fields: meta.fields.map((f) => ({ name: f.name, hidden: f.hidden })) } } : {}),
		model: env.model.id,
		level: CHECK_THINKING,
		checks: checks.n,
		outcome,
		...(sent !== undefined ? { sent } : {}),
	});
	const logOne = (l: DecisionLine) => {
		if (!logDecision(env.house, l)) env.log(`WARN browser: a decision line was not written (${env.persona.id}, ${l.verdict})`);
	};
	return {
		refused(step, meta, sentence) {
			logOne(decisionLine(step, meta, env.run(), Date.now(), { verdict: "override", why: sentence }, "refused"));
		},
		async judge(step, meta, signal) {
			const t0 = Date.now();
			const run = env.run();
			const effect = effectOfStep(step);
			const dest = destOf(step);
			// A step in a cross-site frame is on the frame's host, as the site-named rule has it.
			const host = normHost(namedHost(step) || step.site);
			const site = siteOf(host);
			const key = memoKey(step);
			const words = ownerWords(env.house, { id: env.persona.id, body: env.body?.() ?? env.persona.body }, run, env.now());
			const rev = words.revision;
			const line = (d: Pick<Decision, "verdict"> & Partial<Decision>, outcome: Outcome, sent?: boolean): DecisionLine => decisionLine(step, meta, run, t0, d, outcome, sent);
			const log = logOne;
			/** A refusal: the persona's sentence, and the decision line. `why` is the phrase after "the owner's words do not cover this step (...): ", or a sentence of its own. */
			const refuse = (verdict: Decision["verdict"], why: string, d: Partial<Decision> = {}, sentence?: string): Judged => {
				log(line({ verdict, why, ...d }, "refused"));
				return { run: false, sentence: sentence ?? S.notCovered(effectLine(effect, step.control.label, step.choice?.to), why) };
			};
			const shownSite = oneLine(site, 100);
			const sent = step.form ? sentKey(step.form.method, step.form.to, meta.fields) : undefined;
			// A form of a plain native submit, read whole: it can be put on a card. Its key is every value, hidden ones included.
			const cards = env.cards;
			const form = step.effect === "form" && step.form !== undefined && meta.entries !== undefined ? step.form : undefined;
			// A click on a control the page's scripts handle (a button, a choice outside a form): it can be put on a card that binds the click and what the persona entered on the site, not what the scripts send.
			const click = cards && !form && step.form === undefined && (step.effect === "unknown" || (step.effect === "choice" && step.choice?.inForm !== true)) ? { action: step.action, ...(step.choice?.to !== undefined && step.effect === "choice" ? { option: step.choice.to } : {}) } : undefined;
			const cardKey = cards && form ? allowanceKey({ persona: env.persona.id, site, control: { role: step.control.role, label: step.control.label }, method: form.method, to: form.to, fields: meta.fields }) : click ? clickKey({ persona: env.persona.id, site, action: step.action, control: { role: step.control.role, label: step.control.label }, ...(click.option !== undefined ? { option: click.option } : {}), entered: step.entered }) : undefined;
			const me = { runId: run.runId, messages: run.messages };
			/** The commit records of other runs that the repeat rule can still see, and every record of this run. */
			const readKept = (): CommitRecord[] => readCommits(env.house, { since: env.now() - COMMITS_KEPT_MS, run: run.runId });
			/** The same, read at most once before the call: nothing waits between the checks that ask for them there. A failed read throws each time it is asked. */
			let got: { records: CommitRecord[] } | { err: unknown } | undefined;
			const commitRecords = (): CommitRecord[] => {
				if (got === undefined) {
					try {
						got = { records: readKept() };
					} catch (err) {
						got = { err };
					}
				}
				if ("err" in got) throw got.err;
				return got.records;
			};
			/** The id of the commit record this step kept, so its outcome line can say the form did not go. */
			let recordId: string | undefined;
			/** What the run's memo of sent forms held for this form before this step's commit wrote it; undefined while this step has written none. */
			let memoWas: { prev: ReturnType<RunChecks["sentBefore"]> } | undefined;
			/** The form did not go: the memo is put back as it was before this step, as the record is marked. Only what this step wrote is undone. */
			const unmemo = (outcome: string) => {
				if (sent === undefined || memoWas === undefined || !NOT_SENT.includes(outcome)) return;
				checks.forget(sent, memoWas.prev);
				memoWas = undefined;
			};
			const unsend = (outcome: string) => {
				if (recordId === undefined || !NOT_SENT.includes(outcome)) return;
				try {
					markNotSent(env.house, recordId, outcome);
				} catch (err) {
					// The record then counts as a send, which only ever blocks more.
					env.log(`WARN browser: a commit record could not be marked as not sent (${env.persona.id}): ${escapeControls(String((err as Error)?.message ?? err)).slice(0, 200)}`);
				}
			};
			/** The form went out, or was pressed and may have (`went` false): every other card for it is closed. A failure here does not undo the press. */
			const closeOthers = (except: string | undefined, went: boolean) => {
				if (!cards || cardKey === undefined) return;
				try {
					cards.supersede(env.persona.id, cardKey, except, sent, went);
				} catch (err) {
					env.log(`WARN browser: the other cards for a form that went could not be closed (${env.persona.id}): ${escapeControls(String((err as Error)?.message ?? err)).slice(0, 200)}`);
				}
			};
			// A card he sent for exactly this form, and this run is the one its wake message started: no check, and the grant binds every value.
			/** A card he sent lets the step go: no check, and the grant binds every value. `live` is a card a run waited on (his answer came while it waited), `line` what the persona is told. */
			/** What the persona is told of a card that is not there to press: he took it back, or it is closed. */
			const goneSentence = (id: string) => {
				const found = cards?.read(id);
				return found?.done && found.card.decision === "declined" ? S.cardTakenBack : S.cardNotOpen;
			};
			const allowedBy = (card: BrowserCard, line_: string, verdict: "allowance" | "card", why?: string): Judged => {
			const source = `card:${card.id}`;
			const decision: Decision = { verdict, basis: "card", source, card: card.id, commit: dest, ...(why !== undefined ? { why } : {}) };
				return {
					run: true,
					line: line_,
					exact: true,
					// A click card lets one form the page then sends go to this site, and nowhere else.
					...(card.click ? { site } : {}),
					commit() {
						// Read again right before the press: he may have taken it back since.
						if (!cards!.press(card.id, me, true)) throw new CardGone(goneSentence(card.id));
						recordId = ulid();
						appendCommit(env.house, { at: new Date(env.now()).toISOString(), persona: env.persona.id, run: run.runId, host, dest, basis: "card", source, ...(cardKey !== undefined ? { key: cardKey } : {}), ...(sent !== undefined ? { sent } : {}), id: recordId });
						if (!cards!.press(card.id, me)) {
							// Nothing goes: the record is of a form that did not.
							unsend("refused");
							throw new CardGone(goneSentence(card.id));
						}
						// The card is `pressing` now: what is left must not stop the press, which settles by what happened to it.
						try {
							if (sent !== undefined) {
								memoWas = { prev: checks.sentBefore(sent) };
								checks.took(sent, rev, source, env.now());
								mine.add(recordId);
							}
							checks.tookCard(site);
						} catch (err) {
							env.log(`WARN browser: the run's memo of a card press failed (${env.persona.id}): ${escapeControls(String((err as Error)?.message ?? err)).slice(0, 200)}`);
						}
					},
					settle(outcome, wasSent) {
						log(line(decision, outcome, wasSent));
						cards!.settle(card.id, outcome, wasSent);
						unsend(outcome);
						// The form went, or was pressed with an end that does not say (failed, or the page's scripts took it): any other card for it is closed, since it could send it a second time. Not for a press that was refused, stale or stopped.
						if (!NOT_SENT.includes(outcome)) closeOthers(card.id, wasSent);
						// He sent it for a run that waited, and it did not go: the page changed or the step was refused. It is over; the step is asked again, and he is asked by a new card.
						if (verdict === "card" && (outcome === "stale" || outcome === "refused")) {
							cards!.drop(card.id);
							checks.forgetRefusal(key);
						}
						// A press that was refused, stale or stopped did not send the form: the same form may be taken again in this run.
						unmemo(outcome);
					},
				};
			};
			const allowed = cards && cardKey !== undefined ? cards.allowance({ persona: env.persona.id, key: cardKey, messages: run.messages }) : undefined;
			if (allowed) return allowedBy(allowed, S.cardAllowed(allowed.id), "allowance");
			/** A card for this refusal, when one can be made: the sentence the persona gets, and the card's id. */
			const pendingCard = () => cards?.list().find((c) => c.persona === env.persona.id && ((c.run === run.runId && (c.state === "later" || c.state === "waiting") && (sameForm(c, { key: cardKey, sent }) || siteOf(c.host) === site)) || ((c.state === "allowed" || c.state === "live" || c.state === "pressing") && sameForm(c, { key: cardKey, sent }))));
			/** What the persona is told of a card that is pending for this step: asked, allowed for the run his Allow wakes, or being sent. */
			// An allowed card that is this run's own (the run holds its wake) and did not match exactly: the form is not as he saw it, so the card is closed here, and no new card is made for it in this run.
			const pendingSentence = (p: BrowserCard) => (p.state === "allowed" ? (cards!.changed(p.id, run.messages) ? S.cardChanged(p.id) : S.cardWaitsWake(p.id)) :p.state === "live" || p.state === "pressing" ? S.cardSendingNow(p.id) : S.cardPending(shownSite, p.id));
			/** `refuse`, or a card when one can be made: when he is probably there and the run has time, the run waits for his answer. */
			const cardOr = async (reason: CardReason, verdict: Decision["verdict"], why: string, d: Partial<Decision> = {}, sentence?: string, repeat?: string): Promise<Judged> => {
				// Any run may ask him on a card, within the caps: his Allow is what lets the step go.
				if (!cards || cardKey === undefined || (form ? meta.entries === undefined : !click)) return refuse(verdict, why, d, sentence);
				const said = effectLine(effect, step.control.label, step.choice?.to);
				const already = pendingCard();
				if (already) {
					log(line({ verdict, why, card: already.id, ...d }, "refused"));
					return { run: false, sentence: pendingSentence(already) };
				}
				// He is probably there: a message of his in this run, a Run now, or an answer of his to a card of this persona, in the last 15 minutes.
				const here = present({ now: env.now(), ...(words.newest ? { newestMs: words.newest.ms } : {}), ...(run.triggers?.includes("manual") && run.started !== undefined ? { manualStart: run.started } : {}), ...(cards.answeredAt(env.persona.id) !== undefined ? { answeredMs: cards.answeredAt(env.persona.id)! } : {}) });
				const waitMs = env.cardWaitMs !== undefined ? (here ? env.cardWaitMs : 0) : waitFor({ now: env.now(), deadline: run.deadline, present: here });
				const late = here && env.cardWaitMs !== 0 ? "time" : "away";
				const filed = cards.file({
					persona: env.persona.id,
					run: run.runId,
					host,
					page: where(step.page),
					control: { role: step.control.role, label: step.control.label },
					method: form ? form.method : "GET",
					to: form ? form.to : where(step.page),
					fields: form ? cardFieldsOf(meta.entries!, step.entered) : enteredFields(step.entered),
					...(click ? { click } : {}),
					reason,
					...(repeat !== undefined ? { repeat } : {}),
					...(words.newest ? { words: cut(words.newest.text, WORDS_MAX, "…") } : {}),
					origin: { from: run.origin?.from ?? "bots", hop: 0, quote: "", ...(run.origin as object) } as Origin,
					key: cardKey,
					...(sent !== undefined ? { sent } : {}),
					...(waitMs > 0 ? { wait_until: env.now() + waitMs } : { why_later: late as "time" | "away" }),
				});
				if ("refused" in filed) {
					log(line({ verdict, why, ...d }, "refused"));
					return { run: false, sentence: S.cardNone(said, why, filed.why) };
				}
				const card = filed.card;
				if (waitMs === 0) {
					log(line({ verdict, why, card: card.id, ...d }, "refused"));
					return { run: false, sentence: S.cardFiled(said, why, card.id, late) };
				}
				// The run holds its page, and the check's slot, until he answers or the wait ends.
				const how = await cards.wait(card.id, { ms: waitMs, run: run.runId, live: () => env.live?.() ?? true, ...(signal ? { signal } : {}) });
				const ended = (card_end: string) => log(line({ verdict, why, card: card.id, card_end, ...d }, "refused"));
				if (how === "allowed") {
					// A card he took back in between is in done/, whatever state it kept.
					const found = cards.read(card.id);
					if (found && !found.done && found.card.state === "live") return allowedBy(found.card, S.cardLive(card.id), "card", why);
					ended(cards.read(card.id)?.card.decision === "declined" ? "declined" : "stale");
					return { run: false, sentence: goneSentence(card.id) };
				}
				if (how === "refused") {
					ended("declined");
					checks.refuse(key, rev, why, site);
					return { run: false, sentence: S.cardDeclined(card.id, cards.read(card.id)?.card.note) };
				}
				ended(how === "timeout" ? "later" : how);
				if (how === "timeout") return { run: false, sentence: S.cardTimeout(said, why, card.id, clock(card.wait_until!)) };
				if (how === "steer") return { run: false, sentence: S.cardSteered(card.id) };
				if (how === "closed") return { run: false, sentence: S.cardClosed(card.id) };
				return { run: false, sentence: "Stopped." };
			};
			/** A refusal that no checker call is needed for: a card was sent on this site in this run, so he is asked rather than refused; else the card already pending names itself. */
			const memoOr = async (why: string, sentence: string): Promise<Judged> => {
				if (checks.cardSent(site)) return await cardOr("words", "memo", why, {}, sentence);
				const p = pendingCard();
				return refuse("memo", why, {}, p ? pendingSentence(p) : sentence);
			};
			if (checks.n >= MAX_CHECKS_PER_RUN) return refuse("capped", "the run's checks are used", {}, S.checksUsed);
			const before = checks.refusedBefore(key, rev);
			if (before) return memoOr(before, S.refusedEarlier(shownSite));
			// The same form is not sent twice in a run on words, whatever he writes: it goes on a card like any form his words do not cover, and only his Allow sends it again.
			const wentBefore = sent !== undefined ? checks.sentBefore(sent) : undefined;
			if (wentBefore) return cardOr("repeat", "memo", "it was already sent in this run", {}, S.tookEarlier, shortStamp(wentBefore.ms));
			// The memo dies with the judge (a restart, after which the adopted run opens a new browser): a commit record of this run for the same form that
			// this judge did not write counts as the memo does. One refused, stale or stopped does not, as the memo forgets it; one with no
			// outcome line (a crash between the record and the press), or one of another end, does. Records that cannot be read refuse the step, a read included.
			if (sent !== undefined) {
				let hit: (Commit & { ms: number }) | undefined;
				try {
					hit = commitRecords().find((r) => r.persona === env.persona.id && r.run === run.runId && sameForm(r, { key: cardKey, sent }) && !r.didNotGo && (r.id === undefined || !mine.has(r.id)));
				} catch (err) {
					env.log(`WARN browser: the commit records could not be read (${env.persona.id}): ${escapeControls(String((err as Error)?.message ?? err)).slice(0, 200)}`);
					return refuse("override", "the commit records could not be read", {}, S.recordFailed);
				}
				if (hit) return cardOr("repeat", "memo", "it was already sent in this run", {}, S.tookEarlier, shortStamp(hit.ms));
			}
			// What can only be a read does not need his words; anything else needs them, and a bare yes is not words.
			const canRead = meta.form === "get" || (["unknown", "choice", "dialog"].includes(step.effect) && !meta.entered);
			if (words.bare && !canRead) return cardOr("words", "bare", `${cap(owner.name)}'s newest message is a bare yes or no, which does not say what to do`);
			if (!words.any && !canRead) return cardOr("words", "none", `nothing ${owner.name} wrote in this run asks for it`);
			if (!env.modelReady()) return cardOr("unanswered", "unanswered", "the check did not answer", {}, S.checkSilent);
			// A step that needs his words needs the commit records to be readable, and no call is made when they are not.
			if (!canRead) {
				try {
					commitRecords();
				} catch (err) {
					env.log(`WARN browser: the commit records could not be read (${env.persona.id}): ${escapeControls(String((err as Error)?.message ?? err)).slice(0, 200)}`);
					return refuse("override", "the commit records could not be read", {}, S.recordFailed);
				}
			}
			const json = stepJson(step);
			if (json === undefined) return refuse("override", "the step is longer than the check reads", {}, step.form ? S.formBig : S.stepBig);
			// A step that can be a read is asked even when the site is closed to words checks: a `read` answer is fine, and any other answer is refused below.
			const closed = checks.closed(site, rev);
			if (closed && !canRead) return memoOr("the site is closed to words checks", S.siteClosed(shownSite));
			checks.n++;
			let text: string | undefined;
			try {
				const ctx: Context = { systemPrompt: CHECKER_PROMPT, messages: [{ role: "user", content: checkerInput(words, json), timestamp: env.now() }] };
				const res = await chargeTo(env.persona.id, () => env.check(ctx, { reasoning: CHECK_THINKING, maxTokens: CHECK_MAX_TOKENS, signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(env.checkMs ?? CHECK_MS)]) }));
				if (res.stopReason === "stop") text = res.content.map((c) => (c.type === "text" ? c.text : "")).join("");
			} catch (err) {
				env.log(`WARN browser: the check could not be asked (${env.persona.id}): ${escapeControls(String((err as Error)?.message ?? err)).slice(0, 200)}`);
			}
			if (text === undefined) return cardOr("unanswered", "unanswered", "the check did not answer", {}, S.checkSilent);
			const verdict = parseCheck(text);
			const counts = verdict !== undefined && verdict.kind !== "read";
			if (counts && closed) return memoOr("the site is closed to words checks", S.siteClosed(shownSite));
			const pool = stepStrings(step);
			let unread = false;
			let repeatStamp: string | undefined;
			let r: Accepted;
			try {
				r = accept({
					verdict,
					words,
					effect: step.effect,
					form: meta.form,
					entered: meta.entered,
					signedIn: false,
					step: stepValues(step),
					place: placeOf(step),
					echo: words.said ? [...pool, words.said] : pool,
					...(namedHost(step) !== undefined ? { site: namedHost(step)! } : {}),
					repeat: (e) => {
						// Read again after the call: the records must still be readable when the answer is acted on.
						let records: CommitRecord[];
						try {
							records = readKept();
						} catch (err) {
							env.log(`WARN browser: the commit records could not be read (${env.persona.id}): ${escapeControls(String((err as Error)?.message ?? err)).slice(0, 200)}`);
							unread = true;
							throw err;
						}
						const hit = isRepeat(records, env.now(), { persona: env.persona.id, run: run.runId, host, source: e.id });
						if (hit) repeatStamp = shortStamp(hit.ms);
						return hit ? `it was done before on ${oneLine(host, 100)}, ${shortStamp(hit.ms)}, in an earlier run` : undefined;
					},
				}, owner);
			} catch (err) {
				// The records could not be read after the model's answer: refused, with its line, and nothing pressed.
				if (unread) return refuse("override", "the commit records could not be read", {}, S.recordFailed);
				throw err;
			}
			// A words verdict that is refused counts, and two of them close the site to words checks until his words change. An allowed one does not.
			if (counts && !r.run) checks.refusedWords(site, rev);
			// In a run he did not start, persona.md's words take a site only so many times in one run.
			const capped = r.run && r.basis === "words" && r.entry.id === "standing" && run.trusted !== true;
			if (capped && checks.standingTaken(site) >= STANDING_COMMITS_PER_SITE) return refuse("memo", `this run has already taken ${STANDING_COMMITS_PER_SITE} steps on ${shownSite} on persona.md's words`, {}, S.standingCap(siteDomain(site) || shownSite, STANDING_COMMITS_PER_SITE));
			if (!r.run) {
				// What the model said is remembered only when it was a no: a failure to answer may answer the next time.
				if (r.verdict === "no") checks.refuse(key, rev, r.why, site);
				return cardOr(r.card ?? "words", r.verdict, r.why, {}, r.sentence, repeatStamp);
			}
			const quote = r.basis === "words" ? oneLine(r.quote, 300) : "";
			const said = r.basis === "read" ? "[browser] Checked: this only reads or prepares." : r.entry.id === "standing" ? `[browser] Checked: your persona.md covers it: “${quote}”.` : `[browser] Checked: ${cap(owner.name)}'s words cover it: “${quote}” (the message of ${shortStamp(r.entry.ms ?? env.now())}).`;
			const decision: Decision = r.basis === "read" ? { verdict: "read", basis: "read" } : { verdict: "words", basis: "words", source: r.entry.id, quote: r.quote, commit: dest };
			return {
				run: true,
				line: said,
				commit() {
					if (r.basis !== "words") return;
					recordId = ulid();
					appendCommit(env.house, { at: new Date(env.now()).toISOString(), persona: env.persona.id, run: run.runId, host, dest, basis: "words", source: r.entry.id, ...(cardKey !== undefined ? { key: cardKey } : {}), ...(sent !== undefined ? { sent } : {}), id: recordId });
					if (sent !== undefined) {
						memoWas = { prev: checks.sentBefore(sent) };
						checks.took(sent, rev, entryKey(r.entry), env.now());
						mine.add(recordId);
					}
					if (capped) checks.tookStanding(site);
				},
				settle(outcome, wasSent) {
					log(line(decision, outcome, wasSent));
					unsend(outcome);
					// The form went, or was pressed with an end that does not say: a card for it, nobody's answer or his Allow alike, is closed, since it could send it a second time. Not for a step that was refused, stale or stopped.
					if (r.basis === "words" && !NOT_SENT.includes(outcome)) closeOthers(undefined, wasSent);
					// The step was refused or stale before the press, or the browser stopped a form and the grant was not used: the same form may be taken again in this run, and its record is marked as not sent (what the page's own scripts sent meanwhile is outside what the browser sees).
					unmemo(outcome);
					// Whatever the page did after it, a press that was dispatched is told: the form went (`wasSent`), a form was stopped, or the step was pressed. A refusal and a stale page are not.
					const dispatched = outcome === "done" || outcome === "moved" || outcome === "redirect" || outcome === "failed" || outcome === "stopped";
					if (r.basis === "words" && r.entry.id === "standing" && run.trusted !== true && dispatched && env.notice) {
						const site = oneLine(host, 100);
						const told =
							outcome === "stopped"
								? `${env.name(env.persona.id)} ${didWhat(step)} on ${site} on the words in its persona.md (“${quote}”). The browser stopped the form the page then sent, so that form did not go. What the page's own scripts did is not known.`
								: `${env.name(env.persona.id)} ${didWhat(step)} on ${site} in a run you did not start (${startedBy(run, env.name, env.house.owner)}), because its persona.md says: “${quote}”. ${
										wasSent
											? `It sent a form to ${site}.${outcome === "redirect" ? " The site then sent it on to another site, which the browser stopped." : outcome === "failed" ? " What the page did then is not known." : ""}`
											: outcome === "failed"
												? "It was pressed, and what the page did then is not known: the page's own scripts may have sent something."
												: "What the page did with it is not known: the page's own scripts may have sent something."
									}`;
						env.notice(told, `browser-standing-${run.runId}-${ulid().toLowerCase()}`, env.persona.id);
					}
				},
			};
		},
	};
}
