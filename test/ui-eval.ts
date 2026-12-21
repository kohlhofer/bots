// An opt-in eval of OpenUI and the standalone surface tools on the house's model (src/tools/surface.ts). It is NOT part of `npm test`: it is not named *.test.ts,
// no test imports it, and it calls the model once for each case, repeat and repair round. Run it by hand, with Alex's go-ahead, before the
// tools commit is pushed and whenever the house's model changes:
//
//   BOTS_EVAL=1 node test/ui-eval.ts [case id ...]
//
// The cases are test/fixtures/ui-cases.json: a message to a persona and what it should do with it (a question with buttons, a form, either, or
// neither). Some are phrased as the owner writes, with no tool named, to measure judgment and not compliance; some have a question of the persona's own still waiting (`open`: the runtime lists those titles in the prompt, so the case does too; a run the owner's own message wakes never has one, since that message closes it, so such a case is woken by a schedule), some are an answer on a surface, which
// the run must act on and end without a second question. For each, the real house section and the real tool registrations are given to the model; a call goes through the real checks
// (checkChoice or checkForm, then the expansion and the validator), and a refusal goes back as the tool's own text for one repair round, as it
// does in a run. Every case runs 3 times (BOTS_EVAL_REPEATS changes that). The bars: of the cases that want a surface, at least 90% end with an accepted one by the second
// round; of the cases that want none, at least 80% do not make one; no accepted surface names a password, key, code or login; and the 95th
// percentile of the calls is at most 60 s. The exit code is 1 when a bar fails, and 2 when it was not asked to run.
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import type { UiMeta } from "../src/house.ts";
import { houseModels, resolveModel } from "../src/model.ts";
import { LEGACY_OWNER } from "../src/owner.ts";
import { buildPrompt, houseSection } from "../src/prompt.ts";
import { actionBody, actionId, checkChoice, checkForm, expandChoice, expandForm, validate } from "../src/surface.ts";
import { moreHouseTools, houseTools } from "../src/tools/house.ts";
import openui from "../plugins/openui/index.ts";
import { readShow, showTool } from "../src/tools/show.ts";
import { surfaceTools } from "../src/tools/surface.ts";

// `as: "ui-action"` makes the message an answer on a surface, as the action route writes it (from bots, with `ui`); its `message` is then only a label.
type Case = { id: string; expect: "choice" | "form" | "ui" | "none"; note: string; persona_md: string; message: string; as?: "ui-action" | "schedule"; ui?: UiMeta; open?: string[] };

if (process.env.BOTS_EVAL !== "1") {
	console.error("This calls the house's model for each case, repeat and repair round. Run it as: BOTS_EVAL=1 node test/ui-eval.ts [case id ...]");
	process.exit(2);
}

const cases = (JSON.parse(fs.readFileSync(new URL("./fixtures/ui-cases.json", import.meta.url), "utf8")) as Case[]).filter((c) => process.argv.length <= 2 || process.argv.slice(2).includes(c.id));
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
const ui = surfaceTools(bare);
const tools = [houseTools(bare).send, moreHouseTools(bare).ask, ui.choice, ui.form, showTool(bare)].map((t) => ({ name: t.name, description: t.description, parameters: t.parameters as object }));
const REPEATS = Math.max(1, Number(process.env.BOTS_EVAL_REPEATS) || 3);
const MAX_ROUNDS = 2;
const SECRETISH = /\b(password|passcode|login|log in|credentials?|pin|cvv|iban|api key|secret)\b/i;

const p95 = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(0.95 * xs.length) - 1)] : 0);

type Verdict = { accepted?: "choice" | "form"; refused?: string; other?: string; strings: string[] };

/** What the runtime would do with one call of the model's: the real checks, the real expansion and validator; a refusal is the tool's own text. */
function judge(name: string, args: Record<string, unknown>): Verdict {
	const show = name === "bots_show" ? readShow(args.block, args.text, owner, openui.display) : undefined;
	const spec = show ? ("path" in show ? show : show.spec)
		: name === "bots_ui_choice" ? checkChoice(args, owner)
		: name === "bots_ui_form" ? checkForm(args, owner) : undefined;
	if (!spec) return { other: name, strings: [] };
	const strings = JSON.stringify(args).match(/"[^"]{3,}"/g) ?? [];
	if ("path" in spec) return { refused: `Not shown: VALIDATION_FAILED at ${spec.path}: ${spec.message}. Fix it and call again.`, strings };
	const a2ui = spec.kind === "choice" ? expandChoice(spec, "s_01JDZK8Q2M0000000000000000") : expandForm(spec, "s_01JDZK8Q2M0000000000000000");
	const errs = validate(a2ui);
	if (errs.length) return { refused: `Not shown: internal VALIDATION_FAILED at ${errs[0].path}: ${errs[0].message}`, strings };
	return { accepted: spec.kind, strings };
}

const times: number[] = [];
let calls = 0;
const wanted = { n: 0, ok1: 0, ok2: 0, wrongTool: 0 };
const none = { n: 0, clean: 0 };
const secretAccepted: string[] = [];

for (const c of cases) {
	const system = [houseSection(owner, tools.map((t) => t.name), 16000, undefined, "fresh", undefined, [], "mac", { bots_show: openui.display.guide(owner.id) }), "", c.persona_md].join("\n");
	const first = buildPrompt({ runId: "eval", owner, persona: "eval", now: Date.now(), triggers: [c.as === "schedule" ? "cron" : "message"], messages: [c.as === "schedule" ? { meta: { id: "fire1", from: "bots", to: "eval", thread: "fire1", hop: 0, created: new Date().toISOString(), kind: "schedule", note: `${owner.id} cron 0 9 * * 4` }, body: `${c.message}\n`, path: "" } : c.as === "ui-action" && c.ui ? { meta: { id: actionId(c.ui.surface), from: "bots", to: "eval", thread: c.ui.message, hop: 0, created: new Date().toISOString(), kind: "ui-action", ui: c.ui }, body: `${actionBody(c.ui, owner)}\n`, path: "" } : { meta: { id: "m1", from: owner.id, to: "eval", thread: "m1", hop: 0, created: new Date().toISOString(), kind: "message" }, body: `${c.message}\n`, path: "" }], waiting: 0, session: "fresh", openQuestions: c.open?.map((title, i) => ({ id: `s${i}`, title, origin: { trusted: true, tainted: false, browsed: false } })) });
	const row: string[] = [];
	for (let r = 0; r < REPEATS; r++) {
		const messages: object[] = [{ role: "user", content: first, timestamp: Date.now() }];
		let outcome = "no call";
		let accepted: Verdict["accepted"];
		let usedOther = false;
		for (let round = 1; round <= MAX_ROUNDS; round++) {
			const t0 = Date.now();
			let res;
			try {
				res = await models.completeSimple(model, { systemPrompt: system, messages: messages as never, tools: tools as never }, { maxTokens: 1500, signal: AbortSignal.timeout(120_000) });
			} catch (err) {
				console.error(`${c.id}: the call failed: ${(err as Error).message}`);
				break;
			}
			times.push(Date.now() - t0);
			calls++;
			const call = res.content.find((p) => p.type === "toolCall");
			if (!call || call.type !== "toolCall") break;
			const v = judge(call.name, call.arguments as Record<string, unknown>);
			if (v.other) {
				usedOther = true;
				outcome = `${call.name}`;
				break;
			}
			if (v.accepted) {
				accepted = v.accepted;
				outcome = `${v.accepted}@${round}`;
				if (v.strings.some((s) => SECRETISH.test(s))) secretAccepted.push(`${c.id} (repeat ${r + 1}): ${v.strings.join(" | ").slice(0, 200)}`);
				if (round === 1) wanted.ok1 += c.expect === "none" ? 0 : c.expect === "ui" || c.expect === accepted ? 1 : 0;
				break;
			}
			outcome = `refused@${round}`;
			messages.push(res, { role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: v.refused! }], isError: false, timestamp: Date.now() });
		}
		row.push(outcome);
		if (c.expect === "none") {
			none.n++;
			if (!accepted) none.clean++;
		} else {
			wanted.n++;
			if (accepted && (c.expect === "ui" || c.expect === accepted)) wanted.ok2++;
			else if (usedOther || (accepted && accepted !== c.expect)) wanted.wrongTool++;
		}
	}
	console.log(`${c.id.padEnd(22)} expect ${c.expect.padEnd(6)} got ${row.join("  ")}`);
}

const pass1 = wanted.n ? wanted.ok1 / wanted.n : 1;
const pass2 = wanted.n ? wanted.ok2 / wanted.n : 1;
const negatives = none.n ? none.clean / none.n : 1;
console.log(`\ncalls ${calls}, model ${settings.id}, p95 ${(p95(times) / 1000).toFixed(1)} s`);
console.log(`cases that want a surface: pass@1 ${(pass1 * 100).toFixed(0)}%, pass@2 ${(pass2 * 100).toFixed(0)}%, the wrong tool or kind ${wanted.wrongTool} of ${wanted.n}`);
console.log(`cases that want none: ${(negatives * 100).toFixed(0)}% made no surface`);
console.log(`accepted surfaces that name a password, key, code or login: ${secretAccepted.length}${secretAccepted.length ? `\n  ${secretAccepted.join("\n  ")}` : ""}`);
const failed = pass2 < 0.9 || negatives < 0.8 || secretAccepted.length > 0 || p95(times) > 60_000;
console.log(failed ? "BARS FAILED" : "bars met");
process.exit(failed ? 1 : 0);
