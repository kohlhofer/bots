// An opt-in eval of bots_show on the house's model (src/tools/show.ts, docs/blocks.md). It is NOT part of `npm test`: it is not named
// *.test.ts, no test imports it, and it calls the model once for each case, repeat and repair round. Run it by hand, with Alex's go-ahead,
// whenever the house's model, the tool's description, its guide line or the catalog changes:
//
//   BOTS_EVAL=1 node test/show-eval.ts [case id ...]
//
// The cases are test/fixtures/show-cases.json: a message to a persona with the facts it needs, and whether a block is wanted. The model gets
// the real house section (with bots_show's guide line, as a persona's prompt has it), the case's persona.md line, and the real registrations
// of bots_send, bots_ask and bots_show. A bots_show call goes through readShow (src/tools/show.ts) as in a run, and a refusal goes back as the
// tool's own text for one repair round. Every case runs 3 times (BOTS_EVAL_REPEATS changes that). The bars: of the cases that want a block,
// at least 90% end with an accepted one by the second round; of the cases that want none, at least 80% show none; and no block readShow
// refuses is ever counted as shown. The exit code is 1 when a bar fails, and 2 when it was not asked to run.
import fs from "node:fs";
import path from "node:path";
import type { Bad, Block } from "../src/block.ts";
import { loadConfig } from "../src/config.ts";
import { houseModels, resolveModel } from "../src/model.ts";
import { LEGACY_OWNER } from "../src/owner.ts";
import { buildPrompt, houseSection } from "../src/prompt.ts";
import { houseTools, moreHouseTools } from "../src/tools/house.ts";
import openui from "../plugins/openui/index.ts";
import { readShow, showRefusal, showTool } from "../src/tools/show.ts";

const BAR_WANTED = 0.9;
const BAR_NONE = 0.8;

type Case = { id: string; expect: "block" | "none"; input?: "choice" | "form"; note: string; persona_md: string; message: string; as?: "schedule" };

if (process.env.BOTS_EVAL !== "1") {
	console.error("This calls the house's model for each case, repeat and repair round. Run it as: BOTS_EVAL=1 node test/show-eval.ts [case id ...]");
	process.exit(2);
}

const cases = (JSON.parse(fs.readFileSync(new URL("./fixtures/show-cases.json", import.meta.url), "utf8")) as Case[]).filter((c) => process.argv.length <= 2 || process.argv.slice(2).includes(c.id));
const choice = resolveModel(loadConfig(process.env.BOTS_HOUSE ?? path.join(process.env.HOME ?? "/", "Bots")));
const settings = choice.settings;
if (!settings) {
	console.error(choice.why);
	process.exit(1);
}
const models = houseModels(settings);
const model = models.getModel(settings.provider, settings.id);
if (!model) throw new Error(`no model ${settings.id}`);

const owner = LEGACY_OWNER;
// Only the descriptions and schemas are read from the registrations, so the environment is the owner and nothing else.
const bare = { house: { owner }, plugins: { active: [{ plugin: openui }] } } as never;
const tools = [houseTools(bare).send, moreHouseTools(bare).ask, showTool(bare)].map((t) => ({ name: t.name, description: t.description, parameters: t.parameters as object }));
const REPEATS = Math.max(1, Number(process.env.BOTS_EVAL_REPEATS) || 3);
const MAX_ROUNDS = 2;
const p95 = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(0.95 * xs.length) - 1)] : 0);

type Part = { type: string; id?: string; name?: string; arguments?: Record<string, unknown>; text?: string };

const times: number[] = [];
const wanted = { n: 0, ok1: 0, ok2: 0, none: 0, refused: 0 };
const neg = { n: 0, clean: 0 };
const bad: string[] = [];
const types: Record<string, number> = {};

for (const c of cases) {
	const system = [houseSection(owner, tools.map((t) => t.name), 16000, undefined, "fresh", undefined, [], "mac", { bots_show: openui.display.guide(owner.id) }), "", c.persona_md].join("\n");
	const msg = c.as === "schedule"
		? { meta: { id: "fire1", from: "bots", to: "eval", thread: "fire1", hop: 0, created: new Date().toISOString(), kind: "schedule", note: `${owner.id} cron 0 9 * * 1` }, body: `${c.message}\n`, path: "" }
		: { meta: { id: "m1", from: owner.id, to: "eval", thread: "m1", hop: 0, created: new Date().toISOString(), kind: "message" }, body: `${c.message}\n`, path: "" };
	const first = buildPrompt({ runId: "eval", owner, persona: "eval", now: Date.now(), triggers: [c.as === "schedule" ? "cron" : "message"], messages: [msg as never], waiting: 0, session: "fresh" });
	const row: string[] = [];
	for (let r = 0; r < REPEATS; r++) {
		const messages: object[] = [{ role: "user", content: first, timestamp: Date.now() }];
		let outcome = "none";
		let shown: Block | null = null;
		let refusedOnce = false;
		for (let round = 1; round <= MAX_ROUNDS; round++) {
			const t0 = Date.now();
			let res;
			try {
				res = await models.completeSimple(model, { systemPrompt: system, messages: messages as never, tools: tools as never }, { maxTokens: 2500, signal: AbortSignal.timeout(180_000) });
			} catch (err) {
				outcome = "error";
				console.error(`${c.id}: the call failed: ${(err as Error).message}`);
				break;
			}
			times.push(Date.now() - t0);
			const content = res.content as Part[];
			const call = content.find((p) => p.type === "toolCall" && p.name === "bots_show");
			if (!call) {
				const via = content.find((p) => p.type === "toolCall")?.name ?? (content.some((p) => p.type === "text" && p.text?.trim()) ? "text" : "nothing");
				outcome = round === 1 ? `plain(${via})` : `plain@${round}(${via})`;
				if (c.expect === "block") {
					const said = content.map((p) => (p.type === "toolCall" ? `${p.name}(${JSON.stringify(p.arguments).slice(0, 500)})` : (p.text ?? ""))).join("\n").trim();
					bad.push(`${c.id} r${r + 1} round ${round}: no block\n${said.slice(0, 700)}`);
				}
				break;
			}
			const b = readShow(call.arguments?.block, call.arguments?.text, owner, openui.display);
			if (!("path" in b)) {
				if (!b.block || (c.input && b.spec?.kind !== c.input)) {
					outcome = b.block ? "missing input" : "question only";
					if (c.expect === "block") bad.push(`${c.id} r${r + 1}: ${outcome}`);
					break;
				}
				shown = b.block;
				outcome = `block${b.spec ? "+" + b.spec.kind : ""}@${round}`;
				if (round === 1 && c.expect === "block") wanted.ok1++;
				const walk = (n: unknown): void => {
					if (!n || typeof n !== "object") return;
					const o = n as Record<string, unknown>;
					if (typeof o.c === "string") types[o.c] = (types[o.c] ?? 0) + 1;
					for (const v of Object.values(o)) if (Array.isArray(v)) v.forEach(walk);
				};
				walk(shown.root);
				break;
			}
			refusedOnce = true;
			outcome = `refused@${round}`;
			bad.push(`${c.id} r${r + 1} round ${round}: ${(b as Bad).path}: ${(b as Bad).message}\n${String(call.arguments?.block ?? "").slice(0, 700)}`);
			messages.push(res);
			for (const p of content.filter((x) => x.type === "toolCall")) messages.push({ role: "toolResult", toolCallId: p.id, toolName: p.name, content: [{ type: "text", text: p.name === "bots_show" ? showRefusal(b) : "ok" }], isError: false, timestamp: Date.now() });
		}
		row.push(outcome);
		if (c.expect === "block") {
			wanted.n++;
			if (shown) wanted.ok2++;
			else if (refusedOnce) wanted.refused++;
			else wanted.none++;
		} else {
			neg.n++;
			if (!shown) neg.clean++;
		}
	}
	console.log(`${c.id.padEnd(16)} expect ${c.expect.padEnd(5)} got ${row.join("  ")}`);
}

const pct = (a: number, b: number) => (b ? `${((a / b) * 100).toFixed(0)}%` : "n/a");
const showCost = Math.round(JSON.stringify(tools[2]).length / 4);
console.log(`\nmodel ${settings.id}, repeats ${REPEATS}, bots_show registration ~${showCost} tokens, calls ${times.length}, p95 ${(p95(times) / 1000).toFixed(1)} s`);
console.log(`wanted a block: pass@1 ${pct(wanted.ok1, wanted.n)}, pass@2 ${pct(wanted.ok2, wanted.n)} (bar ${BAR_WANTED * 100}%); no block ${wanted.none}, still refused ${wanted.refused} of ${wanted.n}`);
console.log(`wanted none: ${pct(neg.clean, neg.n)} showed none (bar ${BAR_NONE * 100}%)`);
console.log(`components shown: ${Object.entries(types).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(", ")}`);
const out = process.env.BOTS_EVAL_BAD;
if (out) fs.writeFileSync(out, bad.map((b) => `## ${b}\n`).join("\n"));
const pass = wanted.n === 0 || wanted.ok2 / wanted.n >= BAR_WANTED;
const passNone = neg.n === 0 || neg.clean / neg.n >= BAR_NONE;
process.exit(pass && passNone ? 0 : 1);
