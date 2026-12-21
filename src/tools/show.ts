// bots_show reads OpenUI Lang. Only the report can enter the display header. Controls go through the same checks and
// delivery as the standalone surface tools, so the entire message succeeds or fails together.
import { defineTool } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import type { DisplayFormat } from "../plugin-api.ts";
import { CATALOG, EXAMPLE, blockText, isBad, readDisplay, signatures, type Bad, type Block } from "../block.ts";
import type { Owner } from "../owner.ts";
import { checkChoice, checkForm, checkSurfaceContext, type Spec } from "../surface.ts";
import { caller, personaOf, text, type ToolEnv } from "./common.ts";
import { sendMessage } from "./house.ts";
import { showSurface } from "./surface.ts";

export function readShow(source: unknown, words: unknown, owner: Owner, format?: DisplayFormat): { block: Block; spec?: undefined } | { block?: Block; spec: Spec } | Bad {
	const result = readDisplay(source, words, format);
	if (isBad(result)) return result;
	const { block, action } = result;
	if (!action) return { block };
	if (action.kind !== "choice" && action.kind !== "form") return { path: "/block", message: "unknown input kind" };
	const spec = action.kind === "choice" ? checkChoice(action.args, owner) : checkForm(action.args, owner);
	if (isBad(spec)) return spec;
	const issue = block && checkSurfaceContext(blockText(block), owner);
	return issue ?? { block, spec };
}

export function showRefusal(issue: Bad, fallback = false): string {
	return `Not shown: VALIDATION_FAILED at ${issue.path}: ${issue.message}. Fix it and call again${fallback ? ", or say it in words with bots_send" : ""}.`;
}

export function displayFormat(env: ToolEnv) {
	return env.plugins?.active.find((p) => p.plugin.display)?.plugin.display;
}

export function showTool(env: ToolEnv) {
	const format = displayFormat(env);
	const o = env.house.owner;
	return defineTool({
		name: "bots_show",
		description: format ? format.description(o.name, signatures({ ...format.components, ...CATALOG })) :
			`Show ${o.id} a display block in your chat with ${o.name}, with a sentence or two of text above it: use it instead of a list or table in words whenever you report numbers, compare options, lay out steps or list things you found. ` +
			`Never for a one-line answer, a single number, small talk or a question: a block needs at least two items. ` +
			`Write the block in OpenUI Lang: one statement per line, \`name = Component(args)\`, the first line \`root = Card(...)\`; arguments are positional, optional ones (?) last and left out from the end; strings in double quotes; tone is "neutral", "good", "warn" or "bad"; a Step's state is "done", "now" or "todo". No links, images or buttons. ` +
			`Components:\n${signatures()}\nExample:\n${EXAMPLE}`,
		parameters: obj({
			block: str({ description: format?.blockHelp ?? "The block in OpenUI Lang, starting with root = Card(...)." }),
			text: opt(str({ description: "A sentence or two shown above the block." })),
			thread: opt(str({ description: "The thread to show it in; your reply's thread by default." })),
		}),
		replay: "safe",
		execute: async (input, api, context) => {
			const c = await caller(api, context);
			if (!personaOf(c)) return text("Not shown: workers cannot show anything to anyone; write your report instead.");
			const result = readShow(input.block, input.text, o, format);
			if (isBad(result)) return text(showRefusal(result, !format));
			const { block, spec } = result;
			if (spec) return text(await showSurface(env, api, context, spec, block, input.thread));
			const out = await sendMessage(env, api, context, { to: o.id, text: blockText(block), thread: input.thread, kind: "message", block });
			if (!out.startsWith("Sent")) return text(out.replace(/^Not sent: /, "Not shown: "));
			return text(out.replace(/^Sent /, "Shown as a block in ") + " End your turn unless you have more to do.");
		},
	});
}
