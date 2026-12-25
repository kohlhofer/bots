// Telegram as a way to reach the bots from a phone (docs/telegram.md): the owner makes a Telegram bot, pastes its token on the Telegram tab of
// Settings and pairs his account with a code; from then on his messages to it reach a persona and the answers come back. Off until he does all
// three, since Telegram can read what goes through it. No bots.yaml key: added from Settings, Plugins, like any plugin.
import type { HouseEnv, Plugin, ServiceEnv } from "../../src/plugin-api.ts";
import { Channel, type Outside } from "./channel.ts";

/** The plugin over a given way out: a test's fake Telegram, or the real one. */
export function telegram(outside: Outside): Plugin {
	const houses = new Map<string, HouseEnv>();
	return {
		name: "telegram",
		description: "Write to your bots from Telegram, and read their answers there.",
		api: 19,
		secret: true,
		house(e: HouseEnv) {
			houses.set(e.work, e);
			return {};
		},
		start(env: ServiceEnv) {
			const house = houses.get(env.work);
			if (!house) throw new Error("the house has not opened");
			const channel = new Channel(env, house, outside);
			channel.start();
			return { access: channel.access, route: (req) => channel.route(req), close: () => channel.close() };
		},
		ui: "ui",
		pages: [{ id: "telegram", label: "Telegram", module: "telegram.js", styles: ["telegram.css"], place: "settings" }],
	};
}

export const plugin: Plugin = telegram({ fetch: (url, init) => fetch(url, init) });
export default plugin;
