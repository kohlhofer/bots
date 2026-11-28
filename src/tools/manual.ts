// bots_docs: a persona reads how bots works, from the docs of the running checkout (src/manual.ts). Read-only, nothing to
// memoize: the folder is part of the code, so a rerun after a crash reads the same text unless a deploy came between.
import { defineTool } from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import { docsIndex, docsOutline, loadDocs, openDoc, searchDocs, START } from "../manual.ts";
import { text, type ToolEnv } from "./common.ts";

export function docsTool(_env: ToolEnv, dir?: string) {
	return defineTool({
		name: "bots_docs",
		description: `The docs of bots, the system you run in, as installed. Nothing given: the list of files (start with ${START}); topic: a file's outline; query: word search; open: one paragraph by id.`,
		parameters: obj({
			topic: opt(str({ description: "A file's name, e.g. runs." })),
			query: opt(str({ description: "Words the text would contain." })),
			open: opt(str({ description: "A paragraph id, e.g. runs:4." })),
			from: opt(int({ minimum: 0, description: "With open: where a cut says to read on." })),
		}),
		replay: "safe",
		execute: async ({ topic, query, open, from }) => {
			const docs = loadDocs(dir);
			if (open) return text(openDoc(docs, String(open), Number(from ?? 0)) ?? `No paragraph ${JSON.stringify(String(open).slice(0, 40))}. Ids come from topic or query.`);
			if (query) return text(searchDocs(docs, String(query)));
			if (topic) return text(docsOutline(docs, String(topic)) ?? `No docs file ${JSON.stringify(String(topic).slice(0, 40))}.\n\n${docsIndex(docs)}`);
			return text(docsIndex(docs));
		},
	});
}
