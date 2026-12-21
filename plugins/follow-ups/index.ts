// The owner's follow-up preferences, shared by every device. An absent override follows the house default.
import path from "node:path";
import type { HouseEnv, Plugin } from "../../src/plugin-api.ts";
import { PERSONA, quarantine, readJson, writeAtomic, isObj } from "../../src/plugin-util.ts";

export type MessageMode = "queue" | "steer";
export type MessageModes = { default: MessageMode; overrides: Record<string, MessageMode> };
export const isMessageMode = (v: unknown): v is MessageMode => v === "steer" || v === "queue";
const file = (house: HouseEnv) => path.join(path.dirname(house.dataDir), "message-modes.json");

export function messageModes(house: HouseEnv): MessageModes {
	const v = readJson(file(house));
	if (isObj(v) && isMessageMode(v.default) && isObj(v.overrides) && Object.entries(v.overrides).every(([id, mode]) => PERSONA.test(id) && isMessageMode(mode))) {
		return { default: v.default, overrides: v.overrides as Record<string, MessageMode> };
	}
	if (v !== undefined) quarantine(file(house), "Invalid message modes");
	return { default: "steer", overrides: {} };
}

export function setMessageMode(house: HouseEnv, persona: string | undefined, mode: MessageMode | null): MessageModes {
	const modes = messageModes(house);
	if (persona === undefined) {
		if (!mode) throw new Error("A house default is required");
		modes.default = mode;
	} else if (mode) modes.overrides[persona] = mode;
	else delete modes.overrides[persona];
	writeAtomic(file(house), JSON.stringify(modes, null, 2) + "\n");
	return modes;
}

const houses = new Map<string, HouseEnv>();
export default {
	name: "follow-ups", api: 18,
	description: "Choose whether a message joins the current run or waits for the next one.",
	ui: "ui",
	pages: (["general", "setup-section", "composer", "message-status"] as const).map((place) =>
		({ id: place, label: "Follow-up messages", module: "follow-ups.js", styles: ["follow-ups.css"], place })),
	house(env) {
		houses.set(env.work, env);
		return { delivery(to, option) {
			if (option !== undefined && !isMessageMode(option)) return null;
			const modes = messageModes(env);
			const mode = option ?? (Object.hasOwn(modes.overrides, to) ? modes.overrides[to] : modes.default);
			return mode === "queue" ? "next" : "current";
		} };
	},
	start(env) {
		const house = houses.get(env.work);
		if (!house) throw new Error("Follow-up messages could not start.");
		return { route(req) {
			const fail = (status: number, error: string) => ({ status, body: { error } });
			if (req.path !== "defaults") return fail(404, "Unknown route.");
			if (req.method === "GET") return { body: messageModes(house) };
			const { persona, mode } = isObj(req.body) ? req.body : {};
			if (persona !== undefined) {
				if (typeof persona !== "string" || !PERSONA.test(persona)) return fail(400, "Bad persona id.");
				if (!house.personas().some((p) => p.id === persona && !p.broken)) return fail(404, "Unknown bot.");
			}
			if (!isMessageMode(mode) && !(persona !== undefined && mode === null)) return fail(400, "Choose queue or steer.");
			const modes = setMessageMode(house, persona, mode);
			house.emit("changed");
			return { body: modes };
		} };
	},
} satisfies Plugin;
