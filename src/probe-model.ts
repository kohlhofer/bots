// One request to the house's model through pi-ai, no harness: does the provider config work at all?
import path from "node:path";
import { loadConfig } from "./config.ts";
import { houseModels, resolveModel } from "./model.ts";

const choice = resolveModel(loadConfig(process.env.BOTS_HOUSE ?? path.join(process.env.HOME ?? "/", "Bots")));
const settings = choice.settings;
if (!settings) {
	console.error(choice.why);
	process.exit(1);
}
const models = houseModels(settings);
const m = models.getModel(settings.provider, settings.id)!;
const t0 = Date.now();
const res = await models.complete(m, {
	systemPrompt: "Answer in one short sentence.",
	messages: [{ role: "user", content: "Say hello and name the day of the week it is if you know.", timestamp: Date.now() }],
});
console.log(JSON.stringify({ ms: Date.now() - t0, stopReason: res.stopReason, error: res.errorMessage, usage: res.usage, content: res.content }, null, 1));
