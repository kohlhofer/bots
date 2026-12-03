// bots_show: a display block in the persona's chat with the owner (src/block.ts, docs/blocks.md). The block is read and checked first,
// which is pure, so a replay answers as the first call did; then it is one message to the owner, written once by sendMessage, with the
// tree in its `block` header and its plain text as the body.
import { defineTool } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { blockText, EXAMPLE, readBlock, signatures, type Bad } from "../block.ts";
import { caller, personaOf, text, type ToolEnv } from "./common.ts";
import { sendMessage } from "./house.ts";

export function showTool(env: ToolEnv) {
	const o = env.house.owner;
	return defineTool({
		name: "bots_show",
		description:
			`Show ${o.id} a display block in your chat with ${o.name}, with a sentence or two of text above it: use it instead of a list or table in words whenever you report numbers, compare options, lay out steps or list things you found. ` +
			`Never for a one-line answer, a single number, small talk or a question: a block needs at least two items. ` +
			`Write the block in OpenUI Lang: one statement per line, \`name = Component(args)\`, the first line \`root = Card(...)\`; arguments are positional, optional ones (?) last and left out from the end; strings in double quotes; tone is "neutral", "good", "warn" or "bad"; a Step's state is "done", "now" or "todo". No links, images or buttons. ` +
			`Components:\n${signatures()}\nExample:\n${EXAMPLE}`,
		parameters: obj({
			block: str({ description: "The block in OpenUI Lang, starting with root = Card(...)." }),
			text: opt(str({ description: "A sentence or two shown above the block." })),
			thread: opt(str({ description: "The thread to show it in; your reply's thread by default." })),
		}),
		replay: "safe",
		execute: async (input, api, context) => {
			const c = await caller(api, context);
			if (!personaOf(c)) return text("Not shown: workers cannot show anything to anyone; write your report instead.");
			const block = readBlock(input.block, input.text);
			if ("path" in block) return text(`Not shown: VALIDATION_FAILED at ${(block as Bad).path}: ${(block as Bad).message}. Fix it and call again, or say it in words with bots_send.`);
			const out = await sendMessage(env, api, context, { to: o.id, text: blockText(block), thread: input.thread, kind: "message", block });
			if (!out.startsWith("Sent")) return text(out.replace(/^Not sent: /, "Not shown: "));
			return text(out.replace(/^Sent /, "Shown as a block in ") + " End your turn unless you have more to do.");
		},
	});
}
