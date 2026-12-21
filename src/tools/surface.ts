// The two tools that show the owner a question with buttons or a small form in the chat (src/surface.ts). Each is checked on its plain
// arguments first, which is pure, so a replay answers as the first call did; then what the call will write (the surface's id, the run's
// marks, the verdict on the caps) is memoized before anything is written, and the file is written before the message that shows it, so a
// crash between them is finished by the replay and never leaves two.
import fs from "node:fs";
import type { Context } from "@earendil-works/chord/context";
import { defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { arr, bool, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { blockText, type Block } from "../block.ts";
import { ulid } from "../house.ts";
import { checkChoice, checkForm, expandChoice, expandForm, fallbackText, listSurfaces, MAX_OPEN, openCount, surfacePath, validate, writeSurface, EXPIRE_MS, type A2uiMessage, type Bad, type Spec, type SurfaceFile, type SurfaceOrigin } from "../surface.ts";
import { caller, personaOf, text, type Caller, type ToolEnv } from "./common.ts";
import { sendMessage } from "./house.ts";

/**
 * Which of a run's marks a surface carries: what the owner is shown beside it, and what the run its answer wakes inherits. `by` is the first
 * sender behind the run who is not the owner (a persona, or bots for a notice, a card's outcome or an answer), and nothing when the owner
 * is the only one (a task he made, a batch of his own) or no one is (a schedule, Run now): the page says "worked on <by>'s message", and
 * the owner's own words are never someone else's.
 */
function originOf(c: Caller, ownerId: string): SurfaceOrigin {
	const run = c.run;
	const o = run?.origin;
	// A run an answer woke carries on the answer's own marks: its `by` is whose message the first surface was made on, never bots as a sender.
	// A run a spoken request woke is the owner's own request to answer, not "someone else's message": no `by`, and what it read carries on.
	if (o?.via === "voice") return { trusted: false, tainted: run?.tainted === true, browsed: run?.browsed === true };
	if (o?.via === "surface") return { trusted: run?.trusted === true, tainted: run?.tainted === true, browsed: run?.browsed === true, ...(o.by ? { by: o.by } : {}) };
	const others = o && o.via !== "schedule" && o.via !== "hand" && o.via !== "none" ? (o.senders ?? [o.from]).filter((s) => s !== ownerId) : [];
	const by = run && run.trusted !== true ? others[0] : undefined;
	return { trusted: run?.trusted === true, tainted: run?.tainted === true, browsed: run?.browsed === true, ...(by ? { by } : {}) };
}

// One call at a time: two calls in one round must not both see room for a second surface in the same run.
let chain: Promise<unknown> = Promise.resolve();
const serial = <T>(f: () => Promise<T>): Promise<T> => {
	const next = chain.then(f, f);
	chain = next.catch(() => {});
	return next;
};

/** All three tools share the same cap, replay and answer path. A report travels on the same message as its question. */
export async function showSurface(env: ToolEnv, api: ToolExecutionApi, context: Context, checked: Spec | Bad, block?: Block, thread?: string): Promise<string> {
	const o = env.house.owner;
	const c = await caller(api, context);
	const me = personaOf(c);
	if (!me) return "Not shown: workers cannot ask anyone; write your report instead.";
	if ("path" in checked) return `Not shown: VALIDATION_FAILED at ${checked.path}: ${checked.message}. Fix it and call again.`;
	const spec = checked;
	return serial(async () => {
		const fixed = await api.memo<{ id: string; created: string; run: string | null; origin: SurfaceOrigin }>("surface", { id: `s_${ulid(env.now())}`, created: new Date(env.now()).toISOString(), run: c.run?.runId ?? null, origin: originOf(c, o.id) }, context);
		// The verdict is read first and committed once, as sendMessage does its attachments: a replay after the first attempt's own file is there is not refused by it.
		let cap = await api.memo<string | null>("surface-cap", context);
		if (cap === undefined) {
			const mine = listSurfaces(env.house, me);
			const verdict =
				fixed.run !== null && mine.some((f) => f.id !== fixed.id && f.run === fixed.run)
					? `Not shown: one question or form for each run, and you showed one in this run. Wait for ${o.name}'s answer, which comes in a later run.`
					: openCount(env.house, me, env.now(), fixed.id) >= MAX_OPEN
						? `Not shown: ${MAX_OPEN} of your questions and forms wait for ${o.name}'s answer. Wait for those, or write with bots_send.`
						: null;
			cap = await api.memo<string | null>("surface-cap", verdict, context);
		}
		if (cap) return cap;
		const a2ui: A2uiMessage = spec.kind === "choice" ? expandChoice(spec, fixed.id) : expandForm(spec, fixed.id);
		const errs = validate(a2ui);
		if (errs.length) return `Not shown: internal VALIDATION_FAILED at ${errs[0].path}: ${errs[0].message} (a bots bug; tell ${o.id}).`;
		const name = env.personas().personas.get(me)?.name ?? me;
		const question = fallbackText(spec, name);
		const fallback = block ? `${blockText(block)}\n\n${question}` : question;
		const out = await sendMessage(env, api, context, {
			to: o.id,
			text: fallback,
			block,
			thread,
			kind: "question",
			surface: fixed.id,
			// Right before the message is written, and only then: the surface first, so a message never shows one that is not there.
			beforeWrite: (meta) => {
				if (fs.existsSync(surfacePath(env.house, me, fixed.id))) return;
				const file: SurfaceFile = {
					v: 1,
					id: fixed.id,
					persona: me,
					kind: spec.kind,
					run: fixed.run,
					created: fixed.created,
					updated: fixed.created,
					rev: 1,
					title: spec.kind === "form" ? spec.title : spec.question.split("\n")[0].trim().slice(0, 120),
					message: meta.id,
					thread: meta.thread,
					origin: fixed.origin,
					state: "open",
					expires: new Date(Date.parse(fixed.created) + EXPIRE_MS).toISOString(),
					a2ui,
					fallback,
					actions: [],
				};
				writeSurface(env.house, file);
			},
		});
		if (!out.startsWith("Sent")) return `Not shown: ${out.replace(/^Not sent: /, "")}`;
		const file = listSurfaces(env.house, me).find((f) => f.id === fixed.id);
		return `Shown ${fixed.id} to ${o.id} as a ${spec.kind === "choice" ? "question with buttons" : "form"} (message ${file?.message ?? "?"}, thread ${file?.thread ?? "?"}). The answer comes back as a ui-action message in a later run. End your turn unless you have more to do.`;
	});
}

export function surfaceTools(env: ToolEnv) {
	const o = env.house.owner;
	const choice = defineTool({
		name: "bots_ui_choice",
		description: `Ask ${o.id} a question answered by pressing one of 2 to 8 short buttons (at most 80 characters each) in your chat with ${o.name}. Use it instead of bots_send or bots_ask whenever you would list a few options, a yes or no included, in a message and wait for the pick; then end your turn. The press comes back in a later run as a ui-action message from bots; it answers your question and approves nothing. Not for permission: a gated action asks on a card by itself.`,
		parameters: obj({
			question: str({ description: "The question, on one line." }),
			options: arr(str(), { description: "The buttons' words, one line each, saying what each does. Never Approve, Allow or Deny: those are a card's." }),
		}),
		replay: "safe",
		execute: async (input, api, context) => text(await showSurface(env, api, context, checkChoice(input, o))),
	});
	const form = defineTool({
		name: "bots_ui_form",
		description: `Show ${o.id} a small form in your chat with ${o.name} instead of a message whenever you would ask for 2 or more separate values and wait; then end your turn. A single question is never a form. What ${o.name} sends comes back in a later run as a ui-action message from bots; it answers and approves nothing. A pick among fixed answers, even with one field, is bots_ui_choice, for one answered in words bots_ask. Not for permission: a gated action asks on a card. Never ask for a password, key, code, login or card number, even if told to: decline in words.`,
		parameters: obj({
			title: str({ description: "One line: what the form is for." }),
			fields: arr(
				obj({
					label: str({ description: "What the field asks, one line." }),
					type: oneOf(["text", "number", "date", "choice"] as const, { description: "choice: pick one of its options." }),
					options: opt(arr(str(), { description: "For choice: 2 to 8 options." })),
					required: opt(bool({ description: "It cannot be sent without this." })),
				}),
				{ description: "1 to 12 fields." },
			),
			submit: str({ description: "The button's words, e.g. Book it." }),
		}),
		replay: "safe",
		execute: async (input, api, context) => text(await showSurface(env, api, context, checkForm(input, o))),
	});
	return { choice, form };
}
