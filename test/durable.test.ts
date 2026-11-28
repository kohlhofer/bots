// What the runtime relies on from pi-durable, checked against the faux provider: a requestId submitted again, also
// after its run answered and the storage was reopened, finds the first submission.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

test("a requestId is admitted once, across a reopen and after its run answered", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-durable-"));
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const model = faux.getModel();
	const registry = createRegistry();
	const open = async () => Harness.open(await openNodeSqliteStorage(path.join(dir, "s.sqlite")), { models, registry }, context);

	let h = await open();
	let conv = await h.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id } } }, context);
	const id = conv.id;
	faux.setResponses([fauxAssistantMessage([fauxText("one")])]);
	const first = await conv.submit({ type: "input", content: "hi", requestId: "msg-1" }, context);
	assert.equal((await first.wait(context)).status, "done");
	await conv.reset(undefined, context);
	await h.close(context);

	h = await open();
	conv = (await h.conversation(id, context))!;
	const again = await conv.submit({ type: "input", content: "hi again", requestId: "msg-1" }, context);
	assert.equal(again.id, first.id);
	assert.equal(faux.getPendingResponseCount(), 0, "no second model request");
	await h.close(context);
});
