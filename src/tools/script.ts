// bots_script_propose: a persona with the opt-in `script_propose` asks to install a script, optionally with a job on its
// own persona.md. It writes a card for the owner and nothing else: no install, no run (script-card.ts has the rest). Exactly
// once across a crash: the card's id is memoized before the file is written, and a rerun finds the file. Refusals are
// memoized too, so a rerun tells the model the same thing.
import { defineTool } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { ulid } from "../house.ts";
import { cap, LEGACY_OWNER_ID, type Owner } from "../owner.ts";
import { ADMIN } from "../persona.ts";
import { localIso } from "../records.ts";
import { checkScriptText, jobsUsing, MAX_PENDING_SCRIPT_CARDS, MAX_WHY_BYTES, mentionedBy, readDoneScriptCards, readPendingScriptCards, REFUSAL_COOLDOWN_MS, staleReason, readPersonaFile, readScriptCard, scriptCardHash, scriptState, sha256, withJob, writeScriptCard, type CardJob, type ScriptCard } from "../script-card.ts";
import { hasHidden } from "../text.ts";
import { caller, personaOf, text, type ToolEnv } from "./common.ts";

export type ScriptEnv = ToolEnv & { scriptCardAdded?(c: ScriptCard): void };

const reply = (c: Pick<ScriptCard, "id" | "name">, owner: Owner) => `Proposed script card ${c.id} for scripts/${c.name}. Nothing is installed or run: ${cap(owner.name)} reads the exact text and decides, and the outcome comes back as a message. End your turn, or carry on with other work.`;

/** The job the tool was given, as a bots.jobs entry for the loader to check. Unknown keys (script, persona, ...) are refused, not ignored. */
function jobInput(job: unknown, name: string): Record<string, unknown> {
	if (!job || typeof job !== "object" || Array.isArray(job)) throw new Error("job must be {id, cron, to?, timeout?}");
	const j = job as Record<string, unknown>;
	for (const k of Object.keys(j)) if (!["id", "cron", "to", "timeout"].includes(k)) throw new Error(`job: unknown field \`${k}\`; it takes id, cron, to and timeout, and the script is this card's`);
	for (const [k, v] of Object.entries(j)) if (typeof v === "string" && hasHidden(v)) throw new Error(`job: ${k} has control, bidi or zero-width characters`);
	return { id: j.id, cron: j.cron, script: name, ...(j.to === undefined || j.to === null ? {} : { to: j.to }), ...(j.timeout === undefined || j.timeout === null ? {} : { timeout: j.timeout }) };
}

export function scriptTools(env: ScriptEnv) {
	const propose = defineTool({
		name: "bots_script_propose",
		description:
			`Ask ${env.house.owner.name} to install a script in the house's scripts/ folder, optionally with a job on your own persona.md that runs it on a cron. ${cap(env.house.owner.name)} sees the exact text and approves or rejects it on a card; nothing is installed or run until it is approved. A script runs as ${env.house.owner.name}, with no sandbox, so propose only what the task needs, and say why. The outcome comes back as a message. End your turn after proposing, or carry on with other work.`,
		parameters: obj({
			name: str({ description: "The file name in scripts/: lower case letters, digits, _ and -, at most 60, optionally ending in .sh." }),
			content: str({ description: "The complete script: line 1 #!/bin/sh, #!/bin/bash, #!/bin/zsh or #!/usr/bin/env <program> with no arguments, then plain ASCII, at most 32 KB and 1000 lines." }),
			why: str({ description: `One line: why this script is needed. ${cap(env.house.owner.name)} reads it.` }),
			job: opt(
				obj({
					id: str({ description: "a-z, 0-9 and _." }),
					cron: str({ description: "As bots.schedule: minute hour day month weekday." }),
					to: opt(str({ description: `Who gets the output: ${env.house.owner.id === LEGACY_OWNER_ID ? "alex (default)" : `left out (default: the output goes to ${env.house.owner.name})`} or persona (a message to you, quoted as data).` })),
					timeout: opt(str({ description: "Like 5m; default 5m, at most 15m." })),
				}),
			),
		}),
		replay: "safe",
		execute: async ({ name, content, why, job }, api, context) => {
			const c = await caller(api, context);
			const me = personaOf(c);
			if (!me || !c.run) return text("Not proposed: scripts are proposed only from a persona's run.");
			const fixed = await api.memo<{ id: string; asked_at: string }>("script-card", { id: `script_${ulid(env.now())}`, asked_at: localIso(env.now()) }, context);
			const found = readScriptCard(env.house, fixed.id);
			if (found) {
				// A crash may have cut an earlier attempt off before the owner was told; the notice's id makes it once.
				if (!found.done) env.scriptCardAdded?.(found.card);
				return text(reply(found.card, env.house.owner));
			}
			const refused = await api.memo<string>("refused", context);
			if (refused !== undefined) return text(refused);
			const no = async (why: string) => text(await api.memo<string>("refused", `Not proposed: ${why}.`, context));
			if (me === ADMIN) return no("the admin does not propose scripts");
			const persona = env.personas().personas.get(me);
			if (!persona?.tools.includes("script_propose")) return no(`you do not have this tool; ${env.house.owner.name} gives it with bots.tools: [script_propose]`);
			const why_ = String(why ?? "").trim();
			if (!why_) return no("the why is empty");
			if (Buffer.byteLength(why_) > MAX_WHY_BYTES) return no(`the why is over ${MAX_WHY_BYTES} bytes`);
			if (hasHidden(why_)) return no("the why has control, bidi or zero-width characters");
			try {
				checkScriptText(name, content, env.house.owner);
			} catch (err) {
				return no((err as Error).message);
			}
			const n = name as string;
			const script = content as string;
			// A card gone stale can never be approved: it neither counts against the cap nor stands in for a new proposal.
			const pending = readPendingScriptCards(env.house).filter((x) => x.persona === me && !staleReason(env.house, x, env.config));
			const st = scriptState(env.house.root, n);
			if (st.kind === "bad") return no(st.why);
			if (st.kind === "file" && st.text === script && !job) return no("the script is already there, unchanged, and no job asks to run it");
			const own = readPersonaFile(env.house, me);
			if (!own) return no("your persona.md cannot be read as a plain file");
			let cardJob: CardJob | null = null;
			if (job) {
				try {
					const { parsed } = withJob(own.text, me, jobInput(job, n), env.house.owner, env.config);
					const j = parsed.jobs.at(-1)!;
					cardJob = { id: j.id, cron: j.cron, to: j.to, timeoutMs: j.timeoutMs };
				} catch (err) {
					return no(`job: ${(err as Error).message}`);
				}
			}
			const same = pending.find((x) => x.name === n && x.sha256 === sha256(script) && JSON.stringify(x.job) === JSON.stringify(cardJob));
			if (same) return text(reply(same, env.house.owner));
			if (pending.length >= MAX_PENDING_SCRIPT_CARDS) return no(`${MAX_PENDING_SCRIPT_CARDS} of your scripts already wait for ${env.house.owner.name}; ask again after they are answered`);
			const refusedAt = readDoneScriptCards(env.house)
				.filter((x) => x.persona === me && x.decision === "rejected" && x.decided_at)
				.map((x) => Date.parse(x.decided_at!))
				.reduce((a, b) => Math.max(a, b), -Infinity);
			if (env.now() - refusedAt < REFUSAL_COOLDOWN_MS) return no(`${cap(env.house.owner.name)} refused one of your scripts less than ${REFUSAL_COOLDOWN_MS / 60_000} minutes ago; do not propose another until then, and ask ${env.house.owner.id} with bots_ask if the task still needs one`);
			const card: ScriptCard = {
				id: fixed.id,
				persona: me,
				run: c.run.runId,
				requested_by: c.run.senders ?? [],
				name: n,
				content: script,
				sha256: sha256(script),
				hash: "",
				why: why_,
				job: cardJob,
				base: st.kind === "file" ? { sha256: st.sha256, mode: st.mode, text: st.text } : null,
				persona_md: own.sha,
				origin: c.run.origin ?? { from: "bots", hop: 0, quote: "(no run on record)" },
				untrusted: c.run.trusted !== true,
				continuous: persona.session === "continuous",
				jobs_using: jobsUsing(env.house, n),
				mentioned_by: mentionedBy(env.house.root, n),
				asked_at: fixed.asked_at,
			};
			card.hash = scriptCardHash(card);
			writeScriptCard(env.house, card);
			env.log(`EVENT script-card ${card.id} ${me} ${card.name} sha256=${card.sha256}`);
			env.scriptCardAdded?.(card);
			return text(reply(card, env.house.owner));
		},
	});
	return { propose };
}
